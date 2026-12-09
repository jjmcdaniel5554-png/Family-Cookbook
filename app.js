/* Family Cookbook capture app - phone side
 * Version 0.2.1 (Dec 8, 2026): the check screen fits the screen with no page
 * scroll. Phone: photo in the top half, checking in the bottom half, normal
 * phone-size text. Chromebook: both sides fit, the right side scrolls itself.
 * Version 0.2.0 (Dec 7, 2026): adds checking Claude's readings of the cards
 * (phone top/bottom, Chromebook side by side) and the large-print Show view.
 *
 * Everything is saved on the phone first (IndexedDB), then uploaded to the
 * Apps Script back end when there is a connection. Photos go up full size,
 * in 3 MiB chunks, so a weak signal only resends one chunk.
 */
'use strict';

const APP_VERSION = '0.2.1';
const CHUNK_RAW_BYTES = 3 * 1024 * 1024; // must match Code.gs; multiple of 3
const THUMB_PX = 360;
// Cookbook chapters (Italian course order). Value is what goes in the Sheet.
const CHAPTERS = [['', '(choose later)'], ['Basi', 'Basi: sauces, fillings, doughs'],
  ['Antipasti', 'Antipasti: starters'], ['Primi', 'Primi: pasta, soup, risotto'],
  ['Secondi', 'Secondi: meat and fish'], ['Contorni', 'Contorni: vegetables and sides'],
  ['Dolci', 'Dolci: desserts and cookies']];
const KIND_LABEL = { card: 'Recipe card', dish: 'Dish photo', dish_ai: 'AI dish picture',
  person: 'Person', inbox: 'Sort later' };
const SIDE_LABEL = { front: 'Front', back: 'Back', page2: 'Page 2', page3: 'Page 3', page4: 'Page 4' };

/* ------------------------------------------------------------------ */
/* Small helpers                                                        */
/* ------------------------------------------------------------------ */

const $ = (sel, root = document) => root.querySelector(sel);
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v === true) n.setAttribute(k, '');
    else n.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return n;
}
function newId(prefix) {
  const d = new Date();
  const ymd = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  const rnd = Array.from(crypto.getRandomValues(new Uint8Array(5)))
    .map(b => b.toString(36).padStart(2, '0')).join('').slice(0, 8);
  return `${prefix}-${ymd}-${rnd}`;
}
const nowIso = () => new Date().toISOString();
function fmtBytes(n) {
  if (!n && n !== 0) return '';
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}
const urlCache = new Map();
function blobUrl(key, blob) {
  if (!blob) return null;
  if (!urlCache.has(key)) urlCache.set(key, URL.createObjectURL(blob));
  return urlCache.get(key);
}

/* ------------------------------------------------------------------ */
/* Settings (on this phone only)                                        */
/* ------------------------------------------------------------------ */

const Settings = {
  get() {
    try { return JSON.parse(localStorage.getItem('fc.settings') || '{}'); } catch { return {}; }
  },
  set(patch) {
    const s = Object.assign(this.get(), patch);
    localStorage.setItem('fc.settings', JSON.stringify(s));
    return s;
  },
  ready() { const s = this.get(); return !!(s.url && s.key); }
};

/* ------------------------------------------------------------------ */
/* IndexedDB                                                            */
/* ------------------------------------------------------------------ */

const DB = {
  db: null,
  open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('family-cookbook', 2);
      req.onupgradeneeded = e => {
        const db = req.result;
        if (e.oldVersion < 1) {
          db.createObjectStore('recipes', { keyPath: 'Recipe_ID' });
          db.createObjectStore('people', { keyPath: 'Person_ID' });
          const ph = db.createObjectStore('photos', { keyPath: 'Photo_ID' });
          ph.createIndex('Recipe_ID', 'Recipe_ID');
          ph.createIndex('Person_ID', 'Person_ID');
          ph.createIndex('importKey', 'importKey');
        }
        if (e.oldVersion < 2) {
          // 0.2.0: Claude's readings, and card photos fetched from Drive for checking
          db.createObjectStore('readings', { keyPath: 'Recipe_ID' });
          db.createObjectStore('imgcache', { keyPath: 'Photo_ID' });
        }
      };
      req.onblocked = () => toast('Close the Family Cookbook in other tabs to finish updating', 8000);
      req.onsuccess = () => { this.db = req.result; resolve(); };
      req.onerror = () => reject(req.error);
    });
  },
  tx(store, mode, fn) {
    return new Promise((resolve, reject) => {
      const t = this.db.transaction(store, mode);
      const s = t.objectStore(store);
      let out;
      Promise.resolve(fn(s)).then(v => { out = v; });
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('Transaction aborted (phone storage may be full)'));
    });
  },
  req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); },
  put(store, obj) { return this.tx(store, 'readwrite', s => this.req(s.put(obj))); },
  get(store, id) { return this.tx(store, 'readonly', s => this.req(s.get(id))); },
  del(store, id) { return this.tx(store, 'readwrite', s => this.req(s.delete(id))); },
  all(store) { return this.tx(store, 'readonly', s => this.req(s.getAll())); },
  byIndex(store, index, value) {
    return this.tx(store, 'readonly', s => this.req(s.index(index).getAll(value)));
  }
};

/* ------------------------------------------------------------------ */
/* Data operations (all local first)                                    */
/* ------------------------------------------------------------------ */

async function createRecipe(fields = {}) {
  const r = {
    Recipe_ID: newId('R'), Title: '', From_Person: Settings.get().defaultFrom || '',
    Category: '', Status: 'captured', Capture_Notes: '', Captured_At: nowIso(),
    Updated_At: nowIso(), Deleted: '', _dirty: 1, ...fields
  };
  await DB.put('recipes', r);
  return r;
}
async function saveRecipe(r) {
  r.Updated_At = nowIso(); r._dirty = 1;
  await DB.put('recipes', r);
  Sync.soon();
}
async function createPerson(name, relation = '') {
  const p = { Person_ID: newId('PE'), Name: name.trim(), Relation: relation.trim(), Notes: '',
    Created_At: nowIso(), Updated_At: nowIso(), Deleted: '', _dirty: 1 };
  await DB.put('people', p);
  Sync.soon();
  return p;
}
async function savePerson(p) {
  p.Updated_At = nowIso(); p._dirty = 1;
  await DB.put('people', p);
  Sync.soon();
}

async function makeThumb(file) {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, THUMB_PX / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(bmp, 0, 0, w, h);
    bmp.close && bmp.close();
    return await new Promise(res => c.toBlob(res, 'image/jpeg', 0.72));
  } catch (e) {
    return null; // e.g. a HEIC file the browser cannot draw; the full file still uploads
  }
}

/** Saves one photo file on the phone and queues it for upload. */
async function addPhoto(file, meta) {
  const importKey = `${file.name}|${file.size}|${file.lastModified}`;
  if (meta.Source === 'gallery') {
    const dupes = await DB.byIndex('photos', 'importKey', importKey);
    if (dupes.some(d => !d.Deleted)) return { duplicate: true };
  }
  const p = {
    Photo_ID: newId('PH'), Kind: meta.Kind || 'inbox', Side: meta.Side || '',
    Recipe_ID: meta.Recipe_ID || '', Person_ID: meta.Person_ID || '', Caption: meta.Caption || '',
    Is_AI: meta.Is_AI ? 'yes' : '', Source: meta.Source || 'camera',
    MIME: file.type || 'image/jpeg', Bytes: file.size,
    Taken_At: new Date(file.lastModified || Date.now()).toISOString(),
    Created_At: nowIso(), importKey,
    blob: file, thumb: await makeThumb(file),
    status: 'pending', chunksDone: [], Drive_File_ID: '', Deleted: ''
  };
  await DB.put('photos', p);
  Sync.soon();
  return p;
}

async function savePhotoMeta(p) {
  if (p.status === 'done') p._metaDirty = 1;
  await DB.put('photos', p);
  Sync.soon();
}

/** Next free card side for a recipe: front, back, page2... */
async function nextCardSide(recipeId) {
  const ph = (await DB.byIndex('photos', 'Recipe_ID', recipeId)).filter(p => p.Kind === 'card' && !p.Deleted);
  const used = new Set(ph.map(p => p.Side));
  for (const s of ['front', 'back', 'page2', 'page3', 'page4']) if (!used.has(s)) return s;
  return 'page4';
}

/* ------------------------------------------------------------------ */
/* Talking to the Apps Script back end                                  */
/* ------------------------------------------------------------------ */

const Api = {
  async call(action, payload = {}, timeoutMs = 90000) {
    const s = Settings.get();
    if (!s.url || !s.key) throw Object.assign(new Error('Not set up'), { code: 'not_setup' });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(s.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // keeps the request "simple": no CORS preflight
        body: JSON.stringify({ action, key: s.key, ...payload }),
        redirect: 'follow',
        signal: ctl.signal
      });
    } catch (e) {
      throw Object.assign(new Error('No connection'), { code: 'network' });
    } finally {
      clearTimeout(timer);
    }
    let data;
    try { data = await res.json(); } catch (e) {
      throw Object.assign(new Error('The server sent something unexpected (is the URL the /exec link?)'), { code: 'bad_reply' });
    }
    if (!data.ok && data.error === 'bad_key') throw Object.assign(new Error('The app key does not match'), { code: 'bad_key' });
    return data;
  }
};

function blobSliceToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/* ------------------------------------------------------------------ */
/* Sync engine                                                          */
/* ------------------------------------------------------------------ */

