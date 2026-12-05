// =====================================================================
//  SafaiSetu server  (simple version)
//  Start it with:  npm start     then open  http://localhost:3000
//
//  What this file does:
//   1. Sign up and login
//   2. Takes complaints (photo + location), checks the photo with AI
//   3. Merges duplicate complaints
//   4. Lets the admin upload a cleanup photo, AI checks it and closes the case
//   5. Pickup requests
// =====================================================================

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// ---------- 1. SETTINGS (change these if you want) ----------
const PORT = process.env.PORT || 3000;
const GEMINI_MODEL = "gemini-3.8-flash";
const STRICT = true;           // true  = if AI cannot check the photo, reject the complaint
                               // false = accept it, but send it for manual review
const DUPLICATE_METRES = 50;   // same issue within this distance = duplicate
const DUPLICATE_DAYS = 7;      // ...and reported within this many days
const MIN_AI_CONFIDENCE = 0.5; // below this, a person must review the complaint

// Photo check settings
const MAYBE_ACTION = "review"; // AI says "maybe garbage" (dark / blurry / far away):
                               //   "review" = accept, but a person checks it    "reject" = refuse the photo
const FAKE_REJECT = 0.8;       // AI is at least this sure it is AI-made / screenshot / downloaded -> reject
const FAKE_FLAG = 0.5;         // ...at least this sure -> accept but a person reviews it

// ---------- 2. READ THE .env FILE (it holds GEMINI_API_KEY) ----------
try {
  const lines = fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
} catch {
  // no .env file, that is fine
}

// ---------- 3. DATABASE (just one file: data.json) ----------
const DB_FILE = path.join(__dirname, "data.json");
function loadDb() {
  let data = {};
  try {
    if (fs.existsSync(DB_FILE)) data = JSON.parse(fs.readFileSync(DB_FILE, "utf8") || "{}");
  } catch {
    console.log("data.json is broken (not valid JSON). Fix it or delete it, then run npm start again.");
    process.exit(1);
  }
  // make sure every list exists, even if data.json was edited by hand
  data.users ||= [];
  data.sessions ||= {};
  data.complaints ||= [];
  data.pickups ||= [];
  return data;
}
const db = loadDb();

function saveDb() {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

fs.mkdirSync(path.join(__dirname, "uploads"), { recursive: true });

// ---------- 4. SERVER SETUP ----------
const app = express();
app.use(express.json({ limit: "15mb" }));                                  // read JSON from the browser
app.use("/uploads", express.static(path.join(__dirname, "uploads")));      // serve photos
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html"))); // the website

const fail = (res, message, code = 400) => res.status(code).json({ error: message });

// ---------- 5. LOGIN HELPERS ----------
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString("hex"); // never store the real password
}

function publicUser(u) {
  return { id: u.id, name: u.name, email: u.email, role: u.role }; // no password in the reply
}

function startSession(user) {
  const token = crypto.randomBytes(24).toString("hex");
  db.sessions[token] = user.id;
  saveDb();
  return { token, user: publicUser(user) };
}

// Middleware: only logged-in users can pass
function requireLogin(req, res, next) {
  const userId = db.sessions[req.headers.authorization];
  const user = db.users.find((u) => u.id === userId);
  if (!user) return fail(res, "Please log in", 401);
  req.user = user;
  next();
}

// Middleware: only the admin can pass
function requireAdmin(req, res, next) {
  requireLogin(req, res, () => {
    if (req.user.role !== "admin") return fail(res, "Admin only", 403);
    next();
  });
}

// ---------- 6. SIGN UP / LOGIN ----------
app.post("/api/register", (req, res) => {
  const { name = "", email = "", password = "" } = req.body;
  if (!email || password.length < 6) return fail(res, "Enter an email and a password of 6+ characters");
  if (db.users.some((u) => u.email === email.toLowerCase())) return fail(res, "This email is already registered");

  const salt = crypto.randomBytes(8).toString("hex");
  const user = {
    id: crypto.randomUUID(),
    name,
    email: email.toLowerCase(),
    salt,
    pass: hashPassword(password, salt),
    role: db.users.length === 0 ? "admin" : "citizen", // the very first user becomes admin
  };
  db.users.push(user);
  res.json(startSession(user));
});

app.post("/api/login", (req, res) => {
  const user = db.users.find((u) => u.email === (req.body.email || "").toLowerCase());
  if (!user || user.pass !== hashPassword(req.body.password || "", user.salt)) {
    return fail(res, "Wrong email or password");
  }
  res.json(startSession(user));
});

app.get("/api/me", requireLogin, (req, res) => res.json(publicUser(req.user)));

