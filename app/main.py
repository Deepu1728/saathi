"""Saathi backend: one endpoint, POST /ask (photo + question + mode -> short spoken answer).

The AI key lives here (environment variable), never in the web page.
Run locally:  uvicorn app.main:app --reload --port 8000
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .prompts import MODES, build_prompt, clean_answer, default_question, detect_lang, RESPONSE_SCHEMA

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")

GEMINI_KEY = os.getenv("GEMINI_API_KEY", "").strip()
# Comma-separated list, tried in order (next one is used if a model is missing, busy or rate limited).
# Flash-Lite first: in testing it answered in ~1-2.5 s, while full Flash models were often overloaded (503) or slow.
GEMINI_MODELS = [m.strip() for m in os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite,gemini-flash-lite-latest,gemini-3.8-flash").split(",") if m.strip()]
HEDGE_AFTER = float(os.getenv("AI_HEDGE_AFTER", "3"))               # no answer after 3 s -> also ask in parallel
MAX_PARALLEL = 3
TOTAL_TIMEOUT = float(os.getenv("AI_TOTAL_TIMEOUT", "15"))          # the phone gives up at 20 s
COOLDOWN = 60.0                                                      # skip a model for 60 s after it was busy/slow
GEMINI_THINKING = os.getenv("GEMINI_THINKING", "low").strip().lower()  # low | medium | high | off
OPENAI_KEY = os.getenv("OPENAI_API_KEY", "").strip()
OPENAI_MODEL = os.getenv("OPENAI_MODEL", "gpt-4o-mini").strip()
MOCK = os.getenv("SAATHI_MOCK", "").strip() in ("1", "true", "yes")
RATE_PER_MIN = int(os.getenv("RATE_LIMIT_PER_MIN", "30"))
ALLOWED_ORIGINS = [o.strip() for o in os.getenv("ALLOWED_ORIGINS", "").split(",") if o.strip()]
MAX_IMAGE_BYTES = 8 * 1024 * 1024

log = logging.getLogger("saathi")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")


class AIError(Exception):
    def __init__(self, code: str, message: str = ""):
        super().__init__(message or code)
        self.code = code


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.http = httpx.AsyncClient(timeout=httpx.Timeout(25.0, connect=8.0))
    provider = "mock" if MOCK else "gemini" if GEMINI_KEY else "openai" if OPENAI_KEY else "NONE (set GEMINI_API_KEY)"
    log.info("Saathi backend ready. provider=%s models=%s", provider, GEMINI_MODELS if GEMINI_KEY else OPENAI_MODEL)
    yield
    await app.state.http.aclose()


app = FastAPI(title="Saathi", lifespan=lifespan, docs_url=None, redoc_url=None)
if ALLOWED_ORIGINS:  # only needed if the web page is hosted on a different domain than this server
    app.add_middleware(CORSMiddleware, allow_origins=ALLOWED_ORIGINS, allow_methods=["POST", "GET"], allow_headers=["*"],
                       expose_headers=["X-Model", "X-Model-Ms"])

# ---------------------------------------------------------------- rate limit (protects the free AI quota)
_hits: dict[str, deque] = defaultdict(deque)


def _client_ip(req: Request) -> str:
    fwd = req.headers.get("x-forwarded-for", "")
    return fwd.split(",")[0].strip() if fwd else (req.client.host if req.client else "?")


def _rate_limited(ip: str) -> bool:
    now, q = time.monotonic(), _hits[ip]
    while q and now - q[0] > 60:
        q.popleft()
    if len(q) >= RATE_PER_MIN:
        return True
    q.append(now)
    return False


# ---------------------------------------------------------------- AI providers
def _parse_json(text: str) -> dict | None:
    if not text:
        return None
    s, e = text.find("{"), text.rfind("}")
    if s < 0 or e <= s:
        return None
    try:
        return json.loads(text[s:e + 1])
    except json.JSONDecodeError:
        return None


_cooldown: dict[str, float] = {}


async def _gemini_once(http: httpx.AsyncClient, model: str, bodies: list[dict], deadline: float) -> tuple[dict | None, str]:
    """One request to one model. Retries once with plain settings if the model rejects an option (400)."""
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    for i, body in enumerate(bodies):
        left = max(1.0, deadline - time.monotonic())
        try:
            r = await http.post(url, headers={"x-goog-api-key": GEMINI_KEY}, json=body, timeout=httpx.Timeout(left, connect=5.0))
        except httpx.TimeoutException:
            raise AIError("timeout", f"{model} timed out")
        except httpx.HTTPError as exc:
            raise AIError("ai_unavailable", f"{model} network error: {type(exc).__name__}")
        if r.status_code == 200:
            data = r.json()
            parts = ((data.get("candidates") or [{}])[0].get("content") or {}).get("parts") or []
            text = "".join(p.get("text", "") for p in parts if not p.get("thought"))
            return _parse_json(text), model
        msg = r.text[:300]
        if r.status_code in (401, 403) or (r.status_code == 400 and "API key" in msg):
            raise AIError("bad_key", "The Gemini API key was rejected or is restricted.")
        if r.status_code == 400 and i == 0:
            log.info("gemini %s rejected options, retrying plain: %s", model, msg[:120].replace("\n", " "))
            continue
        log.warning("gemini %s -> HTTP %s: %s", model, r.status_code, msg[:120].replace("\n", " "))
        if r.status_code in (404, 429, 500, 503):
            _cooldown[model] = time.monotonic() + (3600 if r.status_code == 404 else COOLDOWN)
        raise AIError("rate_limited" if r.status_code == 429 else "ai_unavailable", f"{model} HTTP {r.status_code}")
    raise AIError("ai_unavailable", f"{model} rejected the request")


async def ask_gemini(http: httpx.AsyncClient, prompt: str, jpeg: bytes, version: str) -> tuple[dict | None, str]:
    """Hedged call: if no answer after HEDGE_AFTER seconds, start a second request in parallel and
    use whichever answers first. This keeps answers fast when the free API has a slow moment."""
    image_part = {"inline_data": {"mime_type": "image/jpeg", "data": base64.b64encode(jpeg).decode()}}
    full_cfg = {
        "temperature": 0.2,
        "maxOutputTokens": 2048 if version == "A" else 1024,
        "responseMimeType": "application/json",
        "responseSchema": RESPONSE_SCHEMA,
    }
    if GEMINI_THINKING != "off":
        full_cfg["thinkingConfig"] = {"thinkingLevel": GEMINI_THINKING}
    simple_cfg = {"temperature": 0.2, "maxOutputTokens": full_cfg["maxOutputTokens"], "responseMimeType": "application/json"}
    contents = [{"role": "user", "parts": [{"text": prompt}, image_part]}]
    bodies = [{"contents": contents, "generationConfig": full_cfg}, {"contents": contents, "generationConfig": simple_cfg}]

    now = time.monotonic()
    deadline = now + TOTAL_TIMEOUT
    # Models that recently failed (busy / missing) go to the back of the queue.
    ready = [m for m in GEMINI_MODELS if _cooldown.get(m, 0) <= now]
    cooling = [m for m in GEMINI_MODELS if _cooldown.get(m, 0) > now]
    queue = ready + ready + cooling  # a slow model may be asked twice (its second request is often fast)
    pending: dict[asyncio.Task, str] = {}
    last = AIError("ai_unavailable", "No Gemini model answered.")

    def launch():
        m = queue.pop(0)
        pending[asyncio.create_task(_gemini_once(http, m, bodies, deadline))] = m

    try:
        launch()
        while pending:
            left = deadline - time.monotonic()
            if left <= 0:
                raise AIError("timeout", "The AI took too long.")
            done, _ = await asyncio.wait(pending.keys(), timeout=min(HEDGE_AFTER, left), return_when=asyncio.FIRST_COMPLETED)
            if not done:
                if queue and len(pending) < MAX_PARALLEL:
                    log.info("gemini slow (%s), hedging with %s", ", ".join(pending.values()), queue[0])
                    launch()
                continue
            for t in done:
                model = pending.pop(t)
                exc = t.exception()
                if exc is None:
                    return t.result()
                if isinstance(exc, AIError) and exc.code == "bad_key":
                    raise exc
                log.warning("gemini attempt failed: %s", exc)
                last = exc if isinstance(exc, AIError) else AIError("ai_unavailable", str(exc))
            if not pending and queue:
                launch()
        raise last
    finally:
        for t in pending:
            t.cancel()


async def ask_openai(http: httpx.AsyncClient, prompt: str, jpeg: bytes, version: str) -> tuple[dict | None, str]:
    data_url = "data:image/jpeg;base64," + base64.b64encode(jpeg).decode()
    body = {
        "model": OPENAI_MODEL,
        "temperature": 0.2,
        "max_tokens": 800 if version == "A" else 300,
        "response_format": {"type": "json_object"},
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": prompt},
            {"type": "image_url", "image_url": {"url": data_url, "detail": "auto"}},
        ]}],
    }
    try:
        r = await http.post("https://api.openai.com/v1/chat/completions",
                            headers={"Authorization": f"Bearer {OPENAI_KEY}"}, json=body)
    except httpx.HTTPError as exc:
        raise AIError("ai_unavailable", f"Network error reaching OpenAI: {exc}")
    if r.status_code in (401, 403):
        raise AIError("bad_key", "The OpenAI API key was rejected.")
    if r.status_code == 429:
        raise AIError("rate_limited", "OpenAI rate limit.")
    if r.status_code != 200:
        raise AIError("ai_unavailable", f"OpenAI HTTP {r.status_code}: {r.text[:200]}")
    text = r.json()["choices"][0]["message"]["content"]
    return _parse_json(text), OPENAI_MODEL


def mock_answer(mode: str, lang: str, version: str, question: str) -> dict:
    """Canned answers so the app can be demoed / tested without an AI key (SAATHI_MOCK=1)."""
    unsure = "blur" in question.lower() or "धुंध" in question
    hi = lang == "hi"
    if unsure:
        return {"speak": "मैं एक्सपायरी तारीख नहीं पढ़ पाया। फ़ोन पट्टी के और पास लाइए।" if hi else
                "I could not read the expiry date. Move the phone closer to the strip.",
                "detail": "", "confidence": "low", "hazard": False, "lang": lang}
    table = {
        "scene": ("सावधान। 2 मीटर आगे सीढ़ी नीचे है। दाईं ओर दरवाज़ा है।", "Careful. Step down 2 metres ahead. Door on your right.",
                  "A corridor with tiled floor. A notice board on the left wall.", True),
        "read": ("पैरासिटामोल 500 mg। एक्सपायरी मार्च 2027।", "Paracetamol 500 mg. Expiry March 2027.",
                 "Strip of 10 tablets. Batch number B2241. Made by an Indian company.", False),
        "note": ("यह 500 रुपये का नोट है।", "This is a 500 rupee note.", "Stone-grey colour, Red Fort on the back.", False),
    }
    s_hi, s_en, detail, hazard = table[mode]
    if version == "A":
        s_en = s_en + " " + detail + " Let me know if you would like more information about anything else in the picture."
        detail = ""
    return {"speak": s_hi if hi else s_en, "detail": detail, "confidence": "high", "hazard": hazard, "lang": lang}


# ---------------------------------------------------------------- routes
@app.get("/health")
async def health():
    provider = "mock" if MOCK else "gemini" if GEMINI_KEY else "openai" if OPENAI_KEY else None
    model = GEMINI_MODELS[0] if provider == "gemini" else OPENAI_MODEL if provider == "openai" else provider
    return {"ok": provider is not None, "provider": provider, "model": model}


@app.post("/ask")
async def ask(
    request: Request,
    photo: UploadFile = File(...),
    question: str = Form(""),
    mode: str = Form("scene"),
    version: str = Form("B"),
    lang: str = Form("auto"),
    last_lang: str = Form("en"),
):
    if _rate_limited(_client_ip(request)):
        return JSONResponse({"error": "rate_limited", "message": "Too many requests, wait a moment."}, status_code=429)
    mode = mode if mode in MODES else "scene"
    version = "A" if version.upper() == "A" else "B"
    jpeg = await photo.read()
    if not jpeg:
        return JSONResponse({"error": "no_photo", "message": "No photo received."}, status_code=400)
    if len(jpeg) > MAX_IMAGE_BYTES:
        return JSONResponse({"error": "too_big", "message": "Photo is too large."}, status_code=413)

    question = question.strip()[:300]
    reply_lang = detect_lang(question, lang, last_lang)
    q = question or default_question(mode, reply_lang)
    prompt = build_prompt(mode, q, reply_lang, version)

    t0 = time.perf_counter()
    model = "mock"
    try:
        if MOCK:
            raw = mock_answer(mode, reply_lang, version, q)
        elif GEMINI_KEY:
            try:
                raw, model = await ask_gemini(request.app.state.http, prompt, jpeg, version)
            except AIError as exc:
                if not OPENAI_KEY or exc.code == "bad_key":
                    raise
                log.warning("gemini failed (%s), falling back to OpenAI", exc.code)
                raw, model = await ask_openai(request.app.state.http, prompt, jpeg, version)
        elif OPENAI_KEY:
            raw, model = await ask_openai(request.app.state.http, prompt, jpeg, version)
        else:
            raise AIError("no_key", "Server has no AI key. Set GEMINI_API_KEY.")
    except AIError as exc:
        log.error("ask failed: %s %s", exc.code, exc)
        status = {"rate_limited": 429, "no_key": 503, "bad_key": 502, "timeout": 504}.get(exc.code, 502)
        return JSONResponse({"error": exc.code, "message": str(exc)}, status_code=status)

    ms = round((time.perf_counter() - t0) * 1000)
    answer = clean_answer(raw, version, reply_lang)
    log.info("ask mode=%s ver=%s lang=%s conf=%s hazard=%s model=%s %dms img=%dKB",
             mode, version, answer["lang"], answer["confidence"], answer["hazard"], model, ms, len(jpeg) // 1024)
    return JSONResponse(answer, headers={"X-Model": model, "X-Model-Ms": str(ms), "Cache-Control": "no-store"})


# ---------------------------------------------------------------- web page (same origin = no CORS, one https link)
STATIC = ROOT / "static"


@app.get("/")
async def index():
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})


app.mount("/", StaticFiles(directory=STATIC), name="static")
