/* Background worker: decodes, analyses and cleans images off the main thread. */
importScripts('watermark-core.js');
const C = self.WatermarkCore;
const state = { files: new Map(), sizes: new Map(), groups: [] };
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

async function analyze(items) {
  state.files.clear(); state.sizes.clear(); state.groups = [];
  let done = 0;
  for (const it of items) {
    state.files.set(it.id, it.file);
    const bmp = await createImageBitmap(it.file); state.sizes.set(it.id, { width: bmp.width, height: bmp.height }); bmp.close();
    postMessage({ type: 'progress', phase: 'Reading images', done: ++done, total: items.length });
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
        group.message = `Found a repeated watermark/logo in ${gids.length} images (covers ${(det.coverage * 100).toFixed(1)}% of each image).` +
          (group.overlay ? ' See-through parts will be reversed so content underneath is kept.' : ' It will be rebuilt from the surrounding area.');
      } else {
        group.message = `No repeated watermark found in these ${gids.length} images. Mark the area by hand if there is one.`;
      }
    } else {
      group.message = `${gids.length === 1 ? 'Only 1 image' : 'Only ' + gids.length + ' images'} of this shape, which is too few to detect a watermark automatically (needs 3+). Mark the area by hand.`;
    }
    state.groups.push(group);
  }
  postMessage({
    type: 'analyzed',
    groups: state.groups.map((g) => ({
      key: g.key, ids: g.ids, message: g.message, found: !!g.det, overlay: !!g.overlay,
      mask: g.det ? { w: g.det.w, h: g.det.h, data: g.det.mask } : null,
    })),
  });
}

async function processOne(id, boxes, format, quality) {
  const file = state.files.get(id);
  const group = state.groups.find((g) => g.ids.includes(id));
  const img = await decode(file);
  const det = group ? group.det : null;
  const mask = C.buildMask(img.width, img.height, det, boxes);
  let touched = 0; for (let i = 0; i < mask.length; i++) touched += mask[i];
  if (touched) {
    const erase = C.boxMask(img.width, img.height, boxes, 'erase');
    C.removeWatermark(img, mask, group && group.overlay, { erase });
  }
  const cv = new OffscreenCanvas(img.width, img.height); cv.getContext('2d').putImageData(img, 0, 0);
  let type = format === 'original' ? file.type : format;
  if (!/^image\/(png|jpeg|webp)$/.test(type)) type = 'image/png';
  const blob = await cv.convertToBlob({ type, quality });
  return { blob, changed: touched > 0 };
}

onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'analyze') await analyze(msg.items);
    else if (msg.type === 'process') {
      const r = await processOne(msg.id, msg.boxes, msg.format, msg.quality);
      postMessage({ type: 'processed', id: msg.id, blob: r.blob, changed: r.changed });
    }
  } catch (err) {
    postMessage({ type: 'error', id: msg.id, message: err && err.message ? err.message : String(err) });
  }
};
