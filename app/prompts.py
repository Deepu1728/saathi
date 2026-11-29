"""Prompt building and answer clean-up for Saathi.

All AI rules live here, on the server, so every phone gets the same behaviour
and the study conditions (Version A / Version B) cannot drift apart.
"""
import re

MODES = ("scene", "read", "note")

# Default question when the user only taps (no voice question).
MODE_QUESTION = {
    "scene": {"en": "What is in front of me?", "hi": "मेरे सामने क्या है?"},
    "read": {"en": "Read this for me.", "hi": "इसे पढ़कर बताइए।"},
    "note": {"en": "Which currency note is this?", "hi": "यह कौन सा नोट है?"},
}

MODE_RULES = {
    "scene": (
        "Describe what is in front of the camera for someone who is walking. "
        "FIRST mention anything that could cause harm or block the path (step up or down, stairs, edge, "
        "pole, open drain or pothole, vehicle, wet floor, low branch, a person very close), with a rough "
        "distance in metres and a direction (ahead, left, right). Then the 1-2 most useful things "
        "(door, counter, chair, sign). Never say a path is safe or clear unless the whole path is plainly visible."
    ),
    "read": (
        "Read the most important printed text. For a medicine strip, box or bottle: the medicine name, the "
        "strength (mg / ml), and the expiry date (EXP); dosage text only if printed. For a sign or paper: its main "
        "message. If a key field (especially expiry date or strength) is cut off, blurred, glared or missing, "
        "say exactly which field could not be read and do NOT guess it. Do not give medical advice, dosing "
        "advice or opinions: only read what is printed."
    ),
    "note": (
        "Identify the Indian currency note (Rs 10, 20, 50, 100, 200, 500) or coin and say its value. Use the "
        "printed number, colour and size together. If the note is folded so the number is hidden, two notes "
        "overlap, it is too dark or blurred, or it could be a different denomination, do NOT guess: set "
        "confidence to low and say how to show the note (for example: unfold it, show one note at a time, "
        "hold it flat with the number side up)."
    ),
}

DEVANAGARI = re.compile(r"[ऀ-ॿ]")
# Common Hinglish words (Hindi typed or heard in Latin script).
HINGLISH = re.compile(
    r"\b(kya|kyaa|hai|hain|kaun|kaunsa|kaun\s?si|konsa|kitne|kitna|batao|bataiye|bata|padho|padhiye|padh|"
    r"mera|mere|meri|saamne|samne|aage|yeh|ye|wo|woh|dawai|dawa|davai|rupaye|rupay|paisa|paise|"
    r"kahan|kidhar|dekho|dekhiye|isme|iska|iski|likha|raasta|rasta|sa|si|ka|ki|ko)\b",
    re.I,
)
ENGLISH = re.compile(
    r"\b(what|which|who|is|are|the|this|that|read|me|my|in|front|of|how|much|tell|medicine|money|ahead|it)\b",
    re.I,
)


def is_hindi(text: str) -> bool:
    return bool(text and DEVANAGARI.search(text))


def detect_lang(question: str, ui_lang: str, last_lang: str) -> str:
    """Decide the reply language: 'hi' or 'en'."""
    if ui_lang in ("hi", "en"):
        return ui_lang
    q = (question or "").strip()
    if q:
        if is_hindi(q):
            return "hi"
        # Hinglish in Latin script ("ye kaun si dawai hai") -> Hindi; plain English -> English.
        return "hi" if len(HINGLISH.findall(q)) > len(ENGLISH.findall(q)) else "en"
    # No spoken question: keep the language the user used last time.
    return last_lang if last_lang in ("hi", "en") else "en"


def default_question(mode: str, lang: str) -> str:
    return MODE_QUESTION[mode]["hi" if lang == "hi" else "en"]


