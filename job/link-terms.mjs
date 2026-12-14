/* =============================================================================
   Vaidyagan — Link terms (auto-hyperlink herb/topic names across blogs)

   Runs on GitHub Actions. Scans every blog in Firestore and turns plain-text
   mentions of other blogs' titles / slugs / Samhita topics into links.

   Example: if a "Guduchi" blog exists, the word "guduchi" in any OTHER blog
   becomes <a href="/journal/<guduchi-id>">guduchi</a>.

   Environment (set by the workflow):
     FIREBASE_SERVICE_ACCOUNT (secret)  full service-account JSON

   Triggered:
     - daily (schedule, every morning) to re-link the whole database, and
     - right after the OCR job, so freshly-uploaded blogs get linked too.
   ========================================================================== */

import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const SERVICE_ACCOUNT = process.env.FIREBASE_SERVICE_ACCOUNT || "";
const MIN_TERM_LEN = 3; // ignore very short terms (a, an, the, …)

/* ---------------------------------- utils ---------------------------------- */

function initDb() {
  if (!SERVICE_ACCOUNT.trim()) throw new Error("FIREBASE_SERVICE_ACCOUNT secret is not set");
  let sa;
  try { sa = JSON.parse(SERVICE_ACCOUNT); } catch { throw new Error("FIREBASE_SERVICE_ACCOUNT is not valid JSON"); }
  if (getApps().length === 0) {
    initializeApp({ credential: cert(sa), projectId: sa.project_id });
  }
  return getFirestore(getApps()[0]);
}

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/* ------------------------- keyword -> blog mapping ------------------------- */

/** Lowercase term → target blog ({ id, href, title }). */
function buildLinkMap(blogs) {
  const map = new Map();
  for (const b of blogs) {
    const terms = new Set();
    const add = (t) => {
      const s = String(t || "").trim();
      if (s && s.length >= MIN_TERM_LEN) terms.add(s.toLowerCase());
    };
    add(b.title);
    add(b.slug);
    if (b.samhita) { add(b.samhita.topic); add(b.samhita.book); }
    for (const term of terms) {
      if (!map.has(term)) {
        map.set(term, {
          id: b.id,
          href: `/journal/${encodeURIComponent(b.id)}`,
          title: b.title || term,
        });
      }
    }
  }
  return map;
}

/* ------------------------------ HTML linking ------------------------------ */

/**
 * Replace keyword occurrences in the blog's text with links, WITHOUT touching
 * HTML tags (so we never link inside <h2>, attributes, or an existing <a>).
 * One combined pass (longest terms first) so we never double-link.
 */
function linkTerms(html, linkMap, selfId) {
  const tags = [];
  const noTags = String(html || "").replace(/<[^>]+>/g, (m) => {
    tags.push(m);
    return `\u0000${tags.length - 1}\u0000`;
  });

  const keywords = Array.from(linkMap.keys())
    .filter((kw) => linkMap.get(kw).id !== selfId) // never link a blog to itself
    .sort((a, b) => b.length - a.length);          // longest first

  if (keywords.length === 0) return String(html || "");

  const re = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${keywords.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}])`,
    "giu",
  );

  const out = noTags.replace(re, (match) => {
    const target = linkMap.get(match.toLowerCase());
    if (!target) return match;
    return `<a href="${target.href}" title="${escapeHtml(target.title)}" class="term-link">${match}</a>`;
  });

  return out.replace(/\u0000(\d+)\u0000/g, (m, i) => tags[Number(i)]);
}

/* ---------------------------------- main ---------------------------------- */

async function main() {
  const db = initDb();
  const snap = await db.collection("blogs").get();
  const blogs = snap.docs.map((d) => ({ ...(d.data() || {}), id: d.id }));
  console.log(`Scanned ${blogs.length} blog(s)`);

  const linkMap = buildLinkMap(blogs);
  console.log(`Built ${linkMap.size} linkable term(s)`);

  let changed = 0;
  for (const b of blogs) {
    if (!b.html) continue;
    const next = linkTerms(b.html, linkMap, b.id);
    if (next !== b.html) {
      await db.collection("blogs").doc(b.id).update({ html: next, autoLinkedAt: new Date().toISOString() });
      changed++;
    }
  }
  console.log(`Updated ${changed} blog(s) with keyword links`);
}

main().catch((e) => { console.error(String(e && e.message ? e.message : e)); process.exit(1); });
