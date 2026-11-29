/* Saathi front end. Talks only to our own backend (POST /ask); the AI key never reaches the phone. */
(() => {
"use strict";

// If the page is hosted somewhere else than the backend, put the backend's https address here.
const API_BASE = "";
const TIMEOUT_MS = 20000;

const $ = s => document.querySelector(s);
const S = {
  mode: "scene", lang: "auto", cond: "B", lastLang: "en",
  stream: null, busy: false, listening: false, question: "", pendingQ: null,
  lastDetail: "", lastSpeak: "", log: []
};

/* ---------- saved settings ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
};
(() => {
  const saved = store.get("saathi", {});
  S.lang = saved.lang || "auto"; S.cond = saved.cond || "B"; S.lastLang = saved.lastLang || "en";
  $("#phone").value = saved.phone || ""; $("#pid").value = saved.pid || ""; $("#task").value = saved.task || "";
  S.log = store.get("saathi_log", []);
})();
function persist() {
  store.set("saathi", { lang: S.lang, cond: S.cond, lastLang: S.lastLang, phone: $("#phone").value, pid: $("#pid").value, task: $("#task").value });
}

/* ---------- camera ---------- */
async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { $("#stage").classList.add("nocam"); return; }
  try {
    S.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
    const v = $("#cam"); v.srcObject = S.stream; await v.play().catch(() => {});
    $("#stage").classList.remove("nocam");
  } catch (e) { S.stream = null; $("#stage").classList.add("nocam"); }
}
function cameraAlive() { return S.stream && S.stream.getVideoTracks().some(t => t.readyState === "live"); }
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !cameraAlive()) startCamera();
});
startCamera();

function toJpeg(src, w, h) {
  return new Promise(resolve => {
    const max = 1280, r = Math.min(1, max / Math.max(w, h));
    const c = document.createElement("canvas"); c.width = Math.round(w * r); c.height = Math.round(h * r);
    c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
    c.toBlob(b => resolve(b), "image/jpeg", 0.85);
  });
}
function grabFrame() {
  const v = $("#cam");
  if (!cameraAlive() || !v.videoWidth) return Promise.resolve(null);
  return toJpeg(v, v.videoWidth, v.videoHeight);
}
function fileToBlob(f) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = async () => { const b = await toJpeg(img, img.naturalWidth, img.naturalHeight); URL.revokeObjectURL(img.src); resolve(b); };
    img.onerror = () => resolve(null);
    img.src = URL.createObjectURL(f);
  });
}

/* ---------- beeps + vibration (Web Audio) ---------- */
let ac = null;
function audio() {
  if (!ac) { const AC = window.AudioContext || window.webkitAudioContext; if (AC) ac = new AC(); }
  if (ac && ac.state === "suspended") ac.resume();
  return ac;
}
function tone(freq, start, dur) {
  const a = audio(); if (!a) return;
  const o = a.createOscillator(), g = a.createGain();
  o.type = "sine"; o.frequency.value = freq;
  const t = a.currentTime + start;
  g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.4, t + 0.015); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(a.destination); o.start(t); o.stop(t + dur + 0.02);
}
const vibrate = p => { try { navigator.vibrate && navigator.vibrate(p); } catch (e) {} };
// Returns how long the sound lasts (ms) so speech starts after it.
function cue(kind) {
  try {
    if (kind === "high") { tone(784, 0, 0.3); vibrate(80); return 380; }                        // 1 beep: sure
    if (kind === "low") { tone(440, 0, 0.13); tone(440, 0.22, 0.13); vibrate([60, 90, 60]); return 480; } // 2 beeps: not sure
    if (kind === "shutter") { tone(1200, 0, 0.05); vibrate(30); return 60; }                   // photo taken
  } catch (e) {}
  return 0;
}

