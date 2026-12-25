import express from "express";
import SunCalc from "suncalc";
import { GoogleGenAI } from "@google/genai";
import { clerkMiddleware, getAuth, clerkClient } from "@clerk/express";

const app = express();
app.use(express.json({ limit: "16mb" }));
app.use(express.static("public"));

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Auth: a Clerk account OR the shared access code unlocks the AI endpoints.
// Both come from env; with neither set the deploy is open (local dev).
const ACCESS_CODE = process.env.ACCESS_CODE || "";
const CLERK_PK = process.env.CLERK_PUBLISHABLE_KEY || "";
const CLERK_ON = Boolean(process.env.CLERK_SECRET_KEY && CLERK_PK);
if (CLERK_ON) app.use(clerkMiddleware());
function requireCode(req, res, next) {
  if (!ACCESS_CODE && !CLERK_ON) return next();
  if (ACCESS_CODE && req.get("x-scrim-code") === ACCESS_CODE) return next();
  if (CLERK_ON) {
    try { if (getAuth(req).userId) return next(); } catch { /* no session */ }
  }
  res.status(401).json({ error: CLERK_ON ? "Sign in (or enter the access code) to use this." : "Access code required." });
}

// Admin: your email(s), comma-separated, in ADMIN_EMAILS. Checked against the
// signed-in Clerk account; ?code=ACCESS_CODE keeps working as the fallback.
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
const adminCache = new Map(); // Clerk userId -> boolean, so refreshes don't hit Clerk's API
const ADMIN_CODE = process.env.ADMIN_CODE || "";
async function isAdmin(req) {
  const door = ADMIN_CODE || ACCESS_CODE;
  if (door && req.query.code === door) return true;
  if (!CLERK_ON || !ADMIN_EMAILS.length) return false;
  try {
    const { userId } = getAuth(req);
    if (!userId) return false;
    if (adminCache.has(userId)) return adminCache.get(userId);
    const u = await clerkClient.users.getUser(userId);
    const emails = (u.emailAddresses || []).map((e) => String(e.emailAddress || "").toLowerCase());
    const yes = emails.some((e) => ADMIN_EMAILS.includes(e));
    adminCache.set(userId, yes);
    return yes;
  } catch {
    return false;
  }
}

// Who is behind a request, for the activity log: the Clerk user if signed in,
// else the client's anonymous device id. Never anything personal.
function whoami(req) {
  try {
    const a = getAuth(req);
    if (a?.userId) return "user:" + a.userId.slice(-8);
  } catch { /* clerk not mounted or no session */ }
  const anon = String(req.get("x-scrim-uid") || "").trim();
  return /^[a-z0-9-]{4,32}$/i.test(anon) ? "dev:" + anon : undefined;
}

// ---------- beta analytics: in-memory since boot, durable via Render's log stream ----------
// Search "[scrim-analytics]" / "[scrim-feedback]" in Render Logs for history across restarts.
const EVENTS = [];
const FEEDBACK = [];
const BOOTED = new Date();
function logEvent(e, meta, who) {
  const ev = { t: new Date().toISOString(), e, ...(meta ? { m: meta } : {}), ...(who ? { u: who } : {}) };
  EVENTS.push(ev);
  if (EVENTS.length > 2000) EVENTS.shift();
  console.log("[scrim-analytics]", JSON.stringify(ev));
}

// Nano Banana 2 edits the actual frame (image in, image out).
const IMAGE_MODEL = process.env.IMAGE_MODEL || "gemini-3.1-flash-image";
// Reads the frame and returns JSON. Model ids drift, so confirm the
// current flash model at https://ai.google.dev before you ship.
const VISION_MODEL = process.env.VISION_MODEL || "gemini-3.5-flash";

// ---------- sun math (no AI, runs anywhere, can move to the phone later) ----------

function rad2deg(r) { return (r * 180) / Math.PI; }

function compass(bearingDeg) {
  const dirs = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];
  return dirs[Math.round((((bearingDeg % 360) + 360) % 360) / 45) % 8];
}

function lightQuality(altDeg) {
  if (altDeg <= 0) return "sun is below the horizon, blue hour or night";
  if (altDeg <= 6) return "very soft, warm, golden";
  if (altDeg <= 15) return "soft and directional, flattering";
  if (altDeg <= 45) return "getting hard, watch the shadows";
  return "harsh and overhead, the hardest light of the day";
}

function validDate(d) {
  return d instanceof Date && !Number.isNaN(d.getTime());
}

// The next (or currently open) soft-light window, so the UI can run a countdown.
// Checks today and tomorrow; near the poles some windows never happen, hence the guards.
function nextGoldenWindow(lat, lng, now) {
  const windows = [];
  for (const dayOffset of [0, 1]) {
    const day = new Date(now.getTime() + dayOffset * 86400000);
    const t = SunCalc.getTimes(day, lat, lng);
    if (validDate(t.sunrise) && validDate(t.goldenHourEnd)) {
      windows.push({ label: "morning golden hour", start: t.sunrise, end: t.goldenHourEnd });
    }
    if (validDate(t.goldenHour) && validDate(t.sunset)) {
      windows.push({ label: "evening golden hour", start: t.goldenHour, end: t.sunset });
    }
  }
  windows.sort((a, b) => a.start - b.start);
  const open = windows.find((w) => w.start <= now && now < w.end);
  if (open) return { ...open, active: true, minutesUntil: 0, minutesLeft: Math.round((open.end - now) / 60000) };
  const next = windows.find((w) => w.start > now);
  return next ? { ...next, active: false, minutesUntil: Math.round((next.start - now) / 60000) } : null;
}

