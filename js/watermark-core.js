/*
 * Watermark & logo removal engine (runs fully in the browser, no uploads).
 *
 * How detection works: a watermark or logo stamped on a batch of images sits in
 * the same place on every image, while the real content (photos, captions,
 * text) changes from image to image. For each pixel we take the MEDIAN of the
 * image gradients across the batch. Varying content cancels out to ~0; only
 * the repeated watermark/logo edges survive. Those edges are turned into a
 * filled mask, and only masked pixels are rebuilt (inpainted) from their
 * surroundings. Pixels outside the mask are never modified.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WatermarkCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------- helpers ----------
  function grayResized(img, tw, th) {
    // bilinear sample of luminance into tw x th
    const { width: w, height: h, data } = img;
    const out = new Float32Array(tw * th);
    const sx = w / tw, sy = h / th;
    for (let y = 0; y < th; y++) {
      const fy = Math.min(h - 1, Math.max(0, (y + 0.5) * sy - 0.5));
      const y0 = Math.floor(fy), y1 = Math.min(h - 1, y0 + 1), wy = fy - y0;
      for (let x = 0; x < tw; x++) {
        const fx = Math.min(w - 1, Math.max(0, (x + 0.5) * sx - 0.5));
        const x0 = Math.floor(fx), x1 = Math.min(w - 1, x0 + 1), wx = fx - x0;
        const l = (i) => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        const a = l((y0 * w + x0) * 4), b = l((y0 * w + x1) * 4);
        const c = l((y1 * w + x0) * 4), d = l((y1 * w + x1) * 4);
        out[y * tw + x] = (a * (1 - wx) + b * wx) * (1 - wy) + (c * (1 - wx) + d * wx) * wy;
      }
    }
    return out;
  }

  function sobel(g, w, h) {
    const gx = new Int16Array(w * h), gy = new Int16Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const tl = g[i - w - 1], t = g[i - w], tr = g[i - w + 1];
        const l = g[i - 1], r = g[i + 1];
        const bl = g[i + w - 1], b = g[i + w], br = g[i + w + 1];
        gx[i] = (tr + 2 * r + br) - (tl + 2 * l + bl);
        gy[i] = (bl + 2 * b + br) - (tl + 2 * t + tr);
      }
    }
    return { gx, gy };
  }

  function boxCount(mask, w, h, r) {
    // count of set pixels in (2r+1)^2 window, via integral image
    const W = w + 1;
    const ii = new Int32Array(W * (h + 1));
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) {
        row += mask[y * w + x] ? 1 : 0;
        ii[(y + 1) * W + x + 1] = ii[y * W + x + 1] + row;
      }
    }
    const out = new Int32Array(w * h);
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
        out[y * w + x] = ii[y1 * W + x1] - ii[y0 * W + x1] - ii[y1 * W + x0] + ii[y0 * W + x0];
      }
    }
    return out;
  }
  function dilate(mask, w, h, r) {
    if (r <= 0) return mask.slice();
    const c = boxCount(mask, w, h, r), out = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) out[i] = c[i] > 0 ? 1 : 0;
    return out;
  }
  function erode(mask, w, h, r) {
    if (r <= 0) return mask.slice();
    const c = boxCount(mask, w, h, r), out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const ny = Math.min(h, y + r + 1) - Math.max(0, y - r);
      for (let x = 0; x < w; x++) {
        const nx = Math.min(w, x + r + 1) - Math.max(0, x - r);
        out[y * w + x] = c[y * w + x] === nx * ny ? 1 : 0;
      }
    }
    return out;
  }

  function components(mask, w, h, value) {
    // 4-connected labelling of pixels equal to `value`
    const label = new Int32Array(w * h).fill(-1);
    const comps = [];
    const stack = new Int32Array(w * h);
    for (let s = 0; s < w * h; s++) {
      if (mask[s] !== value || label[s] !== -1) continue;
      const id = comps.length;
      let sp = 0, area = 0, touchesBorder = false;
      let minX = w, minY = h, maxX = 0, maxY = 0;
      stack[sp++] = s; label[s] = id;
      while (sp) {
        const p = stack[--sp]; area++;
        const x = p % w, y = (p / w) | 0;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touchesBorder = true;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (x > 0 && mask[p - 1] === value && label[p - 1] === -1) { label[p - 1] = id; stack[sp++] = p - 1; }
        if (x < w - 1 && mask[p + 1] === value && label[p + 1] === -1) { label[p + 1] = id; stack[sp++] = p + 1; }
        if (y > 0 && mask[p - w] === value && label[p - w] === -1) { label[p - w] = id; stack[sp++] = p - w; }
        if (y < h - 1 && mask[p + w] === value && label[p + w] === -1) { label[p + w] = id; stack[sp++] = p + w; }
      }
      comps.push({ area, touchesBorder, minX, minY, maxX, maxY });
    }
    return { label, comps };
  }

  function medianOf(arr, n) {
    // insertion sort, n is small (<= 25)
    for (let i = 1; i < n; i++) {
      const v = arr[i]; let j = i - 1;
      while (j >= 0 && arr[j] > v) { arr[j + 1] = arr[j]; j--; }
      arr[j + 1] = v;
    }
    return n % 2 ? arr[n >> 1] : (arr[(n >> 1) - 1] + arr[n >> 1]) / 2;
  }

  // ---------- detection ----------
  /**
   * images: array of {width,height,data} with (roughly) the same aspect ratio.
   * Returns a mask in a working grid: {w,h,mask:Uint8Array} in relative coords.
   */
  function detectMask(images, opts) {
    opts = Object.assign({ workMax: 900, maxSamples: 21, edgeThreshold: 0, closeRadius: 0 }, opts || {});
    if (images.length < 3) throw new Error('Automatic detection needs at least 3 images that share the same watermark.');
    // pick evenly spread samples
    let sample = images;
    if (images.length > opts.maxSamples) {
      sample = [];
      for (let k = 0; k < opts.maxSamples; k++) sample.push(images[Math.floor(k * images.length / opts.maxSamples)]);
    }
    const ref = sample.reduce((a, b) => (a.width * a.height >= b.width * b.height ? a : b));
    const scale = Math.min(1, opts.workMax / Math.max(ref.width, ref.height));
    const w = Math.max(16, Math.round(ref.width * scale)), h = Math.max(16, Math.round(ref.height * scale));
    const n = sample.length;
    const GX = [], GY = [], GRAY = [];
    for (const im of sample) {
      const g = grayResized(im, w, h); GRAY.push(g);
      const s = sobel(g, w, h);
      GX.push(s.gx); GY.push(s.gy);
    }
    const mag = new Float32Array(w * h);
    const bx = new Float32Array(n), by = new Float32Array(n);
    for (let i = 0; i < w * h; i++) {
      for (let k = 0; k < n; k++) { bx[k] = GX[k][i]; by[k] = GY[k][i]; }
      const mx = medianOf(bx, n), my = medianOf(by, n);
      let M = Math.sqrt(mx * mx + my * my);
      if (M > 0) {
        // most images must show an edge pointing the same way (watermark),
        // not just a few images that happen to share content there
        let agree = 0;
        for (let k = 0; k < n; k++) if ((GX[k][i] * mx + GY[k][i] * my) / M >= 0.5 * M) agree++;
        if (agree < 0.7 * n) M = 0;
      }
      mag[i] = M;
    }
    // pixels whose colour is identical in every image (solid logo body)
    const constant = new Uint8Array(w * h);
    {
      const G = GRAY;
      for (let i = 0; i < w * h; i++) {
        let s = 0, s2 = 0;
        for (let k = 0; k < n; k++) { const v = G[k][i]; s += v; s2 += v * v; }
        const mean = s / n, sd = Math.sqrt(Math.max(0, s2 / n - mean * mean));
        constant[i] = sd < 3 ? 1 : 0;
      }
    }
    // adaptive threshold: noise floor of the median-gradient map
    let thr = opts.edgeThreshold;
    if (!thr) {
      const hist = new Uint32Array(1100);
      for (let i = 0; i < w * h; i++) hist[Math.min(1099, mag[i] | 0)]++;
      let acc = 0, p90 = 0; const target = 0.9 * w * h;
      for (let v = 0; v < 1100; v++) { acc += hist[v]; if (acc >= target) { p90 = v; break; } }
      thr = Math.max(24, p90 * 4);
    }
    let edges = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) edges[i] = mag[i] >= thr ? 1 : 0;

    // remove speckle: drop tiny edge fragments
    const minFrag = Math.max(6, Math.round(w * h * 0.00001));
    {
      const { label, comps } = components(edges, w, h, 1);
      for (let i = 0; i < w * h; i++) if (edges[i] && comps[label[i]].area < minFrag) edges[i] = 0;
    }
    // close gaps between edges so strokes / logo bodies become solid
    const cr = opts.closeRadius || Math.max(2, Math.round(Math.max(w, h) / 300));
    let m = erode(dilate(edges, w, h, cr), w, h, cr);
    // add never-changing pixels that sit next to the detected mark (logo fill),
    // growing step by step so only regions connected to the mark are taken
    {
      const steps = Math.max(4, Math.round(Math.max(w, h) / 40));
      for (let s = 0; s < steps; s++) {
        const grown = dilate(m, w, h, 1); let added = 0;
        for (let i = 0; i < w * h; i++) if (grown[i] && !m[i] && constant[i]) { m[i] = 1; added++; }
        if (!added) break;
      }
    }
    // fill enclosed holes (logo interiors, inside of letters) up to a size limit
    {
      const { label, comps } = components(m, w, h, 0);
      const maxHole = w * h * 0.02;
      for (let i = 0; i < w * h; i++) {
        if (m[i] === 0) { const c = comps[label[i]]; if (!c.touchesBorder && c.area <= maxHole) m[i] = 1; }
      }
    }
    // drop small blobs that are not a meaningful mark
    {
      const minBlob = Math.max(20, Math.round(w * h * 0.00005));
      const { label, comps } = components(m, w, h, 1);
      for (let i = 0; i < w * h; i++) if (m[i] && comps[label[i]].area < minBlob) m[i] = 0;
    }
    // safety margin for anti-aliased edges / glow
    m = dilate(m, w, h, 1);
    let count = 0; for (let i = 0; i < w * h; i++) count += m[i];
    return { w, h, mask: m, threshold: thr, coverage: count / (w * h), samples: n };
  }

  // ---------- mask composition ----------
  /**
   * Build a full-resolution mask for one image.
   * detected: result of detectMask (or null); boxes: [{x,y,w,h,type:'erase'|'protect'}] in 0..1 coords.
   */
  function buildMask(width, height, detected, boxes, opts) {
    opts = Object.assign({ margin: 0 }, opts || {});
    const mask = new Uint8Array(width * height);
    if (detected) {
      const { w, h, mask: dm } = detected;
      for (let y = 0; y < height; y++) {
        const sy = Math.min(h - 1, Math.floor(y * h / height));
        for (let x = 0; x < width; x++) {
          const sx = Math.min(w - 1, Math.floor(x * w / width));
          mask[y * width + x] = dm[sy * w + sx];
        }
      }
    }
    const rect = (b) => [Math.max(0, Math.floor(b.x * width)), Math.max(0, Math.floor(b.y * height)),
      Math.min(width, Math.ceil((b.x + b.w) * width)), Math.min(height, Math.ceil((b.y + b.h) * height))];
    for (const b of boxes || []) if (b.type === 'erase') {
      const [x0, y0, x1, y1] = rect(b);
      for (let y = y0; y < y1; y++) mask.fill(1, y * width + x0, y * width + x1);
    }
    let out = mask;
    const margin = opts.margin || (detected ? Math.ceil(width / detected.w) : 0);
    if (margin > 0) out = dilate(mask, width, height, margin);
    for (const b of boxes || []) if (b.type === 'protect') {
      const [x0, y0, x1, y1] = rect(b);
      for (let y = y0; y < y1; y++) out.fill(0, y * width + x0, y * width + x1);
    }
    return out;
  }

  function boxMask(width, height, boxes, type) {
    const m = new Uint8Array(width * height); let any = false;
    for (const b of boxes || []) if (b.type === type) {
      any = true;
      const x0 = Math.max(0, Math.floor(b.x * width)), y0 = Math.max(0, Math.floor(b.y * height));
      const x1 = Math.min(width, Math.ceil((b.x + b.w) * width)), y1 = Math.min(height, Math.ceil((b.y + b.h) * height));
      for (let y = y0; y < y1; y++) m.fill(1, y * width + x0, y * width + x1);
    }
    return any ? m : null;
  }

  // ---------- inpainting ----------
  /**
   * Fill masked pixels from their surroundings, layer by layer from the
   * outside in (onion-peel, distance-weighted). Unmasked pixels are untouched.
   * Works in place on img.data and returns img.
   */
  function inpaint(img, mask, opts) {
    opts = Object.assign({ radius: 5 }, opts || {});
    const { width: w, height: h, data } = img;
    const R = opts.radius;
    const known = new Uint8Array(w * h); // 0 unknown, 1 original, 2 filled
    let bx0 = w, by0 = h, bx1 = -1, by1 = -1, total = 0;
    for (let i = 0; i < w * h; i++) {
      if (mask[i]) { total++; const x = i % w, y = (i / w) | 0; if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y; }
      else known[i] = 1;
    }
    if (!total) return img;
    // precompute kernel offsets & weights
    const offs = [], wts = [];
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const d2 = dx * dx + dy * dy; if (d2 === 0 || d2 > R * R) continue;
      offs.push([dx, dy]); wts.push(1 / d2);
    }
    let layer = [];
    const inLayer = new Uint8Array(w * h);
    const isFront = (p) => {
      const x = p % w, y = (p / w) | 0;
      return (x > 0 && known[p - 1]) || (x < w - 1 && known[p + 1]) || (y > 0 && known[p - w]) || (y < h - 1 && known[p + w]);
    };
    for (let y = by0; y <= by1; y++) for (let x = bx0; x <= bx1; x++) {
      const p = y * w + x; if (!known[p] && isFront(p)) { layer.push(p); inLayer[p] = 1; }
    }
    const tmp = new Float32Array(4);
    let remaining = total;
    while (layer.length && remaining > 0) {
      const vals = new Float32Array(layer.length * 3);
      for (let li = 0; li < layer.length; li++) {
        const p = layer[li], x = p % w, y = (p / w) | 0;
        let sw = 0; tmp[0] = tmp[1] = tmp[2] = 0;
        for (let k = 0; k < offs.length; k++) {
          const nx = x + offs[k][0], ny = y + offs[k][1];
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const q = ny * w + nx, kq = known[q];
          if (!kq) continue;
          const wt = wts[k] * (kq === 1 ? 1 : 0.6);
          const o = q * 4;
          tmp[0] += data[o] * wt; tmp[1] += data[o + 1] * wt; tmp[2] += data[o + 2] * wt; sw += wt;
        }
        if (sw > 0) { vals[li * 3] = tmp[0] / sw; vals[li * 3 + 1] = tmp[1] / sw; vals[li * 3 + 2] = tmp[2] / sw; }
        else { vals[li * 3] = -1; }
      }
      const next = [];
      for (let li = 0; li < layer.length; li++) {
        const p = layer[li];
        if (vals[li * 3] < 0) { inLayer[p] = 0; continue; }
        const o = p * 4;
        data[o] = vals[li * 3]; data[o + 1] = vals[li * 3 + 1]; data[o + 2] = vals[li * 3 + 2];
        known[p] = 2; remaining--;
      }
      for (const p of layer) {
        const x = p % w, y = (p / w) | 0;
        const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
        for (const q of nb) if (q >= 0 && !known[q] && !inLayer[q]) { inLayer[q] = 1; next.push(q); }
        if (!known[p]) next.push(p); // retry later
      }
      layer = next;
    }
    // light smoothing inside the filled area only, to soften seams
    const passes = opts.smoothPasses == null ? 2 : opts.smoothPasses;
    for (let s = 0; s < passes; s++) {
      const copy = new Uint8ClampedArray(data);
      for (let y = Math.max(1, by0); y <= Math.min(h - 2, by1); y++) for (let x = Math.max(1, bx0); x <= Math.min(w - 2, bx1); x++) {
        const p = y * w + x; if (known[p] !== 2) continue;
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) sum += copy[((y + dy) * w + x + dx) * 4 + c];
          data[p * 4 + c] = sum / 9;
        }
      }
    }
    return img;
  }


  // ---------- see-through watermark recovery ----------
  /**
   * For a batch of same-size images that share a mask, estimate per pixel the
   * watermark opacity (alpha) and colour, using  I = alpha*W + (1-alpha)*J.
   * J (the clean image) is approximated by inpainting; across many different
   * images the regression of I on J gives slope (1-alpha) and intercept alpha*W.
   * Returns {width,height,idx,alpha,col} for masked pixels only.
   */
  function createOverlayEstimator(w, h, mask, n) {
    const idx = []; for (let i = 0; i < w * h; i++) if (mask[i]) idx.push(i);
    const m = idx.length;
    const I = new Uint8Array(n * m * 3), J = new Uint8Array(n * m * 3);
    let k = 0;
    return {
      count: () => k,
      add(img) {
        if (k >= n || img.width !== w || img.height !== h) return false;
        const src = img.data;
        const copy = { width: w, height: h, data: new Uint8ClampedArray(src) };
        inpaint(copy, mask, { smoothPasses: 2 });
        for (let j = 0; j < m; j++) for (let c = 0; c < 3; c++) {
          I[(k * m + j) * 3 + c] = src[idx[j] * 4 + c];
          J[(k * m + j) * 3 + c] = copy.data[idx[j] * 4 + c];
        }
        k++; return true;
      },
      finish() { return k >= 3 ? solveOverlay(w, h, idx, I, J, k, m) : null; },
    };
  }

  function estimateOverlay(samples, mask, opts) {
    opts = Object.assign({ maxSamples: 12, minSamples: 5 }, opts || {});
    const { width: w, height: h } = samples[0];
    let S = samples.filter((im) => im.width === w && im.height === h);
    if (S.length > opts.maxSamples) S = S.filter((_, i) => i % Math.ceil(S.length / opts.maxSamples) === 0);
    if (S.length < opts.minSamples) return null;
    const est = createOverlayEstimator(w, h, mask, S.length);
    for (const im of S) est.add(im);
    return est.finish();
  }

  function solveOverlay(w, h, idx, I, J, n, m) {
    const alpha = new Float32Array(m), col = new Float32Array(m * 3);
    const use = new Uint8Array(n), res = new Float32Array(n), rs = new Float32Array(n);
    const fitPixel = (j) => {
      // weighted (trimmed) regression of I on J pooled over RGB
      let cnt = 0; const mi = [0, 0, 0], mj = [0, 0, 0];
      for (let k = 0; k < n; k++) if (use[k]) { cnt++; for (let c = 0; c < 3; c++) { mi[c] += I[(k * m + j) * 3 + c]; mj[c] += J[(k * m + j) * 3 + c]; } }
      for (let c = 0; c < 3; c++) { mi[c] /= cnt; mj[c] /= cnt; }
      let cov = 0, varJ = 0;
      for (let k = 0; k < n; k++) if (use[k]) for (let c = 0; c < 3; c++) {
        const di = I[(k * m + j) * 3 + c] - mi[c], dj = J[(k * m + j) * 3 + c] - mj[c];
        cov += di * dj; varJ += dj * dj;
      }
      return { mi, mj, cov, varJ, cnt };
    };
    for (let j = 0; j < m; j++) {
      use.fill(1);
      let f = fitPixel(j);
      if (f.varJ < f.cnt * 3 * 25) { alpha[j] = 1; continue; } // backgrounds too similar to tell -> treat as solid
      for (let it = 0; it < 2; it++) {
        const sl = Math.max(0, Math.min(1, f.cov / f.varJ));
        for (let k = 0; k < n; k++) {
          let r = 0;
          for (let c = 0; c < 3; c++) { const pred = f.mi[c] + sl * (J[(k * m + j) * 3 + c] - f.mj[c]); r += Math.abs(I[(k * m + j) * 3 + c] - pred); }
          res[k] = r; rs[k] = r;
        }
        const cut = medianOf(rs, n) * 1.5 + 3;
        let kept = 0; for (let k = 0; k < n; k++) { use[k] = res[k] <= cut ? 1 : 0; kept += use[k]; }
        if (kept < 3) { use.fill(1); break; }
        f = fitPixel(j);
        if (f.varJ < f.cnt * 3 * 25) break;
      }
      const sl = f.varJ > 0 ? Math.max(0, Math.min(1, f.cov / f.varJ)) : 0;
      const a = 1 - sl; alpha[j] = a;
      for (let c = 0; c < 3; c++) col[j * 3 + c] = a > 0.02 ? (f.mi[c] - sl * f.mj[c]) / a : 0;
    }
    // light 3x3 median on opacity inside the mask (keeps letter edges sharp)
    const pos = new Int32Array(w * h).fill(-1); idx.forEach((p, j) => (pos[p] = j));
    const med = (arr, stride, off) => {
      const out = new Float32Array(m), b = new Float32Array(25);
      for (let j = 0; j < m; j++) {
        const p = idx[j], x = p % w, y = (p / w) | 0; let c = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const q = pos[yy * w + xx]; if (q >= 0) b[c++] = arr[q * stride + off];
        }
        out[j] = medianOf(b, c);
      }
      return out;
    };
    const a2 = med(alpha, 1, 0);
    const c2 = new Float32Array(m * 3);
    c2.set(col);
    // full-image maps so the estimate can be reused on resized copies
    const A = new Float32Array(w * h), Wc = new Uint8ClampedArray(w * h * 3);
    for (let j = 0; j < m; j++) { const p = idx[j]; A[p] = a2[j]; Wc[p * 3] = c2[j * 3]; Wc[p * 3 + 1] = c2[j * 3 + 1]; Wc[p * 3 + 2] = c2[j * 3 + 2]; }
    return { width: w, height: h, A, W: Wc, samples: n };
  }

  /**
   * Clean one image in place. Pixels outside `mask` are never touched.
   * With an overlay estimate: pixels with ~0 opacity are left as they are,
   * see-through watermark pixels are un-blended (keeps what is underneath),
   * and opaque logo pixels are rebuilt by inpainting.
   */
  function resampleOverlay(ov, w, h) {
    if (ov.width === w && ov.height === h) return ov;
    const A = new Float32Array(w * h), Wc = new Uint8ClampedArray(w * h * 3);
    const sx = ov.width / w, sy = ov.height / h;
    for (let y = 0; y < h; y++) {
      const fy = Math.min(ov.height - 1, Math.max(0, (y + 0.5) * sy - 0.5)), y0 = fy | 0, y1 = Math.min(ov.height - 1, y0 + 1), ty = fy - y0;
      for (let x = 0; x < w; x++) {
        const fx = Math.min(ov.width - 1, Math.max(0, (x + 0.5) * sx - 0.5)), x0 = fx | 0, x1 = Math.min(ov.width - 1, x0 + 1), tx = fx - x0;
        const q = [y0 * ov.width + x0, y0 * ov.width + x1, y1 * ov.width + x0, y1 * ov.width + x1];
        const wq = [(1 - tx) * (1 - ty), tx * (1 - ty), (1 - tx) * ty, tx * ty];
        let a = 0, c0 = 0, c1 = 0, c2 = 0;
        for (let k = 0; k < 4; k++) { const ak = ov.A[q[k]] * wq[k]; a += ak; c0 += ov.W[q[k] * 3] * ak; c1 += ov.W[q[k] * 3 + 1] * ak; c2 += ov.W[q[k] * 3 + 2] * ak; }
        const p = y * w + x; A[p] = a;
        if (a > 0) { Wc[p * 3] = c0 / a; Wc[p * 3 + 1] = c1 / a; Wc[p * 3 + 2] = c2 / a; }
      }
    }
    return { width: w, height: h, A, W: Wc, resampled: true };
  }

  /**
   * Clean one image in place. Pixels outside `mask` are never touched.
   * With an overlay estimate: pixels with ~0 opacity are left as they are,
   * see-through watermark pixels are un-blended (keeps what is underneath),
   * and opaque logo pixels (or impossible un-blend results) are rebuilt.
   */
  function removeWatermark(img, mask, overlay, opts) {
    opts = Object.assign({ opaqueAlpha: 0.6, ignoreAlpha: 0.06 }, opts || {});
    const { width: w, height: h, data } = img;
    if (!overlay) { inpaint(img, mask); return { mode: 'inpaint' }; }
    const ov = resampleOverlay(overlay, w, h);
    const erase = opts.erase;
    const opaque = ov.resampled ? Math.min(opts.opaqueAlpha, 0.5) : opts.opaqueAlpha;
    const orig = new Uint8ClampedArray(data);
    const rebuild = new Uint8Array(w * h);
    const J = new Float32Array(w * h * 3);
    let unblended = 0, kept = 0, rebuilt = 0;
    for (let i = 0; i < w * h; i++) {
      if (!mask[i]) continue;
      const a = ov.A[i];
      if (a >= opaque || (erase && erase[i])) { rebuild[i] = 1; continue; }
      if (a <= opts.ignoreAlpha) continue;
      let bad = false;
      for (let c = 0; c < 3; c++) {
        const v = (orig[i * 4 + c] - a * ov.W[i * 3 + c]) / (1 - a);
        if (v < -30 || v > 285) bad = true;
        J[i * 3 + c] = v;
      }
      if (bad) rebuild[i] = 1;
    }
    // grow rebuild areas slightly so thin anti-aliased rims of opaque marks go too
    const grown = dilate(rebuild, w, h, 2);
    for (let i = 0; i < w * h; i++) if (grown[i] && mask[i] && ov.A[i] > 0.2) rebuild[i] = 1;
    for (let i = 0; i < w * h; i++) {
      if (!mask[i] || rebuild[i]) continue;
      const a = ov.A[i], o = i * 4;
      if (a <= opts.ignoreAlpha) { kept++; continue; }
      data[o] = J[i * 3]; data[o + 1] = J[i * 3 + 1]; data[o + 2] = J[i * 3 + 2];
      unblended++;
    }
    inpaint(img, rebuild);
    for (let i = 0; i < w * h; i++) rebuilt += rebuild[i];
    return { mode: 'overlay', unblended, kept, rebuilt };
  }

  // group images by aspect ratio so resized copies of the same layout are compared together
  function groupByAspect(sizes) {
    const groups = new Map();
    sizes.forEach((s, i) => {
      const key = (s.width / s.height).toFixed(2);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(i);
    });
    return [...groups.entries()].map(([key, idx]) => ({ key, indices: idx }));
  }

  return { detectMask, buildMask, boxMask, inpaint, estimateOverlay, createOverlayEstimator, removeWatermark, groupByAspect, _internal: { sobel, dilate, erode, components, grayResized } };
});
