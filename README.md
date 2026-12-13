# Vaidyagan OCR tool

A small, self-contained tool that turns a Sanskrit PDF into:

- the **full raw text** (line-by-line, word-by-word — nothing is lost)
- **verses** (mula / sandhi / anvaya / English / Hindi)
- **small topic blogs**

It runs on **GitHub Actions** (no Cloudflare) and writes everything into your Firebase
database (project `vaidyagan-web`). Your Vaidyagan website reads the *same* database, so
the results show up in its **Samhita Books** tab and **Journal**.

```
PDF  →  GitHub Actions (this tool)  →  Firebase Firestore  →  your Vaidyagan website
```

---

## 1. Push this folder to GitHub (GitHub Desktop)

1. Open **GitHub Desktop** → sign in.
2. **File → Add local repository…** → choose this folder.
3. Type a summary (e.g. `vaidyagan ocr tool`) → click **Commit to master**.
4. Click **Publish repository** → name it `vaidyagan-ocr` → **Publish**.

---

## 2. Add the 2 secrets (once)

On GitHub → your repo → **Settings → Secrets and variables → Actions → New repository secret**:

1. **`GEMINI_API_KEY`**
   - Go to [aistudio.google.com](https://aistudio.google.com) → **Get API key** → copy it.

2. **`FIREBASE_SERVICE_ACCOUNT`**
   - Firebase console → **Project settings (gear) → Service accounts → Generate new private key**.
   - Open the downloaded `.json` file (Notepad) → **Select all → Copy**.
   - Paste the whole `{ ... }` as the secret value.

> The service-account JSON is a password for your database. Put it ONLY in this GitHub
> secret — never in a file in the repo.

---

## 3. Run the OCR

Three ways (all write to the same Firebase):

1. **From your website** — Vaidyagan → Studio → Samhita Books → "Add a book / source" →
   paste a link or upload a PDF → "Queue for OCR". This puts the book in a queue.
2. **Commit a PDF** into `job/books/` and push → it runs automatically.
3. **Actions → "Samhita OCR" → Run workflow** → paste a `pdf_url` + `book_name`.

The workflow also runs **automatically every 15 minutes** and drains anything queued from the
website. Watch runs under the **Actions** tab (green ✓ when done).

---

## 4. See it on your website

Open your Vaidyagan site → **Studio → Samhita Books → Books → "Sync from Firebase"**.

- **Review verses** — approve/edit the verses.
- **Blogs** — the small topic blogs (drafts) → publish them.
- **Journal** — published blogs appear on the public site.