// The sun's arc sampled every 30 min for ~36 h: drives the AR overlay and the day timeline.
function sunPath(lat, lng, from) {
  const start = new Date(from);
  start.setMinutes(0, 0, 0);
  const points = [];
  for (let i = 0; i <= 72; i++) {
    const t = new Date(start.getTime() + i * 30 * 60000);
    const p = SunCalc.getPosition(t, lat, lng);
    points.push({
      t,
      azimuthDeg: Math.round((rad2deg(p.azimuth) + 180 + 360) % 360),
      altitudeDeg: Math.round(rad2deg(p.altitude)),
    });
  }
  return points;
}

function sunReport(lat, lng, when) {
  const date = when ? new Date(when) : new Date();
  const pos = SunCalc.getPosition(date, lat, lng);
  const times = SunCalc.getTimes(date, lat, lng);
  const altDeg = rad2deg(pos.altitude);
  // suncalc azimuth is measured from south; shift to a compass bearing from north.
  const bearing = (rad2deg(pos.azimuth) + 180 + 360) % 360;

  return {
    path: sunPath(lat, lng, date),
    now: {
      altitudeDeg: Math.round(altDeg),
      azimuthDeg: Math.round(bearing),
      direction: compass(bearing),
      quality: lightQuality(altDeg),
    },
    nextGoldenHour: nextGoldenWindow(lat, lng, date),
    morningGoldenHour: { start: times.sunrise, end: times.goldenHourEnd },
    eveningGoldenHour: { start: times.goldenHour, end: times.sunset },
    blueHour: { start: times.sunset, end: times.dusk },
    sunrise: times.sunrise,
    sunset: times.sunset,
  };
}

// ---------- Gemini call 1: diagnose the light ----------

const DIAGRAM_SPEC = `"diagram": {
    "sunFrom": {"x": 0.0-1.0, "y": 0.0-1.0},
    "subject": {"x": 0.0-1.0, "y": 0.0-1.0},
    "marks": [{"x": 0.0-1.0, "y": 0.0-1.0, "tool": "silk" | "bounce" | "flag" | "shade" | "move" | "wait"}]
  }
For "diagram", all coordinates are fractions of the frame (x rightward, y downward).
"sunFrom" is the point on or near the frame edge where the main light enters.
"subject" is the centre of the main subject.
"marks" has exactly one entry per entry in "fixes", in the same order: the spot IN THE FRAME where that move happens (where the silk or bounce goes, where the subject should move to, or the subject itself for a timing fix). "tool" must be exactly one of the six enum values.`;

