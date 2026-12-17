# ALS Information Page — Niramaya Care

A static, responsive information page about ALS (Amyotrophic Lateral Sclerosis).

## Deploy on Vercel
Import this repository in Vercel (Add New → Project → select this repo). No build settings are needed — it is plain HTML/CSS.

## Bulk watermark & logo remover (`remover.html`)
Runs entirely in the browser (no uploads). Each image is checked on its own for known marks (built in: the faint "MARROW" background watermark and the "©MARROW" logo), at any size and position. Only those marks are removed; images without one are returned byte-for-byte unchanged. Output files keep their exact names and format, individually or in one ZIP.
- Faint watermarks are reversed pixel by pixel (strength and colour measured per image), so content under them is kept.
- Solid logos are filled from the surrounding background.
- Erase / Protect boxes (all images or one image) for anything else.
- "Remember my last box as a new mark" teaches a new logo; it's saved in the browser and searched for in every image.
- Batches of 3+ same-shape images also get the "repeats in the same place" detector.
Code: `js/mark-matcher.js` (find/remove known marks), `js/known-marks.js` (built-in templates), `js/watermark-core.js` (batch detector + inpainting), `js/remover-worker.js`, `js/remover-app.js`, `js/zip.js`.