/* ---------- speech out (speechSynthesis) ---------- */
const isHindi = t => /[ऀ-ॿ]/.test(t || "");
let voices = [];
function loadVoices() { try { voices = speechSynthesis.getVoices() || []; } catch (e) { voices = []; } }
if ("speechSynthesis" in window) { loadVoices(); speechSynthesis.addEventListener && speechSynthesis.addEventListener("voiceschanged", loadVoices); }
function pickVoice(lang) {
  const norm = v => (v.lang || "").replace("_", "-").toLowerCase();
  const want = lang.toLowerCase(), base = want.slice(0, 2);
  return voices.find(v => norm(v) === want && v.localService) || voices.find(v => norm(v) === want)
    || voices.find(v => norm(v).startsWith(base + "-in")) || voices.find(v => norm(v).startsWith(base)) || null;
}
let utter = null; // keep a reference so Chrome doesn't garbage-collect it mid-sentence
function say(text) {
  if (!text) return;
  S.lastSpeak = text;
  if (!("speechSynthesis" in window)) return;
  const wasBusy = speechSynthesis.speaking || speechSynthesis.pending;
  speechSynthesis.cancel();
  const go = () => {
    utter = new SpeechSynthesisUtterance(text);
    utter.lang = isHindi(text) ? "hi-IN" : "en-IN";
    const v = pickVoice(utter.lang); if (v) utter.voice = v;
    utter.rate = 0.95;
    speechSynthesis.speak(utter);
  };
  wasBusy ? setTimeout(go, 80) : go();
}
function stopSpeech() { try { speechSynthesis.cancel(); } catch (e) {} }
// iOS / some Android builds only allow speech + audio after a first touch: unlock both on the first tap.
let unlocked = false;
document.addEventListener("pointerdown", () => {
  if (unlocked) return; unlocked = true; audio();
  try { const u = new SpeechSynthesisUtterance(" "); u.volume = 0; speechSynthesis.speak(u); } catch (e) {}
}, { capture: true });

/* ---------- display ---------- */
function show(text, state, conf, interim, hazard) {
  const a = $("#answer"); a.textContent = text; a.lang = isHindi(text) ? "hi" : "en";
  $("#state").textContent = state || "";
  const card = $("#card"); card.classList.toggle("low", conf === "low"); card.classList.toggle("hz", !!hazard);
  $("#pip").innerHTML = conf === "high" ? "<i></i>" : conf === "low" ? "<i></i><i></i>" : "";
  if (!interim) $("#detail").classList.remove("show");
}
const T = (en, hi) => (S.lang === "hi" || (S.lang === "auto" && S.lastLang === "hi")) ? hi : en;
function tell(en, hi, state) { const t = T(en, hi); show(t, state); say(t); }

/* ---------- ask the backend ---------- */
async function callBackend(blob, question) {
  const fd = new FormData();
  fd.append("photo", blob, "photo.jpg");
  fd.append("question", question || "");
  fd.append("mode", S.mode);
  fd.append("version", S.cond);
  fd.append("lang", S.lang);
  fd.append("last_lang", S.lastLang);
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(API_BASE + "/ask", { method: "POST", body: fd, signal: ctl.signal });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.message || "HTTP " + r.status); e.code = j.error || "http"; throw e; }
    return { res: j, modelMs: r.headers.get("X-Model-Ms") || "", model: r.headers.get("X-Model") || "" };
  } catch (e) {
    if (e.name === "AbortError") { e.code = "timeout"; }
    else if (!e.code) { e.code = "offline"; }
    throw e;
  } finally { clearTimeout(timer); }
}
const ERR = {
  rate_limited: ["Too many questions at once. Please wait a few seconds and tap again.", "बहुत सारे सवाल एक साथ। कुछ सेकंड रुककर फिर टैप कीजिए।"],
  timeout: ["The answer is taking too long. Please tap again.", "जवाब में बहुत देर हो रही है। फिर से टैप कीजिए।"],
  offline: ["Could not reach Saathi. Please check the internet and try again.", "साथी से जुड़ नहीं पाया। इंटरनेट देखकर फिर कोशिश कीजिए।"],
  no_key: ["Saathi is not set up yet. The AI key is missing on the server.", "साथी अभी तैयार नहीं है। सर्वर पर AI key नहीं है।"],
  bad_key: ["Saathi's AI key was not accepted. Please ask your helper to check it.", "साथी की AI key काम नहीं कर रही। अपने सहायक से जाँच करवाइए।"],
  ai_unavailable: ["The AI is busy right now. Please tap again in a moment.", "AI अभी व्यस्त है। थोड़ी देर में फिर टैप कीजिए।"],
  _: ["Something went wrong. Please tap again.", "कुछ गड़बड़ हुई। फिर से टैप कीजिए।"]
};