const Sync = {
  running: false,
  again: false,
  timer: null,
  retryMs: 15000,
  lastError: '',
  progress: '',
  wake: null,

  soon(ms = 800) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(), ms);
  },

  async counts() {
    const [recipes, people, photos, readings] = await Promise.all([DB.all('recipes'), DB.all('people'), DB.all('photos'), DB.all('readings')]);
    const waiting = photos.filter(p => p.status !== 'done' && !p.Deleted);
    return {
      records: recipes.filter(r => r._dirty).length + people.filter(p => p._dirty).length +
               photos.filter(p => p._metaDirty).length + readings.filter(r => r._dirty).length,
      photos: waiting.length,
      bytes: waiting.reduce((a, p) => a + (p.Bytes || 0), 0)
    };
  },

  async run() {
    if (this.running) { this.again = true; return; }
    if (!Settings.ready()) { renderSyncBar(); return; }
    if (!navigator.onLine) { this.lastError = ''; renderSyncBar(); return; }
    this.running = true; this.lastError = '';
    renderSyncBar();
    try {
      await this.holdScreenOn(true);
      for (const p of await DB.all('people')) {
        if (!p._dirty) continue;
        const rec = strip(p);
        const r = await Api.call('upsertPerson', { record: rec });
        if (!r.ok) throw new Error(r.error || 'save failed');
        const fresh = await DB.get('people', p.Person_ID);
        if (fresh && fresh.Updated_At === p.Updated_At) { fresh._dirty = 0; await DB.put('people', fresh); }
      }
      for (const r0 of await DB.all('recipes')) {
        if (!r0._dirty) continue;
        const r = await Api.call('upsertRecipe', { record: strip(r0) });
        if (!r.ok) throw new Error(r.error || 'save failed');
        const fresh = await DB.get('recipes', r0.Recipe_ID);
        if (fresh && fresh.Updated_At === r0.Updated_At) { fresh._dirty = 0; await DB.put('recipes', fresh); }
      }
      const photos = (await DB.all('photos')).sort((a, b) => (a.Created_At < b.Created_At ? -1 : 1));
      const queue = photos.filter(p => p.status !== 'done' && !p.Deleted);
      let n = 0;
      for (const p of queue) {
        n++;
        this.progress = `Uploading photo ${n} of ${queue.length}`;
        renderSyncBar();
        await this.uploadPhoto(p.Photo_ID);
      }
      for (const p of await DB.all('photos')) {
        if (!p._metaDirty || p.status !== 'done') continue;
        const r = await Api.call('updatePhoto', { record: photoMeta(p) });
        if (!r.ok && r.error !== 'not_found') throw new Error(r.error || 'update failed');
        const fresh = await DB.get('photos', p.Photo_ID);
        if (fresh) { fresh._metaDirty = 0; await DB.put('photos', fresh); }
      }
      await Readings.push();
      this.retryMs = 15000;
      localStorage.setItem('fc.lastSync', nowIso());
    } catch (e) {
      this.lastError = e.code === 'network' ? 'Waiting for a connection' : (e.message || String(e));
      if (e.code !== 'bad_key' && e.code !== 'not_setup') {
        this.soon(this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, 5 * 60 * 1000);
      }
    } finally {
      this.progress = '';
      this.running = false;
      await this.holdScreenOn(false);
      renderSyncBar();
      refreshViewQuietly();
      if (this.again) { this.again = false; this.soon(300); }
    }
  },

  async uploadPhoto(photoId) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const p = await DB.get('photos', photoId);
      if (!p || p.Deleted || p.status === 'done') return;
      if (!p.blob) throw new Error('A photo is missing its file on this phone');
      const total = Math.max(1, Math.ceil(p.blob.size / CHUNK_RAW_BYTES));
      const done = new Set(p.chunksDone || []);
      for (let i = 0; i < total; i++) {
        if (done.has(i)) continue;
        const slice = p.blob.slice(i * CHUNK_RAW_BYTES, Math.min(p.blob.size, (i + 1) * CHUNK_RAW_BYTES));
        const data = await blobSliceToBase64(slice);
        const r = await Api.call('uploadChunk', { photoId, index: i, total, data });
        if (r.alreadyDone) break;
        if (!r.ok) throw new Error(r.error || 'chunk failed');
        done.add(i);
        const fresh = await DB.get('photos', photoId);
        if (!fresh || fresh.Deleted) return;
        fresh.chunksDone = [...done]; fresh.status = 'uploading';
        await DB.put('photos', fresh);
      }
      const cur = await DB.get('photos', photoId);
      if (!cur || cur.Deleted || !cur.blob) return;
      const r = await Api.call('finishUpload', { total, meta: { ...photoMeta(cur), MIME: cur.MIME, Bytes: cur.blob.size, Source: cur.Source, Taken_At: cur.Taken_At } });
      if (r.ok) {
        const fresh = await DB.get('photos', photoId);
        if (!fresh) return;
        fresh.status = 'done'; fresh.Drive_File_ID = r.fileId || ''; fresh.Uploaded_At = nowIso();
        fresh.chunksDone = [];
        // Drive now holds the full-size original; keep only the small preview here
        // unless the person chose to keep full photos on the phone.
        if (!Settings.get().keepFull) fresh.blob = null;
        await DB.put('photos', fresh);
        return;
      }
      const fresh = await DB.get('photos', photoId);
      if (!fresh) return;
      if (r.error === 'missing_chunks') {
        fresh.chunksDone = (fresh.chunksDone || []).filter(i => !(r.missing || []).includes(i));
      } else if (r.error === 'size_mismatch') {
        fresh.chunksDone = [];
      } else {
        throw new Error(r.error || 'upload failed');
      }
      await DB.put('photos', fresh);
    }
    throw new Error('A photo would not finish uploading; will retry');
  },

  async holdScreenOn(on) {
    try {
      if (on && 'wakeLock' in navigator && !this.wake) this.wake = await navigator.wakeLock.request('screen');
      if (!on && this.wake) { await this.wake.release(); this.wake = null; }
    } catch (e) { /* not supported or not allowed: uploads still work */ }
  }
};

function strip(o) {
  const c = {};
  for (const [k, v] of Object.entries(o)) if (!k.startsWith('_') && typeof v !== 'object') c[k] = v;
  return c;
}
function photoMeta(p) {
  return { Photo_ID: p.Photo_ID, Kind: p.Kind, Side: p.Side, Recipe_ID: p.Recipe_ID,
    Person_ID: p.Person_ID, Caption: p.Caption, Is_AI: p.Is_AI, Deleted: p.Deleted, Rotate: p.Rotate || '' };
}

async function renderSyncBar() {
  const bar = $('#syncbar');
  if (!DB.db) return;
  const c = await Sync.counts();
  bar.className = 'syncbar';
  bar.textContent = '';
  let msg;
  if (!Settings.ready()) {
    msg = 'Not connected to Drive yet. Photos are still saved on this phone.';
    bar.classList.add('bad');
    bar.append(el('span', { class: 'grow', text: msg }),
      el('button', { class: 'btn small', onclick: () => go('settings') }, 'Set up'));
    return;
  }
  if (Sync.running) msg = Sync.progress || 'Saving to Drive...';
  else if (!navigator.onLine) msg = `Offline. ${c.photos} photo${c.photos === 1 ? '' : 's'} saved on this phone, will upload later.`;
  else if (Sync.lastError) { msg = `${Sync.lastError}. ${c.photos} photo${c.photos === 1 ? '' : 's'} waiting.`; bar.classList.add('bad'); }
  else if (c.photos || c.records) msg = `${c.photos} photo${c.photos === 1 ? '' : 's'} waiting (${fmtBytes(c.bytes)}).`;
  else { msg = 'Everything is saved to Drive.'; bar.classList.add('ok'); }
  bar.append(el('span', { class: 'grow', text: msg }));
  if (!Sync.running && (c.photos || c.records) && navigator.onLine) {
    bar.append(el('button', { class: 'btn small', onclick: () => Sync.run() }, 'Upload now'));
  }
}

/* ------------------------------------------------------------------ */
/* Picking photos (camera or gallery)                                   */
/* ------------------------------------------------------------------ */

/** Must be called straight from a tap, before any await, or Android blocks the camera. */
function pickPhotos(fromCamera) {
  const input = fromCamera ? $('#cameraInput') : $('#galleryInput');
  input.value = '';
  return new Promise(resolve => {
    const done = files => { input.onchange = null; input.oncancel = null; resolve(files); };
    input.onchange = () => done(Array.from(input.files || []));
    input.oncancel = () => done([]);
    input.click();
  });
}

/* ------------------------------------------------------------------ */
/* Navigation                                                           */
/* ------------------------------------------------------------------ */

let current = { name: 'home', params: {} };
function go(name, params = {}, replace = false) {
  current = { name, params };
  const state = { name, params };
  if (replace) history.replaceState(state, ''); else history.pushState(state, '');
  render();
}
window.addEventListener('popstate', e => {
  if (sheetPopDone) { const f = sheetPopDone; sheetPopDone = null; current = e.state || current; f(); return; }
  if (!$('#sheet').hidden) { closeSheet(true); return; }
  current = e.state || { name: 'home', params: {} };
  render();
});
$('#backBtn').addEventListener('click', () => history.back());
$('#settingsBtn').addEventListener('click', () => go('settings'));

let rendering = false;
async function render() {
  if (rendering) { render.again = true; return; }
  rendering = true;
  try {
    const view = $('#view');
    const scroll = window.scrollY;
    const sameScreen = render.lastKey === JSON.stringify(current);
    render.lastKey = JSON.stringify(current);
    const fn = Screens[current.name] || Screens.home;
    const frag = await fn(current.params);
    document.body.dataset.screen = Screens[current.name] ? current.name : 'home';
    if (current.name !== 'show' && document.fullscreenElement) document.exitFullscreen().catch(() => {});
    view.replaceChildren(frag);
    $('#backBtn').hidden = current.name === 'home';
    window.scrollTo(0, sameScreen ? scroll : 0);
  } finally {
    rendering = false;
    if (render.again) { render.again = false; render(); }
  }
}
function refreshViewQuietly() {
  // Keep typed values, the check screen's place and the Show view steady.
  if (current.name === 'settings' || current.name === 'check' || current.name === 'show') return;
  if ($('#sheet').hidden && !document.activeElement?.matches('input, textarea, select')) render();
}
function setTitle(t) { $('#title').textContent = t; document.title = t + ' - Family Cookbook'; }

/* ------------------------------------------------------------------ */
/* Bottom sheet (dialogs)                                               */
/* ------------------------------------------------------------------ */

let sheetOnClose = null;
let sheetPopDone = null;
function openSheet(title, body, onClose) {
  $('#sheetTitle').textContent = title;
  $('#sheetBody').replaceChildren(body);
  $('#sheet').hidden = false;
  sheetOnClose = onClose || null;
  history.pushState({ ...(history.state || current), sheet: true }, '');
}
/**
 * Closes the sheet. Resolves once the browser history has stepped back,
 * so a following sheet or page change never races the Back step.
 */
function closeSheet(fromPop = false) {
  if ($('#sheet').hidden) return Promise.resolve();
  $('#sheet').hidden = true;
  const cb = sheetOnClose; sheetOnClose = null;
  const after = () => { if (cb) cb(); render(); };
  if (fromPop) { after(); return Promise.resolve(); }
  return new Promise(resolve => {
    const done = () => { after(); resolve(); };
    sheetPopDone = done;
    history.back();
    setTimeout(() => { if (sheetPopDone === done) { sheetPopDone = null; done(); } }, 600);
  });
}
$('#sheet').addEventListener('click', e => { if (e.target.dataset.close) closeSheet(); });

/* ------------------------------------------------------------------ */
/* Shared pieces                                                        */
/* ------------------------------------------------------------------ */