def build_prompt(mode: str, question: str, lang: str, version: str) -> str:
    lang_rule = (
        "Reply ONLY in Hindi, written in Devanagari script, with simple everyday words. "
        "Numbers, mg and dates may stay as digits."
        if lang == "hi"
        else "Reply ONLY in simple English."
    )
    shared = (
        "You are the voice of an assistive camera app for a person who is blind or has low vision, in India. "
        "You are looking at ONE photo they just took with their phone.\n"
        f'User\'s question: "{question}"\n'
        f"Task: {MODE_RULES[mode]}\n"
        f"Language: {lang_rule}\n"
    )
    if version == "A":
        # Baseline: a plain, helpful AI. No length limit, no confidence, no retake tips.
        return shared + (
            "Answer helpfully and fully, like a general AI assistant: describe everything you see that may be relevant, "
            "in several complete sentences. Put the whole answer in \"speak\" and leave \"detail\" empty.\n"
            'Return ONLY a JSON object: {"speak": "<your full answer>", "detail": "", '
            '"confidence": "high", "hazard": false, "lang": "en" or "hi"}'
        )
    return shared + (
        "Rules you must follow:\n"
        '1. "speak" is read aloud. It must be AT MOST 25 words, short and plain.\n'
        '2. Danger always first. If there is any hazard, set "hazard": true and start "speak" with '
        '"Careful." (English) or "सावधान।" (Hindi), then the hazard with distance and direction.\n'
        '3. Never guess. Set "confidence": "high" only if you can clearly see everything you state. '
        "Set it to \"low\" if the photo is blurred, dark, glared, cut off, too far, or you are partly guessing.\n"
        "4. When confidence is low: do not state the uncertain part. Say exactly what you could not see, then "
        "give ONE concrete retake tip (for example: move the phone closer, move it to the left, tilt it up, "
        "turn the strip over, add more light, hold it still).\n"
        "5. No medical advice. Only read what is printed.\n"
        '6. "detail" holds extra information the user may ask for with the More button (max 45 words). '
        'Never put safety information only in "detail".\n'
        'Return ONLY this JSON object: {"speak": "...", "detail": "...", "confidence": "high" or "low", '
        '"hazard": true or false, "lang": "hi" or "en"}'
    )


RESPONSE_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "speak": {"type": "STRING"},
        "detail": {"type": "STRING"},
        "confidence": {"type": "STRING", "enum": ["high", "low"]},
        "hazard": {"type": "BOOLEAN"},
        "lang": {"type": "STRING", "enum": ["hi", "en"]},
    },
    "required": ["speak", "detail", "confidence", "hazard", "lang"],
}


def _words(text: str) -> list[str]:
    return text.split()


def _cap_words(speak: str, limit: int = 25) -> tuple[str, str]:
    """Keep whole sentences up to `limit` words; return (kept, overflow)."""
    if len(_words(speak)) <= limit:
        return speak, ""
    parts = re.split(r"(?<=[.!?।])\s+", speak.strip())
    kept, count = [], 0
    for p in parts:
        n = len(_words(p))
        if count + n > limit:
            break
        kept.append(p)
        count += n
    if not kept:  # first sentence alone is too long: hard cut
        w = _words(speak)
        return " ".join(w[:limit]), " ".join(w[limit:])
    rest = " ".join(parts[len(kept):])
    return " ".join(kept), rest


def clean_answer(raw: dict | None, version: str, lang: str) -> dict:
    """Make sure the reply always matches the contract the app expects."""
    raw = raw or {}
    speak = str(raw.get("speak") or "").strip()
    detail = str(raw.get("detail") or "").strip()
    hazard = raw.get("hazard") in (True, "true", "True", 1)
    conf = "high" if str(raw.get("confidence", "")).lower() == "high" else "low"

    if not speak:
        speak = (
            "माफ़ कीजिए, फ़ोटो समझ नहीं आई। फ़ोन थोड़ा दूर पकड़कर फिर से फ़ोटो लीजिए।"
            if lang == "hi"
            else "Sorry, I could not understand the photo. Hold the phone steady and try again."
        )
        conf, hazard = "low", False

    if version == "B":
        if hazard and not re.match(r"^\s*(careful|caution|warning|सावधान)", speak, re.I):
            speak = ("सावधान। " if is_hindi(speak) else "Careful. ") + speak
        speak, overflow = _cap_words(speak, 25)
        if overflow:
            detail = (overflow + " " + detail).strip()
    else:
        # Version A: plain AI. One full answer (no "More" split), no confidence signal shown.
        detail = ""  # baseline has no "More" layer; the full answer is in speak
        conf = "high"

    out_lang = "hi" if is_hindi(speak) else "en"
    return {"speak": speak, "detail": detail, "confidence": conf, "hazard": bool(hazard), "lang": out_lang}