async function ask(question, blob) {
  if (S.busy) return;
  S.busy = true; stopSpeech(); cue("shutter");
  const img = blob || await grabFrame();
  if (!img) { S.busy = false; S.pendingQ = question || null; $("#file").click(); return; }
  const q = (question || "").trim();
  const url = URL.createObjectURL(img); $("#still").src = url; $("#stage").classList.add("frozen", "working");
  show(isHindi(q) ? "देख रहा हूँ…" : T("Looking…", "देख रहा हूँ…"), q ? "You asked: " + q : "Photo taken", null, true);
  const t0 = performance.now();
  const row = { q, mode: S.mode };
  try {
    const { res, modelMs, model } = await callBackend(img, q);
    const ms = Math.round(performance.now() - t0);
    if (res.lang === "hi" || res.lang === "en") { S.lastLang = res.lang; persist(); }
    const b = S.cond === "B";
    const conf = b ? (res.confidence === "high" ? "high" : "low") : null;
    S.lastDetail = res.detail || "";
    const label = !b ? "Answer" : conf === "high" ? T("Sure", "पक्का") : T("Not sure – please take the photo again", "पक्का नहीं – फ़ोटो फिर से लीजिए");
    show(res.speak, label, conf, false, b && res.hazard);
    const wait = conf ? cue(conf) : 0;   // Version A: no beeps at all
    setTimeout(() => say(res.speak), wait);
    logRow(Object.assign(row, { ms, modelMs, model, conf: b ? conf : "n/a", answer: res.speak, detail: res.detail || "", hazard: !!res.hazard, lang: res.lang || "", error: "" }));
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    const [en, hi] = ERR[e.code] || ERR._;
    const t = T(en, hi); show(t, "Error"); say(t);
    logRow(Object.assign(row, { ms, modelMs: "", model: "", conf: "", answer: "", detail: "", hazard: "", lang: "", error: e.code + ": " + e.message }));
  } finally {
    S.busy = false; $("#stage").classList.remove("working");
    setTimeout(() => { if (!S.busy) $("#stage").classList.remove("frozen"); URL.revokeObjectURL(url); }, 6000);
  }
}

/* ---------- input: tap anywhere, swipe to change mode ---------- */
let sx = null, sy = null, moved = false;
const tapEl = $("#tap");
tapEl.addEventListener("pointerdown", e => { sx = e.clientX; sy = e.clientY; moved = false; });
tapEl.addEventListener("pointermove", e => { if (sx !== null && Math.hypot(e.clientX - sx, e.clientY - sy) > 30) moved = true; });
tapEl.addEventListener("pointercancel", () => { sx = null; });
tapEl.addEventListener("pointerup", e => {
  if (sx === null) return;
  const dx = e.clientX - sx, dy = e.clientY - sy; sx = null;
  if (moved && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) { stepMode(dx < 0 ? 1 : -1); return; }
  if (!moved) takePhoto(null);
});
// Keyboard / screen reader activation (TalkBack, VoiceOver, Enter, Space) arrives as a click with detail 0.
tapEl.addEventListener("click", e => { if (e.detail === 0) takePhoto(null); });
tapEl.addEventListener("keydown", e => { if (e.key === "ArrowRight") stepMode(1); if (e.key === "ArrowLeft") stepMode(-1); });
function takePhoto(q) {
  if (S.busy || S.listening) return;
  if (!cameraAlive()) { S.pendingQ = q; $("#file").click(); return; }
  ask(q);
}

const MODES = ["scene", "read", "note"];
const MODE_NAME = { scene: ["What's ahead", "सामने क्या है"], read: ["Read text", "पढ़िए"], note: ["Money", "कौन सा नोट"] };
function setMode(m, announce) {
  S.mode = m;
  document.querySelectorAll("nav button").forEach(b => b.setAttribute("aria-pressed", b.dataset.mode === m ? "true" : "false"));
  if (announce) { const [en, hi] = MODE_NAME[m]; tell(en, hi, "Mode"); }
}
function stepMode(d) { setMode(MODES[(MODES.indexOf(S.mode) + d + 3) % 3], true); }
document.querySelectorAll("nav button").forEach(b => b.addEventListener("click", () => setMode(b.dataset.mode, true)));