function photoTile(p, onclick) {
  const src = p.thumb ? blobUrl(p.Photo_ID + ':t', p.thumb) : null;
  const label = p.Kind === 'card' ? `Card ${SIDE_LABEL[p.Side] || ''}`.trim()
    : p.Kind === 'dish_ai' ? 'AI picture' : KIND_LABEL[p.Kind] || p.Kind;
  return el('button', { class: 'tile', onclick, 'aria-label': label },
    src ? el('img', { src, alt: '', style: rotStyle(p.Rotate) }) : el('div', { class: 'noimg' }, p.Kind === 'person' ? '👤' : '📷'),
    el('span', { class: 'st', title: p.status === 'done' ? 'Saved to Drive' : 'Waiting to upload' },
      p.status === 'done' ? '✓' : '⏳'),
    el('span', { class: 'tag' }, label + (p.Caption ? ' · ' + p.Caption : '')));
}

async function recipeLabel(r) {
  return r.Title?.trim() || `Untitled card (${new Date(r.Captured_At).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })})`;
}

async function liveRecipes() {
  return (await DB.all('recipes')).filter(r => !r.Deleted)
    .sort((a, b) => (b.Captured_At > a.Captured_At ? 1 : -1));
}
async function livePeople() {
  return (await DB.all('people')).filter(p => !p.Deleted)
    .sort((a, b) => a.Name.localeCompare(b.Name));
}
async function livePhotos() {
  return (await DB.all('photos')).filter(p => !p.Deleted);
}

/** Lets you choose a recipe (or none). Resolves with Recipe_ID, '' for none, or null if closed. */
function chooseRecipe(title, allowNone = true) {
  return new Promise(async resolve => {
    let chosen = null;
    const pick = v => { chosen = v; closeSheet(); };
    const recipes = await liveRecipes();
    const list = el('ul', { class: 'list' });
    const search = el('input', { type: 'search', placeholder: 'Search recipes', class: 'searchbox' });
    const fill = async () => {
      const q = search.value.trim().toLowerCase();
      list.replaceChildren();
      for (const r of recipes) {
        const label = await recipeLabel(r);
        if (q && !(label + ' ' + r.From_Person).toLowerCase().includes(q)) continue;
        list.append(el('li', {}, el('button', { onclick: () => pick(r.Recipe_ID) },
          el('span', { class: 'txt' }, el('div', { class: 't1', text: label }),
            el('div', { class: 't2', text: r.From_Person || '' })))));
      }
      if (!list.children.length) list.append(el('li', {}, el('div', { class: 'empty', text: 'No recipes match.' })));
    };
    search.addEventListener('input', fill);
    await fill();
    const body = el('div', {},
      el('div', { class: 'row' },
        el('button', { class: 'btn primary', onclick: async () => { const r = await createRecipe(); Sync.soon(); pick(r.Recipe_ID); } }, '+ New recipe'),
        allowNone ? el('button', { class: 'btn', onclick: () => pick('') }, 'No recipe / sort later') : null),
      search, list);
    openSheet(title, body, () => resolve(chosen));
  });
}

/** Choose a person or add one. Resolves Person_ID, '' for none, null if closed. */
function choosePerson(title) {
  return new Promise(async resolve => {
    let chosen = null;
    const pick = v => { chosen = v; closeSheet(); };
    const people = await livePeople();
    const name = el('input', { type: 'text', placeholder: 'New name, e.g. Aunt Mary', autocomplete: 'off' });
    const rel = el('input', { type: 'text', placeholder: 'Relation (optional)', autocomplete: 'off' });
    const list = el('ul', { class: 'list' },
      people.map(p => el('li', {}, el('button', { onclick: () => pick(p.Person_ID) },
        el('span', { class: 'txt' }, el('div', { class: 't1', text: p.Name }), el('div', { class: 't2', text: p.Relation || '' }))))));
    const body = el('div', {},
      el('label', { class: 'field' }, 'Add a person', name), rel,
      el('div', { class: 'row' },
        el('button', { class: 'btn primary', onclick: async () => {
          if (!name.value.trim()) { name.focus(); return; }
          const p = await createPerson(name.value, rel.value); pick(p.Person_ID); } }, 'Add'),
        el('button', { class: 'btn', onclick: () => pick('') }, 'Skip')),
      people.length ? el('h2', { text: 'Or pick someone' }) : null,
      people.length ? list : null);
    openSheet(title, body, () => resolve(chosen));
  });
}

/* ------------------------------------------------------------------ */
/* Capture flows                                                        */
/* ------------------------------------------------------------------ */

/** New card: camera opens at once for the front, then the recipe page opens. */
function startNewCard(replace = false) {
  const picking = pickPhotos(true); // must run inside the tap
  (async () => {
    const files = await picking;
    if (!files.length) return;
    const r = await createRecipe();
    await addPhoto(files[0], { Kind: 'card', Side: 'front', Recipe_ID: r.Recipe_ID, Source: 'camera' });
    Sync.soon();
    // From one card straight to the next: replace, so Back goes home, not through every card.
    go('recipe', { id: r.Recipe_ID, fresh: 1 }, replace);
  })();
}

function snapInto(meta, after) {
  const picking = pickPhotos(true);
  (async () => {
    const files = await picking;
    if (!files.length) return;
    const m = typeof meta === 'function' ? await meta() : meta;
    await addPhoto(files[0], { Source: 'camera', ...m });
    toast('Photo saved');
    if (after) await after(); else render();
  })();
}

function quickDish() {
  const picking = pickPhotos(true);
  (async () => {
    const files = await picking;
    if (!files.length) return;
    const rid = await chooseRecipe('Which recipe is this dish?');
    await addPhoto(files[0], { Kind: rid ? 'dish' : 'inbox', Recipe_ID: rid || '', Source: 'camera',
      Caption: rid ? '' : 'dish' });
    toast(rid ? 'Dish photo saved' : 'Saved to Sort later');
    render();
  })();
}

function quickPerson() {
  const picking = pickPhotos(true);
  (async () => {
    const files = await picking;
    if (!files.length) return;
    const pid = await choosePerson('Who is in this photo?');
    await addPhoto(files[0], { Kind: pid ? 'person' : 'inbox', Person_ID: pid || '', Source: 'camera',
      Caption: pid ? '' : 'person' });
    toast('Photo saved');
    render();
  })();
}

function quickSnap() {
  const picking = pickPhotos(true);
  (async () => {
    const files = await picking;
    if (!files.length) return;
    await addPhoto(files[0], { Kind: 'inbox', Source: 'camera' });
    toast('Saved to Sort later');
    render();
  })();
}

/** Gallery import: pick many, then say what they are. */
function importFromGallery(preset) {
  const picking = pickPhotos(false);
  (async () => {
    const files = await picking;
    if (!files.length) return;
    const apply = async meta => {
      let added = 0, dupes = 0;
      toast(`Saving ${files.length} photo${files.length === 1 ? '' : 's'}...`, 60000);
      for (const f of files) {
        const r = await addPhoto(f, { ...meta, Source: 'gallery' });
        if (r.duplicate) dupes++; else added++;
      }
      toast(`${added} added${dupes ? `, ${dupes} already in the app` : ''}`);
      Sync.soon(); render();
    };
    if (preset && preset.Kind) { await apply(preset); return; }
    const fixedRid = preset && preset.Recipe_ID; // opened from inside a recipe
    const kind = el('select', {},
      fixedRid ? null : el('option', { value: 'inbox' }, 'Sort later'),
      el('option', { value: 'card' }, 'Recipe card'),
      el('option', { value: 'dish' }, 'Dish photo'),
      el('option', { value: 'dish_ai' }, 'AI dish picture'),
      el('option', { value: 'person' }, 'Person'));
    const body = el('div', {},
      el('p', { text: `${files.length} photo${files.length === 1 ? '' : 's'} picked. What are they?` }),
      el('label', { class: 'field' }, 'Kind', kind),
      el('div', { class: 'row' },
        el('button', { class: 'btn primary', onclick: async () => {
          const k = kind.value;
          await closeSheet();
          let meta = { Kind: k };
          if (k === 'card' || k === 'dish' || k === 'dish_ai') {
            const rid = fixedRid || await chooseRecipe('Which recipe?');
            if (rid === null) return;
            meta.Recipe_ID = rid;
            if (!rid) meta = { Kind: 'inbox', Caption: KIND_LABEL[k] };
            if (k === 'card' && rid) meta.Side = 'front';
            if (k === 'dish_ai') meta.Is_AI = true;
          } else if (k === 'person') {
            const pid = await choosePerson('Who is in these photos?');
            if (pid === null) return;
            meta = pid ? { Kind: 'person', Person_ID: pid } : { Kind: 'inbox', Caption: 'person' };
            if (fixedRid) meta.Recipe_ID = fixedRid;
          }
          if (meta.Kind === 'card' && files.length > 1) {
            // several card photos into one recipe: front, back, page 2...
            for (const f of files) {
              await addPhoto(f, { ...meta, Side: await nextCardSide(meta.Recipe_ID), Source: 'gallery' });
            }
            toast(`${files.length} card photos added`); Sync.soon(); render();
            return;
          }
          if (meta.Kind === 'card' && meta.Recipe_ID) meta.Side = await nextCardSide(meta.Recipe_ID);
          await apply(meta);
        } }, 'Save')));
    openSheet('Add from gallery', body);
  })();
}

/* ------------------------------------------------------------------ */
/* Photo details sheet                                                  */
/* ------------------------------------------------------------------ */

