/* Background worker: decodes, analyses and cleans images off the main thread. */
importScripts('watermark-core.js', 'mark-matcher.js', 'known-marks.js');
const C = self.WatermarkCore, MM = self.MarkMatcher;
const state = { files: new Map(), sizes: new Map(), groups: [], marks: [], dets: new Map() };
const PREVIEW_W = 480;
const DETECT_MAX = 900;           // detection grid
const OVERLAY_PIXEL_BUDGET = 60e6; // max pixels held for see-through estimation

async function decode(file, maxSide) {
  let bmp = await createImageBitmap(file);
  let w = bmp.width, h = bmp.height;
  if (maxSide && Math.max(w, h) > maxSide) {
    const s = maxSide / Math.max(w, h); const tw = Math.max(1, Math.round(w * s)), th = Math.max(1, Math.round(h * s));
    bmp.close(); bmp = await createImageBitmap(file, { resizeWidth: tw, resizeHeight: th, resizeQuality: 'high' }); w = tw; h = th;
  }
  const cv = new OffscreenCanvas(w, h); const cx = cv.getContext('2d', { willReadFrequently: true });
  cx.drawImage(bmp, 0, 0); bmp.close();
  return cx.getImageData(0, 0, w, h);
}

function spread(arr, n) {
  if (arr.length <= n) return arr.slice();
  const out = []; for (let k = 0; k < n; k++) out.push(arr[Math.floor(k * arr.length / n)]); return out;
}

function previewOf(masks, W, H) {
  const pw = Math.min(PREVIEW_W, W), ph = Math.max(1, Math.round(H * pw / W)), out = new Uint8Array(pw * ph);
  for (const m of masks) for (let y = 0; y < H; y++) { const py = Math.floor(y * ph / H); for (let x = 0; x < W; x++) if (m[y * W + x]) out[py * pw + Math.floor(x * pw / W)] = 1; }
  return { w: pw, h: ph, data: out };
}

async function analyze(items, marks) {
  state.files.clear(); state.sizes.clear(); state.groups = []; state.dets.clear();
  state.marks = (marks || []).map((m) => m.builtin ? self.BUILTIN_MARKS.find((b) => b.id === m.id) : m).filter(Boolean);
  let done = 0; const perImage = [];
  for (const it of items) {
    state.files.set(it.id, it.file);
    const img = await decode(it.file);
    state.sizes.set(it.id, { width: img.width, height: img.height });
    const dets = [], masks = [];
    for (const mk of state.marks) {
      const d = MM.search(mk, img);
      if (d) { dets.push({ mark: mk.id, det: d }); masks.push(MM.place(mk, d, img.width, img.height)); }
    }
    state.dets.set(it.id, dets);
    perImage.push({ id: it.id, found: dets.map((d) => d.mark), preview: masks.length ? previewOf(masks, img.width, img.height) : null });
    postMessage({ type: 'progress', phase: 'Looking for watermarks and logos', done: ++done, total: items.length });
  }
  const ids = items.map((i) => i.id);
  const groups = C.groupByAspect(ids.map((id) => state.sizes.get(id)));
  for (const g of groups) {
    const gids = g.indices.map((i) => ids[i]);
    const group = { key: g.key, ids: gids, det: null, overlay: null, message: '' };
    if (gids.length >= 3) {
      const sample = spread(gids, 21); const small = [];
      let k = 0;
      for (const id of sample) {
        small.push(await decode(state.files.get(id), DETECT_MAX));
        postMessage({ type: 'progress', phase: 'Finding the repeated watermark', done: ++k, total: sample.length });
      }
      // all samples must share one grid size
      const W = small[0].width, H = small[0].height;
      const same = small.filter((s) => Math.abs(s.width - W) <= 1 && Math.abs(s.height - H) <= 1);
      const det = C.detectMask(same.length >= 3 ? same : small);
      if (det.coverage > 0) {
        group.det = det;
        // see-through estimation on the most common exact size
        const cnt = new Map(); for (const id of gids) { const s = state.sizes.get(id); const key = s.width + 'x' + s.height; cnt.set(key, (cnt.get(key) || []).concat(id)); }
        const [domKey, domIds] = [...cnt.entries()].sort((a, b) => b[1].length - a[1].length)[0];
        const [dw, dh] = domKey.split('x').map(Number);
        const n = Math.max(0, Math.min(12, domIds.length, Math.floor(OVERLAY_PIXEL_BUDGET / (dw * dh))));
        if (n >= 5) {
          const mask = C.buildMask(dw, dh, det, []);
          const est = C.createOverlayEstimator(dw, dh, mask, n);
          let j = 0;
          for (const id of spread(domIds, n)) {
            est.add(await decode(state.files.get(id)));
            postMessage({ type: 'progress', phase: 'Learning the watermark so text under it can be kept', done: ++j, total: n });
          }
          group.overlay = est.finish();
        }
        group.message = `Also found a mark repeated in the same place across ${gids.length} same-shape images (${(det.coverage * 100).toFixed(1)}% of each image).` +
          (group.overlay ? ' See-through parts will be reversed so content underneath is kept.' : ' It will be rebuilt from the surrounding area.');
      } else {
        group.message = '';
      }
    } else {
      group.message = '';
    }
    state.groups.push(group);
  }
  postMessage({
    type: 'analyzed', perImage,
    groups: state.groups.map((g) => ({
      key: g.key, ids: g.ids, message: g.message, found: !!g.det, overlay: !!g.overlay,
      mask: g.det ? { w: g.det.w, h: g.det.h, data: g.det.mask } : null,
    })),
  });
}