async function diagnose(data, mime, sun, cloudCover) {
  const sky = Number.isFinite(cloudCover)
    ? cloudCover >= 75 ? " The sky is heavily overcast, so the ambient is soft and diffuse."
      : cloudCover >= 40 ? ` The sky is about ${Math.round(cloudCover)}% cloudy — broken light.`
      : " The sky is mostly clear."
    : "";
  const prompt = `You are an experienced gaffer looking at a single frame lit by natural light.
Right now the sun is ${sun.now.altitudeDeg} degrees above the horizon, coming from the ${sun.now.direction}, and the light is ${sun.now.quality}.${sky}
Judge ONLY the lighting on the subject and scene. "fixes" is YOUR call as the gaffer: the treatment you would run if the director gave no direction. Reply with strict JSON, no markdown, exactly this shape:
{
  "direction": "where the main light comes from, in plain words",
  "hardness": "soft" | "medium" | "hard",
  "colorTemp": "warm" | "neutral" | "cool",
  "contrast": "low" | "balanced" | "high",
  "problems": ["at most 3 short plain-language issues"],
  "fixes": ["at most 3 specific practical moves, e.g. add a 4x4 silk, bounce the shadow side, move into open shade, wait for golden hour at a given time"],
  ${DIAGRAM_SPEC}
}`;

  const res = await ai.models.generateContent({
    model: VISION_MODEL,
    contents: [{
      role: "user",
      parts: [
        { inlineData: { mimeType: mime, data } },
        { text: prompt },
      ],
    }],
    config: { responseMimeType: "application/json" },
  });

  const text = res.text ?? res.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ?? "{}";
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

// ---------- Gemini call 1b: plan for a brief ----------

// What the crew can rig changes what the gaffer plans. "none" is grip-only natural
// light; "full" unlocks controlled lighting indoors or out.
function gearLine(gear, kit) {
  if (gear === "kit" && Array.isArray(kit) && kit.length) {
    return `The crew's EXACT kit — plan only with these items, and if something essential is missing list it in "gear" prefixed "RENT:": ${kit.slice(0, 40).join("; ")}.`;
  }
  if (gear === "small") return "The crew has a small battery LED kit (one or two small lights with a softbox) plus grip: silks, bounces, flags.";
  if (gear === "full") return "The crew has a full lighting package (big LEDs/HMIs, stands, full grip) — controlled lighting indoors or outdoors is on the table.";
  return "The crew has NO lighting kit: only grip (silk, bounce, flag), repositioning the subject, and timing.";
}

// Same cheap vision model as diagnose: redraws the moves and the diagram for the
// director's brief, so the plan matches what the user actually wants.
async function plan(data, mime, sun, brief, diagnosis, gear, kit) {
  const read = diagnosis && !diagnosis.error
    ? `Your earlier read of this frame: key from ${diagnosis.direction || "unknown"}, ${diagnosis.hardness || "?"} light, ${diagnosis.colorTemp || "?"}, ${diagnosis.contrast || "?"} contrast. Problems: ${(diagnosis.problems || []).join("; ") || "none listed"}.`
    : "";
  const prompt = `You are an experienced gaffer planning natural-light work on location.
Right now the sun is ${sun.now.altitudeDeg} degrees above the horizon, coming from the ${sun.now.direction}, and the light is ${sun.now.quality}.
${read}
The director's brief for this frame: "${brief}".
${gearLine(gear, kit)}
Plan at most 3 practical moves within that gear that get THIS frame to THAT brief. Do not default to softening; serve the brief (a dramatic brief may mean shaping hard light, a dappled brief may mean placing broken shade).
Be CONCRETE like a real gaffer's notes: name the fixture and modifier, the stand (C-stand, combo), rig height in feet, tilt, and distance from subject; name diffusion by frame size and gel (4x4 216 full, 250 half, opal) and how many feet of it.
Reply with strict JSON, no markdown, exactly this shape:
{
  "approach": "one short sentence: the treatment you're going for",
  "fixes": ["at most 3 specific practical moves with rigging detail, in shooting order"],
  "gear": ["packing list, max 8 lines with quantities — fixtures + modifiers, stands, frames, fabric/diffusion with sizes and footage, sandbags; prefix RENT: for anything essential the crew lacks"],
  "overhead": {
    "sunDeg": 0-360,
    "subject": {"x": -1.0 to 1.0, "d": 0.0 to 1.0},
    "items": [{"kind": "light" | "silk" | "bounce" | "flag", "label": "short name", "x": -1.0 to 1.0, "d": 0.0 to 1.0, "heightFt": number}]
  },
  ${DIAGRAM_SPEC}
}
"overhead" is a TOP-DOWN set map seen from above, camera at the bottom: x is left(-1) to right(+1) of the camera axis, d is depth from camera (0) to far (1). "sunDeg" is where the sunlight COMES FROM: 0 = from behind camera, 90 = from camera right, 180 = from behind the subject (backlight), 270 = from camera left. One item per physical piece in the plan, max 5.`;

  const res = await ai.models.generateContent({
    model: VISION_MODEL,
    contents: [{
      role: "user",
      parts: [
        { inlineData: { mimeType: mime, data } },
        { text: prompt },
      ],
    }],
    config: { responseMimeType: "application/json" },
  });

  const text = res.text ?? res.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ?? "{}";
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

// ---------- Gemini call 2: relight to a brief (mirrors worker/index.js) ----------

// The relight prompt. Physics first (so the light lands where the rig says),
// then hard rules (so nothing in the frame is added, moved or reshaped).
// `guide` is the studio's live preview of this exact rig, used as a light map.
function relightPrompt(brief, diagnosis, gear, kit, hasGuide, correction) {
  const read = diagnosis && !diagnosis.error
    ? `A gaffer read the original as: key from ${diagnosis.direction || "unknown"}, ${diagnosis.hardness || "?"} light, ${diagnosis.colorTemp || "?"}, ${diagnosis.contrast || "?"} contrast.`
    : "";
  const wants = brief && brief !== "auto"
    ? `THE LIGHTING TO CREATE:\n${brief}`
    : `No brief was given: make the gaffer's call yourself, picking the single treatment that best fixes the light, believable for this location and time of day.`;
  return `Relight this exact photograph for a film crew. Output the SAME photograph, re-lit, as if the shot had been lit this way on the day. This is a LIGHTING change, not a colour grade or a filter.
${hasGuide ? "IMAGE 1 is the original frame. IMAGE 2 is a rough physics preview of the new lighting on this frame's depth. Use Image 2 ONLY as a map of where light lands, which side is brighter, how fast it falls off and where shadows sit. Never copy its blur, banding or colours; all detail and texture come from Image 1." : "The image is the original frame."}
${read}
${wants}

PHYSICS TO OBEY:
- Direction and elevation: every highlight, shadow and catchlight must agree with where each source sits.
- Inverse-square falloff: brightness drops with the square of distance, so surfaces near a source are brighter and the background darkens by the stated amount.
- Softness and wrap: a source that is large as seen from the subject gives soft, wrapping penumbras and broad dim speculars; a small one gives crisp shadow edges, small bright speculars and pinpoint catchlights.
- Colour temperature: each source tints what it lights by its Kelvin. Where sources mix, colour mixes across the surface.
- Fill and contrast: honour the stated key-to-fill ratio. Bounce opens shadows; absorbing bounce (negative fill) deepens them.
- Diffusion enlarges the apparent source and costs output.
- Exposure stays believable: no new clipping on skin.

ABSOLUTE RULES:
1. The output contains only what is already in the original photograph. Nothing new may appear, not even partly at an edge.
2. Do not add, remove, move, resize or reshape any object. Anything already visible in Image 1 stays exactly as it is: same position, size and shape. It may grow brighter or dimmer, nothing more.
3. Deeper shadows are a lighting change, never a new dark object in the frame.
4. Same framing, lens, perspective, people, faces, expressions, pose, wardrobe, props and background. Only the light changes.${correction ? `\n\nCORRECTION: ${correction}` : ""}`;
}

async function renderLook(data, mime, brief, diagnosis, gear, kit, guide, correction) {
  const parts = [{ inlineData: { mimeType: mime, data } }];
  if (guide) parts.push({ inlineData: { mimeType: guide.mime, data: guide.data } });
  parts.push({ text: relightPrompt(brief, diagnosis, gear, kit, Boolean(guide), correction) });
  const res = await ai.models.generateContent({
    model: IMAGE_MODEL,
    contents: [{ role: "user", parts }],
    config: { responseModalities: ["IMAGE", "TEXT"] },
  });
  const img = (res.candidates?.[0]?.content?.parts ?? []).find((p) => p.inlineData);
  return img ? { mimeType: img.inlineData.mimeType, data: img.inlineData.data } : null;
}

async function verifyRender(beforeData, beforeMime, afterData, afterMime) {
  const prompt = `IMAGE 1 is an original photo. IMAGE 2 is the same photo after a LIGHTING change. Ignore all differences in brightness, colour, contrast and shadows: those are intended.
Check only for these defects in IMAGE 2:
- addedGear: any lighting equipment, light stand, softbox, panel, umbrella, lantern, reflector, frame, silk, flag or fabric that is not in IMAGE 1, OR an existing lamp or fixture that changed shape, size or position.
- changedObjects: any person, face, pose, prop or background object that appeared, disappeared, moved or changed shape.
A change in brightness, colour, contrast, shadows, or facial shading is intended and is NOT changedObjects.
Reply with strict JSON only: {"addedGear": true|false, "changedObjects": true|false, "what": "a few words naming the defect, or empty"}`;
  const r = await ai.models.generateContent({
    model: VISION_MODEL,
    contents: [{ role: "user", parts: [
      { inlineData: { mimeType: beforeMime, data: beforeData } },
      { inlineData: { mimeType: afterMime, data: afterData } },
      { text: prompt },
    ] }],
    config: { responseMimeType: "application/json" },
  });
  const text = r.text ?? r.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ?? "{}";
  try { return JSON.parse(text); } catch { return null; }
}

async function renderChecked(data, mime, brief, diagnosis, gear, kit, guide) {
  const out = await renderLook(data, mime, brief, diagnosis, gear, kit, guide, "");
  if (!out) return { render: null, error: "The image model returned no picture. Try Make it real again." };
  const truthy = (v) => v === true || v === "true" || v === 1;
  const gearFlag = (v) => Boolean(v && truthy(v.addedGear));
  const sceneFlag = (v) => Boolean(v && truthy(v.changedObjects));
  const v1 = await verifyRender(data, mime, out.data, out.mimeType).catch(() => null);
  if (!gearFlag(v1) && !sceneFlag(v1)) return { render: out, retried: false };
  const correction = gearFlag(v1)
    ? `A previous attempt wrongly ${v1.what ? `showed "${v1.what}"` : "added something that was not in the original photograph"}. Remove every trace of it. The output may contain only what is already in Image 1.`
    : `A previous attempt changed the scene${v1.what ? ` ("${v1.what}")` : ""}. Keep every person and object exactly as in the original.`;
  const retry = await renderLook(data, mime, brief, diagnosis, gear, kit, guide, correction).catch(() => null);
  if (!retry) {
    if (gearFlag(v1)) return { render: null, retried: true, error: "The render added lighting equipment that was not in the original frame. Try Make it real again." };
    return { render: out, retried: true, warning: "This take may have changed the scene; check it before you keep it." };
  }
  const v2 = await verifyRender(data, mime, retry.data, retry.mimeType).catch(() => null);
  if (gearFlag(v2) || (gearFlag(v1) && !v2)) {
    return { render: null, retried: true, error: "The render still showed lighting equipment in the frame. Try Make it real again." };
  }
  return {
    render: retry,
    retried: true,
    warning: sceneFlag(v2) ? "This take may have changed the scene; check it before you keep it." : null,
  };
}

// Billing/quota failures come back as raw JSON walls; translate them into a
// sentence a beta tester can act on (or relay) instead.
function aiErr(e) {
  const s = String(e?.message || e);
  if (/API key not valid|API_KEY_INVALID|"code"\s*:\s*401/i.test(s)) {
    return "The Gemini API key on the server is wrong — re-save GEMINI_API_KEY (wrangler secret put GEMINI_API_KEY) with a clean copy of the key.";
  }
  if (/"code"\s*:\s*402|prepayment|credits are depleted|RESOURCE_EXHAUSTED|exceeded your current quota/i.test(s)) {
    return "The AI budget is empty — Scrim's Gemini credits need topping up (ai.studio → billing). Sun timing and the live tools still work.";
  }
  return s;
}

// accept either a data URL or raw base64
function parseImage(image) {  let mime = "image/jpeg";
  let data = image;
  const m = /^data:(.+?);base64,(.*)$/s.exec(image);
  if (m) { mime = m[1]; data = m[2]; }
  return { mime, data };
}

// ---------- endpoints ----------

// The read: sun + diagnosis + diagram. Cheap vision call, no image generation.
app.post("/analyze", requireCode, async (req, res) => {
  try {
    const { image, latitude, longitude, timestamp, cloudCover } = req.body || {};
    if (!image || latitude == null || longitude == null) {
      return res.status(400).json({ error: "Need image (base64), latitude, longitude." });
    }
    const { mime, data } = parseImage(image);
    const sun = sunReport(Number(latitude), Number(longitude), timestamp);
    const diagnosis = await diagnose(data, mime, sun, Number(cloudCover)).catch((e) => ({ error: aiErr(e) }));
    logEvent("analyze", diagnosis?.error ? "error" : "ok", whoami(req));
    res.json({ sun, diagnosis });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "analyze failed", detail: aiErr(err) });
  }
});