// ---------- 7. GEMINI AI ----------
// Sends a text prompt + photos to Gemini and returns its JSON answer.
async function askGemini(prompt, photoPaths) {
  const key = process.env.GEMINI_API_KEY;
  if (!key || key.startsWith("PASTE")) throw new Error("GEMINI_API_KEY is not set in .env");

  const photoParts = photoPaths.map((p) => ({
    inline_data: {
      mime_type: "image/" + path.extname(p).slice(1),
      data: fs.readFileSync(path.join(__dirname, p)).toString("base64"),
    },
  }));

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key }, // key goes in a header, not in the web address
    body: JSON.stringify({
      // photos first, then the question: Gemini reads photo questions best in this order
      contents: [{ parts: [...photoParts, { text: prompt }] }],
      generationConfig: { responseMimeType: "application/json" },
    }),
  });
  const data = await response.json();

  // join the answer text (ignore "thinking" parts)
  const parts = data.candidates?.[0]?.content?.parts || [];
  const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("");
  if (!text) {
    const why = data.error?.message || data.promptFeedback?.blockReason || data.candidates?.[0]?.finishReason || "no answer";
    throw new Error("Gemini returned nothing (" + why + ")");
  }
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

// Prompt 1: is there really garbage in the photo? (looks at the photo only, not at what the user wrote)
const WASTE_PROMPT = `This photo was uploaded to a city waste-complaint app. Look at it carefully.
Return ONLY JSON, with the keys in this exact order:
{"what_i_see":"one short sentence about the main subject of the photo",
"waste_items":["every piece of garbage you can actually see, for example plastic bags, food waste, bottles, wrappers, a rubbish heap, an overflowing bin, dumped debris, burnt waste, rubbish in a drain. Use an empty list if you see none"],
"waste_types":[{"type":"one of plastic, paper_cardboard, glass, metal, organic_food, e_waste, hazardous, textile, construction_debris, sanitary_medical, other","items":"short list of what you see of this type"}],
"waste_visible":"yes or maybe or no",
"photo_kind":"real_photo or ai_generated or screenshot or stock_or_downloaded or drawing_or_cartoon or unclear",
"photo_confidence":0-1}
waste_types: group the waste you can see by type. One entry per type, only types that are really visible in the photo. Use an empty list if there is none.
Rules for waste_visible:
- "yes" = you listed at least one real waste item in waste_items.
- "maybe" = there might be waste, but the photo is too dark, blurry, far away or hidden to be sure.
- "no" = no waste is visible. Selfies, people, pets, food, rooms, vehicles, buildings, clean roads, sky, plants, memes, documents and screens are always "no".
Real garbage photos are often dark, blurry or messy. Judge by what is visible, not by photo quality.
photo_kind: judge from visual cues such as unnatural textures, impossible geometry, watermarks, app or browser UI, borders, or a too-perfect studio look. Use "real_photo" for an ordinary camera photo taken on the spot.
photo_confidence = how sure you are about photo_kind.`;

// Prompt 2: sort the complaint (only used after the photo passed the check)
const classifyPrompt = (description) => `You triage civic waste complaints from a photo and text.
Citizen description: "${description || "none"}"
Return ONLY JSON: {"category":"overflowing_bin|roadside_garbage|missed_collection|illegal_dumping|other","severity":"low|medium|high|critical","confidence":0-1,"auto_response":"1-2 friendly sentences telling the citizen what happens next"}
Severity: critical = hazardous or blocking road; high = large overflow or dumping; medium = ordinary overflow; low = minor litter.`;

// Prompt 2: compare the before and after photos
const VERIFY_PROMPT = `Image 1 is the ORIGINAL complaint photo. Image 2 is the PROOF photo after cleanup.
Is the waste issue from image 1 resolved in image 2 (same place, waste gone)?
Return ONLY JSON: {"verdict":"resolved|not_resolved|uncertain","confidence":0-1,"reason":"short"}`;

// ---------- 8. PHOTO HELPERS ----------
// Saves a photo sent by the browser into the uploads folder, returns its web path.
function savePhoto(dataUrl) {
  const match = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(dataUrl || "");
  if (!match) throw new Error("Invalid photo");
  const webPath = `/uploads/${crypto.randomBytes(8).toString("hex")}.${match[1]}`;
  fs.writeFileSync(path.join(__dirname, webPath), Buffer.from(match[2], "base64"));
  return webPath;
}

function deletePhoto(webPath) {
  try { fs.unlinkSync(path.join(__dirname, webPath)); } catch { /* already gone */ }
}

const FAKE_KINDS = ["ai_generated", "screenshot", "stock_or_downloaded", "drawing_or_cartoon"];

