/* file-relay uploader: chunked, resumable, many files / folders.
   Presentation: air waybill — every file is a manifest line item. */
'use strict';

const CHUNK = 8 * 1024 * 1024;      // 8 MB per chunk
const CONCURRENCY = 3;              // files uploading at once

const LS_UPLOADS = 'relay:uploads'; // id -> {token,listId,name,size}
const LS_LIST = 'relay:list';       // {listId, listToken, ts}

const $ = (s) => document.querySelector(s);
const els = {
  drop: $('#drop'), fileInput: $('#fileInput'), folderInput: $('#folderInput'),
  items: $('#items'), listLink: $('#listLink'), sessionStat: $('#sessionStat'),
  controls: $('#controls'),
};

/* ---------- persistent state ---------- */
function loadJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function saveJSON(key, v) { localStorage.setItem(key, JSON.stringify(v)); }

let uploads = loadJSON(LS_UPLOADS, {}); // server-side-resumable index

// The batch token authorizes appending to an existing batch. Without it the
// server issues a fresh batch, so it has to be kept alongside the id.
// A batch is only reused to resume unfinished uploads; a new transfer starts a
// fresh batch so an earlier recipient's manifest never changes.
function loadList() {
  const s = loadJSON(LS_LIST, null);
  const resumable = Object.keys(uploads).length > 0;
  if (resumable && s && s.listId && s.listToken &&
      Date.now() - (s.ts || 0) < 30 * 24 * 3600e3) {
    return { listId: s.listId, listToken: s.listToken, ts: s.ts || 0 };
  }
  return newSession();
}
function newSession() {
  const state = {
    listId: crypto.randomUUID().replaceAll('-', '').slice(0, 16),
    listToken: '', ts: Date.now(),
  };
  saveJSON(LS_LIST, state);
  uploads = {};
  saveJSON(LS_UPLOADS, uploads);
  return state;
}
function adoptList(j) {
  // The server may hand back a different batch (no/expired token).
  batch = { listId: j.listId, listToken: j.listToken || '', ts: Date.now() };
  listId = batch.listId;
  saveJSON(LS_LIST, batch);
  markBatch();
}
function remember(u) { uploads[u.id] = { token: u.token, listId: u.listId, name: u.name, size: u.size }; saveJSON(LS_UPLOADS, uploads); }

/* ---------- state ---------- */
let batch = loadList();
let listId = batch.listId;
let batchDelivered = false;   // a finished batch is never appended to again
let running = 0;
const queue = [];      // {file, id, paused, done, started, loaded, received, retried, no}
const HISTORY = {};    // key -> item (for hold/resume/void buttons)