// ---------- Gemini call: ask the gaffer (chat) ----------

app.post("/chat", requireCode, async (req, res) => {
  try {
    const { messages, image, sun: sunNow, diagnosis, kit, rig } = req.body || {};
    if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: "Need messages." });
    const ctx = [];
    if (sunNow) ctx.push(`Right now the sun is ${sunNow.altitudeDeg} degrees up, from the ${sunNow.direction}; the light is ${sunNow.quality}.`);
    if (diagnosis && !diagnosis.error) ctx.push(`Your latest read of the attached frame: ${diagnosis.hardness || "?"} light from ${diagnosis.direction || "?"}, ${diagnosis.colorTemp || "?"}, ${diagnosis.contrast || "?"} contrast. Problems: ${(diagnosis.problems || []).join("; ") || "none"}.`);
    if (typeof rig === "string" && rig.trim()) ctx.push(`The user's current Relight Studio setup (the virtual rig they're building): ${rig.slice(0, 1200)}. When they ask about "this setup" or how to improve the lighting, they mean this rig — give concrete adjustments to it.`);
    if (Array.isArray(kit) && kit.length) ctx.push(`The crew's kit: ${kit.slice(0, 40).join("; ")}. Prefer answers that use this gear.`);
    const system = `You are Scrim's gaffer: a veteran natural-light gaffer answering questions on location, by chat, on a phone.
${ctx.join("\n")}
Answer in plain, practical on-set language. Be specific (gear sizes, angles, times), stay on lighting/photography/filmmaking, and keep answers to a few short sentences unless asked to go deep. If a question needs the frame and none is attached, say so.
Formatting: this renders in a phone chat. Use short paragraphs, "-" bullets for lists, **bold** for gear names, and nothing else — no tables, no code blocks, and NEVER ASCII-art diagrams or maps. If asked for a setup map, describe positions in words and mention that the Camera tab's plan draws an overhead map.`;

    const history = messages.slice(-12).map((m, i, arr) => ({
      role: m.role === "user" ? "user" : "model",
      parts: [
        ...(image && i === arr.length - 1 && m.role === "user"
          ? [{ inlineData: { mimeType: parseImage(image).mime, data: parseImage(image).data } }]
          : []),
        { text: String(m.text || "").slice(0, 2000) },
      ],
    }));

    const r = await ai.models.generateContent({
      model: VISION_MODEL,
      config: { systemInstruction: system },
      contents: history,
    });
    const text = r.text ?? r.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ?? "";
    logEvent("chat", "ok", whoami(req));
    res.json({ reply: text || "(no answer came back)" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "chat failed", detail: aiErr(err) });
  }
});

