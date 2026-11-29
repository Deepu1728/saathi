"""Send one photo to a running Saathi server and print the answer + time.

Use it to run the test checklist with real photos from your laptop:
  python tools/try_ask.py photos/medicine_clear.jpg --mode read
  python tools/try_ask.py photos/medicine_blurred.jpg --mode read
  python tools/try_ask.py photos/note_500.jpg --mode note -q "Which note is this?"
  python tools/try_ask.py photos/note_500.jpg --mode note -q "ye kaun sa note hai"
  python tools/try_ask.py photos/corridor_step.jpg --mode scene
  python tools/try_ask.py photos/corridor_step.jpg --mode scene --version A
Add --url https://your-app.onrender.com to test the deployed server.
"""
import argparse
import io
import json
import sys
import time

import httpx

try:
    from PIL import Image  # optional: shrink to 1280px like the phone does
except ImportError:
    Image = None


def load_jpeg(path: str) -> bytes:
    if Image is None:
        return open(path, "rb").read()
    img = Image.open(path).convert("RGB")
    img.thumbnail((1280, 1280))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=85)
    return buf.getvalue()


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("photo")
    p.add_argument("--mode", choices=["scene", "read", "note"], default="scene")
    p.add_argument("-q", "--question", default="")
    p.add_argument("--version", choices=["A", "B"], default="B")
    p.add_argument("--lang", choices=["auto", "hi", "en"], default="auto")
    p.add_argument("--url", default="http://localhost:8000")
    a = p.parse_args()

    data = {"question": a.question, "mode": a.mode, "version": a.version, "lang": a.lang}
    t0 = time.perf_counter()
    r = httpx.post(a.url.rstrip("/") + "/ask", data=data,
                   files={"photo": ("photo.jpg", load_jpeg(a.photo), "image/jpeg")}, timeout=30)
    ms = round((time.perf_counter() - t0) * 1000)
    print(json.dumps(r.json(), ensure_ascii=False, indent=2))
    print(f"HTTP {r.status_code} | total {ms} ms | model {r.headers.get('X-Model')} {r.headers.get('X-Model-Ms')} ms"
          + ("  <-- slower than 4 s" if ms > 4000 else ""))
    if r.status_code == 200 and a.version == "B":
        words = len(r.json()["speak"].split())
        print(f"speak = {words} words" + ("  <-- over 25!" if words > 25 else ""))
    return 0 if r.status_code == 200 else 1


if __name__ == "__main__":
    sys.exit(main())