/* ---------- Speak: Web Speech API ---------- */
let rec = null;
$("#mic").addEventListener("click", () => {
  if (S.listening) { stopListening(); return; }
  if (S.busy) return;
  stopSpeech(); S.question = "";
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { tell("Voice input does not work in this browser. Tap the screen to ask.", "इस ब्राउज़र में बोलकर पूछना काम नहीं करता। स्क्रीन पर टैप कीजिए।", "Voice off"); return; }
  rec = new SR();
  // Auto: the Hindi recogniser also writes English words in English letters, so it handles both.
  rec.lang = S.lang === "en" ? "en-IN" : "hi-IN";
  rec.interimResults = true; rec.continuous = false; rec.maxAlternatives = 1;
  rec.onresult = ev => { let t = ""; for (const r of ev.results) t += r[0].transcript; S.question = t; show(t, "Listening", null, true); };
  rec.onerror = ev => {
    if (ev.error === "not-allowed" || ev.error === "service-not-allowed") { S.listening = false; $("#mic").setAttribute("aria-pressed", "false");
      tell("Microphone permission is off. Please allow the microphone for this site.", "माइक्रोफ़ोन की अनुमति बंद है। इस साइट के लिए माइक चालू कीजिए।", "Voice off"); }
  };
  rec.onend = () => finishListening();
  try {
    rec.start(); S.listening = true; $("#mic").setAttribute("aria-pressed", "true");
    cue("shutter"); show(T("Listening… please ask your question.", "सुन रहा हूँ… अपना सवाल पूछिए।"), "Listening");
  } catch (e) { S.listening = false; }
});
function stopListening() { if (rec) try { rec.stop(); } catch (e) {} }
function finishListening() {
  if (!S.listening) return; S.listening = false; $("#mic").setAttribute("aria-pressed", "false");
  const q = S.question.trim();
  if (!q) { tell("I did not hear a question. Tap the screen to take a photo.", "सवाल सुनाई नहीं दिया। फ़ोटो लेने के लिए स्क्रीन पर टैप कीजिए।", "Ready"); return; }
  if (/^(more|tell me more|aur batao|aur bataiye|और बताओ|और बताइए|और बताइये)[.।]?$/i.test(q)) { more(); return; }
  if (/^(repeat|say again|dobara|dobara bolo|दोबारा|फिर से)/i.test(q) && S.lastSpeak) { say(S.lastSpeak); return; }
  // Pick the mode from the question when it is obvious.
  if (/(read|padh|पढ़|पढ|expiry|dawai|dawa|दवा|दवाई|medicine|tablet|likha|लिखा)/i.test(q)) setMode("read");
  else if (/(note|rupee|rupay|rupaye|paise|paisa|पैस|नोट|रुपय|रुपए|money|currency)/i.test(q)) setMode("note");
  else if (/(front|ahead|saamne|samne|सामने|aage|आगे|raasta|rasta|रास्ता|around)/i.test(q)) setMode("scene");
  if (!cameraAlive()) {
    S.pendingQ = q;
    tell("Now tap the screen and take the photo.", "अब स्क्रीन पर टैप करके फ़ोटो लीजिए।", "Question saved");
    return;
  }
  ask(q);
}

/* ---------- More / Help ---------- */
function more() {
  if (!S.lastDetail) { tell("There is nothing more to add.", "इसके बारे में और जानकारी नहीं है।", "More"); return; }
  $("#detail").textContent = S.lastDetail; $("#detail").lang = isHindi(S.lastDetail) ? "hi" : "en"; $("#detail").classList.add("show");
  say(S.lastDetail);
}
$("#more").addEventListener("click", more);