/* ---------- ui ---------- */
function fmt(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + ' GB';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + ' MB';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + ' KB';
  return n + ' B';
}
function escapeHtml(s) { return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

const STAMPS = {
  queued: ['Queued', 'queued'],
  transit: ['In transit', 'transit'],
  hold: ['Hold', 'hold'],
  delivered: ['Delivered', 'delivered'],
  failed: ['Refused', 'failed'],
  quarantined: ['Quarantined', 'quarantined'],
};

function makeItem(q, resumed) {
  const li = document.createElement('li');
  li.className = 'item';
  li.innerHTML = `
    <span class="no">${q.no}</span>
    <span class="name">${escapeHtml(q.file.name)}</span>
    <span class="size">${fmt(q.file.size)}</span>
    <span class="stampslot"><span class="stamp ${STAMPS.queued[1]}">${STAMPS.queued[0]}</span></span>
    <div class="ruler"><i></i></div>
    <span class="meter dim">${resumed ? 're-entry — checking progress' : 'awaiting carriage'}</span>
    <div class="links"></div>
    <span class="btns"></span>`;
  els.items.appendChild(li);
  return li;
}

function setItem(q, o) {
  const li = q.item;
  if (o.stamp) li.querySelector('.stamp').className = 'stamp ' + STAMPS[o.stamp][1];
  if (o.stamp) li.querySelector('.stamp').textContent = STAMPS[o.stamp][0];
  if (o.pct !== undefined) li.querySelector('.ruler i').style.width = ((o.pct || 0) * 100).toFixed(1) + '%';
  if (o.meter !== undefined) li.querySelector('.meter').textContent = o.meter;
  li.classList.toggle('done', !!o.done);
  li.classList.toggle('failed', !!o.err);
  li.classList.toggle('paused', !!o.paused);
  if (o.links !== undefined) li.querySelector('.links').innerHTML = o.links;
  if (o.btns !== undefined) li.querySelector('.btns').innerHTML = o.btns;
}

function linksFor(id) {
  const here = location.origin + '/d/' + id;
  return `release: <a href="${here}" target="_blank" rel="noopener">${here}</a>
          <button class="small" data-copy="${here}">Copy</button>`;
}
function btnsFor(q, st) {
  // q.key contains a NUL separator; NUL is replaced by U+FFFD when parsed back
  // out of an HTML attribute, so encode it to keep HISTORY lookups working.
  const k = encodeURIComponent(q.key);
  if (st === 'uploading') return `<button class="small" data-act="pause" data-k="${k}">Hold</button>`;
  if (st === 'paused') return `<button class="small" data-act="resume" data-k="${k}">Resume</button>`;
  if (st === 'done') return `<button class="small" data-act="cancel" data-k="${k}">Void</button>`;
  if (st === 'quarantined') return `<button class="small" data-act="release" data-k="${k}">Release</button>`;
  return '';
}

function updateSession() {
  const n = queue.length;
  els.controls.classList.toggle('hidden', n === 0);
  let up = 0, bytes = 0, size = 0;
  for (const q of queue) { size += q.file.size; if (q.done) up++; bytes += q.loaded; }
  els.sessionStat.textContent = n > 0 ? `Items ${up}/${n} · Weight ${fmt(bytes)} / ${fmt(size)}` : '';
  const allDone = n > 0 && up === n;
  els.listLink.classList.toggle('hidden', !allDone);
  els.listLink.innerHTML = allDone
    ? `<span class="stamp transit">Duplicate</span>
       <a href="/l/${listId}" target="_blank" rel="noopener">${helpHost()}/l/${listId}</a>
       <button class="small" id="copyList">Copy</button>`
    : '';
}
function helpHost() { return location.host; }

/* ---------- upload engine ---------- */
function schedule() {
  while (running < CONCURRENCY) {
    const next = queue.find((q) => !q.done && !q.paused && !q.running);
    if (!next) break;
    next.running = true;
    running++;
    uploadItem(next).finally(() => { running--; next.running = false; schedule(); });
  }
}

// Init is serialized so concurrent files in one batch adopt the same listToken
// instead of each racing off and creating its own batch.
let initLock = Promise.resolve();
function initUpload(q) {
  const run = initLock.then(() => doInit(q), () => doInit(q));
  initLock = run.catch(() => {});
  return run;
}
async function doInit(q) {
  const body = JSON.stringify({ name: q.file.name, size: q.file.size, listId, listToken: batch.listToken });
  const r = await fetch('/api/init', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...passHeaders() },
    body,
  });
  if (r.status === 401) { passPrompt(); return doInit(q); }
  if (!r.ok) throw new Error('init failed: ' + r.status);
  const j = await r.json();
  adoptList(j);
  q.id = j.id; q.token = j.token; q.quarantined = !!j.quarantined;
  remember({ id: j.id, token: j.token, listId: j.listId, name: q.file.name, size: q.file.size });
  updateSession();
  return j;
}

