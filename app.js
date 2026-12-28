/* ===== PALDOSE image review — data layer ===== */
'use strict';
const LS = { data:'pdr.data.v1', dec:'pdr.dec.v1', links:'pdr.links.v1', ui:'pdr.ui.v1', drugs:'pdr.drugs.v1' };
const PACKAGE_JSON = (() => {
  try { const q = new URLSearchParams(location.search).get('data'); if (q) return q; } catch(e){}
  return 'https://drmohx1.github.io/paldose-packs/paldose.json';
})();
const FALLBACK_JSON = './fallback.json';
const APP_VERSION = '1.0.0';

let DATA = null;   // { imported_at, source, generated, items:[...] }
let DRUGS = {};    // code -> { sci, form, size, price } from the PALDOSE drug data (drugs-mini.json)
let DEC  = {};     // code -> { s:'a'|'r', r:string, t:epochms }
let LINKS = {};    // url  -> { ok:bool, st:int, ct:string, t:epochms }
let UI = { filter:'generated', cur:null, undo:[] };
let ORDER = [];    // indexes into DATA.items for the active filter
let RECENT = [];   // full review order: every code with an image, newest first (review.json)
let PENDING = [];  // the new batch: images that are NOT live yet (./pending/<code>.jpg)
let PENDING_BATCH = '';
let RECHECK = new Map();  // code -> { was:'approved'|'rejected', decided_at, image_at } — picture replaced after the decision
const PAGE = 300;  // how many cards the review queue loads at a time
let POS = 0;

/* ---------- storage ---------- */
function jread(k, d){ try{ const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; }catch(e){ return d; } }
function jwrite(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); return true; }catch(e){ console.warn('ls full', k, e); return false; } }

let STORED_DEC_COUNT = 0;      // how many decisions were on disk when the app started
let DEC_READ_FAILED = false;   // the stored blob exists but would not parse
let DEC_LOCKED = false;        // never overwrite a blob we could not read
let ALLOW_EMPTY = false;       // only an explicit "clear everything" may write an empty map