let holdT = null, called = false;
const helpBtn = $("#help");
helpBtn.addEventListener("contextmenu", e => e.preventDefault());
helpBtn.addEventListener("pointerdown", () => {
  called = false; helpBtn.classList.add("holding");
  holdT = setTimeout(() => { called = true; helpBtn.classList.remove("holding"); callHelp(); }, 900);
});
["pointerup", "pointerleave", "pointercancel"].forEach(ev => helpBtn.addEventListener(ev, () => { clearTimeout(holdT); helpBtn.classList.remove("holding"); }));
helpBtn.addEventListener("click", e => {
  if (called) { called = false; return; }       // the long press already called
  if (e.detail === 0) { callHelp(); return; }     // screen reader double-tap / keyboard: call straight away
  tell("Press and hold Help to call your family member.", "परिवार वाले को फ़ोन करने के लिए Help को दबाकर रखिए।", "Help");
});
function callHelp() {
  const n = $("#phone").value.replace(/[^\d+]/g, "");
  if (!n) { tell("No family number saved yet. Ask your helper to add one.", "अभी कोई परिवार का नंबर नहीं है। अपने सहायक से जुड़वाइए।", "Help"); return; }
  vibrate([200, 100, 200]);
  show(T("Calling ", "फ़ोन कर रहे हैं ") + n, "Help"); say(T("Calling your family member", "परिवार वाले को फ़ोन कर रहे हैं"));
  setTimeout(() => { window.location.href = "tel:" + n; }, 300);
}

/* Camera fallback (no live camera / permission denied): the phone's own camera app */
$("#file").addEventListener("change", async e => {
  const f = e.target.files && e.target.files[0]; e.target.value = "";
  const q = S.pendingQ; S.pendingQ = null;
  if (!f) return;
  const b = await fileToBlob(f);
  if (b) ask(q, b); else tell("Could not open that photo. Please try again.", "वह फ़ोटो नहीं खुली। फिर से कोशिश कीजिए।", "Error");
});

/* ---------- reply language ---------- */
const LANGS = ["auto", "hi", "en"], LANG_LABEL = { auto: "Auto", hi: "हिंदी", en: "English" };
function paintLang() { $("#langBtn").textContent = LANG_LABEL[S.lang]; $("#langBtn").setAttribute("aria-label", "Reply language: " + (S.lang === "hi" ? "Hindi" : S.lang === "en" ? "English" : "Auto")); }
$("#langBtn").addEventListener("click", () => {
  S.lang = LANGS[(LANGS.indexOf(S.lang) + 1) % 3]; paintLang(); persist();
  const t = S.lang === "hi" ? "अब जवाब हिंदी में" : S.lang === "en" ? "Replies in English" : "Replies in the language you speak";
  show(t, "Language"); say(t);
});
paintLang();

/* ---------- hidden study settings: tap the "Saathi" title 5 times, or open the link with #study ---------- */
let titleTaps = 0, titleT = null;
$("#title").addEventListener("click", () => { titleTaps++; clearTimeout(titleT); titleT = setTimeout(() => titleTaps = 0, 1500); if (titleTaps >= 5) { titleTaps = 0; openStudy(); } });
$("#closeStudy").addEventListener("click", () => { persist(); $("#study").close(); });
$("#study").addEventListener("close", persist);
function openStudy() { stopSpeech(); paintCond(); paintLog(); runChecks(); $("#study").showModal(); }
if (/study/i.test(location.hash)) setTimeout(openStudy, 300);
window.addEventListener("hashchange", () => { if (/study/i.test(location.hash)) openStudy(); });
document.querySelectorAll("[data-cond]").forEach(b => b.addEventListener("click", () => { S.cond = b.dataset.cond; paintCond(); persist(); }));
function paintCond() {
  document.querySelectorAll("[data-cond]").forEach(b => b.setAttribute("aria-pressed", b.dataset.cond === S.cond ? "true" : "false"));
  $("#condNote").textContent = S.cond === "A"
    ? "Version A is a plain AI assistant: long answers, no beeps, no confidence, no advice on retaking the photo. This is the baseline."
    : "Version B is Saathi: answers of 25 words or less, dangers first, one beep when sure, two beeps when not sure, with a retake tip.";
}
["#pid", "#phone", "#task"].forEach(s => $(s).addEventListener("change", persist));