async function openPhoto(photoId) {
  const p = await DB.get('photos', photoId);
  if (!p) return;
  const recipes = await liveRecipes();
  const people = await livePeople();
  const img = p.blob || p.thumb;
  const kind = el('select', {}, Object.entries(KIND_LABEL).map(([v, l]) =>
    el('option', { value: v, selected: v === p.Kind }, l)));
  const side = el('select', {}, el('option', { value: '' }, '-'),
    Object.entries(SIDE_LABEL).map(([v, l]) => el('option', { value: v, selected: v === p.Side }, l)));
  const recipe = el('select', {}, el('option', { value: '' }, '(none)'));
  for (const r of recipes) recipe.append(el('option', { value: r.Recipe_ID, selected: r.Recipe_ID === p.Recipe_ID }, await recipeLabel(r)));
  const person = el('select', {}, el('option', { value: '' }, '(none)'),
    people.map(x => el('option', { value: x.Person_ID, selected: x.Person_ID === p.Person_ID }, x.Name)));
  const caption = el('input', { type: 'text', value: p.Caption || '', placeholder: 'e.g. Grandma with the pie, 1978' });
  const sideField = el('label', { class: 'field' }, 'Card side', side);
  const syncSide = () => { sideField.hidden = kind.value !== 'card'; };
  kind.addEventListener('change', syncSide); syncSide();

  const status = p.status === 'done'
    ? el('span', { class: 'pill ok' }, 'Saved to Drive')
    : el('span', { class: 'pill warn' }, `Waiting to upload (${fmtBytes(p.Bytes)})`);

  const body = el('div', {},
    img ? el('div', { class: 'preview-wrap' }, el('img', { class: 'preview', src: blobUrl(p.Photo_ID + (p.blob ? ':f' : ':t'), img), alt: '', style: rotStyle(p.Rotate) }))
        : el('div', { class: 'empty', text: 'Preview not on this phone (the full photo is in Drive).' }),
    el('p', {}, status, p.Source === 'gallery' ? ' from gallery' : ''),
    el('div', { class: 'row' }, el('button', { class: 'btn', onclick: async () => {
      const fresh = await DB.get('photos', photoId);
      fresh.Rotate = String(((Number(fresh.Rotate) || 0) + 90) % 360).replace(/^0$/, '');
      await savePhotoMeta(fresh);
      await Readings.notePhotoTurn(photoId, fresh.Rotate);
      const im = $('#sheetBody img.preview');
      if (im) im.setAttribute('style', rotStyle(fresh.Rotate));
    } }, '↻ Turn photo')),
    el('label', { class: 'field' }, 'What is it?', kind),
    sideField,
    el('label', { class: 'field' }, 'Recipe', recipe),
    el('label', { class: 'field' }, 'Person', person),
    el('label', { class: 'field' }, 'Caption', caption),
    el('div', { class: 'row' },
      el('button', { class: 'btn primary', onclick: async () => {
        const fresh = await DB.get('photos', photoId);
        fresh.Kind = kind.value;
        fresh.Side = kind.value === 'card' ? side.value || 'front' : '';
        fresh.Is_AI = kind.value === 'dish_ai' ? 'yes' : '';
        fresh.Recipe_ID = recipe.value; fresh.Person_ID = person.value; fresh.Caption = caption.value.trim();
        await savePhotoMeta(fresh);
        toast('Saved'); closeSheet();
      } }, 'Save'),
      el('button', { class: 'btn danger', onclick: async () => {
        if (!confirm('Remove this photo from the app? If it is already in Drive, the file stays there and is marked removed.')) return;
        const fresh = await DB.get('photos', photoId);
        if (fresh.status === 'done') { fresh.Deleted = 'yes'; await savePhotoMeta(fresh); }
        else { await DB.del('photos', photoId); }
        toast('Removed'); closeSheet();
      } }, 'Remove')));
  openSheet(KIND_LABEL[p.Kind] || 'Photo', body);
}

/* ------------------------------------------------------------------ */
/* Readings: Claude's reading of each card, checked here                */
/* ------------------------------------------------------------------ */

const READY = ['ready to check', 'checking'];
const STATUS_LABEL = { 'ready to check': 'Ready to check', checking: 'Checking', checked: 'Checked', 'page ready': 'Page ready' };

function rotStyle(r) {
  const d = Number(r) || 0;
  return d ? `transform: rotate(${d}deg)` : null;
}

const Readings = {
  lastRefresh: 0,
  refreshing: null,

  parse(rec) {
    let lines = [];
    try { lines = JSON.parse(rec.Lines || '[]'); } catch (e) { lines = []; }
    return Array.isArray(lines) ? lines : [];
  },

  async all() {
    return (await DB.all('readings')).filter(r => r.Deleted !== 'yes')
      .sort((a, b) => ((a.Read_At || '') < (b.Read_At || '') ? 1 : -1));
  },

  async readyCount() {
    return (await this.all()).filter(r => READY.includes(r.Status)).length;
  },

  /** Brings the Readings tab down. Local unsaved checking always wins. */
  refresh(force = false) {
    if (this.refreshing) return this.refreshing;
    if (!Settings.ready() || !navigator.onLine) return Promise.resolve(false);
    if (!force && Date.now() - this.lastRefresh < 30000) return Promise.resolve(false);
    this.refreshing = (async () => {
      try {
        const r = await Api.call('readings', {}, 60000);
        if (!r.ok) throw new Error(r.error || 'could not read');
        this.lastRefresh = Date.now();
        const byRecipe = {};
        for (const p of r.photos || []) (byRecipe[p.Recipe_ID] = byRecipe[p.Recipe_ID] || []).push(p);
        let changed = false;
        const seen = new Set();
        for (const x of r.readings || []) {
          seen.add(x.Recipe_ID);
          const cur = await DB.get('readings', x.Recipe_ID);
          const photos = byRecipe[x.Recipe_ID] || [];
          const recipeTitle = (r.recipeTitles || {})[x.Recipe_ID] || '';
          let next;
          if (cur && cur._dirty) {
            // keep what was checked here; take Claude's columns from the Sheet
            next = { ...cur, AI_Notes: x.AI_Notes, Page_File_ID: x.Page_File_ID, Read_At: x.Read_At, photos, recipeTitle };
          } else {
            next = { ...x, photos, recipeTitle, _dirty: 0 };
          }
          if (!cur || JSON.stringify(strip(cur)) !== JSON.stringify(strip(next)) ||
              JSON.stringify(cur.photos) !== JSON.stringify(photos)) changed = true;
          await DB.put('readings', next);
        }
        for (const cur of await DB.all('readings')) {
          if (!seen.has(cur.Recipe_ID) && !cur._dirty) { await DB.del('readings', cur.Recipe_ID); changed = true; }
        }
        return changed;
      } catch (e) {
        return false;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  },

  async save(rec) {
    rec.Updated_At = nowIso(); rec._dirty = 1;
    await DB.put('readings', rec);
    Sync.soon(1500);
  },

  /** Sends checked lines and status back to the Sheet (part of Sync.run). */
  async push() {
    for (const x of await DB.all('readings')) {
      if (!x._dirty) continue;
      const record = { Recipe_ID: x.Recipe_ID, Status: x.Status, Title: x.Title,
        Italian_Title: x.Italian_Title, Chapter: x.Chapter, Lines: x.Lines, Story: x.Story };
      const r = await Api.call('updateReading', { record });
      if (!r.ok && r.error !== 'not_found') {
        if (r.error === 'too_big') throw new Error('This card has too much text to save in one cell');
        throw new Error(r.error || 'reading not saved');
      }
      const fresh = await DB.get('readings', x.Recipe_ID);
      if (fresh && fresh.Updated_At === x.Updated_At) { fresh._dirty = 0; await DB.put('readings', fresh); }
    }
  },

  /** A photo was turned on the photo sheet: show it the same way here. */
  async notePhotoTurn(photoId, rotate) {
    for (const x of await DB.all('readings')) {
      const p = (x.photos || []).find(q => q.Photo_ID === photoId);
      if (p) { p.Rotate = rotate || ''; await DB.put('readings', x); }
    }
  }
};

/* Card photos at full size, upright, for checking and showing ---------- */

const CardImages = {
  memo: new Map(),
  MAX_PX: 2400,

  async bitmap(blob) {
    if (typeof createImageBitmap !== 'function') throw new Error('no bitmap');
    return createImageBitmap(blob); // Chrome applies the camera's own turn (EXIF)
  },
  canvasBlob(c) {
    return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('no blob'))), 'image/jpeg', 0.88));
  },
  /** Smaller copy for storage: a 12 MP photo becomes about 1 MB. */
  async shrink(blob) {
    try {
      const bm = await this.bitmap(blob);
      const k = Math.min(1, this.MAX_PX / Math.max(bm.width, bm.height));
      const c = document.createElement('canvas');
      c.width = Math.round(bm.width * k); c.height = Math.round(bm.height * k);
      const ctx = c.getContext('2d');
      if (!ctx) throw new Error('no canvas');
      ctx.drawImage(bm, 0, 0, c.width, c.height);
      return await this.canvasBlob(c);
    } catch (e) { return blob; }
  },
  async turn(blob, deg) {
    if (!deg) return { blob, css: 0 };
    try {
      const bm = await this.bitmap(blob);
      const c = document.createElement('canvas');
      const side = deg === 90 || deg === 270;
      c.width = side ? bm.height : bm.width; c.height = side ? bm.width : bm.height;
      const ctx = c.getContext('2d');
      if (!ctx) throw new Error('no canvas');
      ctx.translate(c.width / 2, c.height / 2);
      ctx.rotate(deg * Math.PI / 180);
      ctx.drawImage(bm, -bm.width / 2, -bm.height / 2);
      return { blob: await this.canvasBlob(c), css: 0 };
    } catch (e) { return { blob, css: deg }; }
  },

  inflight: new Map(),
  /** The stored copy: from this device's own photo, the cache, or Drive. One download per photo at a time. */
  base(photo, onProgress) {
    if (!this.inflight.has(photo.Photo_ID)) {
      this.inflight.set(photo.Photo_ID, this.load(photo, onProgress).finally(() => this.inflight.delete(photo.Photo_ID)));
    }
    return this.inflight.get(photo.Photo_ID);
  },
  async load(photo, onProgress) {
    const local = await DB.get('photos', photo.Photo_ID);
    if (local && local.blob) return local.blob;
    const cached = await DB.get('imgcache', photo.Photo_ID);
    if (cached && cached.blob) return cached.blob;
    if (!Settings.ready() || !navigator.onLine) {
      if (local && local.thumb) return local.thumb;
      throw Object.assign(new Error('This card photo is not on this device yet. Connect to the internet to get it.'), { code: 'network' });
    }
    const parts = [];
    let total = 1, mime = 'image/jpeg';
    for (let i = 0; i < total; i++) {
      if (onProgress) onProgress(i, total);
      const r = await Api.call('getPhoto', { photoId: photo.Photo_ID, index: i }, 120000);
      if (!r.ok) throw new Error(r.error === 'not_found' ? 'That photo is not in Drive any more' : (r.error || 'photo not received'));
      total = r.total; mime = r.mime || mime;
      const bin = atob(r.data);
      const arr = new Uint8Array(bin.length);
      for (let j = 0; j < bin.length; j++) arr[j] = bin.charCodeAt(j);
      parts.push(arr);
    }
    const small = await this.shrink(new Blob(parts, { type: mime }));
    try { await DB.put('imgcache', { Photo_ID: photo.Photo_ID, blob: small, At: nowIso() }); } catch (e) { /* storage full: still show it */ }
    return small;
  },

  /** Resolves { url, css } where css is a turn the browser must still do itself. */
  async get(photo, onProgress) {
    const deg = Number(photo.Rotate) || 0;
    const key = photo.Photo_ID + ':' + deg;
    if (this.memo.has(key)) return this.memo.get(key);
    const b = await this.base(photo, onProgress);
    const t = await this.turn(b, deg);
    const out = { url: URL.createObjectURL(t.blob), css: t.css };
    this.memo.set(key, out);
    return out;
  },

  /** Quietly fetches card photos for cards waiting to be checked or shown. */
  async prefetch(readings) {
    if (this.prefetching || !navigator.onLine || !Settings.ready()) return;
    this.prefetching = true;
    try {
      for (const r of readings) for (const p of r.photos || []) {
        if (!navigator.onLine) return;
        if (await DB.get('imgcache', p.Photo_ID)) continue;
        const local = await DB.get('photos', p.Photo_ID);
        if (local && local.blob) continue;
        try { await this.base(p); } catch (e) { /* try again next time */ }
      }
    } finally { this.prefetching = false; }
  }
};