// The plan: cheap vision call that redraws fixes + diagram for the director's brief.
app.post("/plan", requireCode, async (req, res) => {
  try {
    const { image, brief, diagnosis, latitude, longitude, timestamp, gear, kit } = req.body || {};
    if (!image || !brief || latitude == null || longitude == null) {
      return res.status(400).json({ error: "Need image (base64), brief, latitude, longitude." });
    }
    const { mime, data } = parseImage(image);
    const sun = sunReport(Number(latitude), Number(longitude), timestamp);
    const p = await plan(data, mime, sun, String(brief).slice(0, 500), diagnosis, gear, kit)
      .catch((e) => ({ error: aiErr(e) }));
    logEvent("plan", p?.error ? "error" : "ok", whoami(req));
    res.json({ plan: p });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "plan failed", detail: aiErr(err) });
  }
});

// The rig: the gaffer designs a Relight Studio setup for this frame — JSON
// the studio loads straight into its pucks. Mirrors worker/index.js.
app.post("/rig", requireCode, async (req, res) => {
  try {
    const { image, diagnosis, sun: sunNow, brief } = req.body || {};
    if (!image) return res.status(400).json({ error: "Need image (base64)." });
    const { mime, data } = parseImage(image);
    const read = diagnosis && !diagnosis.error
      ? `Your earlier read of this frame: key from ${diagnosis.direction || "unknown"}, ${diagnosis.hardness || "?"} light, ${diagnosis.colorTemp || "?"}, ${diagnosis.contrast || "?"} contrast. Problems: ${(diagnosis.problems || []).join("; ") || "none listed"}.`
      : "";
    const sunLine = sunNow
      ? `Right now the sun is ${sunNow.altitudeDeg} degrees up, from the ${sunNow.direction}; the light is ${sunNow.quality}.`
      : "";
    const wants = brief ? `The director's brief: "${String(brief).slice(0, 500)}".` : "No brief — make the gaffer's call for this frame.";
    const prompt = `You are an experienced gaffer designing a movie-light setup for this exact frame.
${sunLine}
${read}
${wants}
Place up to 3 fixtures AS SEEN IN THE FRAME: x/y are where the light source sits relative to the picture (x 0 = frame left, 1 = frame right; y 0 = top, 1 = bottom; a light can sit near an edge). z is how far toward the camera it stands (0.15 = deep in the scene behind the subject, 0.75 = beside camera, 1.4 = right at camera). Think like a real gaffer: a motivated key, fill only if the shadows need opening, a rim only if separation needs it. Fewer, better lights.
Reply with strict JSON, no markdown, exactly this shape:
{
  "approach": "one short sentence: the treatment",
  "note": "one short sentence of direction, as said to the operator",
  "ambient": 0.0-1.2,
  "shadows": 0.0-1.0,
  "lights": [
    {"role": "key" | "fill" | "rim",
     "x": 0.0-1.0, "y": 0.0-1.0, "z": 0.15-1.4,
     "intensity": 0.0-2.0, "warmth": 0.0-1.0, "size": 0.0-1.0,
     "fixture": "a300x" | "a600d" | "sky60" | "m18" | "tube" | "prac"}
  ]
}
"ambient" is how much existing light to keep (0.55 typical). "warmth": 0 = cool skylight, 0.5 = neutral, 1 = warm tungsten. "size": 0 = hard point source, 1 = huge soft source. Fixtures: a300x = Aputure 300X (bi-color, versatile), a600d = Aputure 600d (daylight punch), sky60 = SkyPanel S60 (soft panel), m18 = HMI M18 (hard daylight), tube = Astera tube (soft sliver), prac = practical bulb (in-frame lamp).`;
    const r = await ai.models.generateContent({
      model: VISION_MODEL,
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: mime, data } }, { text: prompt }] }],
      config: { responseMimeType: "application/json" },
    });
    const text = r.text ?? r.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ?? "{}";
    let rig;
    try { rig = JSON.parse(text); } catch { rig = { raw: text }; }
    logEvent("rig", rig?.error ? "error" : "ok", whoami(req));
    res.json({ rig });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "rig failed", detail: aiErr(err) });
  }
});

