import express from "express";
import { YemotRouter } from "yemot-router2";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// ---------- הגדרות ----------
const TOKEN = process.env.YEMOT_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const MUSIC_SITE = (process.env.MUSIC_SITE || "https://yt.yoredtube.duckdns.org").replace(/\/$/, "");
const SONG_EXT = (process.env.SONG_EXT || "/2/50").replace(/\/$/, "");
const BACK_EXT = process.env.BACK_EXT || "/2";
const BLOCK = (process.env.BLOCK_WORDS || "").split(",").map(x => x.trim()).filter(Boolean);
const MAX_OPTIONS = 5;
const MAX_SONG_SEC = Number(process.env.MAX_SONG_SEC || 900);
const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS || 120000);
const ARTIST_FILTER = String(process.env.ARTIST_FILTER || "off").toLowerCase() === "on";
const ADMIN_PASS = process.env.ADMIN_PASS || "";
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync("/var/data") ? "/var/data" : "/tmp");
const STATE_FILE = path.join(DATA_DIR, "artist-state.json");
const PENDING_AUDIO_DIR = path.join(DATA_DIR, "pending-audio");
const SEED_FILE = path.join(process.cwd(), "artists.json");
const CACHE_FILE = path.join(DATA_DIR, "songs-cache.json");
const sleep = ms => new Promise(r => setTimeout(r, ms));

function errorText(error) {
  if (error instanceof Error) return error.stack || `${error.name}: ${error.message}`;
  try { return JSON.stringify(error); } catch { return String(error); }
}
process.on("unhandledRejection", e => console.error("UNHANDLED REJECTION:", errorText(e)));
process.on("uncaughtException", e => { console.error("UNCAUGHT EXCEPTION:", errorText(e)); process.exit(1); });

const say = s => String(s || "")
  .replace(/&amp;/gi, " ").replace(/\s&\s/g, " עם ")
  .replace(/[^\u0590-\u05FFa-zA-Z0-9 ]/g, " ")
  .replace(/\s+/g, " ").trim();