async function processOne(id, boxes, quality) {
  const file = state.files.get(id);
  const group = state.groups.find((g) => g.ids.includes(id));
  const img = await decode(file);
  let changed = false;
  for (const { mark, det } of state.dets.get(id) || []) {
    const mk = state.marks.find((m) => m.id === mark); if (!mk) continue;
    MM.remove(img, mk, det, C); changed = true;
  }
  const myBoxes = (boxes || []).filter((b) => !b.only || b.only === id);
  const det = group ? group.det : null;
  const mask = C.buildMask(img.width, img.height, det, myBoxes);
  let touched = 0; for (let i = 0; i < mask.length; i++) touched += mask[i];
  if (touched) {
    const erase = C.boxMask(img.width, img.height, myBoxes, 'erase');
    C.removeWatermark(img, mask, group && group.overlay, { erase });
    changed = true;
  }
  if (!changed) return { blob: file, changed: false }; // untouched: give back the exact original file
  const cv = new OffscreenCanvas(img.width, img.height); cv.getContext('2d').putImageData(img, 0, 0);
  let type = file.type; if (!/^image\/(png|jpeg|webp)$/.test(type)) type = 'image/png';
  const blob = await cv.convertToBlob({ type, quality });
  return { blob, changed: true };
}

async function learn(id, box, name) {
  const img = await decode(state.files.get(id));
  const mark = MM.learnSolid(img, box, name);
  if (mark) delete mark.tpl.mask;
  return mark;
}

onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'analyze') await analyze(msg.items, msg.marks);
    else if (msg.type === 'builtins') postMessage({ type: 'builtins', marks: self.BUILTIN_MARKS.map((m) => ({ id: m.id, name: m.name, builtin: true })) });
    else if (msg.type === 'learn') postMessage({ type: 'learned', mark: await learn(msg.id, msg.box, msg.name) });
    else if (msg.type === 'process') {
      const r = await processOne(msg.id, msg.boxes, msg.quality);
      postMessage({ type: 'processed', id: msg.id, blob: r.blob, changed: r.changed });
    }
  } catch (err) {
    postMessage({ type: 'error', id: msg.id, message: err && err.message ? err.message : String(err) });
  }
};