// The re-check: BEFORE and AFTER frames, did the moves work?
async function recheckRead(beforeData, beforeMime, afterData, afterMime, diagnosis) {
  const earlier = diagnosis && !diagnosis.error
    ? `The BEFORE frame was read as: ${diagnosis.hardness || "?"} light from ${diagnosis.direction || "?"}, ${diagnosis.contrast || "?"} contrast. Problems: ${(diagnosis.problems || []).join("; ") || "none listed"}.`
    : "";
  const prompt = `You are the same gaffer checking your own work. The first image is BEFORE, the second is AFTER the crew applied the plan.
${earlier}
Compare ONLY the lighting on the subject and scene. Reply with strict JSON, no markdown, exactly this shape:
{
  "verdict": "better" | "same" | "worse",
  "cleared": ["problems from before that are now fixed"],
  "remaining": ["problems still present"],
  "new": ["any new lighting problems the fix introduced"],
  "note": "one sentence of direction for the next tweak, or praise if it's right"
}`;
  const res = await ai.models.generateContent({
    model: VISION_MODEL,
    contents: [{
      role: "user",
      parts: [
        { inlineData: { mimeType: beforeMime, data: beforeData } },
        { text: "BEFORE" },
        { inlineData: { mimeType: afterMime, data: afterData } },
        { text: "AFTER" },
        { text: prompt },
      ],
    }],
    config: { responseMimeType: "application/json" },
  });
  const text = res.text ?? res.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ?? "{}";
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

app.post("/recheck", requireCode, async (req, res) => {
  try {
    const { before, after, diagnosis } = req.body || {};
    if (!before || !after) return res.status(400).json({ error: "Need before and after images (base64)." });
    const b = parseImage(before), a = parseImage(after);
    const check = await recheckRead(b.data, b.mime, a.data, a.mime, diagnosis)
      .catch((e) => ({ error: aiErr(e) }));
    logEvent("recheck", check?.error ? "error" : "ok", whoami(req));
    res.json({ check });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "recheck failed", detail: aiErr(err) });
  }
});

// Depth map for the Relight Studio: one image-model call per frame, cached client-side.
// The WebGL relight preview then runs live on-device at zero per-move cost.
app.post("/depth", requireCode, async (req, res) => {
  try {
    const { image } = req.body || {};
    if (!image) return res.status(400).json({ error: "Need image (base64)." });
    const { mime, data } = parseImage(image);
    const prompt = `Generate the DEPTH MAP of this exact photograph. Output an image with identical framing where each pixel's brightness encodes distance from the camera: pure white = nearest to camera, pure black = farthest, smooth grayscale in between. Preserve the exact geometry and silhouettes. No colors, no outlines, no text, no stylization — only the grayscale depth map.`;
    const r = await ai.models.generateContent({
      model: IMAGE_MODEL,
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: mime, data } }, { text: prompt }] }],
    });
    const parts = r.candidates?.[0]?.content?.parts ?? [];
    const img = parts.find((p) => p.inlineData);
    logEvent("depth", img ? "ok" : "error", whoami(req));
    if (!img) return res.json({ depth: null, error: "model returned no depth image" });
    res.json({ depth: `data:${img.inlineData.mimeType};base64,${img.inlineData.data}`, error: null });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "depth failed", detail: aiErr(err) });
  }
});