async function uploadItem(q) {
  let received = q.received || 0;

  if (q.id) {
    // resuming a remembered id: confirm state, or re-init if gone
    try {
      const st = await fetch('/api/status/' + q.id);
      if (!st.ok) q.id = null;
      else {
        const j = await st.json();
        received = Math.max(received, j.received);
      }
    } catch { /* network hiccup; chunk loop will retry */ }
  }
  if (!q.id) {
    try { await initUpload(q); }
    catch (e) { return fail(q, e); }
  }

  q.received = received;
  setItem(q, { stamp: 'transit', meter: 'in transit', btns: btnsFor(q, 'uploading') });
  q.started = performance.now();

  while (q.received < q.file.size && !q.paused) {
    const off = q.received;
    const blob = q.file.slice(off, Math.min(off + CHUNK, q.file.size));

    let r;
    try {
      r = await fetch('/api/chunk/' + q.id, {
        method: 'PUT',
        headers: { 'x-offset': String(off), 'x-token': q.token, ...passHeaders() },
        body: blob,
      });
    } catch { r = null; }

    if (!r || !r.ok) {
      if (r && r.status === 401) { passFailed(); continue; }
      if (r && r.status === 404) { q.id = null; q.received = 0; return uploadItem(q).then(() => {}); }
      q.retried = (q.retried || 0) + 1;
      if (q.retried > 6) return fail(q, r ? new Error('HTTP ' + r.status) : new Error('network error'));
      setItem(q, { stamp: 'hold', meter: `retrying in ${2 * q.retried}s (attempt ${q.retried})` });
      await sleep(2000 * q.retried);
      // resync with server
      try {
        const st = await fetch('/api/status/' + q.id);
        if (st.ok) q.received = (await st.json()).received;
      } catch {}
      continue;
    }

    const j = await r.json();
    q.retried = 0;
    q.received = Math.min(j.received, q.file.size);
    q.loaded = q.received;
    if (j.quarantined !== undefined) q.quarantined = !!j.quarantined;
    paint(q);
  }

  if (q.paused) { setItem(q, { stamp: 'hold', paused: true, meter: 'held — ' + pctText(q), btns: btnsFor(q, 'paused') }); return; }

  q.done = true;
  batchDelivered = true;
  delete uploads[q.id];
  saveJSON(LS_UPLOADS, uploads);
  const stamp = q.quarantined ? 'quarantined' : 'delivered';
  const meter = q.quarantined ? 'quarantined — awaiting release' : 'delivered · ' + fmt(q.received);
  const btns = q.quarantined ? btnsFor(q, 'quarantined') : btnsFor(q, 'done');
  setItem(q, {
    done: true, stamp, pct: 1,
    meter, links: q.quarantined ? '' : linksFor(q.id),
    btns,
  });
  updateSession();
}

function pctText(q) { return q.file.size ? Math.round((q.received / q.file.size) * 100) + '%' : '0%'; }

function fail(q, err) {
  setItem(q, {
    err: true, stamp: 'failed', pct: q.received / q.file.size,
    meter: 'refused by carrier',
    links: `<span class="error-line">failed: ${escapeHtml(String(err.message || err))}</span>`,
    btns: '',
  });
  updateSession();
}

