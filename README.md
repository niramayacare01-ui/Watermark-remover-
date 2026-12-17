# ALS Information Page — Niramaya Care

A static, responsive information page about ALS (Amyotrophic Lateral Sclerosis).

## Deploy on Vercel
Import this repository in Vercel (Add New → Project → select this repo). No build settings are needed — it is plain HTML/CSS.

## Bulk watermark & logo remover (`remover.html`)
Runs entirely in the browser (no uploads). Add 3+ images that share a watermark/logo; the tool finds what repeats in the same place across the batch, reverses see-through watermarks so content underneath is kept, rebuilds solid logos from surrounding pixels, and never changes pixels outside the detected mark. Manual "Erase area" / "Protect area" boxes let you correct it. Results download individually or as a ZIP.
Code: `js/watermark-core.js` (engine), `js/remover-worker.js` (background worker), `js/remover-app.js` (UI), `js/zip.js`.
