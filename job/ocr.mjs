/* =============================================================================
   Vaidyagan — Samhita OCR job (runs on GitHub Actions, writes to Firebase)

   This is the GitHub replacement for the old Cloudflare Worker. It:
     1. takes a PDF (a URL passed to the workflow, or files committed to job/books/),
     2. OCRs it with Gemini (page-by-page, line-by-line, word-by-word),
     3. optionally splits it into verses (mula / sandhi / anvaya / EN / HI) and/or
        small topic blogs,
     4. writes everything to Firestore:
           samhita_books/{bookId}    -> full raw text (nothing is ever lost)
           samhita_chapters/{bookId} -> verses (for the Review tab)
           blogs/{blogId}            -> topic blogs (for the Blogs tab + Journal)

   Environment (set by the workflow):
     GEMINI_API_KEY           (secret) comma-separated keys
     GEMINI_MODELS            (optional) comma-separated model list
     FIREBASE_SERVICE_ACCOUNT (secret) full service-account JSON
     BOOK_NAME                (optional) book name when PDF_URL is used
     PDF_URL                  (optional) direct PDF URL
     LANGUAGE                 (default "Sanskrit")
     MODE                     (default "both": verses | topics | both)
   ========================================================================== */

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const DEFAULT_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.7-flash",
  "gemini-3.1-flash-lite",
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
];

const KEYS = String(process.env.GEMINI_API_KEY || "").split(",").map((k) => k.trim()).filter(Boolean);
const MODELS = String(process.env.GEMINI_MODELS || DEFAULT_MODELS.join(",")).split(",").map((m) => m.trim()).filter(Boolean);
const BOOK_NAME = String(process.env.BOOK_NAME || "").trim();
const PDF_URL = String(process.env.PDF_URL || "").trim();
const LANGUAGE = String(process.env.LANGUAGE || "Sanskrit").trim();
const MODE = String(process.env.MODE || "both").toLowerCase(); // "verses" | "topics" | "both"
const BOOKS_DIR = "books";

/* ---------------------------------- utils ---------------------------------- */

const errMsg = (e) => String(e && e.message ? e.message : e).slice(0, 300);
const nowIso = () => new Date().toISOString();
const today = () => new Date().toISOString().slice(0, 10);
const slugify = (s) =>
  String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || `book-${Date.now()}`;

function parseJson(out) {
  const cleaned = String(out || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  try { return JSON.parse(cleaned); } catch { return null; }
}

/* ---------------------------------- firebase ------------------------------- */

function initDb() {
  const saRaw = process.env.FIREBASE_SERVICE_ACCOUNT || "";
  if (!saRaw.trim()) throw new Error("FIREBASE_SERVICE_ACCOUNT secret is not set");
  let sa;
  try { sa = JSON.parse(saRaw); } catch { throw new Error("FIREBASE_SERVICE_ACCOUNT is not valid JSON"); }
  if (getApps().length === 0) {
    initializeApp({ credential: cert(sa), projectId: sa.project_id });
  }
  return getFirestore(getApps()[0]);
}

/* ------------------------------ gemini helpers ----------------------------- */

async function generateContent(key, model, parts) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ role: "user", parts }] }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j && j.error && j.error.message ? j.error.message : `HTTP ${r.status}`);
  return (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts)
    ? j.candidates[0].content.parts.map((p) => p.text || "").join("")
    : "";
}

