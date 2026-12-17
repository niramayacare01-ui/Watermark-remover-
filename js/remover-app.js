(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const worker = new Worker('js/remover-worker.js');
  const state = { items: [], groups: [], perImage: new Map(), boxes: [], current: null, results: new Map(), busy: false, marks: [] };
  const LS_KEY = 'wm-remover-marks-v1';
  const saved = (() => { try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch (e) { return {}; } })();
  function saveMarks() {
    try { localStorage.setItem(LS_KEY, JSON.stringify({ disabled: state.marks.filter((m) => !m.enabled).map((m) => m.id), user: state.marks.filter((m) => !m.builtin).map((m) => m.data) })); } catch (e) { /* storage full or blocked */ }
  }
  let nextId = 1;

  // ---------- upload ----------
  const drop = $('drop'), input = $('file-input');
  input.addEventListener('change', () => addFiles(input.files));
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));
  $('clear-btn').addEventListener('click', () => {
    if (state.busy) return;
    state.items.forEach((it) => URL.revokeObjectURL(it.url));
    state.results.forEach((r) => URL.revokeObjectURL(r.url));
    Object.assign(state, { items: [], groups: [], boxes: [], current: null, results: new Map() });
    input.value = ''; render();
  });

  function addFiles(list) {
    if (state.busy) return;
    const files = [...list].filter((f) => /^image\/(png|jpeg|webp)$/.test(f.type));
    if (!files.length) { alert('Please choose JPG, PNG or WebP images.'); return; }
    for (const f of files) state.items.push({ id: nextId++, file: f, url: URL.createObjectURL(f), name: f.name });
    state.results.forEach((r) => URL.revokeObjectURL(r.url)); state.results = new Map();
    input.value = '';
    analyze();
  }

  // ---------- worker plumbing ----------
  let pending = null;
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'progress') showProgress(m.phase, m.done, m.total);
    else if (m.type === 'analyzed') { state.groups = m.groups; state.perImage = new Map(m.perImage.map((p) => [p.id, p])); maskCache.clear(); hideProgress(); state.busy = false; if (!state.current && state.items.length) state.current = state.items[0].id; render(); }
    else if (m.type === 'builtins') {
      const dis = new Set(saved.disabled || []);
      state.marks = m.marks.map((b) => ({ id: b.id, name: b.name, builtin: true, enabled: !dis.has(b.id) }))
        .concat((saved.user || []).map((u) => ({ id: u.id, name: u.name, builtin: false, enabled: !dis.has(u.id), data: u })));
      marksReady = true; renderMarks();
      if (analyzeQueued) { analyzeQueued = false; analyze(); }
    }
    else if (m.type === 'learned') {
      state.busy = false; hideProgress();
      if (!m.mark) { alert('Could not pick out a mark in that box. Draw the box tightly around a logo that stands out from its background.'); render(); return; }
      state.marks.push({ id: m.mark.id, name: m.mark.name, builtin: false, enabled: true, data: m.mark });
      state.boxes.pop(); saveMarks(); renderMarks(); analyze();
    }
    else if (m.type === 'processed' || m.type === 'error') { if (pending) { const p = pending; pending = null; p(m); } else if (m.type === 'error') { hideProgress(); state.busy = false; alert('Something went wrong: ' + m.message); render(); } }
  };
  const call = (msg) => new Promise((res) => { pending = res; worker.postMessage(msg); });

  let marksReady = false, analyzeQueued = false;
  function analyze() {
    state.busy = true; state.groups = []; render();
    showProgress('Reading images', 0, state.items.length);
    if (!marksReady) { analyzeQueued = true; return; } // wait until the list of known marks has loaded
    worker.postMessage({ type: 'analyze', items: state.items.map((it) => ({ id: it.id, file: it.file })), marks: state.marks.filter((m) => m.enabled).map((m) => m.builtin ? { id: m.id, builtin: true } : m.data) });
  }

  // ---------- progress ----------
  function showProgress(phase, done, total) {
    $('progress').hidden = false; $('progress-phase').textContent = phase + '…';
    $('progress-count').textContent = total ? `${done} of ${total}` : '';
    $('progress-bar').style.width = total ? (100 * done / total) + '%' : '0%';
  }
  function hideProgress() { $('progress').hidden = true; }

  // ---------- review stage ----------
  const img = $('stage-img'), canvas = $('stage-canvas'), ctx = canvas.getContext('2d');
  const groupOf = (id) => state.groups.find((g) => g.ids.includes(id));
  const maskCache = new Map();
  function maskCanvas(id) {
    if (maskCache.has(id)) return maskCache.get(id);
    const g = groupOf(id), p = state.perImage.get(id);
    const layers = [g && g.mask, p && p.preview].filter(Boolean);
    if (!layers.length) { maskCache.set(id, null); return null; }
    const W = Math.max(...layers.map((l) => l.w)), H = Math.max(...layers.map((l) => l.h));
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const cx = c.getContext('2d'); const out = cx.createImageData(W, H);
    for (const l of layers) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (!l.data[Math.floor(y * l.h / H) * l.w + Math.floor(x * l.w / W)]) continue;
      const o = (y * W + x) * 4; out.data[o] = 230; out.data[o + 1] = 30; out.data[o + 2] = 60; out.data[o + 3] = 160;
    }
    cx.putImageData(out, 0, 0); maskCache.set(id, c); return c;
  }
  function drawStage() {
    const r = img.getBoundingClientRect(); if (!r.width) return;
    canvas.width = Math.round(r.width * devicePixelRatio); canvas.height = Math.round(r.height * devicePixelRatio);
    canvas.style.width = r.width + 'px'; canvas.style.height = r.height + 'px'; canvas.style.left = img.offsetLeft + 'px'; canvas.style.top = img.offsetTop + 'px';
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const W = canvas.width, H = canvas.height;
    if ($('show-mask').checked) {
      const mc = maskCanvas(state.current);
      if (mc) { ctx.imageSmoothingEnabled = false; ctx.drawImage(mc, 0, 0, W, H); }
      // protected areas cut out of the red
      ctx.save(); ctx.globalCompositeOperation = 'destination-out';
      for (const b of visibleBoxes()) if (b.type === 'protect') ctx.fillRect(b.x * W, b.y * H, b.w * W, b.h * H);
      ctx.restore();
    }
    for (const b of visibleBoxes().concat(drag ? [drag] : [])) {
      ctx.lineWidth = 2 * devicePixelRatio;
      if (b.type === 'erase') { ctx.fillStyle = $('show-mask').checked ? 'rgba(230,30,60,.45)' : 'rgba(0,0,0,0)'; ctx.strokeStyle = '#e11d48'; ctx.setLineDash([6 * devicePixelRatio, 4 * devicePixelRatio]); }
      else { ctx.fillStyle = 'rgba(37,99,235,.25)'; ctx.strokeStyle = '#2563eb'; ctx.setLineDash([]); }
      ctx.fillRect(b.x * W, b.y * H, b.w * W, b.h * H); ctx.strokeRect(b.x * W, b.y * H, b.w * W, b.h * H);
    }
  }
  const visibleBoxes = () => state.boxes.filter((b) => !b.only || b.only === state.current);
  img.addEventListener('load', drawStage);
  window.addEventListener('resize', drawStage);
  $('show-mask').addEventListener('change', drawStage);
  $('undo-box').addEventListener('click', () => { state.boxes.pop(); markDirty(); drawStage(); updateLearn(); });
  $('clear-boxes').addEventListener('click', () => { state.boxes = []; markDirty(); drawStage(); updateLearn(); });
  function updateLearn() { const last = state.boxes[state.boxes.length - 1]; $('learn-btn').disabled = state.busy || !last || last.type !== 'erase'; }
  $('learn-btn').addEventListener('click', () => {
    const last = state.boxes[state.boxes.length - 1]; if (!last || last.type !== 'erase' || state.busy) return;
    const name = prompt('Name this mark (for example "Clinic logo"):', 'My logo'); if (name === null) return;
    state.busy = true; render(); showProgress('Learning the mark', 0, 0);
    worker.postMessage({ type: 'learn', id: last.img, box: { x: last.x, y: last.y, w: last.w, h: last.h }, name: name.trim() || 'My logo' });
  });
  function renderMarks() {
    const box = $('mark-list'); box.innerHTML = '';
    for (const mk of state.marks) {
      const row = document.createElement('div'); row.className = 'mark-item';
      const n = [...state.perImage.values()].filter((p) => p.found.includes(mk.id)).length;
      row.innerHTML = `<label><input type="checkbox" ${mk.enabled ? 'checked' : ''}> <span>${escapeHtml(mk.name)}</span></label>` +
        (state.perImage.size && mk.enabled ? `<span class="count">in ${n} of ${state.items.length}</span>` : '') + (mk.builtin ? '' : '<button type="button" title="Forget this mark">Forget</button>');
      row.querySelector('input').addEventListener('change', (e) => { mk.enabled = e.target.checked; saveMarks(); if (state.items.length && !state.busy) analyze(); });
      const del = row.querySelector('button');
      if (del) del.addEventListener('click', () => { if (!confirm(`Forget "${mk.name}"?`)) return; state.marks = state.marks.filter((x) => x !== mk); saveMarks(); renderMarks(); if (state.items.length && !state.busy) analyze(); });
      box.appendChild(row);
    }
  }

  let drag = null, start = null;
  const rel = (e) => { const r = canvas.getBoundingClientRect(); return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }; };
  canvas.addEventListener('pointerdown', (e) => { if (state.busy) return; canvas.setPointerCapture(e.pointerId); start = rel(e); drag = { x: start.x, y: start.y, w: 0, h: 0, type: document.querySelector('input[name=tool]:checked').value, only: $('only-this').checked ? state.current : null, img: state.current }; });
  canvas.addEventListener('pointermove', (e) => { if (!drag) return; const p = rel(e); drag.x = Math.min(start.x, p.x); drag.y = Math.min(start.y, p.y); drag.w = Math.abs(p.x - start.x); drag.h = Math.abs(p.y - start.y); drawStage(); });
  canvas.addEventListener('pointerup', () => { if (drag && drag.w > 0.005 && drag.h > 0.005) { state.boxes.push(drag); markDirty(); } drag = null; drawStage(); updateLearn(); });

  function markDirty() { if (state.results.size) { state.results.forEach((r) => URL.revokeObjectURL(r.url)); state.results = new Map(); renderResults(); $('step-results').hidden = true; } }

  // ---------- run ----------
  $('run-btn').addEventListener('click', async () => {
    if (state.busy || !state.items.length) return;
    state.busy = true; render();
    state.results.forEach((r) => URL.revokeObjectURL(r.url)); state.results = new Map();
    let done = 0, failed = 0;
    for (const it of state.items) {
      showProgress('Removing watermarks', done, state.items.length);
      const m = await call({ type: 'process', id: it.id, boxes: state.boxes, quality: 0.95 });
      if (m.type === 'error') { failed++; state.results.set(it.id, { error: m.message }); }
      else state.results.set(it.id, { blob: m.blob, url: URL.createObjectURL(m.blob), changed: m.changed, name: it.name });
      done++; renderResults();
    }
    showProgress('Removing watermarks', done, state.items.length); setTimeout(hideProgress, 400);
    state.busy = false; render();
    $('step-results').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  $('zip-btn').addEventListener('click', async () => {
    const entries = []; const used = new Set();
    for (const it of state.items) {
      const r = state.results.get(it.id); if (!r || !r.blob) continue;
      let n = r.name, k = 2; while (used.has(n)) n = r.name.replace(/(\.[^.]+)?$/, (ext) => ` (${k++})${ext}`); used.add(n);
      entries.push({ name: n, blob: r.blob });
    }
    const zip = await window.makeZip(entries);
    const a = document.createElement('a'); a.href = URL.createObjectURL(zip); a.download = 'clean-images.zip'; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  });

  // ---------- render ----------
  function render() {
    const n = state.items.length;
    $('file-bar').hidden = !n; $('file-count').textContent = `${n} image${n === 1 ? '' : 's'} added`;
    $('step-review').hidden = !n || !state.groups.length;
    $('run-btn').disabled = state.busy; $('clear-btn').disabled = state.busy; updateLearn();
    $('run-btn').textContent = state.busy && state.groups.length ? 'Working…' : `Remove watermark from all ${n} image${n === 1 ? '' : 's'}`;
    if (!n) { $('step-results').hidden = true; hideProgress(); return; }
    if (!state.groups.length) return;
    // notes
    const notes = $('group-notes'); notes.innerHTML = '';
    const note = (cls, text) => { const p = document.createElement('p'); p.className = 'note ' + cls; p.textContent = text; notes.appendChild(p); };
    const per = [...state.perImage.values()];
    const withMark = per.filter((p) => p.found.length).length;
    const batchFound = state.groups.filter((g) => g.found);
    if (withMark) note('ok', `Found a known mark in ${withMark} of ${n} image${n === 1 ? '' : 's'}. Red shows what will be removed.`);
    for (const g of batchFound) note('ok', g.message);
    const none = per.filter((p) => !p.found.length && !(groupOf(p.id) || {}).found).length;
    if (none) note('warn', `${none} image${none === 1 ? ' has' : 's have'} no mark the tool recognises and will be left unchanged. If one has a mark, draw an Erase box over it.`);
    renderMarks();
    // thumbs
    const th = $('thumbs'); th.innerHTML = '';
    for (const it of state.items) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'thumb' + (it.id === state.current ? ' active' : '');
      b.title = it.name; const pi = state.perImage.get(it.id); const f = (pi ? pi.found.length : 0) + ((groupOf(it.id) || {}).found ? 1 : 0);
      b.innerHTML = `<img src="${it.url}" alt=""><span class="badge ${f ? '' : 'none'}">${f ? '✓ ' + f : 'none'}</span>`;
      b.addEventListener('click', () => { state.current = it.id; render(); });
      th.appendChild(b);
    }
    const cur = state.items.find((i) => i.id === state.current) || state.items[0];
    state.current = cur.id; if (img.src !== cur.url) img.src = cur.url; else drawStage();
    renderResults();
  }

  function renderResults() {
    const box = $('results'); const have = [...state.results.values()].filter((r) => r.blob);
    $('step-results').hidden = !state.results.size;
    box.innerHTML = '';
    let changed = 0;
    for (const it of state.items) {
      const r = state.results.get(it.id); if (!r) continue;
      const card = document.createElement('figure'); card.className = 'result';
      if (r.error) { card.innerHTML = `<div class="err">Could not process this image: ${r.error}</div><figcaption>${escapeHtml(it.name)}</figcaption>`; box.appendChild(card); continue; }
      if (r.changed) changed++;
      card.innerHTML = `<div class="cmp"><img class="after" src="${r.url}" alt="Cleaned ${escapeHtml(it.name)}"><img class="before" src="${it.url}" alt="Original"><span class="tag">Original</span></div>
        <figcaption><span title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</span>${r.changed ? '' : '<em>unchanged</em>'}<a class="btn ghost small" href="${r.url}" download="${escapeHtml(r.name)}">Download</a></figcaption>`;
      const cmp = card.querySelector('.cmp');
      const on = (e) => { e.preventDefault(); cmp.classList.add('show-before'); };
      const off = () => cmp.classList.remove('show-before');
      cmp.addEventListener('pointerdown', on); ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => cmp.addEventListener(ev, off));
      box.appendChild(card);
    }
    $('results-summary').textContent = state.busy ? `Cleaned ${state.results.size} of ${state.items.length}…` : `${changed} of ${state.items.length} images cleaned` + (have.length < state.results.size ? `, ${state.results.size - have.length} failed` : '');
    $('zip-btn').disabled = state.busy || !have.length;
  }
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  worker.postMessage({ type: 'builtins' });
  render();
})();