const sayTitle = title => say(String(title || "").split("|")[0]) || say(title);

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PENDING_AUDIO_DIR, { recursive: true });
let seedArtists = [];
try { seedArtists = JSON.parse(fs.readFileSync(SEED_FILE, "utf8")); } catch (e) {
  console.error("Cannot read artists.json:", errorText(e));
}
const normalize = s => String(s || "").toLowerCase()
  .replace(/[״׳"'`.,!?()[\]{}:;_+]/g, " ")
  .replace(/[-–—|•]/g, " ").replace(/\s+/g, " ").trim();

let state = { approved: [...seedArtists], rejected: [], pending: [] };
try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  state = {
    approved: [...new Set([...(saved.approved || []), ...seedArtists])],
    rejected: saved.rejected || [],
    pending: saved.pending || []
  };
} catch {}
function saveState() {
  const temp = STATE_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(temp, STATE_FILE);
}
let have = new Set();
try { have = new Set(JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"))); } catch {}
function saveCache() {
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify([...have])); }
  catch (e) { console.error("Cache save error:", errorText(e)); }
}

// זיהוי זמר. כל בחירת שיר שאינו מאושר נשמרת כבקשה נפרדת,
// גם כאשר לא הצלחנו לזהות את שם הזמר מתוך תוצאות החיפוש.
function detectArtist(item, transcript = "", recordingPath = "") {
  const direct = [item.artist, item.performer, item.singer, item.author]
    .filter(Boolean).map(String);
  const fields = [...direct, String(item.channel || ""), String(item.title || "")]
    .map(x => x.trim()).filter(Boolean);

  const approved = state.approved.find(a =>
    fields.some(f => normalize(f).includes(normalize(a)))
  );
  if (approved) return { name: approved, status: "approved" };

  let candidate = direct[0] || String(item.channel || "").trim();
  if (!candidate) {
    const title = String(item.title || "");
    const parts = title.split(/\s(?:-|–|—|\||•)\s/).map(x => x.trim()).filter(Boolean);
    if (parts.length >= 2) candidate = parts.length > 2 ? parts[0] : parts[1];
  }
  candidate = say(candidate).slice(0, 100);

  const rejected = state.rejected.find(a => normalize(a) === normalize(candidate));
  if (candidate && rejected) return { name: candidate, status: "rejected" };

  const pendingId = crypto.randomUUID();
  state.pending.push({
    id: pendingId,
    artist: candidate || "לא זוהה",
    songTitle: String(item.title || ""),
    channel: String(item.channel || ""),
    songId: String(item.id || ""),
    transcript: String(transcript || ""),
    recordingPath: String(recordingPath || ""),
    callerAudioFile: "",
    songAudioFile: "",
    createdAt: new Date().toISOString()
  });
  saveState();
  return { name: candidate, status: "pending", pendingId };
}

// ---------- הקלטה ותמלול ----------
async function downloadRecording(recordPath) {
  let p = String(recordPath || "").trim();
  if (!p) throw new Error("לא התקבל נתיב הקלטה");
    if (!p.startsWith("ivr2:")) p = "ivr2:/" + p.replace(/^\/+/, "");
  const params = new URLSearchParams({ token: TOKEN, path: p });
  const response = await fetch("https://www.call2all.co.il/ym/api/DownloadFile?" + params);
  if (!response.ok) throw new Error("שגיאה בהורדת ההקלטה: " + response.status);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error("הקלטה ריקה");
  return buffer;
}
async function transcribeWithGemini(audio) {
  if (!GEMINI_API_KEY) throw new Error("חסר GEMINI_API_KEY");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
    body: JSON.stringify({ contents: [{ parts: [
      { text: "אתה מומחה לתמלול בקשות חיפוש בעברית. המתקשר אומר שם של זמר, שם של שיר או מילים מתוך שם שיר. דייק בשמות. אל תחליף שם לא מוכר ואל תנחש. החזר רק את התמלול בעברית בלי הסברים וסימני פיסוק. אם אין דיבור ברור החזר ריק." },
      { inlineData: { mimeType: "audio/wav", data: audio.toString("base64") } }
    ] }], generationConfig: { temperature: 0 } })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Gemini " + response.status + " " + JSON.stringify(result).slice(0, 500));
  return (result.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join(" ").replace(/[\r\n]+/g, " ").trim();
}
async function recordAndTranscribe(call) {
  const fileName = "stt" + Date.now() + crypto.randomBytes(3).toString("hex");
  const recordPath = await call.read([{ type: "text", data: "אמור את שם השיר או שם הזמר, ובסיום הקש סולמית" }], "record", {
    file_name: fileName, no_confirm_menu: false, min_length: 1, max_length: 8
  });
  console.log("Recording:", recordPath);
  const audio = await downloadRecording(recordPath);
  const transcript = await transcribeWithGemini(audio);
  console.log("Transcript:", transcript);
  return { transcript, recordPath: String(recordPath || ""), audio };
}

// ---------- חיפוש באתר ----------
async function searchSongs(query) {
  const url = MUSIC_SITE + "/api/search?q=" + encodeURIComponent(query);
  const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(25000) });
  if (!response.ok) throw new Error("שגיאת חיפוש: " + response.status);
  const data = await response.json();
  console.log("RAW SONG SEARCH:", JSON.stringify(data.results?.[0] ?? data).slice(0, 5000));
  if (!data.ok || !Array.isArray(data.results)) return [];
  return data.results.filter(item => item.id && item.title)
    .filter(item => !BLOCK.some(word => (item.title + " " + (item.channel || "")).includes(word)))
    .filter(item => !item.duration_sec || item.duration_sec <= MAX_SONG_SEC)
    .slice(0, MAX_OPTIONS)
    .map(item => ({
      id: String(item.id), title: item.title, channel: item.channel || "",
      artist: item.artist || item.performer || item.singer || "",
      duration: item.duration || "", durationSec: Number(item.duration_sec) || 0,
      mp3: item.download_url || item.mp3 || item.url || ""
    }));
}