/* Text helpers for the check and Show screens --------------------------- */

const AMOUNT_RE = /(\d+\s*\/\s*\d+|\d*\s*[½¼¾⅓⅔⅛]|\d+(?:\.\d+)?\s*(?:°|degrees?\b)?|\b(?:one|two|three|four|five|six|half|dozen)\b)/gi;
const FLAG_CLASS = { unsure: 'f-unsure', unreadable: 'f-unreadable', amount: 'f-amount' };
const SECTION_LABEL = { title: 'Recipe name', subtitle: 'Under the name', heading: 'Heading',
  ingredient: 'Ingredient', step: 'Step', note: 'Note' };

const lineText = l => (l.status === 'changed' || l.status === 'added') ? (l.final ?? l.text) : l.text;
const hasAmount = t => { AMOUNT_RE.lastIndex = 0; return AMOUNT_RE.test(t || ''); };
const needsLook = l => (l.flags && l.flags.length) || hasAmount(l.text);

/** Line text with flagged words and amounts marked. */
function markedText(l) {
  const text = l.text || '';
  const spans = [];
  for (const f of l.flags || []) {
    if (!f.word) continue;
    const i = text.toLowerCase().indexOf(String(f.word).toLowerCase());
    if (i >= 0) spans.push({ a: i, b: i + f.word.length, cls: FLAG_CLASS[f.type] || 'f-unsure', tip: f.note || '' });
  }
  AMOUNT_RE.lastIndex = 0;
  let m;
  while ((m = AMOUNT_RE.exec(text))) {
    if (!m[0].trim()) { AMOUNT_RE.lastIndex++; continue; }
    const a = m.index, b = a + m[0].length;
    if (!spans.some(s => a < s.b && b > s.a)) spans.push({ a, b, cls: 'f-amount', tip: 'Amount: please confirm' });
  }
  spans.sort((x, y) => x.a - y.a);
  const out = el('span', {});
  let at = 0;
  for (const s of spans) {
    if (s.a < at) continue;
    out.append(text.slice(at, s.a), el('mark', { class: s.cls, title: s.tip }, text.slice(s.a, s.b)));
    at = s.b;
  }
  out.append(text.slice(at));
  return out;
}

function cardPhotos(rec) {
  const order = { front: 0, back: 1, page2: 2, page3: 3, page4: 4 };
  return (rec.photos || []).slice().sort((a, b) => (order[a.Side] ?? 9) - (order[b.Side] ?? 9));
}

/** Draws a card photo into a frame; the band marks the line being checked. */
function photoPanel(rec, state, onSide) {
  const photos = cardPhotos(rec);
  const frame = el('div', { class: 'frame' });
  const inner = el('div', { class: 'inner' });
  const band = el('div', { class: 'band', hidden: true });
  const msg = el('div', { class: 'framemsg', text: 'Getting the card photo...' });
  frame.append(inner);
  inner.append(msg);
  const sideList = photos.length > 1 ? photos.map(p =>
    el('button', { class: 'btn small' + (p.Side === state.side ? ' on' : ''), onclick: () => onSide(p.Side) }, SIDE_LABEL[p.Side] || p.Side)) : [];
  // Chromebook: sides on their own row. Phone: one slim row with the zoom buttons.
  const sideBtns = state.wide && sideList.length ? el('div', { class: 'seg' }, sideList) : null;
  const photo = photos.find(p => p.Side === state.side) || photos[0];

  const place = () => {
    const l = state.line;
    inner.style.width = (state.zoom * 100) + '%';
    if (!l || l.y0 === undefined || (l.side && photo && l.side !== photo.Side)) { band.hidden = true; return; }
    const x0 = l.x0 ?? 0.02, x1 = l.x1 ?? 0.98;
    Object.assign(band.style, { top: (l.y0 * 100) + '%', height: ((l.y1 - l.y0) * 100) + '%',
      left: (x0 * 100) + '%', width: ((x1 - x0) * 100) + '%' });
    band.hidden = false;
    requestAnimationFrame(() => {
      frame.scrollTop = Math.max(0, inner.offsetHeight * l.y0 - frame.clientHeight * 0.3);
      frame.scrollLeft = Math.max(0, inner.offsetWidth * x0 - 12);
    });
  };
  const zoomBtns = el('div', { class: 'seg' },
    state.wide ? null : sideList,
    el('button', { class: 'btn small', 'aria-label': 'Smaller', onclick: () => { state.zoom = Math.max(1, state.zoom - 0.5); place(); } }, '−'),
    el('button', { class: 'btn small', 'aria-label': 'Whole card', onclick: () => { state.zoom = 1; place(); } }, state.wide ? 'Whole card' : 'Whole'),
    el('button', { class: 'btn small', 'aria-label': 'Bigger', onclick: () => { state.zoom = Math.min(4, state.zoom + 0.5); place(); } }, '+'),
    photo ? el('button', { class: 'btn small', onclick: async () => {
      const next = String(((Number(photo.Rotate) || 0) + 90) % 360).replace(/^0$/, '');
      photo.Rotate = next;
      const local = await DB.get('photos', photo.Photo_ID);
      if (local) { local.Rotate = next; await savePhotoMeta(local); }
      else {
        try { const r = await Api.call('updatePhoto', { record: { Photo_ID: photo.Photo_ID, Rotate: next } }); if (!r.ok) throw new Error(r.error); }
        catch (e) { toast('Turned here only; could not save the turn: ' + e.message, 4000); }
      }
      await Readings.notePhotoTurn(photo.Photo_ID, next);
      state.redraw();
    } }, '↻ Turn') : null);

  // Two-finger pinch zooms the photo inside its box (not the whole screen).
  let pinch = null;
  const gap = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  frame.addEventListener('touchstart', e => {
    if (e.touches.length !== 2 || !inner.offsetWidth) return;
    const r = frame.getBoundingClientRect();
    const mx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left;
    const my = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top;
    pinch = { d: gap(e.touches) || 1, z: state.zoom, mx, my,
      fx: (frame.scrollLeft + mx) / inner.offsetWidth, fy: (frame.scrollTop + my) / Math.max(1, inner.offsetHeight) };
  }, { passive: true });
  frame.addEventListener('touchmove', e => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    state.zoom = Math.min(4, Math.max(1, pinch.z * gap(e.touches) / pinch.d));
    inner.style.width = (state.zoom * 100) + '%';
    frame.scrollLeft = Math.max(0, pinch.fx * inner.offsetWidth - pinch.mx);
    frame.scrollTop = Math.max(0, pinch.fy * inner.offsetHeight - pinch.my);
  }, { passive: false });
  frame.addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; });
  frame.addEventListener('touchcancel', () => { pinch = null; });

  if (!photo) msg.textContent = 'No card photo for this recipe yet.';
  else {
    CardImages.get(photo, (i, n) => { msg.textContent = n > 1 ? `Getting the card photo (part ${i + 1} of ${n})...` : 'Getting the card photo...'; })
      .then(im => {
        const img = el('img', { src: im.url, alt: `Card ${SIDE_LABEL[photo.Side] || ''}`.trim(), style: rotStyle(im.css) });
        img.addEventListener('load', place);
        inner.replaceChildren(img, band);
        place();
      })
      .catch(e => { msg.textContent = e.message; });
  }
  state.place = place;
  return el('div', { class: 'ck-photo' }, sideBtns, frame, zoomBtns);
}

/* Show view: what Georgia sees ------------------------------------------- */