// Keeps only valid waste types from the AI answer, e.g. [{ type: "plastic", items: "bags, bottles" }]
const WASTE_TYPES = ["plastic", "paper_cardboard", "glass", "metal", "organic_food", "e_waste", "hazardous", "textile", "construction_debris", "sanitary_medical", "other"];
function cleanWasteTypes(seen) {
  const list = Array.isArray(seen && seen.waste_types) ? seen.waste_types : [];
  return list
    .filter((w) => w && WASTE_TYPES.includes(w.type))
    .map((w) => ({ type: w.type, items: String(w.items || "").slice(0, 80) }));
}

// Looks at what the AI saw and decides: reject the photo, or accept it (maybe with a warning flag).
function checkPhoto(seen) {
  if (!seen) {
    if (STRICT) return { reject: "We could not check your photo right now. Please try again in a minute." };
    return { flag: "Photo could not be verified by AI" };
  }

  const what = seen.what_i_see ? ` (AI saw: ${seen.what_i_see})` : "";
  const items = Array.isArray(seen.waste_items) ? seen.waste_items.filter(Boolean) : [];
  let verdict = String(seen.waste_visible || "").toLowerCase();
  if (verdict !== "yes" && verdict !== "no") verdict = "maybe";
  if (verdict === "yes" && items.length === 0) verdict = "maybe"; // said yes but could not name any waste

  // 1. Is there waste in the photo?
  if (verdict === "no") {
    return { reject: `Please confirm your photo. We could not see any waste in it${what}. Only photos of garbage or waste are accepted, so this one was not taken.` };
  }
  if (verdict === "maybe" && MAYBE_ACTION === "reject") {
    return { reject: `Please confirm your photo. We could not clearly see garbage in it${what}. Take a closer, clearer photo of the waste and try again.` };
  }

  // 2. Is it clearly AI-made, a screenshot or a downloaded picture?
  const sure = seen.photo_confidence ?? 0;
  const looksFake = FAKE_KINDS.includes(seen.photo_kind);
  if (looksFake && sure >= FAKE_REJECT) {
    return { reject: "Please confirm your photo. It looks like an AI-generated, edited or downloaded image. Upload a real photo taken at the spot." };
  }

  // 3. Doubtful? Accept it, but a person will review it.
  if (verdict === "maybe") return { flag: `Garbage not clearly visible${what}` };
  if (looksFake && sure >= FAKE_FLAG) {
    return { flag: "Photo may not be a real photograph (" + String(seen.photo_kind).replaceAll("_", " ") + ")" };
  }
  return { flag: null }; // real waste photo, all good
}

// ---------- 9. DUPLICATE DETECTION ----------
// Distance between two lat/lng points in metres.
function distanceInMetres(a, b) {
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLng = (b.lng - a.lng) * toRad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(x));
}

// Finds an older open complaint of the same type, close by, from the last few days.
function findDuplicate(newComplaint) {
  const maxAge = DUPLICATE_DAYS * 24 * 60 * 60 * 1000;
  return db.complaints.find(
    (old) =>
      old.category === newComplaint.category &&
      !old.duplicateOf &&
      old.status !== "resolved" &&
      Date.now() - new Date(old.createdAt) < maxAge &&
      distanceInMetres(old, newComplaint) <= DUPLICATE_METRES
  );
}

// ---------- 10. COMPLAINTS ----------
app.post("/api/complaints", requireLogin, async (req, res) => {
  try {
    const { description = "", lat, lng, photo } = req.body;
    if (!photo || lat == null || lng == null) return fail(res, "Photo and location are required");

    // Step 1: save the photo and make sure the same photo was not used before
    const photoPath = savePhoto(photo);
    const photoHash = crypto.createHash("sha256").update(fs.readFileSync(path.join(__dirname, photoPath))).digest("hex");
    if (db.complaints.some((c) => c.photoHash === photoHash)) {
      deletePhoto(photoPath);
      return fail(res, "This exact photo was already submitted. Please upload a new photo taken at the spot.");
    }

    // Step 2: is there really waste in the photo? (the AI looks at the photo only)
    let seen = null;
    try {
      seen = await askGemini(WASTE_PROMPT, [photoPath]);
      console.log("Photo check:", seen);
    } catch (err) {
      console.log("Gemini failed (photo check):", err.message);
    }

    // Step 3: is the photo acceptable?
    const check = checkPhoto(seen);
    if (check.reject) {
      deletePhoto(photoPath);
      return fail(res, check.reject);
    }

    // Step 4: ask the AI to sort the complaint (category, severity, reply for the citizen)
    let info = null;
    try {
      info = await askGemini(classifyPrompt(description), [photoPath]);
    } catch (err) {
      console.log("Gemini failed (sorting):", err.message);
    }
    if (!info) {
      info = {
        category: "other", severity: "medium", confidence: 0,
        auto_response: "Thanks! Your report was received and our team will review it shortly.",
      };
    }

    // Step 5: build the complaint
    const complaint = {
      id: crypto.randomUUID(),
      userId: req.user.id,
      description,
      lat: +lat,
      lng: +lng,
      photo: photoPath,
      photoHash,
      upvotes: 0,
      createdAt: new Date().toISOString(),
      category: info.category,
      severity: info.severity,
      autoResponse: info.auto_response,
      zone: `Z${(+lat).toFixed(2)}_${(+lng).toFixed(2)}`,
      wasteTypes: cleanWasteTypes(seen), // which kinds of waste are in the photo
    };
    if (check.flag) complaint.photoFlag = check.flag;

    // low AI confidence or a doubtful photo -> a person must look at it
    const needsPerson = (info.confidence ?? 1) < MIN_AI_CONFIDENCE || check.flag;
    complaint.status = needsPerson ? "needs_review" : "routed";

    // Step 6: merge with an older identical complaint if there is one
    const original = findDuplicate(complaint);
    if (original) {
      complaint.duplicateOf = original.id;
      original.upvotes++;
      complaint.autoResponse = "This issue was already reported nearby. We merged your report so the team acts on it faster.";
    }

    db.complaints.push(complaint);
    saveDb();
    res.json(complaint);
  } catch (err) {
    fail(res, err.message);
  }
});