// ---------- הכנת MP3 והורדה ----------
const absUrl = u => new URL(u, MUSIC_SITE).href;
async function siteJson(p, options = {}) {
  const r = await fetch(MUSIC_SITE + p, {
    ...options, headers: { "User-Agent": "Mozilla/5.0", ...(options.headers || {}) },
    signal: AbortSignal.timeout(30000)
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}
async function requestMp3Url(item) {
  const start = await siteJson("/api/download", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ video_id: item.id, fmt: "mp3", title: item.title || item.id,
      channel: item.channel || "", duration_sec: item.durationSec || 0 })
  });
  console.log("DOWNLOAD JOB START:", start.status, JSON.stringify(start.data).slice(0, 600));
  if (!start.ok || !start.data.job) throw new Error(`/api/download failed: ${start.status} ` + JSON.stringify(start.data).slice(0, 300));
  let job = start.data.job;
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  while (true) {
    if (job.status === "ready" && job.download_url) return absUrl(job.download_url);
    if (job.status === "error") throw new Error("site job error: " + (job.error || "unknown"));
    if (Date.now() > deadline) throw new Error("site job timeout, last status: " + job.status);
    if (!job.job_key) throw new Error("no job_key: " + JSON.stringify(job).slice(0, 300));
    await sleep(1500);
    const poll = await siteJson(`/api/job/${encodeURIComponent(job.job_key)}`);
    if (poll.ok && poll.data.job) { job = poll.data.job; console.log("JOB:", job.status, job.progress ?? ""); }
  }
}
async function fetchMp3(item) {
  const url = await requestMp3Url(item);
  console.log("MP3 URL:", url);
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(120000) });
  const type = r.headers.get("content-type") || "";
  if (!r.ok) throw new Error(`MP3 download HTTP ${r.status}`);
  if (type.includes("text/html") || type.includes("json")) throw new Error(`Not an MP3 (${type})`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 10000) throw new Error(`MP3 too small (${buf.length} bytes)`);
  console.log("MP3 ok:", buf.length, "bytes");
  return buf;
}