// The relight: only called when the user asks, so no renders are wasted.
// brief is free text, or "auto" for the gaffer's call. diagnosis (from /analyze) grounds the render.
app.post("/render", requireCode, async (req, res) => {
  try {
    const { image, brief, diagnosis, gear, kit, guide } = req.body || {};
    if (!image) return res.status(400).json({ error: "Need image (base64)." });
    const { mime, data } = parseImage(image);
    const guideImg = typeof guide === "string" && guide.startsWith("data:") ? parseImage(guide) : null;
    // 4000 chars: the studio's physics brief is long and precise
    const result = await renderChecked(data, mime, typeof brief === "string" ? brief.slice(0, 4000) : "auto", diagnosis, gear, kit, guideImg)
      .catch((e) => ({ error: aiErr(e) }));
    const r = result?.render;
    logEvent("render", result?.error || !r ? "error" : result.retried ? "retried" : "ok", whoami(req));
    res.json({
      render: r ? `data:${r.mimeType};base64,${r.data}` : null,
      retried: Boolean(result?.retried),
      warning: result?.warning || null,
      error: result?.error || (r ? null : "model returned no image"),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "render failed", detail: aiErr(err) });
  }
});

// Client-side UI events: fire-and-forget beacons (tab views, exports, studio opens).
app.post("/track", (req, res) => {
  const { e, m, u } = req.body || {};
  if (typeof e !== "string" || !e || e.length > 40) return res.status(400).json({ error: "bad event" });
  // sendBeacon can't set headers, so the anonymous device id rides in the body.
  const who = whoami(req) || (typeof u === "string" && /^[a-z0-9-]{4,32}$/i.test(u) ? "dev:" + u : undefined);
  logEvent(e, typeof m === "string" ? m.slice(0, 120) : undefined, who);
  res.json({ ok: true });
});

// In-app beta feedback: kept in memory AND printed whole to the log stream.
app.post("/feedback", (req, res) => {
  const { text, name } = req.body || {};
  if (!text || typeof text !== "string" || !text.trim()) return res.status(400).json({ error: "Say something first." });
  const who = whoami(req);
  const fb = { t: new Date().toISOString(), name: String(name || "").slice(0, 60), text: String(text).slice(0, 2000), ...(who ? { u: who } : {}) };
  FEEDBACK.push(fb);
  if (FEEDBACK.length > 500) FEEDBACK.shift();
  console.log("[scrim-feedback]", JSON.stringify(fb));
  logEvent("feedback", undefined, who);
  res.json({ ok: true });
});

