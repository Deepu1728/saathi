# Saathi (साथी)

A phone web app for people who are blind or have low vision. Point the camera, tap anywhere, and Saathi says what it is, out loud, in Hindi or English.
HAI course project, BITS Pilani.

**Live app:** https://saathi-wnxj.onrender.com  ·  Study settings: https://saathi-wnxj.onrender.com/#study

<img src="docs/qr.png" alt="QR code to open Saathi on a phone" width="220">

```
saathi/
  app/main.py        FastAPI server: POST /ask, GET /health, serves the web page
  app/prompts.py     All AI rules (Version A and Version B prompts, 25-word cap, language choice)
  static/            The web page (index.html, app.js, style.css, Carlito font)
  tools/try_ask.py   Send a photo from your laptop to /ask (for the test checklist)
  render.yaml        One-click deploy to Render (free)
```

## 1. Run it on your laptop

```bash
cd saathi
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp .env.example .env          # then paste your Gemini key into .env
.venv/bin/uvicorn app.main:app --reload --port 8000
```

Open http://localhost:8000. The camera works on `localhost`, but **not** if you double-click the HTML file.
No key yet? Run `SAATHI_MOCK=1 .venv/bin/uvicorn app.main:app --port 8000` to try the app with canned answers.

Get a free Gemini key at https://aistudio.google.com/apikey. It goes **only** in `.env` (local) or in Render's settings (online), never in the web page or in git.

## 2. Put it online (free, https, no login for users)

1. Push the `saathi` folder to a GitHub repo (`.env` is git-ignored).
2. On https://render.com: **New → Blueprint** → pick the repo. Render reads `render.yaml`.
3. When asked, paste your key into `GEMINI_API_KEY`.
4. After the build you get `https://saathi-xxxx.onrender.com`. Open it on any phone.

Free Render servers sleep after 15 minutes idle; the first open then takes about 50 seconds. **Open the link a minute before each study session.**

## 3. How to use it

| What | How |
|---|---|
| Take a photo and ask | Tap anywhere on the camera area |
| Ask by voice | Press **Speak**, ask (e.g. "Ye kaun si dawai hai?"); the photo is taken when you stop talking |
| Change mode | Bottom buttons, or swipe left/right on the camera area |
| Extra detail | **More** (or say "aur batao") |
| Repeat | Say "repeat" / "dobara" |
| Call family | Press and **hold** **Help** for 1 second |
| Reply language | Top-right button: Auto (same as the question) → हिंदी → English |
| Beeps (Version B) | 1 beep = sure. 2 beeps = not sure, with a retake tip |

## 4. Study mode (hidden)

Tap the **Saathi** title **5 times**, or open the link with `#study` at the end (`https://…onrender.com/#study`).

- **Version A**: plain AI. Long answers, no beeps, no confidence, no retake tips.
- **Version B**: Saathi. All the rules.
- Participant ID, task name, family phone number for Help.
- **Phone check**: shows if the page is https, the camera is on, voice input works, and a Hindi voice is installed, plus buttons to test both voices.
- Every question is saved on the phone (it survives reloads): timestamp, participant, version, task, mode, question, language, answer, detail, confidence, hazard, response time (ms, from tap to answer), model time, model, error.
- **Download CSV** opens in Excel (UTF-8, Hindi shows correctly). **Clear log** needs two taps.

Use the same phone for a whole participant; the log is stored in that phone's browser.

## 5. Test checklist

Take the photos on a phone, copy them to `saathi/photos/` (git-ignored), then:

```bash
.venv/bin/python tools/try_ask.py photos/strip_clear.jpg   --mode read
.venv/bin/python tools/try_ask.py photos/strip_blurred.jpg --mode read
.venv/bin/python tools/try_ask.py photos/note_500.jpg      --mode note -q "Which note is this?"
.venv/bin/python tools/try_ask.py photos/note_500.jpg      --mode note -q "ye kaun sa note hai"
.venv/bin/python tools/try_ask.py photos/corridor_step.jpg --mode scene
```

It prints the JSON, total time, and warns if the answer is over 25 words or slower than 4 seconds. Add `--url https://…onrender.com` to test the live server. Then do the same on the phone and check the beeps and voice.

| Test | Expect |
|---|---|
| Clear medicine strip | Name + strength + expiry, `confidence: high`, 1 beep |
| Blurred strip | Says expiry can't be read, `confidence: low`, 2 beeps, one retake tip |
| ₹500 note, asked in English | "This is a 500 rupee note", English |
| Hindi question | Answer in Devanagari |
| Corridor with a step | Starts "Careful. Step…", `hazard: true` |
| Speed | Under ~4 s (see `X-Model-Ms` / `response_time_ms`) |
| CSV | One row per question |

## 6. If something doesn't work

| Problem | Fix |
|---|---|
| "AI key is missing" | Set `GEMINI_API_KEY` in `.env` or in Render → Environment, then restart |
| "AI key was not accepted" | Make a new key at aistudio.google.com. Server keys must **not** have "website restrictions" |
| Camera doesn't open | Use the https link (or localhost), allow camera permission. Without the live camera, tapping opens the phone's own camera app instead |
| No Hindi voice | Android: Settings → System → Languages → Text-to-speech → Google → install Hindi. Check in Study → Phone check |
| Voice questions don't work | Use Chrome on Android. Allow the microphone |
| Slow answers | The server uses `gemini-3.5-flash-lite` first (about 1.5–2.5 s in testing). If Gemini hasn't answered after 3 s it sends a second request in parallel and uses whichever answers first. Check the phone's internet |
| "The AI is busy" | Google's free tier is sometimes overloaded (HTTP 503). The server moves on to the next model in `GEMINI_MODEL` and skips a busy model for 60 s. Tap again |
| Model not found | Models change; set `GEMINI_MODEL` to a current name from https://ai.google.dev/gemini-api/docs/models. The server already tries the next model in the list |

## API

`POST /ask` (multipart form)

| Field | Value |
|---|---|
| `photo` | JPEG, about 1280 px (the app shrinks it) |
| `question` | text, may be empty (then a default question for the mode is used) |
| `mode` | `scene` · `read` · `note` |
| `version` | `A` · `B` |
| `lang` | `auto` · `hi` · `en` |
| `last_lang` | `hi` · `en`, language to use when there is no question |

Returns `{"speak": "...", "detail": "...", "confidence": "high"|"low", "hazard": true|false, "lang": "hi"|"en"}`, with headers `X-Model` and `X-Model-Ms`.
The server also enforces the rules: in Version B, `speak` is cut to 25 words at a sentence end (the rest moves to `detail`), and hazards always start with "Careful." / "सावधान।".