function loadAll(){
  // decisions: never let a bad read or an empty state destroy what is on the device
  const rawDec = localStorage.getItem(LS.dec);
  DEC = {};
  STORED_DEC_COUNT = 0; DEC_READ_FAILED = false; DEC_LOCKED = false;
  if (rawDec){
    try {
      const parsed = JSON.parse(rawDec);
      if (parsed && typeof parsed === 'object'){ DEC = parsed; STORED_DEC_COUNT = Object.keys(parsed).length; }
      else { throw new Error('not an object'); }
    } catch(e){
      DEC_READ_FAILED = true; DEC_LOCKED = true; STORED_DEC_COUNT = -1;
      try { localStorage.setItem(LS.dec + '.bak.' + Date.now(), rawDec); } catch(_){}
      console.warn('decisions blob unreadable; kept as-is and backed up');
    }
  }
  LINKS= jread(LS.links, {}) || {};
  UI   = Object.assign({ filter:'generated', cur:null, undo:[] }, jread(LS.ui, {}) || {});
  DATA = jread(LS.data, null);
  if (DATA && DATA.items) DATA.items = DATA.items.map(normItem).filter(Boolean);
}
/* ---------- second copy of the decisions, outside localStorage ---------- */
function idbOpen(){
  return new Promise((res, rej) => {
    const r = indexedDB.open('pdr-store', 1);
    r.onupgradeneeded = () => { try { r.result.createObjectStore('kv'); } catch(e){} };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbSet(k, v){
  try {
    const db = await idbOpen();
    await new Promise((res, rej) => {
      const t = db.transaction('kv', 'readwrite');
      t.objectStore('kv').put(v, k);
      t.oncomplete = res; t.onerror = rej;
    });
  } catch(e){}
}
async function idbGet(k){
  try {
    const db = await idbOpen();
    return await new Promise((res, rej) => {
      const t = db.transaction('kv', 'readonly');
      const q = t.objectStore('kv').get(k);
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    });
  } catch(e){ return null; }
}
async function recoverDecisions(){
  let restored = 0;
  if (!DATA){
    const d = await idbGet('data');
    if (d && Array.isArray(d.items) && d.items.length){
      DATA = { imported_at: d.imported_at, source: d.source, generated: d.generated, file: d.file,
               items: d.items.map(normItem).filter(Boolean) };
      jwrite(LS.data, DATA);
      restored = -1;
    }
  }
  const mirror = await idbGet('dec');
  if (!mirror || typeof mirror !== 'object') return 0;
  const m = Object.keys(mirror).length, l = Object.keys(DEC).length;
  if (m <= l) return 0;
  DEC = mirror; DEC_LOCKED = false; DEC_READ_FAILED = false;
  STORED_DEC_COUNT = m;
  jwrite(LS.dec, DEC);
  return m;
}

function saveDec(force){
  const n = Object.keys(DEC).length;
  if (DEC_LOCKED && !force){ toast('ما قدرنا نقرا الأحكام المحفوظة — ما رح نكتب فوقها'); return false; }
  if (!force && !ALLOW_EMPTY && n === 0 && STORED_DEC_COUNT > 0){
    toast('في ' + STORED_DEC_COUNT + ' حكم محفوظ — ما انمسحوا');
    return false;
  }
  const ok = jwrite(LS.dec, DEC);
  if (ok){ STORED_DEC_COUNT = n; ALLOW_EMPTY = false; idbSet('dec', DEC); }
  return ok;
}
function saveUI(){ jwrite(LS.ui, UI); }
function saveLinks(){ jwrite(LS.links, LINKS); }
function saveData(){
  // keep the local copy slim: the long registry reason strings are not needed on the device
  const slim = DATA ? { imported_at: DATA.imported_at, source: DATA.source, generated: DATA.generated, file: DATA.file,
    items: DATA.items.map(it => ({ code:it.code, name:it.name, company:it.company, market:it.market,
      state:it.state, img:it.img, gen:it.gen, kind:it.kind, px:it.px, note:it.note })) } : DATA;
  const ok = jwrite(LS.data, slim);
  if (!ok) toast('مساحة التخزين مليانة — الملف كبير كتير للحفظ');
  if (ok) idbSet('data', slim);
  return ok;
}

/* ---------- codes the user already decided (hidden from every queue) ---------- */
let DECIDED = new Set();
async function loadDecided(){
  try{
    const r = await fetch('decided.json?v=' + Date.now(), {cache:'no-store'});
    if (!r.ok) return;
    const j = await r.json();
    DECIDED = new Set([...(j.approved || []), ...(j.rejected || [])].filter(c => !RECHECK.has(c)));
  }catch(e){}
}

async function loadRecheck(){
  try{
    const r = await fetch('recheck.json?v=' + Date.now(), {cache:'no-store'});
    if (!r.ok) return;
    const j = await r.json();
    RECHECK = new Map();
    for (const it of (j.items || [])) if (it && it.code) RECHECK.set(it.code, it);
  }catch(e){}
}

const BATCH_PARAM = (new URLSearchParams(location.search).get('batch') || '').replace(/[^a-z0-9_.-]/gi, '');
async function loadPending(){
  try{
    const r = await fetch((BATCH_PARAM || 'pending.json') + '?v=' + Date.now(), {cache:'no-store'});
    if (!r.ok) return;
    const j = await r.json();
    PENDING_BATCH = j.batch || '';
    PENDING = (j.items || []).filter(p => p && p.code).map(p => ({
      code:p.code, name:p.name || '', company:p.company || '', market:p.market || '',
      state:'pending', img:p.img || ('./pending/' + p.code + '.jpg'), gen:false,
      kind:p.kind || 'physical_photo', flags:p.flags || [], reason:'', zero:'',
      px:p.px || '', note:p.note || ''
    }));
  }catch(e){}
}

/* the five-category classification (categories.json): display only, never changes a state */
let CATEGORIES = { counts:{}, codes:{}, labels:{}, total:0 };
async function loadCategories(){
  try{
    const r = await fetch('categories.json?v=' + Date.now(), {cache:'no-store'});
    if (!r.ok) return;
    const j = await r.json();
    CATEGORIES = { counts: j.counts || {}, codes: j.codes || {}, labels: j.labels || {}, total: j.total || 0 };
  }catch(e){}
}

async function loadRecent(){
  for (const f of ['review.json','recent.json']){
    try{
      const r = await fetch(f + '?v=' + Date.now(), {cache:'no-store'});
      if (!r.ok) continue;
      const j = await r.json();
      if (Array.isArray(j && j.codes) && j.codes.length){ RECENT = j.codes; return; }
    }catch(e){}
  }
}

function loadMore(){
  UI.limit = (UI.limit || PAGE) + PAGE; saveUI();
  rebuildOrder(false);
  const p = firstUndecided(0); POS = p >= 0 ? p : ORDER.length;
  saveUI(); paint(); paintMenu();
  toast('حمّلنا ' + Math.min(UI.limit, RECENT.length).toLocaleString('en-US') + ' كارت');
}


/* the server-side decision lists: approved.json + rejected.json (survive any device, any cache clear) */
async function loadDecisionLists(){
  for (const f of ['approved.json','rejected.json']){
    try{
      const r = await fetch(f + '?v=' + Date.now(), {cache:'no-store'});
      if (!r.ok) continue;
      const j = await r.json();
      for (const c of (j.codes || [])) if (!RECHECK.has(c)) DECIDED.add(c);
    }catch(e){}
  }
}

/* ---------- items ---------- */
function normItem(it){
  if (!it || !it.code) return null;
  // accepts both a raw package record (url / generated_url) and one we stored ourselves (img)
  const src = it.url || it.img || null, gen = it.generated_url || null;
  if (!src && !gen) return null;                       // never show an item with no picture
  return {
    code: it.code, name: (it.name || '').trim(), company: it.company || '',
    market: it.market || '', state: it.state || '', img: src || gen,
    gen: (it.gen != null ? !!it.gen : (!src && !!gen)), kind: it.image_kind || it.kind || '',
    flags: it.flags || [], reason: it.reason || '', zero: it.zero_type || ''
  };
}

function applyDataset(items, meta){
  if (DECIDED.size) items = items.filter(it => !it || !DECIDED.has(it.code));
  if (PENDING.length){
    const pend = new Set(PENDING.map(p => p.code));
    items = PENDING.concat(items.filter(it => it && !pend.has(it.code)));
  }
  DATA = { imported_at: new Date().toISOString(), source: meta.source || 'import',
           generated: meta.generated || '', file: meta.file || '', items };
  saveData();
  rebuildOrder(true);
  paintSource();
}

function rebuildOrder(keepPos){
  const prev = keepPos && currentItem() ? currentItem().code : null;
  ORDER = [];
  if (DATA && DATA.items){
    for (let i=0;i<DATA.items.length;i++){
      const it = DATA.items[i];
      if (UI.filter === 'recent'){ continue; }          // filled below, in recent.json order
      if (UI.filter === 'pending'){ if (it.state === 'pending') ORDER.push(i); }
      else if (UI.filter === 'photos'){ if (it.state === 'photograph') ORDER.push(i); }
      else if (UI.filter === 'generated'){ if (it.state === 'generated') ORDER.push(i); }
      else if (UI.filter.indexOf('cat-') === 0){ if (CATEGORIES.codes[it.code] === UI.filter) ORDER.push(i); }
      else ORDER.push(i);
    }
  }
  if (UI.filter === 'recent' && DATA && DATA.items){
    const idx = new Map();
    for (let i=0;i<DATA.items.length;i++) idx.set(DATA.items[i].code, i);
    for (const c of RECENT){
      const i = idx.get(c); if (i != null) ORDER.push(i);
    }
  }
  if (!ORDER.length){ POS = 0; return; }
  const at = prev ? ORDER.findIndex(i => DATA.items[i].code === prev) : -1;
  if (at >= 0 && !DEC[DATA.items[ORDER[at]].code]){ POS = at; return; }
  const p = firstUndecided(at >= 0 ? at : 0);
  POS = p >= 0 ? p : ORDER.length;      // ORDER.length means: nothing undecided left
}
function firstUndecided(from){
  const n = ORDER.length; if (!n) return -1;
  const start = (((from || 0) % n) + n) % n;
  for (let k=0;k<n;k++){
    const p = (start + k) % n;
    if (!DEC[DATA.items[ORDER[p]].code]) return p;
  }
  return -1;
}
function nextUndecided(from){
  const n = ORDER.length; if (!n) return -1;
  for (let k=1;k<=n;k++){
    const p = (from + k) % n;
    if (!DEC[DATA.items[ORDER[p]].code]) return p;
  }
  return -1;
}
function currentItem(){ return ORDER.length && POS >= 0 && POS < ORDER.length ? DATA.items[ORDER[POS]] : null; }
function itemByCode(code){ return DATA ? DATA.items.find(i => i.code === code) || null : null; }
function countNoun(){
  if (UI.filter.indexOf('cat-') === 0) return 'كود بالفئة';
  return UI.filter === 'pending' ? 'صورة بالدفعة الجديدة' : UI.filter === 'generated' ? 'صورة مولّدة' : UI.filter === 'recent' ? 'صورة للمراجعة' : UI.filter === 'photos' ? 'صورة حقيقية' : 'صورة';
}
function filterLabel(){
  if (UI.filter.indexOf('cat-') === 0) return CATEGORIES.labels[UI.filter] || 'فئة';
  return UI.filter === 'pending' ? 'الدفعة الجديدة'
       : UI.filter === 'recent' ? 'للمراجعة'
       : UI.filter === 'photos' ? 'الصور الحقيقية'
       : UI.filter === 'generated' ? 'الصور المولّدة' : 'كل اللي إله صورة';
}
function filterCount(){ return ORDER.length; }

/* ---------- decisions ---------- */
function decide(item, s, reason){
  if (!item || (DEC[item.code] && !RECHECK.has(item.code))) return false;   // one decision, except a re-review card
  DEC[item.code] = { s, r: (reason||'').trim(), t: Date.now() };
  UI.undo = UI.undo.filter(c => c !== item.code);
  UI.undo.push(item.code);
  if (UI.undo.length > 200) UI.undo.shift();
  saveDec(); saveUI();
  return true;
}
function undoCode(code){
  if (!code || !DEC[code]) return null;
  delete DEC[code];
  UI.undo = UI.undo.filter(c => c !== code);
  saveDec(); saveUI();
  return itemByCode(code);
}
function undoLast(){
  const code = UI.undo.pop();
  if (!code) return null;
  delete DEC[code];
  saveDec(); saveUI();
  const it = itemByCode(code);
  if (it){
    const p = ORDER.findIndex(i => DATA.items[i].code === code);
    if (p >= 0) POS = p;
  }
  return it;
}
function counts(){
  const items = DATA ? DATA.items : [];
  const present = new Set(items.map(i => i.code));
  // the counters follow the active filter, so "how many of these did I review" is always the visible set
  const inFilter = new Set(ORDER.map(i => items[i].code));
  let ok=0, no=0;
  for (const code of inFilter){ const d = DEC[code]; if (d) (d.s === 'a' ? ok++ : no++); }
  let broken = 0;
  for (const it of items) if (LINKS[it.img] && !LINKS[it.img].ok) broken++;
  const total = inFilter.size;
  let allOk=0, allNo=0;
  for (const code in DEC){ if (present.has(code)) (DEC[code].s === 'a' ? allOk++ : allNo++); }
  return { ok, no, rest: Math.max(0, total - ok - no), total, filterTotal: ORDER.length, broken, allOk, allNo };
}
function allCounts(){
  let ok=0,no=0;
  for (const it of (DATA ? DATA.items : [])){ const d = DEC[it.code]; if (d) d.s==='a'?ok++:no++; }
  return {ok,no};
}

/* ---------- image urls / link check ---------- */
function allImageUrls(){
  const set = new Set();
  for (const it of (DATA ? DATA.items : [])) if (it.img) set.add(it.img);
  return [...set];
}
let CHK = { running:false, total:0, done:0, broken:0, started:0 };

async function checkOne(url){
  const t = Date.now();
  try{
    const r = await fetch(url, { method:'HEAD', cache:'no-store' });
    const ct = (r.headers.get('content-type')||'').toLowerCase();
    if (r.ok && (ct.startsWith('image/') || ct === '')) return { ok:true, st:r.status, ct, t };
    if (r.status === 405 || r.status === 403 || !r.ok) {
      const r2 = await fetch(url, { method:'GET', cache:'no-store', headers:{ Range:'bytes=0-1023' } });
      const ct2 = (r2.headers.get('content-type')||'').toLowerCase();
      return { ok: r2.ok && ct2.startsWith('image/'), st:r2.status, ct:ct2, t };
    }
    return { ok:false, st:r.status, ct, t };
  }catch(e){
    try{
      const r2 = await fetch(url, { method:'GET', cache:'no-store', headers:{ Range:'bytes=0-1023' } });
      const ct2 = (r2.headers.get('content-type')||'').toLowerCase();
      return { ok: r2.ok && ct2.startsWith('image/'), st:r2.status, ct:ct2, t };
    }catch(e2){ return { ok:false, st:0, ct:'', t }; }
  }
}

async function runLinkCheck(force){
  if (CHK.running || !DATA) return;
  // only the cards in the current filter: 695 instead of the whole manifest
  const scope = new Set(ORDER.map(i => DATA.items[i].img).filter(Boolean));
  const urls = [...scope].filter(u => force || !LINKS[u]);
  CHK = { running:true, total:urls.length, done:0, broken:0, started:Date.now() };
  if (!urls.length){ CHK.running=false; onCheckProgress(); toast('كل الروابط مفحوصة'); return; }
  paintCheck();
  let cursor = 0, sinceSave = 0;
  const worker = async () => {
    while (cursor < urls.length){
      const u = urls[cursor++];
      const res = await checkOne(u);
      LINKS[u] = res;
      CHK.done++; if (!res.ok) CHK.broken++;
      if (++sinceSave >= 30){ sinceSave = 0; saveLinks(); onCheckProgress(); }
      else if (CHK.done % 5 === 0) onCheckProgress();
    }
  };
  await Promise.all(Array.from({length:6}, worker));
  saveLinks(); CHK.running = false; onCheckProgress();
  toast(CHK.broken ? ('خلص الفحص: ' + CHK.broken + ' رابط مكسور') : 'خلص الفحص: كل الروابط شغالة');
}

function checkStats(){
  const urls = allImageUrls();
  let done=0, broken=0;
  for (const u of urls){ if (LINKS[u]){ done++; if (!LINKS[u].ok) broken++; } }
  return { total: urls.length, done, broken };
}

/* ---------- export ---------- */
function isoNow(){ return new Date().toISOString(); }
function stamp(){
  const d = new Date(), p = n => String(n).padStart(2,'0');
  return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
}
function meta(){ return { file: DATA.file || '', imported_at: DATA.imported_at, generated: DATA.generated || '', filter: UI.filter }; }

function buildExport(){
  const st = stamp();
  const approved = [], rejected = [], broken = [];
  for (const it of DATA.items){
    const d = DEC[it.code];
    if (d && d.s === 'a') approved.push({ code: it.code, name: it.name, company: it.company,
      url: it.img, decided_at: new Date(d.t).toISOString() });
    if (d && d.s === 'r') rejected.push({ code: it.code, name: it.name, company: it.company,
      url: it.img, reason: d.r || '', decided_at: new Date(d.t).toISOString() });
    if (LINKS[it.img] && !LINKS[it.img].ok) broken.push({ code: it.code, name: it.name,
      url: it.img, status: LINKS[it.img].st || 0 });
  }
  const decisions = {};
  for (const code in DEC) decisions[code] = {
    status: DEC[code].s === 'a' ? 'approved' : 'rejected',
    reason: DEC[code].r || '', decided_at: new Date(DEC[code].t).toISOString()
  };
  const head = { app:'PALDOSE image review', version:APP_VERSION, exported_at: isoNow(), source: meta() };
  const csv = rows => 'code,name,status,reason,image_url,decided_at\n' + rows.map(r =>
      [r.code, r.name, r.status, r.reason, r.url, r.decided_at].map(v => '"' + String(v==null?'':v).replace(/"/g,'""') + '"').join(',')
    ).join('\n');
  const csvRows = approved.map(r => ({...r, status:'approved', reason:''}))
    .concat(rejected.map(r => ({...r, status:'rejected', reason:r.reason})));

  return {
    counts: { approved: approved.length, rejected: rejected.length, broken: broken.length,
              decided: approved.length + rejected.length, total: DATA.items.length },
    files: [
      { name: 'paldose-approved-' + st + '.json', mime:'application/json',
        text: JSON.stringify({ ...head, list:'approved', count: approved.length, items: approved }, null, 1) },
      { name: 'paldose-modifications-' + st + '.json', mime:'application/json',
        text: JSON.stringify({ ...head, list:'modifications', count: rejected.length, items: rejected }, null, 1) },
      { name: 'paldose-broken-links-' + st + '.json', mime:'application/json',
        text: JSON.stringify({ ...head, list:'broken_links', count: broken.length, items: broken }, null, 1) },
      { name: 'paldose-review-' + st + '.csv', mime:'text/csv',
        text: csv(csvRows) },
      { name: 'paldose-full-backup-' + st + '.json', mime:'application/json',
        text: JSON.stringify({ ...head, list:'full', counts: { approved: approved.length, rejected: rejected.length,
          broken: broken.length, total: DATA.items.length },
          items: DATA.items.map(it => { const d = DEC[it.code]; return { code: it.code, name: it.name, company: it.company,
            url: it.img, status: d ? (d.s === 'a' ? 'approved' : 'rejected') : 'undecided',
            reason: d ? (d.r || '') : '', decided_at: d ? new Date(d.t).toISOString() : null,
            link_ok: LINKS[it.img] ? !!LINKS[it.img].ok : null }; }),
          decisions, broken_links: broken }, null, 1) }
    ]
  };
}

function downloadText(name, text, mime){
  const blob = new Blob([text], { type: (mime||'application/json') + ';charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 4000);
  return url;
}

/* ===== minimal ZIP writer (no dependencies, runs in the browser) ===== */
'use strict';
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++){
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes){
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

async function deflateRaw(bytes){
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  } catch(e){ return null; }
}

async function makeZip(files){
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2)) & 0xFFFF;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;

  for (const f of files){
    const raw = enc.encode(f.text);
    let data = raw, method = 0;
    const packed = await deflateRaw(raw);
    if (packed && packed.length < raw.length){ data = packed; method = 8; }
    const crc = crc32(raw);
    const name = enc.encode(f.name);

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);          // UTF-8 names
    lv.setUint16(8, method, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);
    parts.push(local, data);

    const cd = new Uint8Array(46 + name.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    cd.set(name, 46);
    central.push(cd);

    offset += local.length + data.length;
  }
  const cdSize = central.reduce((a, b) => a + b.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}

/* ===== PALDOSE image review — UI layer ===== */
'use strict';
const $ = s => document.querySelector(s);
const el = (t, c, h) => { const n = document.createElement(t); if (c) n.className = c; if (h != null) n.innerHTML = h; return n; };

const STATE_LABEL = {
  photograph:'صورة حقيقية', official_artwork:'رسم رسمي', wrong_product:'منتج غلط',
  held:'موقوف', unjudged:'ما انفحص', zero:'بلا صورة', generated:'صورة مولّدة'
};
const CHIPS = ['صورة منتج تاني','اللوجو/الستيكر مغطي العلبة','الصورة مو واضحة','بدها تدوير','بدها قص','دقة واطية','فيها علامة مائية'];

let pendingReject = null;
let lastExport = null;

/* ---------- toast ---------- */
let toastT = null;
function toast(msg){
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2400);
}

/* ---------- painting ---------- */
function paintSource(){
  const line = $('#srcLine');
  if (!DATA){
    const n = Object.keys(DEC).length;
    line.textContent = n ? ('ما في ملف محمّل — و' + n + ' حكم محفوظ على جهازك') : 'عم نجيب الملف…';
    return;
  }
  const n = filterCount().toLocaleString('en-US');
  const when = new Date(DATA.imported_at);
  const f = DATA.file || (DATA.source === 'default' ? 'النسخة المحفوظة' : 'ملف');
  line.textContent = f + ' · ' + n + ' ' + countNoun() +
    ' · ' + when.toLocaleDateString('ar-EG', { day:'numeric', month:'short' });
}

function paintStats(){
  const c = counts();
  $('#nOk').textContent = c.ok.toLocaleString('en-US');
  $('#nNo').textContent = c.no.toLocaleString('en-US');
  $('#nRest').textContent = c.rest.toLocaleString('en-US');
  const tot = Math.max(1, c.total);
  $('#barA').style.width = (c.ok / tot * 100) + '%';
  $('#barR').style.width = (c.no / tot * 100) + '%';
  const it0 = currentItem();
  const decidedNow = it0 && DEC[it0.code];
  const undoBtn = $('#btnUndo'); if (undoBtn) undoBtn.disabled = !(decidedNow || UI.undo.length);
  const doneN = c.ok + c.no, allN = c.total;
  const pl = $('#progLabel'), pc = $('#progCount');
  if (pl) pl.textContent = 'راجعت ' + doneN.toLocaleString('en-US') + ' من ' + allN.toLocaleString('en-US') + ' ' + countNoun();
  if (pc) { pc.setAttribute('dir','ltr'); pc.textContent = doneN.toLocaleString('en-US') + ' / ' + allN.toLocaleString('en-US'); }
  $('#hint').textContent = decidedNow
    ? (it0.code + ' محكوم سابقاً: ' + (decidedNow.s === 'a' ? 'معتمد' : 'مرفوض') + ' · اضغط تراجع لتغييره')
    : (c.filterTotal
        ? (UI.filter.indexOf('cat-') === 0 ? 'فئة للعرض والمراجعة · سواب يمين = اعتماد · سواب يسار = رفض'
           : UI.filter === 'pending' ? 'الدفعة الجديدة · سواب يمين = اعتماد · سواب يسار = رفض'
           : UI.filter === 'recent' ? 'جديد · سواب يمين = اعتماد · سواب يسار = رفض'
           : UI.filter === 'generated' ? 'مولّدة · سواب يمين = اعتماد · سواب يسار = رفض'
           : UI.filter === 'photos' ? 'سواب يمين = اعتماد · سواب يسار = رفض' : 'كل الصور اللي إلها رابط · سواب يمين/يسار')
        : 'ما في صور بهالفلتر');
}

function thumbOf(it){
  // the new batch lives in ./pending/ until he approves it — never the packs URL
  if (it.state === 'pending') return it.img;
  // generated renders keep their 300px thumb in the thumbs repo; older photos ship a local ./thumbs copy
  if (it.state === 'generated') return 'https://drmohx1.github.io/paldose-thumbs/' + it.code + '.jpg';
  return './thumbs/' + it.code + '.jpg';
}
/* ---------- photo panel auto-fit ----------
   The generated canvases carry a wide white margin around the pack, so a plain
   contain render leaves a big empty box. Measure the pack's own bounding box in
   the browser (same-origin canvas) and scale the image about that box's centre
   so the pack fills the frame. Nothing is cropped: the scale never exceeds the
   box, so the whole pack (and its caption plate) stays inside the frame. */
const boxCache = new Map();
function contentBox(src){
  if (boxCache.has(src)) return Promise.resolve(boxCache.get(src));
  return new Promise(res => {
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => {
      try {
        const c = document.createElement('canvas');
        const w = c.width = im.naturalWidth, h = c.height = im.naturalHeight;
        const g = c.getContext('2d');
        g.drawImage(im, 0, 0);
        const d = g.getImageData(0, 0, w, h).data;
        let x0 = w, y0 = h, x1 = 0, y1 = 0;
        for (let y = 0; y < h; y++){
          const row = y * w * 4;
          for (let x = 0; x < w; x++){
            const i = row + x * 4;
            if (d[i] < 244 || d[i+1] < 244 || d[i+2] < 244){
              if (x < x0) x0 = x; if (x > x1) x1 = x;
              if (y < y0) y0 = y; if (y > y1) y1 = y;
            }
          }
        }
        let box = null;
        if (x1 > x0 && y1 > y0){
          // pad the detected box by 2.5% per side so nothing at the edge can be
          // clipped even if a very light pixel was missed by the threshold
          const pad = 0.025;
          const bw = Math.min(1, (x1 - x0 + 1) / w + 2 * pad), bh = Math.min(1, (y1 - y0 + 1) / h + 2 * pad);
          box = { s: Math.min(1 / bw, 1 / bh), cx: (x0 + x1 + 1) / 2 / w, cy: (y0 + y1 + 1) / 2 / h };
        }
        // the scale maths assumes a square source drawn in a square frame; a
        // non-square photo is already tightly cropped, so leave it on plain contain
        if (Math.abs(w - h) > Math.max(w, h) * 0.01) box = null;
        boxCache.set(src, box);
        res(box);
      } catch (e) { boxCache.set(src, null); res(null); }
    };
    im.onerror = () => { boxCache.set(src, null); res(null); };
    im.src = src;
  });
}
function fitShot(img, src){
  contentBox(src).then(box => {
    if (!box || !img.isConnected || img.getAttribute('src') !== src) return;
    // only fill when the gain is worth it and the zoom stays modest; otherwise
    // plain contain. The scale is derived from the padded content box, so the
    // whole image (logo, side text, caption plate) always stays inside the frame.
    if (!(box.s > 1.04) || box.s > 1.5) { img.style.transform = ''; return; }
    const s = box.s;
    img.style.transformOrigin = (box.cx * 100).toFixed(2) + '% ' + (box.cy * 100).toFixed(2) + '%';
    img.style.transform = 'scale(' + s.toFixed(3) + ')';
  });
}
const preloaded = new Set();
function preloadThumb(it){
  if (!it) return;
  const u = thumbOf(it);
  if (preloaded.has(u)) return;
  preloaded.add(u);
  const i = new Image(); i.decoding = 'async'; i.src = u;
}
function preloadAround(){
  if (!DATA || !ORDER.length) return;
  for (let k = 1; k <= 3; k++){ const p = POS + k; if (p < ORDER.length) preloadThumb(DATA.items[ORDER[p]]); }
  for (let k = 1; k <= 2; k++){ const p = POS - k; if (p >= 0) preloadThumb(DATA.items[ORDER[p]]); }
}
function stateBadges(it){
  const out = [];
  const lbl = STATE_LABEL[it.state];
  if (lbl && it.state !== 'photograph') out.push(['', lbl]);
  if (it.gen) out.push(['', 'صورة مولّدة']);
  if (LINKS[it.img] && !LINKS[it.img].ok) out.push(['bad', 'رابط مكسور']);
  if (DEC[it.code]) out.push(['dec', DEC[it.code].s === 'a' ? 'معتمد سابقاً' : 'مرفوض سابقاً']);
  return out;
}

const FORM_ICON = {
  tab:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9" cy="12" r="5"/><path d="M9 7v10"/><rect x="14.5" y="8" width="7" height="8" rx="4" transform="rotate(-20 18 12)"/></svg>',
  cap:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="8" width="11" height="8" rx="4"/><path d="M14 8h3a4 4 0 010 8h-3"/></svg>',
  vial:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 3h6v3l1 2v11a2 2 0 01-2 2h-4a2 2 0 01-2-2V8l1-2z"/><path d="M8 12h8"/></svg>',
  amp:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l3 4-1 3v9a2 2 0 01-2 2 2 2 0 01-2-2V10L9 7z"/></svg>',
  bottle:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M10 3h4v3h-4z"/><path d="M8 8h8v11a2 2 0 01-2 2h-4a2 2 0 01-2-2z"/></svg>',
  drops:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 4c3 4 5 6.5 5 9a5 5 0 01-10 0c0-2.5 2-5 5-9z"/></svg>',
  tube:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M8 4h8v14a3 3 0 01-3 3h-2a3 3 0 01-3-3z"/><path d="M8 8h8"/></svg>',
  bag:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 7h12l-1 13H7z"/><path d="M9 7a3 3 0 016 0"/></svg>',
  supp:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3c3 4 4 6 4 9a4 4 0 01-8 0c0-3 1-5 4-9z"/></svg>',
  other:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 10h8M8 14h5"/></svg>'
};
function formClass(form){
  const f = (form || '').toLowerCase();
  if (/suppos|ovul/.test(f)) return 'f-pink';
  if (/drop|eye|ear|solution|syrup|suspension|elixir|spray|emulsion/.test(f)) return 'f-violet';
  if (/capsule|caps/.test(f)) return 'f-indigo';
  if (/tablet|film|coated/.test(f)) return 'f-blue';
  if (/vial|ampoule|infusion/.test(f)) return 'f-rose';
  if (/cream|ointment|gel|paste/.test(f)) return 'f-amber';
  return '';
}
function formIcon(form){
  const f = (form || '').toLowerCase();
  if (/suppos|ovul/.test(f)) return FORM_ICON.supp;
  if (/drop|eye|ear|solution|syrup|suspension|elixir|spray|emulsion/.test(f)) return FORM_ICON.drops;
  if (/capsule|caps/.test(f)) return FORM_ICON.cap;
  if (/tablet|film|coated/.test(f)) return FORM_ICON.tab;
  if (/vial|infusion/.test(f)) return FORM_ICON.vial;
  if (/ampoule/.test(f)) return FORM_ICON.amp;
  if (/sachet|powder|gran|bag/.test(f)) return FORM_ICON.bag;
  if (/cream|ointment|gel|paste/.test(f)) return FORM_ICON.tube;
  if (/bottle|lotion|shampoo/.test(f)) return FORM_ICON.bottle;
  return FORM_ICON.other;
}
function drugOf(it){ return DRUGS[it.code] || null; }

function paint(){
  paintStats(); paintSource(); paintCheck();
  const deck = $('#deck');
  deck.style.transition = ''; deck.style.transform = ''; deck.style.opacity = '1';
  deck.innerHTML = '';
  const it = currentItem();
  if (!it){
    deck.appendChild(el('div', 'empty', DATA
      ? '<b>خلصت هالمجموعة 🎉</b>ما بقي صور بهالفلتر. صدّر القوائم من القائمة.'
      : '<b>ما في ملف</b>بيتحمّل paldose.json لحاله…'));
    return;
  }
  const d = drugOf(it);
  const card = el('div', 'card drug-card'); card.id = 'card';

  const imgBox = el('div', 'dc-image');
  const thumb = new Image();
  thumb.alt = it.name; thumb.decoding = 'async'; thumb.draggable = false; thumb.loading = 'lazy';
  thumb.onload = () => thumb.classList.add('ready');
  thumb.onerror = () => { if (!thumb.dataset.fb && it.img && it.img !== thumbOf(it)){ thumb.dataset.fb = '1'; thumb.src = it.img; } };
  thumb.src = thumbOf(it);
  imgBox.appendChild(thumb);

  const top = el('div', 'dc-top');
  if (it.state === 'pending'){
    const nb = el('span', 'dc-gen', 'دفعة جديدة · بانتظار قرارك');
    nb.style.background = '#0d4f8b'; nb.style.color = '#d6ecff'; nb.style.fontWeight = '800';
    top.appendChild(nb);
  }
  const comp = el('div', 'dc-company');
  comp.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 21V8l7-4v4l7-4v17H3zm3-3h3v-3H6v3zm5 0h3v-3h-3v3zm-5-5h3v-3H6v3zm5 0h3v-3h-3v3zM17 21h4V9l-4-2v14z"/></svg>' +
    '<span>' + escapeHtml(it.company || '—') + '</span>';
  top.appendChild(comp);
  if (it.state === 'generated') top.appendChild(el('span', 'dc-gen', 'مولّدة'));
  let reRow = null;
  if (RECHECK.has(it.code)){
    const rc = RECHECK.get(it.code);
    const bd = el('span', 'dc-gen', 'إعادة مراجعة · كانت ' + (rc.was === 'approved' ? 'معتمدة' : 'مرفوضة') + ' وصورتها تبدّلت');
    bd.style.background = '#7a4b00'; bd.style.color = '#ffd9a3';
    bd.style.fontSize = '11.5px';
    reRow = el('div');
    reRow.style.cssText = 'display:flex;margin:0 0 3px;direction:rtl';
    reRow.appendChild(bd);
  }

  const info = el('div', 'dc-info');
  info.appendChild(el('h3', 'dc-name', escapeHtml(it.name)));
  if (it.state === 'pending' && (it.px || it.note)){
    const pr = el('div');
    pr.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:2px 0 2px;direction:rtl;min-width:0;max-width:100%';
    if (it.px){
      const sz = el('span', 'dc-gen', escapeHtml(it.px + ' بكسل'));
      sz.style.background = '#233042'; sz.style.color = '#cfe0f5'; sz.dir = 'ltr';
      pr.appendChild(sz);
    }
    info.appendChild(pr);
    if (it.note){
      const nt = el('div', '');
      nt.style.cssText = 'display:block;max-width:100%;white-space:normal;overflow-wrap:anywhere;direction:rtl;' +
        'text-align:right;font-size:11px;line-height:1.5;padding:5px 8px;border-radius:8px;' +
        'background:#5a3a00;color:#ffe0a8;font-weight:600';
      nt.textContent = it.note;
      info.appendChild(nt);
    }
  }
  const meta = el('div', 'dc-meta-row');
  const sci = (d && d.sci) ? d.sci : '';
  meta.appendChild(el('span', 'dc-active', escapeHtml(sci || it.code)));
  info.appendChild(meta);
  const prow = el('div', 'dc-price-row');
  prow.appendChild(el('span', 'dc-price', (d && d.price != null && d.price !== '') ? (escapeHtml(String(d.price)) + ' ₪') : '—'));
  prow.appendChild(el('span', 'dc-code', it.code));
  info.appendChild(prow);

  const acts = el('div', 'dc-actions');
  const formChip = el('div', 'dc-form ' + formClass(d && d.form));
  formChip.innerHTML = formIcon(d && d.form) + '<span>' + escapeHtml((d && d.form) ? d.form : '—') + '</span>';
  acts.appendChild(formChip);
  const bApp = el('button', 'dc-approve', '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5l5 5L20 6.5"/></svg> اعتماد');
  bApp.id = 'btnApprove'; bApp.setAttribute('aria-label','اعتماد');
  acts.appendChild(bApp);
  const row = el('div', 'dc-row');
  const bRej = el('button', 'dc-reject', 'رفض'); bRej.id = 'btnReject';
  const bUndo = el('button', 'dc-undo', 'تراجع'); bUndo.id = 'btnUndo'; bUndo.disabled = !(DEC[it.code] || UI.undo.length);
  row.appendChild(bRej); row.appendChild(bUndo);
  acts.appendChild(row);

  const tOk = el('div', 'tint ok', '<span>اعتماد</span>');
  const tNo = el('div', 'tint no', '<span>رفض</span>');

  UI.cur = it.code;
  if (reRow) info.insertBefore(reRow, info.firstChild);
  card.append(imgBox, top, info, acts, tOk, tNo);
  deck.appendChild(card);

  const shot = el('div', 'shot'); shot.id = 'shot';
  const frame = el('div', 'frame'); frame.id = 'frame';
  const big = new Image();
  big.alt = it.name; big.decoding = 'async'; big.draggable = false;
  big.onload = () => { big.classList.add('ready'); const ph = frame.querySelector('.ph'); if (ph) ph.remove(); };
  big.onerror = () => { if (!big.dataset.fb && it.img && it.img !== thumbOf(it)){ big.dataset.fb = '1'; big.src = it.img; return; }
    const ph = frame.querySelector('.ph'); if (ph) ph.textContent = 'الصورة ما فتحت'; };
  big.src = thumbOf(it);
  const full = new Image();
  full.onload = () => { if (UI.cur === it.code) big.src = it.img; fitShot(big, it.img); };
  full.src = it.img;
  frame.appendChild(big);
  frame.appendChild(el('div', 'ph', 'عم تفتح…'));
  const zb = el('button', 'zoomb', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.6-3.6M11 8.5v5M8.5 11h5"/></svg>');
  zb.setAttribute('aria-label','تكبير الصورة');
  zb.onclick = e => { e.stopPropagation(); openZoom(it); };
  frame.appendChild(zb);
  shot.appendChild(frame);
  // the caption under the frame is for real photographs only; a generated render
  // already carries its own «صورة توضيحية من بالدوز» strip inside the image
  if (it.state !== 'generated') shot.appendChild(el('div', 'cap', 'صورة توضيحية'));
  deck.appendChild(shot);

  bindSwipe(deck, it);
  wireCard(it);
  preloadAround();
}
function wireCard(it){
  const a = $('#btnApprove'), r = $('#btnReject'), u = $('#btnUndo');
  if (a) a.onclick = e => { e.stopPropagation(); approve(); };
  if (r) r.onclick = e => { e.stopPropagation(); openReason(it); };
  if (u) u.onclick = e => { e.stopPropagation(); undoClick(); };
  const fr = $('#frame'); if (fr) fr.onclick = () => openZoom(it);
}
function escapeHtml(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

/* ---------- swipe ---------- */
function bindSwipe(card, it){
  let sx = 0, sy = 0, dx = 0, dy = 0, down = false;
  const tOk = card.querySelector('.tint.ok'), tNo = card.querySelector('.tint.no');

  const move = e => {
    if (!down) return;
    dx = e.clientX - sx; dy = e.clientY - sy;
    card.style.transform = 'translate(' + dx + 'px,' + (dy * .18) + 'px) rotate(' + (dx / 22) + 'deg)';
    const p = Math.min(1, Math.abs(dx) / 130);
    if (dx > 0){ tOk.style.opacity = p; tNo.style.opacity = 0; }
    else { tNo.style.opacity = p; tOk.style.opacity = 0; }
  };
  let startedAt = 0;
  const end = () => {
    if (!down) return;
    down = false;
    const tapped = Math.abs(dx) < 10 && Math.abs(dy) < 10 && (Date.now() - startedAt) < 450;
    document.removeEventListener('pointermove', move, true);
    document.removeEventListener('pointerup', end, true);
    document.removeEventListener('pointercancel', end, true);
    card.style.transition = 'transform .2s ease-out';
    if (tapped){ card.style.transform = ''; tOk.style.opacity = 0; tNo.style.opacity = 0; openZoom(it); return; }
    if (dx > 90){ approve(); }
    else if (dx < -90){ card.style.transform = ''; tOk.style.opacity = 0; tNo.style.opacity = 0; openReason(it); }
    else { card.style.transform = ''; tOk.style.opacity = 0; tNo.style.opacity = 0; }
  };
  card.addEventListener('pointerdown', e => {
    if (e.target.closest('a,button')) return;
    e.preventDefault();
    down = true; sx = e.clientX; sy = e.clientY; dx = dy = 0; startedAt = Date.now();
    card.style.transition = 'none';
    document.addEventListener('pointermove', move, true);
    document.addEventListener('pointerup', end, true);
    document.addEventListener('pointercancel', end, true);
  });
}

/* ---------- full-size viewer ---------- */
function openZoom(it){
  if (!it) return;
  const z = $('#zoom'), zi = $('#zoomImg');
  z.classList.add('open'); z.classList.remove('zoomed');
  zi.src = thumbOf(it); zi.alt = it.name;
  const full = new Image();
  full.onload = () => { if (z.classList.contains('open') && zi.alt === it.name) zi.src = it.img; };
  full.src = it.img;
}
function closeZoom(){ $('#zoom').classList.remove('open'); }

/* ---------- decisions ---------- */
function undoClick(){
  const cur = currentItem();
  if (cur && DEC[cur.code]){
    undoCode(cur.code); toast('انحذف الحكم عن ' + cur.code); paint(); return;
  }
  const it = undoLast();
  if (it){ paint(); toast('رجعنا ' + it.code); } else toast('ما في شي نتراجع عنه');
}
function approve(){
  const it = currentItem(); if (!it || DEC[it.code]) return;
  decide(it, 'a', '');
  animateOut(1);
}
function reject(reason){
  const it = pendingReject || currentItem();
  if (!it || DEC[it.code]) { pendingReject = null; closeSheet('reason'); return; }
  decide(it, 'r', reason || '');
  pendingReject = null; closeSheet('reason');
  animateOut(-1);
}
function animateOut(dir){
  const card = document.querySelector('.deck');
  if (card){
    card.style.transition = 'transform .24s ease-in, opacity .24s';
    card.style.transform = 'translate(' + (dir * 130) + '%,0) rotate(' + (dir * 14) + 'deg)';
    card.style.opacity = '0';
  }
  setTimeout(() => {
    const p = nextUndecided(POS);
    POS = p >= 0 ? p : ORDER.length;      // nothing undecided left -> finished state
    saveUI(); paint();
  }, 210);
}

/* ---------- reason sheet ---------- */
function openReason(it){
  if (it && DEC[it.code]){ toast(it.code + ' محكوم سابقاً — تراجع أولاً إذا بدك تغيّره'); return; }
  pendingReject = it;
  $('#reasonText').value = '';
  $('#btnRejectSave').disabled = true;
  const wrap = $('#chips'); wrap.innerHTML = '';
  CHIPS.forEach(txt => {
    const b = el('button', 'chip', escapeHtml(txt));
    b.onclick = () => {
      b.classList.toggle('on');
      const ta = $('#reasonText');
      const chosen = [...wrap.querySelectorAll('.chip.on')].map(x => x.textContent);
      ta.value = chosen.join('، ');
      $('#btnRejectSave').disabled = !ta.value.trim();
    };
    wrap.appendChild(b);
  });
  $('#reasonLead').textContent = it.code + ' — ' + it.name;
  openSheet('reason');
  setTimeout(() => $('#reasonText').focus({ preventScroll:true }), 220);
}

/* ---------- sheets ---------- */
function openSheet(name){ $('#sheet' + cap(name)).classList.add('open'); }
function closeSheet(name){ $('#sheet' + cap(name)).classList.remove('open'); }
function cap(s){ return s.charAt(0).toUpperCase() + s.slice(1); }

/* ---------- link check ui ---------- */
function paintCheck(){
  const s = CHK.running ? { done:CHK.done, total:CHK.total, broken:CHK.broken }
                        : checkStats();
  const pct = s.total ? Math.round(s.done / s.total * 100) : 0;
  $('#checkBar').style.width = pct + '%';
  $('#checkLabel').textContent = CHK.running
    ? ('فُحص ' + s.done.toLocaleString('en-US') + ' / ' + s.total.toLocaleString('en-US'))
    : (s.done ? ('مفحوص ' + s.done.toLocaleString('en-US') + ' · مكسور ' + s.broken.toLocaleString('en-US'))
              : 'ما بلّش');
  $('#btnCheck').textContent = CHK.running ? '…' : 'افحص';
  $('#btnCheck').disabled = CHK.running;
  $('#checkNote').textContent = s.broken
    ? (s.broken.toLocaleString('en-US') + ' رابط مكسور — بتشوفهن معلّمين على الكرت، وبينزلوا بقائمة لحالها بالتصدير.')
    : 'بيفحص روابط الصور بالفلتر اللي فاتحه بس وبيعلّم المكسور. بتقدر تراجع بنفس الوقت.';
}
let checkPaintT = null;
function onCheckProgress(){
  if (checkPaintT) return;
  checkPaintT = requestAnimationFrame(() => { checkPaintT = null; paintCheck(); });
}

/* ---------- import ---------- */
function importFile(file){
  const fr = new FileReader();
  fr.onload = () => {
    let raw;
    try { raw = JSON.parse(String(fr.result)); }
    catch(e){ toast('الملف مو JSON صالح'); return; }
    const list = Array.isArray(raw) ? raw : (raw.items || raw.drugs || raw.data);
    if (!Array.isArray(list)){ toast('الملف ما فيه قائمة أدوية'); return; }
    const items = list.map(normItem).filter(Boolean);
    if (!items.length){ toast('ما لقيت ولا صورة بالملف'); return; }
    applyDataset(items, { source:'import', file:file.name, generated: raw.generated || '' });
    $('#onb').classList.add('hide');
    closeSheet('menu');
    POS = firstUndecided(0) >= 0 ? firstUndecided(0) : ORDER.length; saveUI(); paint();
    toast('تم الاستيراد: ' + items.length.toLocaleString('en-US') + ' صورة');
  };
  fr.readAsText(file);
}

async function loadDrugs(){
  const cached = jread(LS.drugs, null);
  if (cached && cached.items) DRUGS = cached.items;
  try{
    const r = await fetch('./drugs-mini.json', { cache:'no-cache' });
    if (r.ok){
      const j = await r.json();
      if (j && j.items){ DRUGS = j.items; jwrite(LS.drugs, { generated:j.generated || '', items:j.items }); }
    }
  }catch(e){}
}

async function refreshFromServer(silent){
  try{
    const r = await fetch(PACKAGE_JSON + '?t=' + Date.now(), { cache:'no-store' });
    if (!r.ok) throw new Error('http ' + r.status);
    const raw = await r.json();
    const list = Array.isArray(raw) ? raw : (raw.items || []);
    const items = list.map(normItem).filter(Boolean);
    if (!items.length) throw new Error('empty');
    const nextGen = items.filter(i => i.state === 'generated').length;
    const prevGen = DATA ? DATA.items.filter(i => i.state === 'generated').length : -1;
    const sameStamp = DATA && DATA.generated && DATA.generated === (raw.generated || '');
    if (DATA && prevGen === nextGen && sameStamp){
      if (!silent) toast('ما في جديد — ' + nextGen.toLocaleString('en-US') + ' صورة مولّدة');
      return false;
    }
    const keepCode = currentItem() ? currentItem().code : null;
    applyDataset(items, { source:'live', file:'paldose.json (من السيرفر)', generated: raw.generated || '' });
    $('#onb').classList.add('hide');
    const at = keepCode ? ORDER.findIndex(i => DATA.items[i].code === keepCode) : -1;
    const p = (at >= 0 && !DEC[keepCode]) ? at : firstUndecided(0);
    POS = p >= 0 ? p : ORDER.length;
    saveUI(); paint(); paintMenu();
    if (!silent){
      toast(DATA.items.filter(i => i.state === 'generated').length.toLocaleString('en-US') + ' صورة مولّدة — محدّثة');
    } else if (prevGen >= 0 && nextGen > prevGen){
      toast('وصلوا ' + (nextGen - prevGen).toLocaleString('en-US') + ' صورة مولّدة جديدة');
    }
    return true;
  }catch(e){
    if (!silent) toast('ما قدرنا نجيب الملف — عم نشتغل على المحفوظ');
    return false;
  }
}

async function loadDefault(){
  toast('عم نجيب النسخة المحفوظة…');
  for (const url of [PACKAGE_JSON, FALLBACK_JSON]){
    try{
      const r = await fetch(url, { cache:'no-store' });
      if (!r.ok) continue;
      const raw = await r.json();
      const list = Array.isArray(raw) ? raw : (raw.items || []);
      const items = list.map(normItem).filter(Boolean);
      if (!items.length) continue;
      const live = url === PACKAGE_JSON;
      applyDataset(items, { source: live ? 'live' : 'default',
        file: live ? 'paldose.json (من السيرفر)' : 'النسخة المحفوظة', generated: raw.generated || '' });
      $('#onb').classList.add('hide');
      POS = firstUndecided(0) >= 0 ? firstUndecided(0) : ORDER.length; saveUI(); paint();
      return true;
    }catch(e){ /* next */ }
  }
  toast('ما قدرنا نجيب النسخة المحفوظة — استورد الملف');
  return false;
}

/* ---------- export ---------- */
async function doExport(){
  if (!DATA){ toast('ما في ملف'); return; }
  const ex = buildExport();
  lastExport = ex;
  const box = $('#exportFiles'); box.innerHTML = '';
  const zipName = 'paldose-review-' + stamp() + '.zip';
  let zipBlob = null;
  try { zipBlob = await makeZip(ex.files); }
  catch(e){ console.warn('zip failed', e); }

  if (zipBlob){
    const url = URL.createObjectURL(zipBlob);
    const a = document.createElement('a');
    a.href = url; a.download = zipName; a.rel = 'noopener';
    document.body.appendChild(a); a.click();
    setTimeout(() => a.remove(), 5000);
    const row = el('div', 'file');
    row.innerHTML = '<div class="grow"><span>' + escapeHtml(zipName) + '</span><small>' +
      (zipBlob.size / 1024).toFixed(1) + ' KB · ' + ex.files.length + ' ملفات جواته</small></div>' +
      '<a download="' + escapeHtml(zipName) + '" href="' + url + '">نزّل</a>';
    box.appendChild(row);
    lastZip = { name: zipName, url };
  }

  ex.files.forEach(f => {
    const row = el('div', 'file');
    const url = URL.createObjectURL(new Blob([f.text], { type: f.mime + ';charset=utf-8' }));
    row.innerHTML = '<div class="grow"><span>' + escapeHtml(f.name) + '</span><small>' +
      (f.text.length / 1024).toFixed(1) + ' KB</small></div>' +
      '<a download="' + escapeHtml(f.name) + '" href="' + url + '">نزّل</a>';
    box.appendChild(row);
  });

  const c = ex.counts;
  $('#exportLead').textContent = 'معتمد ' + c.approved + ' · مرفوض ' + c.rejected + ' · روابط مكسورة ' + c.broken +
    ' · من أصل ' + c.total + ' صورة بالملف. الملف المضغوط فيه الخمسة مع بعض.';
  const shareBtn = $('#btnShare');
  if (shareBtn && zipBlob){
    const zf = new File([zipBlob], zipName, { type: 'application/zip' });
    let canShare = false;
    try { canShare = !!(navigator.canShare && navigator.canShare({ files: [zf] })); } catch(e){}
    shareBtn.style.display = canShare ? 'flex' : 'none';
    shareBtn.onclick = async () => {
      try { await navigator.share({ files: [zf], title: 'قوائم مراجعة PALDOSE' }); }
      catch(e){ toast('ما نفع المشاركة — اضغط نزّل'); }
    };
  }
  openSheet('export');
}
function shareFile(f){ return new File([f.text], f.name, { type: f.mime }); }
let lastZip = null;

function clearDecisions(){
  const n = Object.keys(DEC).length;
  DEC = {}; UI.undo = []; ALLOW_EMPTY = true; saveDec(true); saveUI();
  rebuildOrder(false);
  const p = firstUndecided(0); POS = p >= 0 ? p : ORDER.length;
  saveUI(); paint(); paintMenu();
  toast(n ? ('انمسح ' + n + ' حكم — بلّشنا من جديد') : 'ما في أحكام تنمسح');
}

/* ---------- wiring ---------- */
async function boot(){
  loadAll();
  await loadRecheck();
  await loadDecided();
  await loadDecisionLists();
  await loadPending();
  await loadCategories();
  await loadRecent();
  await loadDrugs();
  const recovered = await recoverDecisions();   // runs even when localStorage came back empty
  if (DATA && DATA.items && DATA.items.length){
    $('#onb').classList.add('hide');
    rebuildOrder(true);
    const saved = UI.cur && !DEC[UI.cur] && itemByCode(UI.cur);
    if (saved){ const p = ORDER.findIndex(i => DATA.items[i].code === UI.cur); if (p >= 0) POS = p; }
    paint();
    if (DATA) idbGet('data').then(d => { if (!d) idbSet('data', DATA); });
  } else {
    // first open: pull the manifest by itself so the app lands on the generated set
    const ok = await loadDefault();
    if (!ok){
      paint();
      const n = Object.keys(DEC).length;
      if (n) toast('في ' + n + ' حكم محفوظ على جهازك');
    }
  }
  if (DATA && DATA.items && DATA.items.length && !UI.recentAuto && RECENT.length && !PENDING.length){
    const have = new Set(DATA.items.map(it => it.code));
    if (RECENT.some(c => have.has(c) && !DEC[c])){
      UI.filter = 'recent'; UI.recentAuto = true; saveUI();
      rebuildOrder(false);
      POS = firstUndecided(0) >= 0 ? firstUndecided(0) : ORDER.length;
      paint(); paintMenu();
    }
  }
  if (PENDING.length && UI.pendingBatch !== PENDING_BATCH){
    UI.filter = 'pending'; UI.pendingBatch = PENDING_BATCH; UI.recentAuto = true; saveUI();
    rebuildOrder(false);
    POS = firstUndecided(0) >= 0 ? firstUndecided(0) : ORDER.length;
    paint(); paintMenu();
  }
  setTimeout(() => refreshFromServer(true), 1200);
  if (recovered){
    rebuildOrder(false);
    const p = firstUndecided(0); POS = p >= 0 ? p : ORDER.length;
    saveUI(); paint();
    toast(recovered > 0 ? ('رجّعنا ' + recovered + ' حكم من النسخة الاحتياطية') : 'رجّعنا الملف والأحكام من النسخة الاحتياطية');
  }

  $('#zoomClose').onclick = closeZoom;
  $('#zoomImg').onclick = () => $('#zoom').classList.toggle('zoomed');
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeZoom(); });
  $('#btnRejectSave').onclick = () => { const v = $('#reasonText').value.trim(); if (v) reject(v); };
  $('#btnRejectNoReason').onclick = () => reject('');
  $('#reasonText').addEventListener('input', e => { $('#btnRejectSave').disabled = !e.target.value.trim(); });

  document.querySelectorAll('[data-close]').forEach(s => s.onclick = () => closeSheet(s.dataset.close));
  $('#btnMenu').onclick = () => { paintMenu(); openSheet('menu'); };
  $('#btnImport').onclick = () => $('#fileInput').click();
  $('#onbImport').onclick = () => $('#fileInput').click();
  $('#onbDefault').onclick = loadDefault;
  $('#fileInput').onchange = e => { const f = e.target.files[0]; if (f) importFile(f); e.target.value = ''; };

  $('#segFilter').querySelectorAll('button').forEach(b => b.onclick = () => {
    if (UI.filter === b.dataset.f) return;
    UI.filter = b.dataset.f; saveUI(); rebuildOrder(false); paint(); paintMenu();
  });
  const sc = $('#segCats');
  if (sc) sc.querySelectorAll('button').forEach(b => b.onclick = () => {
    if (UI.filter === b.dataset.f) return;
    UI.filter = b.dataset.f; saveUI(); rebuildOrder(false); paint(); paintMenu();
  });
  $('#btnJump').onclick = jump;
  $('#btnRefresh').onclick = () => { closeSheet('menu'); refreshFromServer(false); };
  $('#jumpCode').addEventListener('keydown', e => { if (e.key === 'Enter') jump(); });
  $('#btnCheck').onclick = () => runLinkCheck(true);
  $('#btnExport').onclick = () => { closeSheet('menu'); setTimeout(doExport, 120); };
  let clearArmed = 0;
  $('#btnClear').onclick = () => {
    const b = $('#btnClear');
    if (!clearArmed){
      clearArmed = 1; b.classList.add('armed');
      b.textContent = 'متأكد؟ اضغط مرة تانية — بينمسح كل شي';
      setTimeout(() => { if (clearArmed === 1){ clearArmed = 0; b.classList.remove('armed'); b.textContent = 'مسح كل الأحكام والبدء من جديد'; } }, 5000);
      return;
    }
    clearArmed = 0; b.classList.remove('armed');
    b.textContent = 'مسح كل الأحكام والبدء من جديد';
    clearDecisions();
  };
  $('#btnExportAgain').onclick = () => { if (lastZip){ const a = document.createElement('a'); a.href = lastZip.url; a.download = lastZip.name; a.click(); } };

  document.addEventListener('keydown', e => {
    if (e.target.matches('input,textarea')) return;
    if (e.key === 'ArrowRight') approve();
    if (e.key === 'ArrowLeft'){ const it = currentItem(); if (it) openReason(it); }
    if (e.key === 'Backspace'){ e.preventDefault(); $('#btnUndo').click(); }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden){ saveUI(); paintCheck(); } });
  window.addEventListener('beforeunload', saveUI);
  setInterval(saveUI, 4000);

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
}

function paintMenu(){
  $('#segFilter').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.f === UI.filter));
  const sc = $('#segCats');
  if (sc){
    sc.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.f === UI.filter));
    sc.querySelectorAll('.catn').forEach(n => { const v = CATEGORIES.counts[n.dataset.c]; n.textContent = (v == null ? '—' : '(' + Number(v).toLocaleString('en-US') + ')'); });
  }
  $('#filterNote').textContent = UI.filter.indexOf('cat-') === 0
    ? (CATEGORIES.labels[UI.filter] || 'فئة') + ' — تصنيف عرض بس، ما بيغيّر حالة ولا صورة. ' +
      (CATEGORIES.counts[UI.filter] || 0).toLocaleString('en-US') + ' كود بالفئة، المعروض منها بملف صورة: ' +
      filterCount().toLocaleString('en-US')
    : UI.filter === 'pending'
    ? 'الدفعة الجديدة — صور لسا مش منشورة عالموقع. سواب يمين = موافق عليها، سواب يسار = رفض مع السبب. (' + filterCount().toLocaleString('en-US') + ')'
    : UI.filter === 'recent'
    ? 'كل اللي إله صورة ولسا ما انحكم — الجداد أول. محمّل ' + filterCount().toLocaleString('en-US') +
      '، والموقع بيخفي اللي حكمت عليه.'
    : UI.filter === 'generated'
    ? 'الصور المولّدة بس — اللي انرصفت وبتزيد كل ليلة (' + filterCount().toLocaleString('en-US') + ').'
    : UI.filter === 'photos'
    ? 'الصور الحقيقية بس — اللي بدها عينك (' + filterCount().toLocaleString('en-US') + ').'
    : 'كل كود إله صورة، بما فيها الرسوم والصور المولّدة (' + filterCount().toLocaleString('en-US') + ').';
  const ri = $('#refreshInfo');
  if (ri) ri.textContent = DATA
    ? (DATA.file || 'النسخة المحفوظة') + ' · آخر تحديث ' + new Date(DATA.imported_at).toLocaleString('ar-EG', { day:'numeric', month:'short', hour:'2-digit', minute:'2-digit' })
    : 'يجيب آخر paldose.json';
  $('#importInfo').textContent = DATA ? (DATA.file || 'النسخة المحفوظة') + ' · مستورد ' +
    new Date(DATA.imported_at).toLocaleString('ar-EG', { day:'numeric', month:'short', hour:'2-digit', minute:'2-digit' }) : 'paldose.json من موبايلك';
  paintCheck();
}

function jump(){
  const q = $('#jumpCode').value.trim().toUpperCase();
  if (!q) return;
  const it = itemByCode(q) || (DATA && DATA.items.find(i => i.code.toUpperCase().replace(/[^0-9]/g,'') === q.replace(/[^0-9]/g,'') && q.replace(/[^0-9]/g,'').length > 2));
  if (!it){ toast('ما لقيت الكود ' + q); return; }
  if ((UI.filter === 'photos' && it.state !== 'photograph') || (UI.filter === 'recent' && !RECENT.includes(it.code))){ UI.filter = 'all'; saveUI(); rebuildOrder(false); }
  const p = ORDER.findIndex(i => DATA.items[i].code === it.code);
  if (p < 0){ toast('هاد الكود ما إله صورة'); return; }
  POS = p; saveUI(); paint(); closeSheet('menu');
  toast('روحنا لـ ' + it.code);
}

document.addEventListener('DOMContentLoaded', boot);