// ---------- העלאה לימות ----------
const nameOf = item => "s" + crypto.createHash("md5").update(item.id).digest("hex").slice(0, 10);
async function upload(buffer, name) {
  const form = new FormData();
  form.append("token", TOKEN);
  form.append("path", `ivr2:${SONG_EXT.replace(/^\//, "")}/${name}.wav`);
  form.append("convertAudio", "1");
  form.append("file", new Blob([buffer], { type: "audio/mpeg" }), name + ".mp3");
  const response = await fetch("https://www.call2all.co.il/ym/api/UploadFile", {
    method: "POST", body: form, signal: AbortSignal.timeout(120000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.responseStatus !== "OK") throw new Error("שגיאת העלאה לימות: " + JSON.stringify(result));
  console.log("Upload OK:", name, "duration:", result.duration);
}
const jobs = new Map(), failed = new Map();
function ensure(item) {
  const name = nameOf(item);
  if (have.has(name)) return { name, done: Promise.resolve() };
  if (!jobs.has(name)) {
    failed.delete(name);
    const promise = (async () => {
      try {
        const buffer = await fetchMp3(item);
        await upload(buffer, name);
        have.add(name); saveCache();
        console.log("Song uploaded:", name);
      } catch (e) { console.error("Song error:", errorText(e)); failed.set(name, errorText(e)); }
      finally { jobs.delete(name); }
    })();
    jobs.set(name, promise);
  }
  return { name, done: jobs.get(name) };
}
// ---------- אתר ניהול ----------
function adminAuth(req, res, next) {
  if (!ADMIN_PASS) return res.status(503).send("ADMIN_PASS לא הוגדר ב-Render");
  const header = req.headers.authorization || "";
  const [scheme, encoded] = header.split(" ");
  if (scheme === "Basic" && encoded) {
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    const password = decoded.slice(decoded.indexOf(":") + 1);
    if (password === ADMIN_PASS) return next();
  }
  res.setHeader("WWW-Authenticate", 'Basic realm="Song Line Admin", charset="UTF-8"');
  return res.status(401).send("נדרשת סיסמת מנהל");
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
function adminPage(message = "") {
  const pending = state.pending.map(p => `<li>
    <strong>זמר: ${esc(p.artist || "לא זוהה")}</strong><br>
    <span>מה המתקשר אמר: ${esc(p.transcript || "לא התקבל תמלול")}</span><br>
    <span>השיר שנבחר: ${esc(p.songTitle || "לא התקבל שם שיר")}</span><br>
    ${p.channel ? `<span>ערוץ/מבצע: ${esc(p.channel)}</span><br>` : ""}
    ${p.callerAudioFile ? `<p>ההקלטה המקורית של המתקשר:</p><audio controls preload="none" src="/admin/audio/${encodeURIComponent(p.id)}/caller"></audio>` : `<p>ההקלטה המקורית לא נשמרה.</p>`}
    ${p.songAudioFile ? `<p>השיר שנבחר:</p><audio controls preload="none" src="/admin/audio/${encodeURIComponent(p.id)}/song"></audio>` : `<p>קובץ השיר עדיין לא זמין.</p>`}
    <small>${esc(p.createdAt || "")}</small><br>
    <form method="post" action="/admin/approve/${encodeURIComponent(p.id)}" style="display:block">
      <label>שם הזמר (אפשר לתקן או להקליד ידנית):
        <input name="artist" required maxlength="100" value="${esc(p.artist === "לא זוהה" ? "" : (p.artist || ""))}" placeholder="הקלד את שם הזמר" style="padding:9px;width:min(90%,320px);margin:6px">
      </label><button>אישור זמר</button>
    </form>
    <form method="post" action="/admin/reject/${encodeURIComponent(p.id)}"><button class="reject">דחייה</button></form>
  </li>`).join("");
  const approved = state.approved.map(a => `<li>${esc(a)}</li>`).join("");
  return `<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>ניהול זמרים ובקשות</title><style>body{font-family:Arial,sans-serif;max-width:760px;margin:30px auto;padding:0 16px;background:#f7f7f7;color:#222}section{background:white;padding:18px;border-radius:12px;margin:16px 0}li{padding:12px 0;border-bottom:1px solid #eee}form{display:inline-block;margin:8px 8px 0 0}audio{display:block;width:min(100%,420px);margin:8px 0}button{padding:9px 16px;border:0;border-radius:7px;background:#176b3a;color:white;cursor:pointer}.reject{background:#a52b2b}.msg{color:#176b3a}</style>
  <h1>ניהול זמרים ובקשות</h1><p class="msg">${esc(message)}</p><section><h2>בקשות שממתינות לבדיקה (${state.pending.length})</h2>
  ${pending ? `<ul>${pending}</ul>` : "<p>אין בקשות שממתינות לבדיקה.</p>"}</section>
  <section><h2>זמרים מאושרים (${state.approved.length})</h2><ul>${approved}</ul></section></html>`;
}
const adminRouter = express.Router();
adminRouter.use(adminAuth);
adminRouter.get("/audio/:id/:kind", (req, res) => {
  const entry = state.pending.find(p => p.id === req.params.id);
  if (!entry) return res.status(404).send("הבקשה לא נמצאה");
  const kind = req.params.kind;
  const file = kind === "caller" ? entry.callerAudioFile : kind === "song" ? entry.songAudioFile : "";
  if (!file || !fs.existsSync(file)) return res.status(404).send("קובץ השמע לא נמצא");
  res.setHeader("Content-Type", kind === "caller" ? "audio/wav" : "audio/mpeg");
  res.setHeader("Content-Disposition", "inline");
  fs.createReadStream(file).pipe(res);
});
adminRouter.get("/", (req, res) => res.send(adminPage()));
adminRouter.post("/approve/:id", express.urlencoded({ extended: false }), (req, res) => {
  const index = state.pending.findIndex(p => p.id === req.params.id);
  if (index < 0) return res.status(404).send(adminPage("הבקשה לא נמצאה"));
  const artist = String(req.body.artist || "").trim().slice(0, 100);
  if (!artist || normalize(artist) === normalize("לא זוהה")) {
    return res.status(400).send(adminPage("צריך להקליד את שם הזמר לפני האישור."));
  }
  const [entry] = state.pending.splice(index, 1);
  entry.artist = artist;
  if (!state.approved.some(a => normalize(a) === normalize(artist))) state.approved.push(artist);
  state.rejected = state.rejected.filter(a => normalize(a) !== normalize(artist));
  saveState(); res.send(adminPage(`הזמר ${artist} אושר. חיפושים חדשים יוכלו להתנגן.`));
});
adminRouter.post("/reject/:id", express.urlencoded({ extended: false }), (req, res) => {
  const index = state.pending.findIndex(p => p.id === req.params.id);
  if (index < 0) return res.status(404).send(adminPage("הבקשה לא נמצאה"));
  const [entry] = state.pending.splice(index, 1);
  if (!state.rejected.some(a => normalize(a) === normalize(entry.artist))) state.rejected.push(entry.artist);
  saveState(); res.send(adminPage(`הזמר ${entry.artist} נדחה.`));
});

// ---------- שיחת ימות ----------
const router = YemotRouter({ printLog: true });
router.get("/", async call => {
  try {
    for (let round = 0; round < 15; round++) {
      let said = "";
      let recordingPath = "";
      let recordingAudio = null;
      for (let attempt = 0; attempt < 3 && !said; attempt++) {
        try {
          const recorded = await recordAndTranscribe(call);
          said = recorded.transcript;
          recordingPath = recorded.recordPath;
          recordingAudio = recorded.audio;
        }
        catch (e) { console.error("Transcription error:", errorText(e)); }
        if (!said && attempt < 2) await call.read([{ type: "text", data: "לא הצלחתי להבין ננסה שוב" }], "tap",
          { max_digits: 1, min_digits: 1, sec_wait: 2 });
      }
      if (!said) return call.go_to_folder(BACK_EXT);

      let items = [];
      try { items = await searchSongs(said); }
      catch (e) { console.error("Search error:", errorText(e)); }
      if (!items.length) {
        const key = String(await call.read([{ type: "text", data: "לא מצאתי שירים מתאימים לחיפוש חדש הקש 1 ליציאה הקש 0" }],
          "tap", { max_digits: 1, min_digits: 1, sec_wait: 8 }) || "");
        if (key === "1") continue;
        return call.go_to_folder(BACK_EXT);
      }

      const menu = items.map((item, i) => `לשיר ${i + 1}, ${sayTitle(item.title)}`).join(", ");
      const pick = String(await call.read([{ type: "text", data: say(`מצאתי תוצאות עבור ${said} ${menu} לחיפוש חדש הקש 9 ליציאה הקש 0`) }],
        "tap", { max_digits: 1, min_digits: 1, sec_wait: 15 }) || "");
            if (pick === "0") return call.go_to_folder(BACK_EXT);
      if (pick === "9") continue;
      const selected = items[Number(pick) - 1];
      if (!selected) continue;


      // בדיקת אישור או חסימה של הזמר
      if (ARTIST_FILTER) {
        const check = detectArtist(selected, said, recordingPath);
        console.log("ARTIST FILTER:", check.status, check.name || "(not identified)");

        if (check.status === "pending") {
          const entry = state.pending.find(p => p.id === check.pendingId);
          if (entry) {
            try {
              if (recordingAudio && recordingAudio.length) {
                const callerFile = path.join(PENDING_AUDIO_DIR, `${entry.id}-caller.wav`);
                fs.writeFileSync(callerFile, recordingAudio);
                entry.callerAudioFile = callerFile;
              }
              saveState();
            } catch (e) {
              console.error("Could not save caller recording:", errorText(e));
            }
            // שמירת השיר מתבצעת ברקע, כדי לא לעכב את המתקשר.
            fetchMp3(selected).then(songBuffer => {
              const songFile = path.join(PENDING_AUDIO_DIR, `${entry.id}-song.mp3`);
              fs.writeFileSync(songFile, songBuffer);
              entry.songAudioFile = songFile;
              saveState();
              console.log("Pending song audio saved:", entry.id);
            }).catch(e => console.error("Could not save selected song:", errorText(e)));
          }
          await call.read([
            { type: "text", data: "השיר נשלח לבדיקה. לאחר שהבקשה תיבדק ותאושר, אפשר יהיה לשמוע אותו. אפשר לחזור מחר ולנסות שוב." }
          ], "tap", { max_digits: 1, min_digits: 1, sec_wait: 8 });
          return call.go_to_folder(BACK_EXT);
        }

        if (check.status === "rejected") {
          await call.read([
            { type: "text", data: "הזמר הזה חסום במערכת. לא ניתן להשמיע שירים של זמר זה." }
          ], "tap", { max_digits: 1, min_digits: 1, sec_wait: 8 });
          return call.go_to_folder(BACK_EXT);
        }

        if (check.status !== "approved") {
          await call.read([
            { type: "text", data: "לא הצלחתי לזהות את הזמר ולכן לא ניתן להשמיע את השיר. אפשר לבחור שיר אחר." }
          ], "tap", { max_digits: 1, min_digits: 1, sec_wait: 8 });
          return call.go_to_folder(BACK_EXT);
        }
      }


      const { name, done } = ensure(selected);
      let ready = have.has(name), giveUp = false;
      while (!ready && !giveUp) {
        ready = await Promise.race([done.then(() => have.has(name)), sleep(8000).then(() => false)]);
        if (failed.has(name)) {
          console.error("Download failed:", failed.get(name));
          await call.read([{ type: "text", data: "לא הצלחתי להוריד את השיר הזה אפשר לבחור שיר אחר" }],
            "tap", { max_digits: 1, min_digits: 1, sec_wait: 5 });
          giveUp = true;
        } else if (!ready) {
          const key = String(await call.read([{ type: "text", data: "השיר עדיין בהכנה להמשיך להמתין הקש 1 לחזרה הקש 0" }],
            "tap", { max_digits: 1, min_digits: 1, sec_wait: 8 }) || "");
          if (key === "0") giveUp = true;
        }
      }
      if (!ready) continue;
      console.log("Playing:", `${SONG_EXT}/${name}`);
      const next = String(await call.read([
        { type: "file", data: `${SONG_EXT}/${name}` },
        { type: "text", data: "לשיר נוסף הקש 1 ליציאה הקש 0" }
      ], "tap", { max_digits: 1, min_digits: 1, sec_wait: 10 }) || "");
      if (next !== "1") break;
    }
    return call.go_to_folder(BACK_EXT);
  } catch (e) {
    console.error("CALL HANDLER ERROR:", errorText(e));
    try { return call.go_to_folder(BACK_EXT); } catch (x) { console.error("RETURN ERROR:", errorText(x)); }
  }
});

// ---------- שרת ----------
const app = express();
app.get("/", (req, res) => res.send("song line ok"));
app.get("/health", (req, res) => res.json({ ok: true, artistFilter: ARTIST_FILTER }));
app.get("/test-search", async (req, res) => {
  try {
    const q = String(req.query.q || "ישי ריבו");
    const items = await searchSongs(q);
    res.json({ ok: true, query: q, results: items.map(x => ({ id: x.id, title: x.title, channel: x.channel, artist: x.artist })) });
  } catch (e) { res.status(500).json({ ok: false, error: errorText(e) }); }
});
app.use("/admin", adminRouter);
app.use("/songs", router);
app.listen(process.env.PORT || 3000, () => {
  console.log("Song line listening; artist filter:", ARTIST_FILTER ? "ON" : "OFF");
});