async function runChecks() {
  const out = [];
  out.push(window.isSecureContext ? "✓ Secure (https) page" : "✗ Not https: camera and mic will not work. Open the https link.");
  out.push(cameraAlive() ? "✓ Live camera on" : "• Live camera off (taps will open the phone camera instead)");
  out.push((window.SpeechRecognition || window.webkitSpeechRecognition) ? "✓ Voice questions supported" : "✗ Voice questions not supported in this browser (use Chrome)");
  loadVoices();
  const hi = pickVoice("hi-IN"), en = pickVoice("en-IN");
  out.push(hi ? `✓ Hindi voice: ${hi.name}` : "✗ No Hindi voice found. Android: Settings › Text-to-speech › Google › install Hindi.");
  out.push(en ? `✓ English voice: ${en.name}` : "• No English voice listed yet");
  $("#checks").innerText = out.join("\n") + "\n• Server: checking…";
  try {
    const r = await fetch(API_BASE + "/health", { cache: "no-store" }); const j = await r.json();
    out.push(j.ok ? `✓ Server ready (${j.provider}: ${j.model})` : "✗ Server has no AI key. Set GEMINI_API_KEY on the server.");
  } catch (e) { out.push("✗ Server not reachable"); }
  $("#checks").innerText = out.join("\n");
}
$("#testHi").addEventListener("click", () => say("नमस्ते, मैं साथी हूँ। यह 500 रुपये का नोट है।"));
$("#testEn").addEventListener("click", () => say("Hello, I am Saathi. This is a 500 rupee note."));

/* ---------- study log + CSV ---------- */
function logRow(r) {
  S.log.push(Object.assign({
    n: S.log.length + 1, time: new Date().toISOString(),
    participant: $("#pid").value.trim(), condition: S.cond, task: $("#task").value.trim(), ui_lang: S.lang
  }, r));
  store.set("saathi_log", S.log);
  if ($("#study").open) paintLog();
}
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function paintLog() {
  $("#logBody").innerHTML = S.log.slice().reverse().map(r =>
    `<tr><td>${r.n}</td><td>${esc(r.condition)}</td><td>${esc(r.mode)}</td><td>${esc(r.error ? "error" : r.conf)}</td><td>${esc(r.ms)}</td><td>${esc(r.q)}</td><td>${esc(r.answer || r.error)}</td></tr>`).join("");
  $("#logNote").textContent = S.log.length ? `${S.log.length} question(s) saved on this phone.` : "Nothing recorded yet.";
}
const COLS = [
  ["n", "n"], ["time", "timestamp"], ["participant", "participant"], ["condition", "version"], ["task", "task"], ["mode", "mode"],
  ["q", "question"], ["ui_lang", "language_setting"], ["lang", "reply_language"], ["answer", "answer"], ["detail", "detail"],
  ["conf", "confidence"], ["hazard", "hazard"], ["ms", "response_time_ms"], ["modelMs", "model_time_ms"], ["model", "model"], ["error", "error"]
];
function csv() {
  const cell = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  return "﻿" + COLS.map(c => c[1]).join(",") + "\r\n" + S.log.map(r => COLS.map(c => cell(r[c[0]])).join(",")).join("\r\n") + "\r\n";
}
$("#exportCsv").addEventListener("click", () => {
  if (!S.log.length) { $("#logNote").textContent = "Nothing to export yet."; return; }
  const name = `saathi_${($("#pid").value || "session").replace(/\W+/g, "_")}_${new Date().toISOString().slice(0, 10)}.csv`;
  try {
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([csv()], { type: "text/csv;charset=utf-8" }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    $("#logNote").textContent = `Downloaded ${name} (${S.log.length} rows).`;
  } catch (e) { $("#logNote").textContent = "The browser blocked the download."; }
});
let clearArm = false;
$("#clearLog").addEventListener("click", () => {
  if (!clearArm) { clearArm = true; $("#clearLog").textContent = "Tap again to clear"; setTimeout(() => { clearArm = false; $("#clearLog").textContent = "Clear log"; }, 2500); return; }
  clearArm = false; $("#clearLog").textContent = "Clear log"; S.log = []; store.set("saathi_log", []); paintLog();
});

// Wake the server early (free hosting sleeps when idle) so the first answer is fast.
fetch(API_BASE + "/health", { cache: "no-store" }).then(r => r.json()).then(j => {
  if (!j.ok) show("Saathi is not set up yet: the AI key is missing on the server.", "Setup");
}).catch(() => {});
})();
