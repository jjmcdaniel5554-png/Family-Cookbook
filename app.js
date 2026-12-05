/* Family Cookbook capture app - phone side
 * Version 0.1.0 (Dec 2, 2026)
 *
 * Everything is saved on the phone first (IndexedDB), then uploaded to the
 * Apps Script back end when there is a connection. Photos go up full size,
 * in 3 MiB chunks, so a weak signal only resends one chunk.
 */
'use strict';

const APP_VERSION = '0.1.4';
const CHUNK_RAW_BYTES = 3 * 1024 * 1024; // must match Code.gs; multiple of 3
const THUMB_PX = 360;
const CATEGORIES = ['', 'Appetizers', 'Breads', 'Breakfast', 'Soups and Salads', 'Main Dishes',
  'Side Dishes', 'Desserts', 'Cookies and Candy', 'Pies', 'Cakes', 'Drinks', 'Holiday', 'Other'];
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
      const req = indexedDB.open('family-cookbook', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('recipes', { keyPath: 'Recipe_ID' });
        db.createObjectStore('people', { keyPath: 'Person_ID' });
        const ph = db.createObjectStore('photos', { keyPath: 'Photo_ID' });
        ph.createIndex('Recipe_ID', 'Recipe_ID');
        ph.createIndex('Person_ID', 'Person_ID');
        ph.createIndex('importKey', 'importKey');
      };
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
    const [recipes, people, photos] = await Promise.all([DB.all('recipes'), DB.all('people'), DB.all('photos')]);
    const waiting = photos.filter(p => p.status !== 'done' && !p.Deleted);
    return {
      records: recipes.filter(r => r._dirty).length + people.filter(p => p._dirty).length +
               photos.filter(p => p._metaDirty).length,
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
    Person_ID: p.Person_ID, Caption: p.Caption, Is_AI: p.Is_AI, Deleted: p.Deleted };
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
    view.replaceChildren(frag);
    $('#backBtn').hidden = current.name === 'home';
    window.scrollTo(0, sameScreen ? scroll : 0);
  } finally {
    rendering = false;
    if (render.again) { render.again = false; render(); }
  }
}
function refreshViewQuietly() {
  if (current.name === 'settings') return; // keep the test result and typed values on screen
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
    src ? el('img', { src, alt: '' }) : el('div', { class: 'noimg' }, p.Kind === 'person' ? '👤' : '📷'),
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
    if (preset) { await apply(preset); return; }
    const kind = el('select', {},
      el('option', { value: 'inbox' }, 'Sort later'),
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
            const rid = await chooseRecipe('Which recipe?');
            if (rid === null) return;
            meta.Recipe_ID = rid;
            if (!rid) meta = { Kind: 'inbox', Caption: KIND_LABEL[k] };
            if (k === 'card' && rid) meta.Side = 'front';
            if (k === 'dish_ai') meta.Is_AI = true;
          } else if (k === 'person') {
            const pid = await choosePerson('Who is in these photos?');
            if (pid === null) return;
            meta = pid ? { Kind: 'person', Person_ID: pid } : { Kind: 'inbox', Caption: 'person' };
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
    img ? el('img', { class: 'preview', src: blobUrl(p.Photo_ID + (p.blob ? ':f' : ':t'), img), alt: '' })
        : el('div', { class: 'empty', text: 'Preview not on this phone (the full photo is in Drive).' }),
    el('p', {}, status, p.Source === 'gallery' ? ' from gallery' : ''),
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
        el('button', { class: 'btn', onclick: () => go('inbox') }, `Sort later (${inbox.length})`)),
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
    const cat = el('select', {}, CATEGORIES.map(c => el('option', { value: c, selected: c === r.Category }, c || '(choose later)')));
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
      el('label', { class: 'field' }, 'Category', cat),
      el('label', { class: 'field' }, 'Notes', notes),
      el('div', { class: 'row' },
        el('button', { class: 'btn primary', onclick: () => { autosave(); startNewCard(true); } }, '📇 Save, next card'),
        el('button', { class: 'btn', onclick: () => importFromGallery({ Recipe_ID: id, Kind: 'dish_ai', Is_AI: true }) }, '✨ Add AI dish picture'),
        el('button', { class: 'btn', onclick: () => {
          const picking = pickPhotos(false);
          (async () => {
            const files = await picking;
            for (const f of files) await addPhoto(f, { Kind: 'card', Side: await nextCardSide(id), Recipe_ID: id, Source: 'gallery' });
            if (files.length) { toast(`${files.length} added`); render(); }
          })();
        } }, '🖼️ Card from gallery')),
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
document.addEventListener('visibilitychange', () => { if (!document.hidden) { Sync.soon(500); } });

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