async function uploadFile(key, bytes, mimeType, name) {
  const fd = new FormData();
  fd.append("file", new Blob([bytes], { type: mimeType }), name);
  const r = await fetch(`https://generativelanguage.googleapis.com/upload/v1beta/files?key=${key}`, {
    method: "POST",
    body: fd,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j && j.error && j.error.message ? j.error.message : `upload HTTP ${r.status}`);
  const uri = j && j.file && j.file.uri;
  if (!uri) throw new Error("Gemini upload returned no file uri");
  const pageCount = (j.file && (j.file.pageCount || (j.file.metadata && j.file.metadata.pageCount))) || 0;
  return { uri, pageCount };
}

async function ocr(key, model, fileUri, mimeType, language) {
  const prompt = `Transcribe ALL text from this book page(s) exactly as printed, line by line and word by word, in reading order. Preserve Sanskrit/Devanagari exactly — every verse, section heading, colophon and paragraph break. Do not translate, summarise, reorder, merge, or skip ANY line or word. Before the text of each page, insert a line containing the exact marker "===PAGE N===" (where N is the page number, starting at 1). Output plain text only. Language: ${language}.`;
  const text = await generateContent(key, model, [
    { text: prompt },
    { fileData: { mimeType, fileUri } },
  ]);
  if (!text.trim()) throw new Error("OCR returned empty text");
  return text.trim();
}

async function structureVerses(key, model, text, language) {
  const prompt = `You are a Sanskrit scholar. Split the following OCR'd text into individual verses (shlokas).

For EACH verse output a JSON object with exactly these keys:
- "verseNumber": integer (1-based)
- "heading": the chapter/section/topic title this verse belongs to (empty string "" if there is no clear heading)
- "mula": the original verse text in Devanagari
- "sandhi": word-by-word split (padapatha), each word separated by a single space
- "anvaya": the prose word order (anvaya)
- "translationEn": a faithful English translation
- "translationHi": a Hindi translation (in Devanagari)

Return ONLY a JSON array (no other text, no code fences):
[{"verseNumber":1, "heading":"...", "mula":"...", "sandhi":"...", "anvaya":"...", "translationEn":"...", "translationHi":"..."}, ...]

OCR TEXT:
${text.slice(0, 60000)}`;
  const out = await generateContent(key, model, [{ text: prompt }]);
  const parsed = parseJson(out);
  if (Array.isArray(parsed)) {
    return parsed.map((v) => ({
      verseNumber: Number(v.verseNumber) || 0,
      heading: String(v.heading || ""),
      mula: String(v.mula || ""),
      sandhi: String(v.sandhi || ""),
      anvaya: String(v.anvaya || ""),
      translationEn: String(v.translationEn || ""),
      translationHi: String(v.translationHi || ""),
      status: "unreviewed",
      flags: [],
    }));
  }
  return [];
}

async function generateBlog(key, model, text, title, language) {
  const prompt = `You are an Ayurvedic editor. Rewrite the following source text into an ORIGINAL, well-structured blog article.

Strict rules:
- Invent a clear, engaging title (if none is given below).
- Use <h2> for major sections and <h3> for sub-sections.
- PARAPHRASE the sentences — change wording and sentence structure so it is NOT a word-for-word copy of the source.
- Keep all factual / classical meaning accurate; do not add medical claims that are not in the source.
- Use only these HTML tags: <h2>, <h3>, <p>, <blockquote>, <ul>, <li>, <em>, <strong>.
- End with one short concluding <p>.

Suggested title: ${title || "Untitled"}
Language of the article: ${language}

Return ONLY a JSON object with exactly these three keys:
{"title": "...", "summary": "...", "html": "..."}

SOURCE TEXT:
${text.slice(0, 60000)}`;
  const out = await generateContent(key, model, [{ text: prompt }]);
  const parsed = parseJson(out);
  if (parsed && typeof parsed === "object") {
    return { title: parsed.title || title || "Untitled", summary: parsed.summary || "", html: parsed.html || "" };
  }
  return { title: title || "Untitled", summary: "", html: "" };
}

async function generateTopics(key, model, text, title, language) {
  const prompt = `You are an Ayurvedic editor and Sanskrit scholar. You are given the full OCR text of a book (below).

Step 1 — SPLIT the text into TOPICS. A topic is a chapter, section, or a cohesive group of verses about one subject (a heading, a disease, a herb, a procedure, etc.). Use the headings and paragraph/verse breaks already present in the text.

Rules for the split (very important — nothing may be lost):
- The "source" of each topic must be copied VERBATIM from the input: every line and every word, in the original Devanagari/Sanskrit, nothing added, removed, reordered or translated.
- The "source" fields, joined together in order, must cover the ENTIRE input text exactly once — no gaps, no overlap, no leftover lines. If a line does not clearly belong to a topic, put it in the nearest topic or in a final "Miscellaneous" topic.

Step 2 — For EACH topic, write a SHORT original blog article (2–5 short paragraphs).
- PARAPHRASE (change wording and sentence structure; the article must NOT be a word-for-word copy of the source).
- Keep all factual/classical meaning accurate; do not add medical claims that are not in the source.
- Use only these HTML tags: <h2>, <h3>, <p>, <blockquote>, <ul>, <li>, <em>, <strong>.
- Language of the article: ${language}.

Return ONLY a JSON array (no code fences, no other text). Each element must have EXACTLY these keys:
{"heading":"topic heading","source":"EXACT verbatim source text","title":"short blog title","summary":"one-sentence summary","html":"the short blog HTML"}

SOURCE TEXT:
${text.slice(0, 200000)}`;
  const out = await generateContent(key, model, [{ text: prompt }]);
  const parsed = parseJson(out);
  if (Array.isArray(parsed) && parsed.length) {
    return parsed.map((t, i) => ({
      heading: String(t.heading || ""),
      source: String(t.source || ""),
      title: String(t.title || `Topic ${i + 1}`),
      summary: String(t.summary || ""),
      html: String(t.html || ""),
    }));
  }
  // Fallback: one topic = the whole text, one blog.
  const blog = await generateBlog(key, model, text, title, language);
  return [{ heading: "", source: text, title: blog.title, summary: blog.summary, html: blog.html }];
}

/** Try every key x model until fn succeeds. */
async function tryMany(fn, label) {
  const attempts = [];
  for (const key of KEYS) {
    for (const model of MODELS) {
      try { return await fn(key, model); } catch (e) { attempts.push(`${model}: ${errMsg(e)}`); }
    }
  }
  console.warn(`  ${label} failed: ${attempts[attempts.length - 1] || "all keys/models failed"}`);
  return null;
}

/* ---------------------------------- process -------------------------------- */

async function processBook(db, name, bytes, mimeType, language = LANGUAGE) {
  const bookId = slugify(name);
  console.log(`\n=== ${name}  (${bookId}) ===`);

  // 1. OCR — upload the PDF once per key, try models until one succeeds.
  let rawText = "";
  let pageCount = 0;
  let modelUsed = "";
  outer:
  for (const key of KEYS) {
    let up;
    try { up = await uploadFile(key, bytes, mimeType, `${bookId}.pdf`); }
    catch (e) { console.warn(`  upload(${key.slice(0, 5)}…): ${errMsg(e)}`); continue; }
    pageCount = up.pageCount;
    for (const model of MODELS) {
      try {
        rawText = await ocr(key, model, up.uri, mimeType, language);
        modelUsed = model;
        break outer;
      } catch (e) { console.warn(`  ocr(${model}): ${errMsg(e)}`); }
    }
  }
  if (!rawText.trim()) throw new Error("OCR failed on every key/model");

  // 2. Save the full raw text (never lose a word).
  await db.collection("samhita_books").doc(bookId).set({
    id: bookId, name, language, rawText, pageCount,
    status: "running", createdAt: nowIso(), updatedAt: nowIso(),
  }, { merge: true });
  console.log(`  raw text: ${rawText.length} chars, ${pageCount || "?"} pages (model ${modelUsed})`);

  let verseCount = 0;
  let topicCount = 0;

  // 3. Verses.
  if (MODE === "verses" || MODE === "both") {
    const verses = await tryMany((k, m) => structureVerses(k, m, rawText, language), `verses(${name})`);
    if (Array.isArray(verses) && verses.length) {
      await db.collection("samhita_chapters").doc(bookId).set({
        id: bookId, book: name, language, verses, rawText, pageCount, createdAt: nowIso(),
      }, { merge: true });
      verseCount = verses.length;
      console.log(`  verses: ${verses.length}`);
    }
  }

  // 4. Topic blogs.
  if (MODE === "topics" || MODE === "both") {
    const topics = await tryMany((k, m) => generateTopics(k, m, rawText, name, language), `topics(${name})`);
    if (Array.isArray(topics) && topics.length) {
      for (let i = 0; i < topics.length; i++) {
        const t = topics[i];
        const heading = String(t.heading || "").trim();
        const title = String(t.title || t.heading || `${name} — topic`).trim();
        const id = `samhita-${bookId}-${i + 1}`;
        await db.collection("blogs").doc(id).set({
          id,
          slug: title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").slice(0, 80),
          title,
          subtitle: heading ? `Topic from ${name} — ${heading}` : `Topic from ${name}`,
          summary: String(t.summary || ""),
          cover: "",
          categoryId: "chikitsa",
          customCategory: name,
          doshas: [],
          authorId: "root",
          date: today(),
          views: 0,
          symptoms: [],
          kind: "blog",
          blocks: [],
          html: String(t.html || ""),
          status: "draft",
          samhita: { bookId, book: name, topic: heading || title, rawText: String(t.source || "") },
          createdAt: nowIso(),
          updatedAt: nowIso(),
        }, { merge: true });
      }
      topicCount = topics.length;
      console.log(`  topics: ${topics.length}`);
    }
  }

  // 5. Mark the book done with counts.
  await db.collection("samhita_books").doc(bookId).set({
    status: "done", verseCount, topicCount, updatedAt: nowIso(),
  }, { merge: true });

  console.log(`  done: ${verseCount} verses, ${topicCount} topic blogs`);
}

/* ----------------------------------- main ---------------------------------- */

/** Drain the website's "Add a book" queue (samhita_book_requests → status "queued"). */
async function drainQueue(db) {
  const snap = await db.collection("samhita_book_requests").where("status", "==", "queued").get();
  if (snap.empty) { console.log("\nQueue: no pending requests"); return; }
  console.log(`\nQueue: ${snap.size} pending request(s)`);
  let done = 0;
  let failed = 0;
  for (const docSnap of snap.docs) {
    const req = docSnap.data() || {};
    const id = docSnap.id;
    const name = String(req.name || id);
    const language = String(req.language || LANGUAGE);
    const source = String(req.url || req.storageUrl || "");
    console.log(`\n>>> request ${id} — ${name} (${language})`);
    await db.collection("samhita_book_requests").doc(id).set({ status: "processing", updatedAt: nowIso() }, { merge: true });
    try {
      if (!source) throw new Error("request has no url or storageUrl");
      const r = await fetch(source);
      if (!r.ok) throw new Error(`could not fetch PDF (HTTP ${r.status})`);
      const bytes = new Uint8Array(await r.arrayBuffer());
      await processBook(db, name, bytes, "application/pdf", language);
      await db.collection("samhita_book_requests").doc(id).set({ status: "done", updatedAt: nowIso() }, { merge: true });
      done++;
    } catch (e) {
      failed++;
      console.error(`  FAILED request ${id}: ${errMsg(e)}`);
      await db.collection("samhita_book_requests").doc(id).set({ status: "failed", error: errMsg(e), updatedAt: nowIso() }, { merge: true });
    }
  }
  console.log(`\nQueue summary: ${done} done, ${failed} failed`);
}

async function main() {
  if (!KEYS.length) throw new Error("GEMINI_API_KEY is not set");
  const db = initDb();

  const books = [];
  if (PDF_URL) {
    const name = BOOK_NAME || slugify(PDF_URL.split("/").pop().replace(/\.pdf$/i, "") || "book");
    const r = await fetch(PDF_URL);
    if (!r.ok) throw new Error(`could not fetch PDF (HTTP ${r.status})`);
    books.push({ name, bytes: new Uint8Array(await r.arrayBuffer()), mimeType: "application/pdf" });
  } else {
    const dir = join(process.cwd(), BOOKS_DIR);
    const files = existsSync(dir)
      ? readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".pdf")).sort()
      : [];
    for (const f of files) books.push({ name: f.replace(/\.pdf$/i, ""), bytes: readFileSync(join(dir, f)), mimeType: "application/pdf" });
  }

  let ok = 0;
  let fail = 0;
  if (books.length) {
    console.log(`\nProcessing ${books.length} direct book(s)`);
    for (const b of books) {
      try { await processBook(db, b.name, b.bytes, b.mimeType); ok++; }
      catch (e) { fail++; console.error(`\nFAILED ${b.name}: ${errMsg(e)}`); }
    }
  }

  // Always drain the website's "Add a book" queue too.
  await drainQueue(db).catch((e) => console.error("Queue drain error:", errMsg(e)));

  console.log(`\nSummary: ${ok} direct book(s) succeeded, ${fail} failed`);
}

main().catch((e) => { console.error(errMsg(e)); process.exit(1); });