// The owner's dashboard. Two doors: sign in with an ADMIN_EMAILS account
// (same browser as the app, Clerk's session cookie carries over), or the old
// /admin?code=YOUR_ACCESS_CODE. Everyone else gets a plain 401.
app.get("/stats", (req, res) => res.redirect("/admin" + (req.query.code ? "?code=" + encodeURIComponent(req.query.code) : "")));
app.get("/admin", async (req, res) => {
  if (!(await isAdmin(req))) {
    return res.status(401).send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Scrim admin</title>
<style>body{font-family:ui-monospace,Menlo,monospace;background:#F3F1E8;color:#191913;padding:40px 24px;max-width:520px;margin:auto}a{color:#A6452D}</style>
<h1>Admins only.</h1><p>Sign in to the app in this browser with an admin account, then come back — or open /admin?code=YOUR_ACCESS_CODE.</p><p><a href="/">← back to Scrim</a></p>`);
  }

  const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const now = Date.now();

  // Roll-ups over the in-memory ring.
  const counts = {};
  const devices = new Map(); // who -> { n, last, top: {event: n} }
  let errors = 0;
  EVENTS.forEach((ev) => {
    counts[ev.e] = (counts[ev.e] || 0) + 1;
    if (ev.m === "error") errors++;
    if (ev.u) {
      const d = devices.get(ev.u) || { n: 0, last: ev.t, top: {} };
      d.n++; d.last = ev.t; d.top[ev.e] = (d.top[ev.e] || 0) + 1;
      devices.set(ev.u, d);
    }
  });
  const AI_EVENTS = ["analyze", "plan", "render", "recheck", "depth", "chat"];
  const aiCalls = AI_EVENTS.reduce((s, k) => s + (counts[k] || 0), 0);
  const activeHour = new Set(EVENTS.filter((ev) => now - Date.parse(ev.t) < 3600000 && ev.u).map((ev) => ev.u)).size;

  // Activity by hour, last 24h, as inline SVG bars.
  const hours = new Array(24).fill(0);
  EVENTS.forEach((ev) => {
    const age = now - Date.parse(ev.t);
    if (age >= 0 && age < 86400000) hours[23 - Math.floor(age / 3600000)]++;
  });
  const hmax = Math.max(1, ...hours);
  const bars = hours.map((n, i) => {
    const h = Math.round((n / hmax) * 56);
    return `<rect x="${i * 22 + 2}" y="${60 - h}" width="18" height="${Math.max(h, 1)}" fill="${n ? "#A6452D" : "#DAD7C8"}"/><text x="${i * 22 + 11}" y="72" text-anchor="middle" font-size="8" fill="#5C5B50">${n || ""}</text>`;
  }).join("");
  const hourLabels = [0, 6, 12, 18, 23].map((i) => {
    const d = new Date(now - (23 - i) * 3600000);
    return `<text x="${i * 22 + 11}" y="82" text-anchor="middle" font-size="8" fill="#5C5B50">${String(d.getUTCHours()).padStart(2, "0")}h</text>`;
  }).join("");

  const card = (label, value, sub) => `<div class="card"><div class="v">${value}</div><div class="l">${label}</div>${sub ? `<div class="s">${sub}</div>` : ""}</div>`;
  const rows = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${v}</td></tr>`).join("");
  const devRows = [...devices.entries()].sort((a, b) => Date.parse(b[1].last) - Date.parse(a[1].last)).slice(0, 40).map(([who, d]) => {
    const top = Object.entries(d.top).sort((a, b) => b[1] - a[1])[0];
    const cls = who.startsWith("user:") ? "acct" : "";
    return `<tr><td class="${cls}">${esc(who)}</td><td class="num">${d.n}</td><td>${esc(top ? top[0] : "")}</td><td>${d.last.slice(5, 16).replace("T", " ")}</td></tr>`;
  }).join("");
  const recent = EVENTS.slice(-100).reverse().map((ev) => `<tr><td>${ev.t.slice(5, 19).replace("T", " ")}</td><td>${esc(ev.e)}</td><td>${esc(ev.m || "")}</td><td class="${(ev.u || "").startsWith("user:") ? "acct" : ""}">${esc(ev.u || "")}</td></tr>`).join("");
  const fb = FEEDBACK.slice().reverse().map((f) => `<div class="fb"><b>${esc(f.name || "anonymous")}</b> <span>${f.t.slice(0, 16).replace("T", " ")}${f.u ? " · " + esc(f.u) : ""}</span><p>${esc(f.text)}</p></div>`).join("") || "<p class=\"note\">No feedback yet.</p>";
  const upMin = Math.round((now - BOOTED.getTime()) / 60000);
  const uptime = upMin < 120 ? upMin + " min" : (upMin / 60).toFixed(1) + " h";

  res.send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="60"><title>Scrim admin</title>
<style>
body{font-family:ui-monospace,Menlo,monospace;background:#F3F1E8;color:#191913;padding:24px 20px 60px;max-width:760px;margin:auto}
h1{font-size:20px;font-family:Georgia,serif;font-weight:600}
h2{font-size:12px;letter-spacing:.16em;color:#A6452D;margin:32px 0 8px;border-bottom:1px solid #191913;padding-bottom:6px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:1px;background:#DAD7C8;border:1px solid #DAD7C8}
.card{background:#F3F1E8;padding:12px 10px}
.card .v{font-size:26px;font-family:Georgia,serif}.card .l{font-size:10px;letter-spacing:.14em;color:#5C5B50;text-transform:uppercase;margin-top:2px}.card .s{font-size:10px;color:#5C5B50;margin-top:2px}
table{border-collapse:collapse;width:100%;font-size:12px}
td{border-bottom:1px solid #DAD7C8;padding:5px 8px 5px 0;vertical-align:top}
td.num{text-align:right;font-weight:600}
td.acct{color:#A6452D;font-weight:600}
.fb{border-bottom:1px solid #DAD7C8;padding:10px 0;font-size:14px}
.fb span{color:#5C5B50;font-size:11px}.fb p{margin:6px 0 0;font-family:Georgia,serif}
.note{color:#5C5B50;font-size:12px}
svg{width:100%;max-width:540px;height:auto;display:block}
</style>
<h1>Scrim — admin</h1>
<p class="note">In-memory since boot (${BOOTED.toISOString().slice(0, 16).replace("T", " ")} UTC, up ${uptime}) · resets on deploy/idle · auto-refreshes every 60 s · full history: Render Logs, search [scrim-analytics] / [scrim-feedback] · gemini ${process.env.GEMINI_API_KEY ? "on" : "OFF"} · clerk ${CLERK_ON ? "on" : "off"} · times UTC</p>
<div class="grid">
${card("devices seen", devices.size, activeHour + " active last hour")}
${card("events", EVENTS.length, "")}
${card("AI calls", aiCalls, (counts.render || 0) + " renders")}
${card("errors", errors, "")}
${card("feedback", FEEDBACK.length, "")}
</div>
<h2>ACTIVITY — LAST 24 H (events/hour)</h2>
<svg viewBox="0 0 530 86">${bars}${hourLabels}</svg>
<h2>TOTALS SINCE BOOT</h2><table>${rows(counts) || "<tr><td>nothing yet</td></tr>"}</table>
<h2>WHO'S USING IT (last 40 devices — <span class="acct" style="border:0">red</span> = signed-in account)</h2>
<table><tr><td class="note">who</td><td class="note num">events</td><td class="note">top action</td><td class="note">last seen</td></tr>${devRows || "<tr><td>no identified devices yet</td></tr>"}</table>
<h2>FEEDBACK (${FEEDBACK.length})</h2>${fb}
<h2>LAST 100 EVENTS</h2><table>${recent || "<tr><td>none</td></tr>"}</table>`);
});

// Sun-only report: no image, no AI, no key needed. Cheap enough to poll.
app.get("/scan", (_req, res) => res.sendFile("scan.html", { root: "public" }));
app.get("/meter", (_req, res) => res.sendFile("meter.html", { root: "public" }));
app.get("/room", (_req, res) => res.sendFile("room.html", { root: "public" }));
app.get("/diag", (_req, res) => res.sendFile("diag.html", { root: "public" }));

app.get("/sun", (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return res.status(400).json({ error: "Need lat and lng query params." });
  }
  res.json(sunReport(lat, lng, req.query.t));
});

// gemini:false tells the test page to explain itself instead of failing silently.
app.get("/health", (_req, res) => res.json({
  ok: true,
  gemini: Boolean(process.env.GEMINI_API_KEY),
  locked: Boolean(ACCESS_CODE) || CLERK_ON,
  clerk: CLERK_ON ? CLERK_PK : null,
}));

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log("scrim backend listening on :" + port);
  if (!process.env.GEMINI_API_KEY) {
    console.warn("GEMINI_API_KEY is not set: sun timing works, diagnosis and render will fail.");
  }
});