function paint(q) {
  const pct = q.file.size ? q.received / q.file.size : 1;
  const speed = (performance.now() - q.started) > 300
    ? fmt(q.received / ((performance.now() - q.started) / 1000)) + '/s' : '';
  setItem(q, { pct, meter: `${Math.round(pct * 100)}% · ${fmt(q.received)}${speed ? ' · ' + speed : ''}` });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- optional shared password (uploader side) ---------- */
function getPass() {
  let p = sessionStorage.getItem('relay:pass');
  if (p === null) {
    p = prompt('This server requires a shipper password. Ask the operator, or leave empty:') || '';
    sessionStorage.setItem('relay:pass', p);
  }
  return p;
}
// Only send a stored password; never block on a prompt unless the server asks (401).
function passHeaders() {
  const p = sessionStorage.getItem('relay:pass');
  return p ? { 'x-relay-pass': p } : {};
}
function passFailed() { sessionStorage.removeItem('relay:pass'); }
function passPrompt() { sessionStorage.removeItem('relay:pass'); getPass(); }

/* ---------- adding files ---------- */
function addFiles(files) {
  // A finished batch belongs to an earlier transfer. Later files go on a new
  // waybill so the recipient of the old manifest never sees them.
  if (batchDelivered && !queue.some((q) => !q.done) && Object.keys(uploads).length === 0) {
    batch = newSession();
    listId = batch.listId;
    batchDelivered = false;
    markBatch();
    updateSession();
  }
  els.controls.classList.remove('hidden');
  for (const file of files) {
    const key = file.name + '\0' + file.size;
    if (HISTORY[key] || queue.some((q) => q.file === file)) continue;
    const q = { file, paused: false, done: false, received: 0, loaded: 0, key, no: String(els.items.children.length + 1).padStart(3, '0') };
    q.item = makeItem(q, false);
    HISTORY[key] = q;
    // resume from a previous visit if we have a token for this name+size in this batch
    const entry = Object.entries(uploads).find(([, u]) => u.name === file.name && u.size === file.size && u.listId === listId);
    if (entry) { q.id = entry[0]; q.token = entry[1].token; q.reentry = true; }
    queue.push(q);
    if (q.reentry) setItem(q, { stamp: 'transit', meter: 're-entry — checking progress' });
    else setItem(q, { stamp: 'queued', meter: 'awaiting carriage' });
  }
  updateSession();
  schedule();
}

/* ---------- events ---------- */
els.drop.addEventListener('dragover', (e) => { e.preventDefault(); els.drop.classList.add('over'); });
els.drop.addEventListener('dragleave', () => els.drop.classList.remove('over'));
els.drop.addEventListener('drop', (e) => { e.preventDefault(); els.drop.classList.remove('over'); addFiles([...e.dataTransfer.files]); });

$('#pickFiles').onclick = () => els.fileInput.click();
$('#pickFolder').onclick = () => els.folderInput.click();
els.fileInput.onchange = () => { addFiles([...els.fileInput.files]); els.fileInput.value = ''; };
els.folderInput.onchange = () => { addFiles([...els.folderInput.files]); els.folderInput.value = ''; };

$('#pauseAll').onclick = () => queue.forEach((q) => { if (!q.done) q.paused = true; });
$('#resumeAll').onclick = () => { queue.forEach((q) => { if (!q.done) q.paused = false; }); schedule(); };

$('#newSession').onclick = () => {
  batch = newSession();
  listId = batch.listId;
  batchDelivered = false;
  queue.length = 0;
  running = 0;
  els.items.innerHTML = '';
  markBatch();
  updateSession();
};

document.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.act) {
    const q = HISTORY[decodeURIComponent(b.dataset.k)];
    if (!q) return;
    if (b.dataset.act === 'pause') { q.paused = true; setItem(q, { stamp: 'hold', paused: true, meter: 'held — ' + pctText(q), btns: btnsFor(q, 'paused') }); }
    if (b.dataset.act === 'resume') { q.paused = false; setItem(q, { stamp: 'transit', meter: 're-entry — checking progress', btns: '' }); schedule(); }
    if (b.dataset.act === 'cancel') {
      q.paused = true; q.done = true;
      q.item.remove();
      queue.splice(queue.indexOf(q), 1);
      if (q.id && uploads[q.id]) {
        fetch('/api/files/' + q.id, { method: 'DELETE', headers: { 'x-token': q.token } }).catch(() => {});
        delete uploads[q.id];
        saveJSON(LS_UPLOADS, uploads);
      }
      updateSession();
    }
    if (b.dataset.act === 'release') {
      let admin = sessionStorage.getItem('relay:admin');
      if (admin === null) {
        admin = prompt('Operator secret (RELAY_ADMIN) to release this item:') || '';
        sessionStorage.setItem('relay:admin', admin);
      }
      fetch('/api/release/' + q.id, { method: 'POST', headers: { 'x-relay-admin': admin } })
        .then((r) => {
          if (r.status === 403) {
            sessionStorage.removeItem('relay:admin');
            setItem(q, { meter: 'release refused — wrong operator secret' });
            return null;
          }
          return r.json();
        })
        .then((j) => {
          if (!j || !j.ok) return;
          q.quarantined = false;
          setItem(q, {
            stamp: 'delivered', meter: 'delivered · ' + fmt(q.received),
            links: linksFor(q.id), btns: btnsFor(q, 'done'),
          });
          updateSession();
        })
        .catch(() => {});
    }
  }
  if (b.dataset.copy) {
    navigator.clipboard.writeText(b.dataset.copy).then(() => { b.textContent = 'Copied!'; setTimeout(() => (b.textContent = 'Copy'), 1200); });
  }
  if (b.id === 'copyList') {
    navigator.clipboard.writeText(location.origin + '/l/' + listId).then(() => { b.textContent = 'Copied!'; setTimeout(() => (b.textContent = 'Copy'), 1200); });
  }
  if (b.id === 'themeToggle') {
    const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('relay:theme', t); } catch {}
    b.textContent = t === 'dark' ? 'Day' : 'Night';
  }
});

/* ---------- waybill header ---------- */
function markBatch() {
  $('#batchNo').textContent = listId.toUpperCase();
  $('#barNo').textContent = listId.toUpperCase();
}
markBatch();
// sync the day/night label with the theme the page actually booted into
$('#themeToggle').textContent = document.documentElement.dataset.theme === 'dark' ? 'Day' : 'Night';
updateSession();