app.get("/api/complaints/mine", requireLogin, (req, res) => {
  res.json(db.complaints.filter((c) => c.userId === req.user.id).reverse());
});

app.get("/api/complaints", requireAdmin, (req, res) => res.json([...db.complaints].reverse()));

// Admin changes the status by hand
app.post("/api/complaints/:id/status", requireAdmin, (req, res) => {
  const complaint = db.complaints.find((c) => c.id === req.params.id);
  if (!complaint) return fail(res, "Not found", 404);
  if (!["routed", "in_progress", "needs_review", "resolved"].includes(req.body.status)) return fail(res, "Invalid status");

  complaint.status = req.body.status;
  if (complaint.status === "resolved") complaint.resolvedAt = new Date().toISOString();
  saveDb();
  res.json(complaint);
});

// Admin uploads the "after" photo, AI compares and closes the complaint if it is clean
app.post("/api/complaints/:id/proof", requireAdmin, async (req, res) => {
  try {
    const complaint = db.complaints.find((c) => c.id === req.params.id);
    if (!complaint) return fail(res, "Not found", 404);

    complaint.proofPhoto = savePhoto(req.body.photo);

    let result;
    try {
      result = await askGemini(VERIFY_PROMPT, [complaint.photo, complaint.proofPhoto]);
    } catch (err) {
      result = { verdict: "uncertain", confidence: 0, reason: "AI check failed: " + err.message };
    }

    const isClean = result.verdict === "resolved" && (result.confidence ?? 0) >= 0.6;
    complaint.verification = result.verdict;
    complaint.status = isClean ? "resolved" : result.verdict === "not_resolved" ? "in_progress" : "needs_review";
    if (isClean) complaint.resolvedAt = new Date().toISOString();

    saveDb();
    res.json({ ...result, status: complaint.status });
  } catch (err) {
    fail(res, err.message);
  }
});

// ---------- 11. PICKUP REQUESTS ----------
app.post("/api/pickups", requireLogin, (req, res) => {
  const { wasteType, address, date } = req.body;
  if (!address || !date) return fail(res, "Enter an address and a date");

  db.pickups.push({
    id: crypto.randomUUID(),
    userId: req.user.id,
    wasteType,
    address,
    date,
    status: "pending",
    createdAt: new Date().toISOString(),
  });
  saveDb();
  res.json({ ok: true });
});

app.get("/api/pickups/mine", requireLogin, (req, res) => {
  res.json(db.pickups.filter((p) => p.userId === req.user.id).reverse());
});

// ---------- 12. PUBLIC NUMBERS FOR THE HOME PAGE ----------
app.get("/api/stats", (req, res) => {
  const resolved = db.complaints.filter((c) => c.status === "resolved").length;
  res.json({ total: db.complaints.length, resolved, open: db.complaints.length - resolved });
});

// ---------- 13. CATCH UNEXPECTED ERRORS ----------
// Without this, a mistake prints a very long trace. Now you get one clear line.
app.use((err, req, res, next) => {
  console.log("Server error on", req.method, req.url, "->", err.message);
  res.status(err.status || 500).json({ error: err.message || "Server error" });
});

// ---------- 14. START ----------
app.listen(PORT, () => console.log(`Running → open http://localhost:${PORT}`));
