Drop the PDF files of your books in this folder, commit and push.

The "Samhita OCR" GitHub Action runs automatically on push and reads every .pdf
in here (book name = file name). It OCRs each one, splits it into verses and/or
small topic blogs, and writes the result to Firebase Firestore.

You can also run it manually (Actions → "Samhita OCR" → Run workflow) and paste
a PDF URL instead of committing a file here.