function sideRecipe(rec, side) {
  const lines = Readings.parse(rec).filter(l => l.status !== 'removed' && (l.side || 'front') === side);
  const titleLine = lines.find(l => l.kind === 'title');
  const firstSide = (Readings.parse(rec)[0] || {}).side || 'front';
  // Italian name: on the side's title line, or the reading's Italian_Title for the first recipe.
  const italian = ((titleLine && titleLine.italian) || (side === firstSide ? rec.Italian_Title : '') || '').trim();
  const out = { title: titleLine ? lineText(titleLine) : (rec.Title || rec.recipeTitle || 'Recipe'), italian,
    subtitle: lines.filter(l => l.kind === 'subtitle').map(lineText).join(' '), blocks: [] };
  let cur = null;
  for (const l of lines) {
    if (l.kind === 'title' || l.kind === 'subtitle') continue;
    if (l.kind === 'heading') { cur = null; out.blocks.push({ type: 'heading', text: lineText(l) }); continue; }
    const type = l.kind === 'step' ? 'steps' : l.kind === 'note' ? 'notes' : 'ingredients';
    if (!cur || cur.type !== type) { cur = { type, items: [] }; out.blocks.push(cur); }
    cur.items.push(lineText(l));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Screens                                                              */
/* ------------------------------------------------------------------ */

const Screens = {
  async home() {
    setTitle('Family Cookbook');
    const recipes = await liveRecipes();
    const photos = await livePhotos();
    const people = await livePeople();
    const inbox = photos.filter(p => p.Kind === 'inbox');
    const firstThumb = new Map();
    for (const p of photos) {
      if (!p.Recipe_ID || !p.thumb) continue;
      const isFront = p.Kind === 'card' && p.Side === 'front';
      if (isFront || !firstThumb.has(p.Recipe_ID)) firstThumb.set(p.Recipe_ID, p);
    }
    const recent = recipes.slice(0, 8);
    const ready = await Readings.readyCount();
    const nReadings = (await Readings.all()).length;
    Readings.refresh().then(c => { if (c && current.name === 'home') render(); });
    const list = el('ul', { class: 'list' });
    for (const r of recent) {
      const t = firstThumb.get(r.Recipe_ID);
      const n = photos.filter(p => p.Recipe_ID === r.Recipe_ID).length;
      list.append(el('li', {}, el('button', { onclick: () => go('recipe', { id: r.Recipe_ID }) },
        t ? el('img', { class: 'thumbsm', src: blobUrl(t.Photo_ID + ':t', t.thumb), alt: '' }) : el('span', { class: 'thumbsm ph' }, '📇'),
        el('span', { class: 'txt' }, el('div', { class: 't1', text: await recipeLabel(r) }),
          el('div', { class: 't2', text: [r.From_Person, `${n} photo${n === 1 ? '' : 's'}`].filter(Boolean).join(' · ') })))));
    }
    return el('div', {},
      ready ? el('button', { class: 'readybtn', onclick: () => go('readings') },
        el('span', { class: 'n', text: String(ready) }),
        el('span', { class: 'lbl', text: `card${ready === 1 ? '' : 's'} ready to check` })) : null,
      el('div', { class: 'bigbtns' },
        el('button', { class: 'bigbtn primary', onclick: () => startNewCard(false) },
          el('span', { class: 'ico' }, '📇'), el('span', { class: 'lbl' }, 'New recipe card'),
          el('span', { class: 'muted', style: 'color:#fde7d6' }, 'Opens the camera for the front')),
        el('button', { class: 'bigbtn', onclick: quickDish }, el('span', { class: 'ico' }, '🍽️'), el('span', { class: 'lbl' }, 'Dish photo')),
        el('button', { class: 'bigbtn', onclick: quickPerson }, el('span', { class: 'ico' }, '👤'), el('span', { class: 'lbl' }, 'Person photo')),
        el('button', { class: 'bigbtn', onclick: quickSnap }, el('span', { class: 'ico' }, '⚡'), el('span', { class: 'lbl' }, 'Quick photo'), el('span', { class: 'muted' }, 'sort later')),
        el('button', { class: 'bigbtn', onclick: () => importFromGallery() }, el('span', { class: 'ico' }, '🖼️'), el('span', { class: 'lbl' }, 'Add from gallery'))),
      el('div', { class: 'row' },
        el('button', { class: 'btn', onclick: () => go('recipes') }, `All recipes (${recipes.length})`),
        el('button', { class: 'btn', onclick: () => go('people') }, `People (${people.length})`),
        el('button', { class: 'btn', onclick: () => go('inbox') }, `Sort later (${inbox.length})`),
        el('button', { class: 'btn', onclick: () => go('readings') }, `Card readings (${nReadings})`)),
      el('h2', { text: 'Recent recipes' }),
      recent.length ? list : el('div', { class: 'empty', text: 'No recipes yet. Tap New recipe card to start.' }));
  },

  async recipe({ id, fresh }) {
    const r = await DB.get('recipes', id);
    if (!r) return el('div', { class: 'empty', text: 'This recipe is not on this phone.' });
    setTitle(await recipeLabel(r));
    const photos = (await DB.byIndex('photos', 'Recipe_ID', id)).filter(p => !p.Deleted);
    const order = { card: 0, dish: 1, dish_ai: 2, person: 3, inbox: 4 };
    const sideOrder = { front: 0, back: 1, page2: 2, page3: 3, page4: 4 };
    photos.sort((a, b) => (order[a.Kind] - order[b.Kind]) || ((sideOrder[a.Side] ?? 9) - (sideOrder[b.Side] ?? 9)));
    const people = await livePeople();

    const title = el('input', { type: 'text', value: r.Title, placeholder: 'e.g. Grandma\'s Apple Pie', autocomplete: 'off' });
    const from = el('input', { type: 'text', value: r.From_Person, list: 'peopleNames', autocomplete: 'off' });
    const names = el('datalist', { id: 'peopleNames' }, people.map(p => el('option', { value: p.Name })));
    const chapterList = CHAPTERS.some(([v]) => v === (r.Category || '')) ? CHAPTERS : [...CHAPTERS, [r.Category, r.Category]];
    const cat = el('select', {}, chapterList.map(([v, l]) => el('option', { value: v, selected: v === (r.Category || '') }, l)));
    const notes = el('textarea', { placeholder: 'Anything to remember: who makes it, when it is served, a story...' }, r.Capture_Notes || '');
    let saveTimer;
    const autosave = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(async () => {
        const freshR = await DB.get('recipes', id);
        freshR.Title = title.value.trim(); freshR.From_Person = from.value.trim();
        freshR.Category = cat.value; freshR.Capture_Notes = notes.value.trim();
        if (freshR.From_Person) Settings.set({ defaultFrom: freshR.From_Person });
        await saveRecipe(freshR);
        setTitle(await recipeLabel(freshR));
      }, 500);
    };
    [title, from, notes].forEach(i => i.addEventListener('input', autosave));
    cat.addEventListener('change', autosave);

    const nextSide = await nextCardSide(id);
    const grid = el('div', { class: 'grid' }, photos.map(p => photoTile(p, () => openPhoto(p.Photo_ID))));
    if (fresh) {
      setTimeout(() => title.focus(), 50);
      current = { name: 'recipe', params: { id } }; // focus only on first show
      history.replaceState(current, '');
    }

    return el('div', {},
      el('div', { class: 'row' },
        el('button', { class: 'btn primary', onclick: () => snapInto({ Kind: 'card', Side: nextSide, Recipe_ID: id }) },
          `📇 Card ${SIDE_LABEL[nextSide].toLowerCase()}`),
        el('button', { class: 'btn', onclick: () => snapInto({ Kind: 'dish', Recipe_ID: id }) }, '🍽️ Dish'),
        el('button', { class: 'btn', onclick: () => snapInto(async () => {
          const pid = await choosePerson('Who is in this photo?');
          return { Kind: 'person', Person_ID: pid || '', Recipe_ID: id };
        }) }, '👤 Person')),
      photos.length ? grid : el('div', { class: 'empty', text: 'No photos yet.' }),
      el('label', { class: 'field' }, 'Recipe name ', el('span', { class: 'hint' }, '(optional now)'), title),
      el('label', { class: 'field' }, 'From ', el('span', { class: 'hint' }, '(whose recipe)'), from, names),
      el('label', { class: 'field' }, 'Chapter', cat),
      el('label', { class: 'field' }, 'Notes', notes),
      el('div', { class: 'row' },
        el('button', { class: 'btn primary', onclick: () => { autosave(); startNewCard(true); } }, '📇 Save, next card'),
        el('button', { class: 'btn', onclick: () => importFromGallery({ Recipe_ID: id }) }, '🖼️ From gallery')),
      el('div', { class: 'row' },
        el('button', { class: 'btn danger', onclick: async () => {
          if (!confirm('Remove this recipe from the app? Its photos stay in Drive and move to Sort later.')) return;
          const freshR = await DB.get('recipes', id);
          freshR.Deleted = 'yes'; await saveRecipe(freshR);
          for (const p0 of photos) {
            const p = await DB.get('photos', p0.Photo_ID);
            if (!p) continue;
            p.Recipe_ID = ''; if (p.Kind === 'card' || p.Kind === 'dish' || p.Kind === 'dish_ai') p.Kind = 'inbox';
            if (!p.Caption) p.Caption = 'from removed recipe ' + (freshR.Title || freshR.Recipe_ID);
            await savePhotoMeta(p);
          }
          history.back();
        } }, 'Remove recipe')),
      el('p', { class: 'muted', text: `ID ${r.Recipe_ID}` }));
  },

  async recipes() {
    setTitle('All recipes');
    const recipes = await liveRecipes();
    const photos = await livePhotos();
    const search = el('input', { type: 'search', placeholder: 'Search by name or person', class: 'searchbox' });
    const list = el('ul', { class: 'list' });
    const fill = async () => {
      const q = search.value.trim().toLowerCase();
      list.replaceChildren();
      for (const r of recipes) {
        const label = await recipeLabel(r);
        if (q && !(label + ' ' + r.From_Person + ' ' + r.Category).toLowerCase().includes(q)) continue;
        const ps = photos.filter(p => p.Recipe_ID === r.Recipe_ID);
        const t = ps.find(p => p.Kind === 'card' && p.Side === 'front' && p.thumb) || ps.find(p => p.thumb);
        const waiting = ps.filter(p => p.status !== 'done').length;
        list.append(el('li', {}, el('button', { onclick: () => go('recipe', { id: r.Recipe_ID }) },
          t ? el('img', { class: 'thumbsm', src: blobUrl(t.Photo_ID + ':t', t.thumb), alt: '' }) : el('span', { class: 'thumbsm ph' }, '📇'),
          el('span', { class: 'txt' }, el('div', { class: 't1', text: label }),
            el('div', { class: 't2', text: [r.From_Person, r.Category, `${ps.length} photo${ps.length === 1 ? '' : 's'}`, waiting ? `${waiting} waiting` : ''].filter(Boolean).join(' · ') })))));
      }
      if (!list.children.length) list.append(el('li', {}, el('div', { class: 'empty', text: recipes.length ? 'No match.' : 'No recipes yet.' })));
    };
    search.addEventListener('input', fill);
    await fill();
    return el('div', {}, search, list);
  },

  async people() {
    setTitle('People');
    const people = await livePeople();
    const photos = await livePhotos();
    const list = el('ul', { class: 'list' }, people.map(p => {
      const ps = photos.filter(x => x.Person_ID === p.Person_ID);
      const t = ps.find(x => x.thumb);
      return el('li', {}, el('button', { onclick: () => go('person', { id: p.Person_ID }) },
        t ? el('img', { class: 'thumbsm', src: blobUrl(t.Photo_ID + ':t', t.thumb), alt: '' }) : el('span', { class: 'thumbsm ph' }, '👤'),
        el('span', { class: 'txt' }, el('div', { class: 't1', text: p.Name }),
          el('div', { class: 't2', text: [p.Relation, `${ps.length} photo${ps.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ') }))));
    }));
    return el('div', {},
      el('div', { class: 'row' }, el('button', { class: 'btn primary', onclick: async () => {
        const pid = await choosePerson('Add a person');
        if (pid) go('person', { id: pid });
      } }, '+ Add person')),
      people.length ? list : el('div', { class: 'empty', text: 'No people yet.' }));
  },

  async person({ id }) {
    const p = await DB.get('people', id);
    if (!p) return el('div', { class: 'empty', text: 'Not found.' });
    setTitle(p.Name);
    const photos = (await DB.byIndex('photos', 'Person_ID', id)).filter(x => !x.Deleted);
    const name = el('input', { type: 'text', value: p.Name });
    const rel = el('input', { type: 'text', value: p.Relation, placeholder: 'e.g. Mother-in-law' });
    const notes = el('textarea', {}, p.Notes || '');
    let t;
    const autosave = () => { clearTimeout(t); t = setTimeout(async () => {
      const f = await DB.get('people', id);
      f.Name = name.value.trim() || f.Name; f.Relation = rel.value.trim(); f.Notes = notes.value.trim();
      await savePerson(f); setTitle(f.Name);
    }, 500); };
    [name, rel, notes].forEach(i => i.addEventListener('input', autosave));
    return el('div', {},
      el('div', { class: 'row' },
        el('button', { class: 'btn primary', onclick: () => snapInto({ Kind: 'person', Person_ID: id }) }, '📷 Take photo'),
        el('button', { class: 'btn', onclick: () => importFromGallery({ Kind: 'person', Person_ID: id }) }, '🖼️ From gallery')),
      photos.length ? el('div', { class: 'grid' }, photos.map(x => photoTile(x, () => openPhoto(x.Photo_ID))))
                    : el('div', { class: 'empty', text: 'No photos yet.' }),
      el('label', { class: 'field' }, 'Name', name),
      el('label', { class: 'field' }, 'Relation', rel),
      el('label', { class: 'field' }, 'Notes', notes));
  },

  async inbox() {
    setTitle('Sort later');
    const photos = (await livePhotos()).filter(p => p.Kind === 'inbox')
      .sort((a, b) => (a.Created_At < b.Created_At ? 1 : -1));
    return el('div', {},
      el('p', { class: 'muted', text: 'Tap a photo to say what it is and which recipe or person it belongs to.' }),
      photos.length ? el('div', { class: 'grid' }, photos.map(p => photoTile(p, () => openPhoto(p.Photo_ID))))
                    : el('div', { class: 'empty', text: 'Nothing to sort.' }));
  },

  async readings() {
    setTitle('Cards to check');
    const changed = Readings.refresh(true);
    const list = await Readings.all();
    changed.then(c => { if (c && current.name === 'readings') render(); });
    const photos = await livePhotos();
    const ul = el('ul', { class: 'list' });
    for (const r of list) {
      const local = photos.find(p => p.Recipe_ID === r.Recipe_ID && p.Kind === 'card' && p.Side === 'front' && p.thumb);
      const n = Readings.parse(r);
      const left = n.filter(l => !l.status || l.status === 'open').length;
      const pill = el('span', { class: 'pill ' + (READY.includes(r.Status) ? 'warn' : 'ok') }, STATUS_LABEL[r.Status] || r.Status || '');
      ul.append(el('li', { class: 'two' },
        el('button', { onclick: () => go('check', { id: r.Recipe_ID }) },
          local ? el('img', { class: 'thumbsm', src: blobUrl(local.Photo_ID + ':t', local.thumb), alt: '', style: rotStyle(local.Rotate) }) : el('span', { class: 'thumbsm ph' }, '📇'),
          el('span', { class: 'txt' }, el('div', { class: 't1', text: r.Title || r.recipeTitle || 'Untitled card' }),
            el('div', { class: 't2' }, pill, ` ${n.length} lines` + (left && READY.includes(r.Status) ? `, ${left} to go` : '')))),
        el('button', { class: 'btn small side', onclick: () => go('show', { id: r.Recipe_ID }) }, 'Show')));
    }
    const toCheck = list.filter(r => READY.includes(r.Status)).length;
    CardImages.prefetch(list);
    return el('div', {},
      el('p', { class: 'muted', text: list.length
        ? `${toCheck} card${toCheck === 1 ? '' : 's'} ready to check. Tap a card to check it line by line, or Show to see it large.`
        : (Settings.ready() ? 'No readings yet. After you photograph cards, ask Claude to read the new cards.' : 'Set up the Drive connection first.') }),
      list.length ? el('div', { class: 'row' },
        el('button', { class: 'btn primary', onclick: () => go('show', { id: (list.find(r => !READY.includes(r.Status)) || list[0]).Recipe_ID }) }, '🖥️ Show recipes large'),
        el('button', { class: 'btn', onclick: async () => { toast('Checking for new readings...'); await Readings.refresh(true); render(); } }, '↻ Look for new')) : null,
      list.length ? ul : null);
  },

  async check({ id }) {
    const check = Screens.check;
    const rec = await DB.get('readings', id);
    if (!rec) return el('div', { class: 'empty', text: 'This reading is not on this device. Go back and tap Look for new.' });
    setTitle(rec.Title || rec.recipeTitle || 'Check card');
    const lines = Readings.parse(rec);
    const wide = !!(window.matchMedia && window.matchMedia('(min-width: 900px)').matches);
    const st = check.state && check.state.id === id ? check.state
      : (check.state = { id, i: Math.max(0, lines.findIndex(l => !l.status || l.status === 'open')), onlyMarked: false,
                         zoom: wide ? 1 : 2, side: (lines[0] && lines[0].side) || 'front', editing: false });
    st.wide = wide;
    if (st.i > lines.length) st.i = lines.length;
    const line = lines[st.i];
    if (line && line.side && cardPhotos(rec).some(p => p.Side === line.side)) st.side = line.side;
    st.line = line;
    st.redraw = () => render();

    const persist = async (status) => {
      rec.Lines = JSON.stringify(lines);
      if (status) rec.Status = status;
      else if (rec.Status === 'ready to check') rec.Status = 'checking';
      await Readings.save(rec);
    };
    const wants = l => (!l.status || l.status === 'open') && (!st.onlyMarked || needsLook(l));
    const advance = () => {
      const after = lines.findIndex((l, k) => k > st.i && wants(l));
      const any = after >= 0 ? after : lines.findIndex(wants);
      st.i = any >= 0 ? any : lines.length; // past the end = all done
      st.editing = false;
      render();
    };
    const mark = async (status, final) => {
      line.status = status;
      if (final !== undefined) line.final = final; else delete line.final;
      await persist();
      advance();
    };
    const left = lines.filter(l => !l.status || l.status === 'open').length;
    const asks = lines.filter(l => l.status === 'ask').length;

    const panel = photoPanel(rec, st, side => {
      st.side = side;
      const k = lines.findIndex(l => (l.side || 'front') === side);
      if (k >= 0) st.i = k;
      render();
    });

    let card;
    if (!lines.length) {
      card = el('div', { class: 'empty', text: 'Claude has not written any lines for this card yet.' });
    } else if (st.i >= lines.length || (!left && !line)) {
      card = el('div', { class: 'linecard done' },
        el('h2', { text: left ? `${left} line${left === 1 ? '' : 's'} still to check` : 'Every line is checked' }),
        asks ? el('p', { text: `${asks} line${asks === 1 ? ' is' : 's are'} marked Ask family.` }) : null,
        el('div', { class: 'row' },
          el('button', { class: 'btn primary', onclick: async () => {
            await persist('checked'); toast('Marked checked'); Sync.soon(300); go('show', { id }, true);
          } }, '✓ Finished, show it large'),
          left ? el('button', { class: 'btn', onclick: () => { st.onlyMarked = false; st.i = lines.findIndex(l => !l.status || l.status === 'open'); render(); } }, 'Check the rest')
               : el('button', { class: 'btn', onclick: () => { st.i = 0; render(); } }, 'Go over it again')));
    } else {
      const editBox = el('textarea', { class: 'edit', rows: 3 }, lineText(line));
      const flags = (line.flags || []).filter(f => f.note);
      card = el('div', { class: 'linecard' + (line.status && line.status !== 'open' ? ' st-' + line.status : '') },
        el('div', { class: 'linehead' },
          el('span', { text: `${SECTION_LABEL[line.kind] || 'Line'} · ${SIDE_LABEL[line.side] || 'Front'}` }),
          el('span', { text: `Line ${st.i + 1} of ${lines.length}` })),
        st.editing ? el('div', {}, el('label', { class: 'field' }, 'What the card says', editBox),
          el('div', { class: 'row' },
            el('button', { class: 'btn primary', onclick: () => {
              const v = editBox.value.trim();
              if (!v) { editBox.focus(); return; }
              if (line.status === 'added') return mark('added', v);
              mark(v === line.text ? 'ok' : 'changed', v === line.text ? undefined : v);
            } }, 'Save'),
            el('button', { class: 'btn', onclick: async () => {
              st.editing = false;
              if (line.status === 'added' && !line.final) { lines.splice(st.i, 1); st.i = Math.max(0, st.i - 1); await persist(); }
              render();
            } }, 'Cancel'),
            el('button', { class: 'btn danger', onclick: () => mark('removed') }, 'Not on the card')))
          : el('div', { class: 'linetext' }, line.status === 'changed' || line.status === 'added'
              ? el('span', {}, el('s', { class: 'was', text: line.status === 'changed' ? line.text : '' }), ' ', lineText(line))
              : markedText(line)),
        flags.length ? el('ul', { class: 'ainotes' }, flags.map(f => el('li', {}, el('mark', { class: FLAG_CLASS[f.type] || 'f-unsure' }, f.word || ''), ' ', f.note))) : null,
        line.kind === 'title' && line.italian ? el('p', { class: 'muted', text: 'Italian name for the cookbook: ' + line.italian }) : null,
        line.note ? el('p', { class: 'ainote', text: 'Claude: ' + line.note }) : null,
        line.status && line.status !== 'open' ? el('p', { class: 'muted', text: { ok: 'You said this is right.', changed: 'You changed this line.', ask: 'Marked: ask family.', removed: 'Marked: not on the card.', added: 'You added this line.' }[line.status] || '' }) : null,
        st.editing ? null : el('div', { class: 'row actions' },
          el('button', { class: 'btn ok', onclick: () => mark('ok') }, '✓ Right'),
          el('button', { class: 'btn', onclick: () => { st.editing = true; render(); } }, '✎ Change'),
          el('button', { class: 'btn', onclick: () => mark('ask') }, '? Ask family')),
        el('div', { class: 'row nav' },
          el('button', { class: 'btn small', disabled: st.i === 0, onclick: () => { st.i--; st.editing = false; render(); } }, '‹ Back'),
          el('button', { class: 'btn small', onclick: () => {
            lines.splice(st.i + 1, 0, { id: 'add-' + Date.now().toString(36), side: line.side || 'front', kind: line.kind === 'title' ? 'ingredient' : line.kind,
              text: '', final: '', status: 'added', y0: line.y1, y1: line.y1 });
            st.i++; st.editing = true;
            persist().then(render);
          } }, '+ Add a missed line'),
          el('button', { class: 'btn small', disabled: st.i >= lines.length - 1, onclick: () => { st.i++; st.editing = false; render(); } }, 'Next ›')));
      if (st.editing) setTimeout(() => {
        editBox.focus();
        // The keyboard takes part of the screen: keep the box in view.
        setTimeout(() => { if (editBox.scrollIntoView) editBox.scrollIntoView({ block: 'nearest' }); }, 350);
      }, 50);
    }

    const legend = el('p', { class: 'legend' },
      el('mark', { class: 'f-unsure' }, 'unsure'), ' ', el('mark', { class: 'f-unreadable' }, 'can\'t read'), ' ',
      el('mark', { class: 'f-amount' }, 'amount'), ' always confirm amounts');
    const only = el('input', { type: 'checkbox', checked: st.onlyMarked, onchange: () => { st.onlyMarked = only.checked; } });
    const all = el('ol', { class: 'alllines' }, lines.map((l, k) => el('li', { class: (k === st.i ? 'cur ' : '') + 'st-' + (l.status || 'open') },
      el('button', { onclick: () => { st.i = k; st.editing = false; render(); } },
        el('span', { class: 'dot' }), lineText(l) || '(empty)'))));

    // 0.2.1: own class (not 'check', which is the tick-box label style); the
    // screen is a fixed frame, and only the photo box and the text side scroll.
    return el('div', { class: 'ckscr' + (wide ? ' wide' : '') + (st.editing ? ' editing' : '') },
      panel,
      el('div', { class: 'ck-text' },
        el('div', { class: 'progress', text: lines.length ? `${lines.length - left} of ${lines.length} lines checked` + (asks ? ` · ${asks} to ask family` : '') : '' }),
        card,
        rec.AI_Notes ? el('details', { class: 'ainotes-all' }, el('summary', { text: 'Claude\'s notes on this card' }), el('p', { text: rec.AI_Notes })) : null,
        legend,
        el('label', { class: 'check' }, only, 'Only stop on highlighted lines'),
        el('details', { class: 'linelist', open: wide }, el('summary', { text: 'All lines' }), all)));
  },

  async show({ id, side }) {
    const show = Screens.show;
    let list = (await Readings.all());
    const rec = list.find(r => r.Recipe_ID === id);
    if (!rec) return el('div', { class: 'empty', text: 'Not found on this device.' });
    const showable = list.filter(r => !READY.includes(r.Status));
    const ring = showable.some(r => r.Recipe_ID === id) ? showable : list;
    const at = ring.findIndex(r => r.Recipe_ID === id);
    const photos = cardPhotos(rec);
    const sides = [...new Set([...photos.map(p => p.Side), ...Readings.parse(rec).map(l => l.side || 'front')])];
    const curSide = side && sides.includes(side) ? side : sides[0] || 'front';
    const recipe = sideRecipe(rec, curSide);
    setTitle(recipe.italian || recipe.title);
    const from = Settings.get().defaultFrom;
    const photo = photos.find(p => p.Side === curSide);
    const picBox = el('div', { class: 'show-photo' }, el('div', { class: 'framemsg', text: photo ? 'Getting the card photo...' : '' }));
    if (photo) CardImages.get(photo).then(im => picBox.replaceChildren(el('img', { src: im.url, alt: 'Recipe card', style: rotStyle(im.css) })))
      .catch(e => picBox.replaceChildren(el('div', { class: 'framemsg', text: e.message })));
    const move = d => { const n = ring[(at + d + ring.length) % ring.length]; go('show', { id: n.Recipe_ID }, true); };
    const pageId = /^[\w-]{20,}$/.test(rec.Page_File_ID || '') ? rec.Page_File_ID : '';

    const body = el('div', { class: 'show-text' },
      rec.Chapter ? el('div', { class: 'show-chapter', text: rec.Chapter }) : null,
      // Italian cookbook style: Italian name as the heading, English name smaller beneath it.
      el('h1', { text: recipe.italian || recipe.title }),
      recipe.italian ? el('div', { class: 'show-english', text: recipe.title }) : null,
      recipe.subtitle ? el('div', { class: 'show-sub', text: recipe.subtitle }) : null,
      from ? el('div', { class: 'show-from', text: `From ${from}'s recipe box` }) : null,
      recipe.blocks.map(b => b.type === 'heading' ? el('h2', { text: b.text })
        : b.type === 'steps' ? el('ol', { class: 'show-steps' }, b.items.map(t => el('li', { text: t })))
        : b.type === 'notes' ? el('div', { class: 'show-notes' }, b.items.map(t => el('p', { text: t })))
        : el('ul', { class: 'show-ing' }, b.items.map(t => el('li', { text: t })))),
      rec.Story ? el('p', { class: 'show-story', text: rec.Story }) : null,
      READY.includes(rec.Status) ? el('p', { class: 'show-draft', text: 'Not checked yet' }) : null);

    const close = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); go('readings', {}, true); };
    show.keys && document.removeEventListener('keydown', show.keys);
    show.keys = e => {
      if (current.name !== 'show') { document.removeEventListener('keydown', show.keys); return; }
      if (e.key === 'ArrowRight' && ring.length > 1) move(1);
      else if (e.key === 'ArrowLeft' && ring.length > 1) move(-1);
      else if (e.key === 'Escape' && !document.fullscreenElement) close();
    };
    document.addEventListener('keydown', show.keys);

    return el('div', { class: 'show' },
      el('div', { class: 'show-main' }, picBox, body),
      el('div', { class: 'show-bar' },
        sides.length > 1 ? sides.map(sd => el('button', { class: 'btn big' + (sd === curSide ? ' on' : ''), onclick: () => go('show', { id, side: sd }, true) }, SIDE_LABEL[sd] || sd)) : null,
        ring.length > 1 ? el('button', { class: 'btn big', onclick: () => move(-1) }, '‹ Previous') : null,
        ring.length > 1 ? el('button', { class: 'btn big', onclick: () => move(1) }, 'Next ›') : null,
        document.fullscreenEnabled ? el('button', { class: 'btn big', onclick: () => {
          if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen().catch(() => {});
        } }, '⛶ Full screen') : null,
        pageId ? el('a', { class: 'btn big', href: `https://drive.google.com/file/d/${pageId}/view`, target: '_blank', rel: 'noopener' }, '📄 Printable page') : null,
        el('button', { class: 'btn big', onclick: close }, '✕ Close')));
  },

  async settings() {
    setTitle('Setup');
    const s = Settings.get();
    const url = el('input', { type: 'url', value: s.url || '', placeholder: 'https://script.google.com/macros/s/.../exec', autocomplete: 'off' });
    const key = el('input', { type: 'password', value: s.key || '', autocomplete: 'off' });
    const from = el('input', { type: 'text', value: s.defaultFrom || '', placeholder: 'Whose recipes, e.g. her name' });
    const keep = el('input', { type: 'checkbox', checked: !!s.keepFull });
    const result = el('p', { class: 'muted' });
    let est = '';
    try {
      const e = await navigator.storage.estimate();
      est = `This app is using ${fmtBytes(e.usage)} of about ${fmtBytes(e.quota)} available.`;
    } catch (e) { /* not supported */ }
    let persisted = false;
    try { persisted = await navigator.storage.persisted(); } catch (e) { /* not supported */ }
    const last = localStorage.getItem('fc.lastSync');

    return el('div', {},
      el('label', { class: 'field' }, 'Web app link ', el('span', { class: 'hint' }, '(the /exec link from Apps Script)'), url),
      el('label', { class: 'field' }, 'App key ', el('span', { class: 'hint' }, '(from the setup log)'), key),
      el('label', { class: 'field' }, 'Usual "From" name ', el('span', { class: 'hint' }, '(filled in on new cards)'), from),
      el('label', { class: 'check' }, keep, 'Keep full-size photos on this phone after upload'),
      el('p', { class: 'muted', text: 'Off saves phone space: Drive keeps the full-size original, the phone keeps a small preview.' }),
      el('div', { class: 'row' },
        el('button', { class: 'btn primary', onclick: async () => {
          Settings.set({ url: url.value.trim(), key: key.value.trim(), defaultFrom: from.value.trim(), keepFull: keep.checked });
          result.textContent = 'Testing...';
          try {
            const r = await Api.call('ping', {}, 30000);
            if (!r.ok) throw new Error(r.error);
            if (r.chunkRawBytes && r.chunkRawBytes !== CHUNK_RAW_BYTES) throw new Error('Phone app and script versions do not match');
            result.textContent = `Connected. Script version ${r.version}.`;
            Sync.run();
          } catch (e) { result.textContent = 'Saved, but the test failed: ' + e.message; }
          renderSyncBar();
        } }, 'Save and test')),
      result,
      el('h2', { text: 'Phone storage' }),
      el('p', { class: 'muted', text: est || 'Storage size not available.' }),
      el('p', { class: 'muted', text: persisted ? 'Storage is protected from automatic cleanup.' : 'Storage is not yet protected from automatic cleanup. Installing the app to the home screen usually fixes this.' }),
      el('div', { class: 'row' },
        el('button', { class: 'btn', onclick: async () => {
          try { const ok = await navigator.storage.persist(); toast(ok ? 'Storage protected' : 'Chrome did not allow it yet'); } catch (e) { toast('Not supported'); }
          render();
        } }, 'Protect storage'),
        el('button', { class: 'btn', onclick: restoreFromDrive }, 'Restore list from Drive')),
      el('p', { class: 'muted', text: `App version ${APP_VERSION}${last ? ' · last upload ' + new Date(last).toLocaleString() : ''}` }));
  }
};

/** Brings recipe, people and photo records back from the Sheet (no full photos). */
async function restoreFromDrive() {
  try {
    toast('Reading from Drive...', 30000);
    const r = await Api.call('pull', {}, 60000);
    if (!r.ok) throw new Error(r.error);
    let n = 0;
    for (const x of r.recipes) {
      const cur = await DB.get('recipes', x.Recipe_ID);
      if (!cur) { await DB.put('recipes', { ...x, _dirty: 0 }); n++; }
    }
    for (const x of r.people) {
      const cur = await DB.get('people', x.Person_ID);
      if (!cur) { await DB.put('people', { ...x, _dirty: 0 }); n++; }
    }
    for (const x of r.photos) {
      const cur = await DB.get('photos', x.Photo_ID);
      if (!cur) { await DB.put('photos', { ...x, status: 'done', blob: null, thumb: null, Created_At: x.Uploaded_At }); n++; }
    }
    toast(`${n} item${n === 1 ? '' : 's'} restored`);
    render();
  } catch (e) {
    toast('Could not restore: ' + e.message, 5000);
  }
}

/* ------------------------------------------------------------------ */
/* Start                                                                */
/* ------------------------------------------------------------------ */

window.addEventListener('online', () => { renderSyncBar(); Sync.soon(500); });
window.addEventListener('offline', () => renderSyncBar());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  Sync.soon(500);
  // Coming back to the app: look for cards Claude has just read.
  Readings.refresh(true).then(c => { if (c && (current.name === 'home' || current.name === 'readings')) render(); });
});

(async function start() {
  try {
    await DB.open();
  } catch (e) {
    $('#view').textContent = 'This phone would not open the app storage: ' + (e && e.message);
    return;
  }
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) { /* ignore */ }
  history.replaceState({ name: 'home', params: {} }, '');
  current = { name: Settings.ready() ? 'home' : 'settings', params: {} };
  if (current.name === 'settings') history.pushState(current, '');
  await render();
  renderSyncBar();
  Sync.soon(1500);

  if ('serviceWorker' in navigator) {
    // A new release takes over by itself: when a new service worker claims
    // this page, reload once so the screen runs the new files.
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      reloaded = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
      .then(reg => reg.update())
      .catch(() => { /* app still works online without it */ });
  }
})();
