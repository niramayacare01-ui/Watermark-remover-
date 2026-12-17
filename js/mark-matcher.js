/* Finds known marks (logos / faint watermarks) in a single image and removes them.
   Works per image, so it handles mixed sizes and images that don't have the mark. */
(function (root) {
  'use strict';
  const b64 = (s) => { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
  function unpack(t) {
    if (t.mask) return t.mask;
    const bytes = b64(t.bits), m = new Uint8Array(t.w * t.h);
    for (let i = 0; i < m.length; i++) m[i] = (bytes[i >> 3] >> (7 - (i & 7))) & 1;
    t.mask = m; return m;
  }
  function pack(mask, w, h) {
    const bytes = new Uint8Array(Math.ceil(w * h / 8));
    for (let i = 0; i < w * h; i++) if (mask[i]) bytes[i >> 3] |= 1 << (7 - (i & 7));
    let s = ''; for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return { w, h, bits: btoa(s) };
  }

  function downscale(img, tw) {
    const { width: w, height: h, data } = img;
    if (tw >= w) return { w, h, d: data, f: 1 };
    const f = w / tw, th = Math.max(1, Math.round(h / f)), out = new Uint8ClampedArray(tw * th * 4);
    for (let y = 0; y < th; y++) {
      const y0 = Math.floor(y * f), y1 = Math.min(h, Math.max(y0 + 1, Math.floor((y + 1) * f)));
      for (let x = 0; x < tw; x++) {
        const x0 = Math.floor(x * f), x1 = Math.min(w, Math.max(x0 + 1, Math.floor((x + 1) * f)));
        let r = 0, g = 0, b = 0, n = 0;
        for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { const p = (yy * w + xx) * 4; r += data[p]; g += data[p + 1]; b += data[p + 2]; n++; }
        const o = (y * tw + x) * 4; out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
      }
    }
    return { w: tw, h: th, d: out, f: w / tw };
  }

  // classify pixel for a mark: 1 = looks like the mark, 2 = clearly background (contradicts mark), 0 = other content
  function classifier(mark) {
    if (mark.kind === 'faint') {
      const [d0, d1, d2] = mark.tint; const dd = d0 * d0 + d1 * d1 + d2 * d2;
      return (r, g, b) => {
        const e0 = 255 - r, e1 = 255 - g, e2 = 255 - b;
        if (e0 <= 3 && e1 <= 3 && e2 <= 3) return 2;
        const t = (e0 * d0 + e1 * d1 + e2 * d2) / dd;
        if (t < 0.3 || t > 1.8) return 0;
        const q0 = e0 - t * d0, q1 = e1 - t * d1, q2 = e2 - t * d2;
        return q0 * q0 + q1 * q1 + q2 * q2 <= 49 ? 1 : 0;
      };
    }
    const [c0, c1, c2] = mark.color, [b0, b1, b2] = mark.bg;
    const v0 = c0 - b0, v1 = c1 - b1, v2 = c2 - b2, vv = v0 * v0 + v1 * v1 + v2 * v2 || 1;
    const tol = Math.max(30, 0.25 * Math.sqrt(vv));
    return (r, g, b) => {
      const p0 = r - b0, p1 = g - b1, p2 = b - b2;
      const t = (p0 * v0 + p1 * v1 + p2 * v2) / vv;
      const q0 = p0 - t * v0, q1 = p1 - t * v1, q2 = p2 - t * v2, res = Math.sqrt(q0 * q0 + q1 * q1 + q2 * q2);
      if (t >= 0.35 && t <= 1.5 && res <= tol) return 1;
      if (t < 0.12 && res < 20) return 2;
      return 0;
    };
  }
  function classMap(src, cls) {
    const n = src.w * src.h, m = new Uint8Array(n), d = src.d;
    for (let i = 0; i < n; i++) m[i] = cls(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
    return m;
  }
  // template points at a given scale (template px -> target px)
  function points(mark, s, stride) {
    const t = mark.tpl, m = unpack(t);
    const tw = Math.max(1, Math.round(t.w * s)), th = Math.max(1, Math.round(t.h * s));
    let pts = [], offs = [];
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
      (m[Math.min(t.h - 1, Math.floor(y / s)) * t.w + Math.min(t.w - 1, Math.floor(x / s))] ? pts : offs).push(x, y);
    }
    const sub = (a, k) => { if (k <= 1) return a; const o = []; for (let i = 0; i < a.length; i += 2 * k) o.push(a[i], a[i + 1]); return o; };
    return { pts: sub(pts, stride), offs: sub(offs, stride * 3), tw, th };
  }
  function score(map, W, H, pts, ox, oy, offs) {
    let hit = 0, bad = 0, n = 0, sp = 0, no = 0;
    for (let i = 0; i < pts.length; i += 2) {
      const x = ox + pts[i], y = oy + pts[i + 1];
      if (x < 0 || y < 0 || x >= W || y >= H) { n++; continue; }
      const v = map[y * W + x]; if (v === 1) hit++; else if (v === 2) bad++; n++;
    }
    if (offs) for (let i = 0; i < offs.length; i += 2) {
      const x = ox + offs[i], y = oy + offs[i + 1];
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      no++; if (map[y * W + x] === 1) sp++;
    }
    const spill = no ? sp / no : 0;
    return { hit: hit / n, bad: bad / n, spill, s: (hit - 2 * bad) / n - spill };
  }
  const thresholds = (mark) => mark.kind === 'faint' ? { hit: 0.3, bad: 0.12, spill: 0.35 } : { hit: 0.5, bad: 0.2, spill: 0.3 };

  function search(mark, img) {
    const cls = classifier(mark);
    const work = downscale(img, mark.kind === 'faint' ? 320 : 640);
    const map = classMap(work, cls);
    const base = work.w / mark.refWidth;
    let best = null;
    for (const sc of [0.94, 0.97, 1, 1.03, 1.06]) {
      const s = base * sc; const { pts, offs, tw, th } = points(mark, s, 3);
      if (tw > work.w || th > work.h || pts.length < 6) continue;
      let xs = 0, xe = work.w - tw;
      if (mark.restrictX) { const cx = Math.round(mark.x * s); xs = Math.max(0, cx - Math.round(0.05 * work.w)); xe = Math.min(work.w - tw, cx + Math.round(0.05 * work.w)); }
      for (let y = 0; y <= work.h - th; y += 2) for (let x = xs; x <= xe; x += 2) {
        const r = score(map, work.w, work.h, pts, x, y, offs);
        if (!best || r.s > best.s) best = { ...r, x, y, scl: s, sc };
      }
    }
    if (!best) return null;
    // refine on the work grid with all points
    let ref = null;
    for (const sc of [best.sc - 0.015, best.sc, best.sc + 0.015]) {
      const s = base * sc; const { pts, offs } = points(mark, s, 1);
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const r = score(map, work.w, work.h, pts, best.x + dx, best.y + dy, offs);
        if (!ref || r.s > ref.s) ref = { ...r, x: best.x + dx, y: best.y + dy, scl: s, sc };
      }
    }
    const th = thresholds(mark);
    if (ref.hit < th.hit || ref.bad > th.bad || ref.spill > th.spill) return null;
    // refine at full resolution
    const f = work.f;
    const full = { w: img.width, h: img.height, d: img.data };
    const pad = Math.ceil(f) + 2;
    const sFull = ref.scl * f; const tpl = mark.tpl;
    const rx0 = Math.max(0, Math.floor(ref.x * f) - pad), ry0 = Math.max(0, Math.floor(ref.y * f) - pad);
    const rx1 = Math.min(img.width, Math.ceil(ref.x * f + tpl.w * sFull * 1.03) + pad), ry1 = Math.min(img.height, Math.ceil(ref.y * f + tpl.h * sFull * 1.03) + pad);
    const sub = { w: rx1 - rx0, h: ry1 - ry0, d: new Uint8ClampedArray((rx1 - rx0) * (ry1 - ry0) * 4) };
    for (let y = ry0; y < ry1; y++) sub.d.set(img.data.subarray((y * img.width + rx0) * 4, (y * img.width + rx1) * 4), (y - ry0) * sub.w * 4);
    const fmap = classMap(sub, cls);
    let fin = null;
    for (const k of [-0.012, -0.006, 0, 0.006, 0.012]) {
      const s = sFull * (1 + k); const P = points(mark, s, 1); const stride = Math.max(1, Math.round(P.pts.length / 2 / 15000));
      const Q = stride > 1 ? points(mark, s, stride) : P; const pts = Q.pts;
      for (let dy = -pad; dy <= pad; dy++) for (let dx = -pad; dx <= pad; dx++) {
        const ox = Math.round(ref.x * f) + dx - rx0, oy = Math.round(ref.y * f) + dy - ry0;
        const r = score(fmap, sub.w, sub.h, pts, ox, oy, Q.offs);
        if (!fin || r.s > fin.s) fin = { ...r, x: ox + rx0, y: oy + ry0, scl: s };
      }
    }
    return { id: mark.id, x: fin.x, y: fin.y, scale: fin.scl, hit: fin.hit, bad: fin.bad, spill: fin.spill };
  }

  function place(mark, det, W, H) {
    const { pts } = points(mark, det.scale, 1); const m = new Uint8Array(W * H);
    for (let i = 0; i < pts.length; i += 2) { const x = det.x + pts[i], y = det.y + pts[i + 1]; if (x >= 0 && y >= 0 && x < W && y < H) m[y * W + x] = 1; }
    return m;
  }
  function dilate(m, w, h, r) {
    if (!r) return m; const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let v = 0; for (let k = -r; k <= r && !v; k++) { const xx = x + k; if (xx >= 0 && xx < w && m[y * w + xx]) v = 1; } tmp[y * w + x] = v; }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let v = 0; for (let k = -r; k <= r && !v; k++) { const yy = y + k; if (yy >= 0 && yy < h && tmp[yy * w + x]) v = 1; } out[y * w + x] = v; }
    return out;
  }

  function erode(m, w, h, r) { const inv = new Uint8Array(w * h); for (let i = 0; i < w * h; i++) inv[i] = m[i] ? 0 : 1; const g = dilate(inv, w, h, r); for (let i = 0; i < w * h; i++) inv[i] = g[i] ? 0 : 1; return inv; }
  function blur(m, w, h, r) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h), n = 2 * r + 1;
    for (let y = 0; y < h; y++) { let acc = 0; for (let x = -r; x <= r; x++) acc += x >= 0 && x < w ? m[y * w + x] : 0;
      for (let x = 0; x < w; x++) { tmp[y * w + x] = acc / n; const a = x - r, b = x + r + 1; if (a >= 0) acc -= m[y * w + a]; if (b < w) acc += m[y * w + b]; } }
    for (let x = 0; x < w; x++) { let acc = 0; for (let y = -r; y <= r; y++) acc += y >= 0 && y < h ? tmp[y * w + x] : 0;
      for (let y = 0; y < h; y++) { out[y * w + x] = acc / n; const a = y - r, b = y + r + 1; if (a >= 0) acc -= tmp[a * w + x]; if (b < h) acc += tmp[b * w + x]; } }
    return out;
  }

  // Remove a detected mark. Returns the mask of the area it may have changed.
  function remove(img, mark, det, core, dbg) {
    const W = img.width, H = img.height, d = img.data;
    const m = place(mark, det, W, H);
    if (mark.kind === 'solid') {
      // every pixel near the template that leans toward the mark colour (incl. soft edges) is part of the mark
      const near = dilate(m, W, H, Math.max(3, Math.round(6 * det.scale)));
      const [c0, c1, c2] = mark.color, [b0, b1, b2] = mark.bg;
      const v0 = c0 - b0, v1 = c1 - b1, v2 = c2 - b2, vv = v0 * v0 + v1 * v1 + v2 * v2 || 1, tol = Math.max(30, 0.25 * Math.sqrt(vv));
      const sel = new Uint8Array(W * H);
      for (let i = 0; i < W * H; i++) {
        if (!near[i]) continue; if (m[i]) { sel[i] = 1; continue; }
        const p = i * 4, p0 = d[p] - b0, p1 = d[p + 1] - b1, p2 = d[p + 2] - b2;
        const t = (p0 * v0 + p1 * v1 + p2 * v2) / vv, q0 = p0 - t * v0, q1 = p1 - t * v1, q2 = p2 - t * v2;
        if ((t >= 0.03 && Math.sqrt(q0 * q0 + q1 * q1 + q2 * q2) <= tol) || Math.abs(p0) + Math.abs(p1) + Math.abs(p2) <= 18) sel[i] = 1;
      }
      const area = dilate(sel, W, H, 1);
      // if the mark sits on plain background, fill with that colour; otherwise rebuild from surroundings
      const ring = dilate(area, W, H, 3); const rc = [[], [], []]; let plain = 0, tot = 0;
      for (let i = 0; i < W * H; i++) if (ring[i] && !area[i]) { const p = i * 4; tot++; for (let c = 0; c < 3; c++) rc[c].push(d[p + c]); if (Math.abs(d[p] - b0) + Math.abs(d[p + 1] - b1) + Math.abs(d[p + 2] - b2) <= 18) plain++; }
      if (tot && plain / tot >= 0.97) {
        const fill = rc.map((a) => { a.sort((x, y) => x - y); return a[a.length >> 1]; });
        for (let i = 0; i < W * H; i++) if (area[i]) { const p = i * 4; d[p] = fill[0]; d[p + 1] = fill[1]; d[p + 2] = fill[2]; }
      } else core.inpaint(img, area);
      return area;
    }
    const area = dilate(m, W, H, Math.max(2, Math.round(3 * det.scale)));
    const cls = classifier(mark);
    // estimate this image's tint from watermark pixels over white
    const e = [[], [], []];
    for (let i = 0; i < W * H; i += 3) if (m[i] && cls(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]) === 1) for (let c = 0; c < 3; c++) e[c].push(255 - d[i * 4 + c]);
    const med = (a) => { if (a.length < 50) return null; a.sort((x, y) => x - y); return a[a.length >> 1]; };
    const tint = e.every((a) => a.length >= 50) ? e.map(med) : mark.tint;
    // learn this image's watermark strength and colour from pixel pairs just inside / just outside the letters
    const a = mark.alpha; const Wc = tint.map((t) => 255 - t / a), ac = [a, a, a];
    const k = Math.max(3, Math.round(5 * det.scale)) + 3;
    const sx = [[], [], []], sy = [[], [], []];
    const soft0 = blur(erode(m, W, H, 1), W, H, 1);
    for (let y = 1; y < H - 1; y++) for (let x = k + 1; x < W - k - 1; x++) {
      const i = y * W + x; if (soft0[i] < 0.999 || !m[i]) continue;
      for (const o of [-k, k]) {
        const j = i + o; if (area[j]) continue;
        let smooth = true;
        for (const q of [i, j]) for (let c = 0; c < 3 && smooth; c++) if (Math.abs(d[q * 4 + c] - d[(q + 1) * 4 + c]) > 4 || Math.abs(d[q * 4 + c] - d[(q - 1) * 4 + c]) > 4 || Math.abs(d[q * 4 + c] - d[(q + W) * 4 + c]) > 4) smooth = false;
        if (!smooth) continue;
        for (let c = 0; c < 3; c++) { sx[c].push(d[j * 4 + c]); sy[c].push(d[i * 4 + c] - d[j * 4 + c]); }
      }
    }
    if (sx[0].length > 200) {
      const fit = (X, Y) => { // robust line fit Y = A + B X
        let n = X.length, mx = 0, my = 0; for (let i = 0; i < n; i++) { mx += X[i]; my += Y[i]; } mx /= n; my /= n;
        let sxx = 0, sxy = 0; for (let i = 0; i < n; i++) { sxx += (X[i] - mx) ** 2; sxy += (X[i] - mx) * (Y[i] - my); }
        return sxx > n * 25 ? { B: sxy / sxx, A: my - (sxy / sxx) * mx } : null;
      };
      const fits = [0, 1, 2].map((c) => fit(sx[c], sy[c]));
      // per channel: I_in = A + (1 + B) * J  ->  equivalent alpha = -B, colour = A / alpha
      fits.forEach((f, c) => { if (f && -f.B > 0.02 && -f.B < 0.4) { ac[c] = -f.B; Wc[c] = f.A / ac[c]; } });
    }
    const [d0, d1, d2] = tint; const dd = d0 * d0 + d1 * d1 + d2 * d2 || 1;
    const soft = soft0; if (dbg) { dbg.a = ac.map((v) => v.toFixed(3)).join(','); dbg.W = Wc.map(Math.round).join(','); }
    for (let i = 0; i < W * H; i++) {
      if (!area[i]) continue;
      const p = i * 4, r = d[p], g = d[p + 1], b = d[p + 2];
      const e0 = 255 - r, e1 = 255 - g, e2 = 255 - b;
      if (e0 <= 1 && e1 <= 1 && e2 <= 1) continue;
      const t = (e0 * d0 + e1 * d1 + e2 * d2) / dd;
      const q0 = e0 - t * d0, q1 = e1 - t * d1, q2 = e2 - t * d2;
      if (t > 0 && t <= 1.6 && q0 * q0 + q1 * q1 + q2 * q2 <= 36) { d[p] = 255; d[p + 1] = 255; d[p + 2] = 255; continue; } // watermark over white
      if (soft[i] > 0.003) for (let c = 0; c < 3; c++) { const al = ac[c] * soft[i]; d[p + c] = (d[p + c] - al * Wc[c]) / (1 - al); } // watermark over content: reverse the blend
    }
    return area;
  }

  // Learn a solid mark from a box the user drew around it.
  function learnSolid(img, box, name) {
    const W = img.width, H = img.height, d = img.data;
    const x0 = Math.max(0, Math.floor(box.x * W)), y0 = Math.max(0, Math.floor(box.y * H));
    const x1 = Math.min(W, Math.ceil((box.x + box.w) * W)), y1 = Math.min(H, Math.ceil((box.y + box.h) * H));
    const bw = x1 - x0, bh = y1 - y0; if (bw < 6 || bh < 6) return null;
    // background = median colour of the box border
    const border = [[], [], []];
    for (let x = x0; x < x1; x++) for (const y of [y0, y1 - 1]) for (let c = 0; c < 3; c++) border[c].push(d[(y * W + x) * 4 + c]);
    for (let y = y0; y < y1; y++) for (const x of [x0, x1 - 1]) for (let c = 0; c < 3; c++) border[c].push(d[(y * W + x) * 4 + c]);
    const bg = border.map((a) => { a.sort((p, q) => p - q); return a[a.length >> 1]; });
    // mark colour = median of the pixels most different from the background
    const diffs = [];
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const p = (y * W + x) * 4; diffs.push([Math.hypot(d[p] - bg[0], d[p + 1] - bg[1], d[p + 2] - bg[2]), p]); }
    diffs.sort((p, q) => q[0] - p[0]);
    if (!diffs.length || diffs[0][0] < 25) return null;
    const top = diffs.slice(0, Math.max(5, Math.floor(diffs.length * 0.08)));
    const color = [0, 1, 2].map((c) => { const a = top.map((t) => d[t[1] + c]).sort((p, q) => p - q); return a[a.length >> 1]; });
    const mark = { id: 'user-' + Date.now(), name: name || 'My mark', kind: 'solid', builtin: false, refWidth: W, x: x0, restrictX: false, color, bg };
    const cls = classifier(mark);
    const tm = new Uint8Array(bw * bh); let on = 0;
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) { const p = ((y + y0) * W + x + x0) * 4; if (cls(d[p], d[p + 1], d[p + 2]) === 1) { tm[y * bw + x] = 1; on++; } }
    if (on < 20) return null;
    mark.tpl = pack(tm, bw, bh);
    return mark;
  }

  const api = { classifier, classMap, points, score, downscale, search, remove, place, learnSolid, unpack, dilate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.MarkMatcher = api;
})(typeof self !== 'undefined' ? self : this);
