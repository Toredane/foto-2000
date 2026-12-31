"use strict";
// Sola lettura: le uniche richieste a kDrive sono PROPFIND e GET.
const $ = id => document.getElementById(id), enc = encodeURIComponent;
const IMG = ["jpg","jpeg","png","gif","webp","heic","heif","tif","tiff","bmp","dng"];
const VID = ["mp4","mov","m4v","webm","3gp"];
const MIME = {jpg:"image/jpeg",jpeg:"image/jpeg",png:"image/png",gif:"image/gif",webp:"image/webp",heic:"image/heic",heif:"image/heif",mp4:"video/mp4",m4v:"video/mp4",mov:"video/quicktime",webm:"video/webm"};
const ext = n => n.includes(".") ? n.split(".").pop().toLowerCase() : "";
let cfg = null, auth = "", items = [], media = [], at = 0, ticket = 0, viewUrl = "";
const listings = new Map();

function el(tag, text, on) { const e = document.createElement(tag); if (text) e.textContent = text; if (on) e.onclick = on; return e; }
function limiter(max) {
  let running = 0; const queue = [];
  const next = () => { if (running < max && queue.length) { running++; queue.shift()(); } };
  return job => new Promise((ok, ko) => { queue.push(() => job().then(ok, ko).finally(() => { running--; next(); })); next(); });
}
const slot = limiter(3);

// ---------- kDrive ----------
const urlFor = path => cfg.url + path.split("/").map(enc).join("/");
// l'app non chiede mai niente fuori dalla cartella scelta all'accesso
const inside = path => (path === cfg.root || path.startsWith(cfg.root + "/")) && !path.split("/").some(p => p === "." || p === "..");
async function dav(path, opts = {}) {
  if (!inside(path.replace(/\/$/, ""))) throw new Error("Fuori dalla cartella scelta.");
  const r = await fetch(urlFor(path), {...opts, headers: {Authorization: auth, ...opts.headers}, cache: "no-store", credentials: "omit", redirect: "error"});
  if (r.status === 401) throw new Error("Email o password rifiutati da kDrive.");
  if (!r.ok) throw Object.assign(new Error("kDrive: errore " + r.status), {status: r.status});
  return r;
}
async function list(path, refresh) {
  if (!refresh && listings.has(path)) return listings.get(path);
  const r = await dav(path + "/", {method: "PROPFIND", headers: {Depth: "1", "Content-Type": "application/xml"},
    body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/></d:prop></d:propfind>'});
  const xml = new DOMParser().parseFromString(await r.text(), "application/xml");
  const base = decodeURIComponent(new URL(cfg.url).pathname).replace(/\/+$/, "");
  const get = (n, tag) => n.getElementsByTagNameNS("DAV:", tag)[0];
  const out = [];
  for (const node of xml.getElementsByTagNameNS("DAV:", "response")) {
    let href = decodeURIComponent(new URL(get(node, "href").textContent, cfg.url).pathname).replace(/\/+$/, "");
    if (base && href.startsWith(base)) href = href.slice(base.length);
    if (href === path) continue;
    const name = href.split("/").pop();
    if (!name || name.startsWith(".")) continue;
    const kind = get(node, "collection") ? "dir" : IMG.includes(ext(name)) ? "img" : VID.includes(ext(name)) ? "vid" : null;
    if (!kind) continue;
    out.push({name, path: path + "/" + name, kind,
      size: +(get(node, "getcontentlength")?.textContent || 0),
      mtime: Date.parse(get(node, "getlastmodified")?.textContent || "") || 0,
      etag: get(node, "getetag")?.textContent || ""});
  }
  out.sort((a, b) => (a.kind !== "dir") - (b.kind !== "dir") || a.name.localeCompare(b.name, "it", {numeric: true}));
  listings.set(path, out);
  return out;
}
async function readRange(item, start, length) {
  length = Math.min(length, item.size - start);
  if (length <= 0) return new Uint8Array(0);
  const r = await dav(item.path, {headers: {Range: `bytes=${start}-${start + length - 1}`}});
  if (r.status === 206) return new Uint8Array(await r.arrayBuffer());
  // il server ignora Range: leggo solo fin dove serve e chiudo
  const reader = r.body.getReader(), out = new Uint8Array(length);
  let pos = 0;
  while (pos < start + length) {
    const {done, value} = await reader.read();
    if (done) break;
    const from = Math.max(0, start - pos), to = Math.min(value.length, start + length - pos);
    if (to > from) out.set(value.subarray(from, to), pos + from - start);
    pos += value.length;
  }
  reader.cancel();
  return out;
}
async function download(item) {
  const blob = await (await dav(item.path)).blob();
  return new Blob([blob], {type: MIME[ext(item.name)] || blob.type});
}

// ---------- cache sul telefono (miniature e metadati) ----------
let dbp = null;
function db() {
  return dbp ||= new Promise((ok, ko) => {
    const q = indexedDB.open("foto-2000", 1);
    q.onupgradeneeded = () => q.result.createObjectStore("c");
    q.onsuccess = () => ok(q.result); q.onerror = () => ko(q.error);
  });
}
// miniature e metadati scadono dopo 30 giorni e non superano il tetto di spazio
const MAX_AGE = 30 * 24 * 3600 * 1000, MAX_BYTES = 200 * 1024 * 1024;
let used = 0;
async function cache(mode, fn) {
  try {
    const store = (await db()).transaction("c", mode).objectStore("c"), q = fn(store);
    return await new Promise(ok => { q.onsuccess = () => ok(q.result); q.onerror = () => ok(undefined); });
  } catch (e) { return undefined; }
}
const fresh = (e, now) => e && e.t > now - MAX_AGE;
async function recall(k) {
  const e = await cache("readonly", s => s.get(k));
  return fresh(e, Date.now()) ? e.v : undefined;
}
async function remember(k, v) {
  const n = v.size ?? new Blob([JSON.stringify(v)]).size;
  await cache("readwrite", s => s.put({v, n, t: Date.now()}, k));
  used += n;
  if (used > MAX_BYTES) await prune();
}
let pruning = null;
// cancella le voci scadute, poi le più vecchie finché si sta sotto il 90% del tetto
function prune(maxBytes = MAX_BYTES) {
  return pruning ||= (async () => {
    const store = (await db()).transaction("c", "readwrite").objectStore("c"), now = Date.now(), kept = [];
    await new Promise((ok, ko) => {
      const q = store.openCursor();
      q.onerror = () => ko(q.error);
      q.onsuccess = () => {
        const c = q.result;
        if (!c) {
          kept.sort((x, y) => x.t - y.t);
          used = kept.reduce((sum, e) => sum + e.n, 0);
          if (used > maxBytes) for (const e of kept) { if (used <= maxBytes * 0.9) break; store.delete(e.key); used -= e.n; }
          return ok();
        }
        if (fresh(c.value, now)) kept.push({key: c.key, t: c.value.t, n: c.value.n});
        else c.delete();
        c.continue();
      };
    });
  })().catch(() => {}).finally(() => pruning = null);
}
prune();
document.addEventListener("visibilitychange", () => { if (!document.hidden) prune(); });
const key = (kind, i) => [kind, cfg.user, i.path, i.etag, i.mtime, i.size].join("|");

async function shrink(blob, orientation) {
  const url = URL.createObjectURL(blob);
  try {
    const im = new Image(); im.src = url; await im.decode();
    const scale = Math.min(1, 360 / Math.max(im.naturalWidth, im.naturalHeight));
    const w = Math.round(im.naturalWidth * scale), h = Math.round(im.naturalHeight * scale);
    const turned = orientation === 6 || orientation === 8, c = document.createElement("canvas");
    c.width = turned ? h : w; c.height = turned ? w : h;
    const x = c.getContext("2d");
    x.translate(c.width / 2, c.height / 2);
    x.rotate({3: Math.PI, 6: Math.PI / 2, 8: -Math.PI / 2}[orientation] || 0);
    x.drawImage(im, -w / 2, -h / 2, w, h);
    return await new Promise(ok => c.toBlob(ok, "image/jpeg", 0.8));
  } finally { URL.revokeObjectURL(url); }
}
// seconda strada per l'anteprima HEIC: la si decodifica come un fotogramma video
async function frameThumb(t) {
  if (typeof VideoDecoder === "undefined") throw new Error("decodificatore assente");
  let frame = null, failure = null, timer = 0;
  const decoder = new VideoDecoder({output: f => { if (frame) f.close(); else frame = f; }, error: e => failure = e});
  try {
    decoder.configure({codec: t.codec, description: t.config});
    decoder.decode(new EncodedVideoChunk({type: "key", timestamp: 0, data: t.data}));
    await Promise.race([decoder.flush(), new Promise((ok, ko) => timer = setTimeout(() => ko(new Error("tempo scaduto")), 8000))]);
    if (!frame) throw failure || new Error("nessun fotogramma");
    const scale = Math.min(1, 360 / Math.max(frame.displayWidth, frame.displayHeight));
    const w = Math.round(frame.displayWidth * scale), h = Math.round(frame.displayHeight * scale);
    const c = document.createElement("canvas");
    c.width = t.turns % 2 ? h : w; c.height = t.turns % 2 ? w : h;
    const x = c.getContext("2d");
    x.translate(c.width / 2, c.height / 2);
    x.rotate(-t.turns * Math.PI / 2);
    x.drawImage(frame, -w / 2, -h / 2, w, h);
    const small = await new Promise(ok => c.toBlob(ok, "image/jpeg", 0.8));
    if (!small) throw new Error("fotogramma vuoto");
    return small;
  } finally {
    clearTimeout(timer); frame?.close();
    if (decoder.state !== "closed") decoder.close();
  }
}
// anteprima di un video: un fotogramma preso all'inizio, scaricando solo i pezzi che servono
const videoSlot = limiter(1);
async function videoFrame(item) {
  if (!(await videoReady)) throw new Error("video non disponibile");
  const v = el("video"); v.muted = true; v.playsInline = true; v.preload = "auto";
  const wait = type => new Promise((ok, ko) => { v.addEventListener(type, ok, {once: true}); v.addEventListener("error", ko, {once: true}); setTimeout(ko, 15000); });
  try {
    const opened = wait("loadedmetadata"); v.src = videoUrl(item); await opened;
    // iPhone disegna il fotogramma solo dopo un avvio (muto) del video
    await Promise.race([v.play().catch(() => {}), new Promise(ok => setTimeout(ok, 3000))]); v.pause();
    const moved = wait("seeked"); v.currentTime = Math.min(1, v.duration / 10) || 0.1; await moved;
    const scale = Math.min(1, 360 / Math.max(v.videoWidth, v.videoHeight)), c = document.createElement("canvas");
    c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
    c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
    const small = await new Promise(ok => c.toBlob(ok, "image/jpeg", 0.8));
    if (!small) throw new Error("fotogramma vuoto");
    return small;
  } finally { v.removeAttribute("src"); v.load(); }
}
async function thumb(item) {
  const heic = ["heic", "heif"].includes(ext(item.name));
  const k = key(heic ? "t4" : "t2", item), hit = await recall(k);
  if (hit) return hit;
  if (item.kind === "vid") return videoSlot(async () => { const small = await videoFrame(item); await remember(k, small); return small; });
  return slot(async () => {
    let small = null;
    if (["jpg", "jpeg"].includes(ext(item.name))) {
      // solo l'inizio del file: dentro c'è già un'anteprima
      const inside = exifThumb(await readRange(item, 0, 128 << 10));
      if (inside) small = await shrink(new Blob([inside.bytes], {type: "image/jpeg"}), inside.orientation).catch(() => null);
    } else if (heic) {
      // solo l'anteprima che l'iPhone mette dentro la foto; se manca o non si apre, il file intero.
      // «why» finisce in «Info» per capire sul telefono quale strada ha preso (riga temporanea).
      const why = [], fail = step => e => { why.push(step + ": " + (e?.message || e?.name || e)); return null; };
      const t = await heicThumb((a, n) => readRange(item, a, n), item.size).catch(fail("lettura"));
      if (t) small = await shrink(new Blob([t.file], {type: "image/heic"}), 1).catch(fail("come foto"));
      let text = small ? "leggera" : "";
      if (t && !small) { small = await frameThumb(t).catch(fail("come video " + t.codec)); if (small) text = "leggera (come video)"; }
      await remember(key("s2", item), {text: text || `dal file intero (${why.join("; ") || "anteprima non trovata"})`});
    }
    small ||= await shrink(await download(item), 1);
    await remember(k, small);
    return small;
  });
}
function lazyThumb(img, item) {
  img.alt = item.name;
  thumbs.set(img, item); watcher.observe(img);
}
const thumbs = new WeakMap();
const watcher = new IntersectionObserver(entries => {
  for (const e of entries) if (e.isIntersecting) {
    const img = e.target; watcher.unobserve(img);
    thumb(thumbs.get(img)).then(b => { const u = URL.createObjectURL(b); img.onload = () => URL.revokeObjectURL(u); img.src = u; }, () => img.remove());
  }
}, {rootMargin: "300px"});

async function metadata(item) {
  const k = key("m", item), hit = await recall(k);
  if (hit) return hit;
  return slot(async () => {
    const info = {File: item.name, Peso: (item.size / 1e6).toFixed(1) + " MB"};
    if (item.mtime) info["Modificato"] = new Date(item.mtime).toLocaleString("it-IT");
    const read = (a, n) => readRange(item, a, n), e = ext(item.name);
    try {
      Object.assign(info, ["mp4","mov","m4v","3gp"].includes(e) ? await videoMeta(read, item.size) : IMG.includes(e) ? await imageMeta(read, item.size, e) : {});
    } catch (err) {
      if (err instanceof RangeError) info.Nota = "metadati non leggibili"; else throw err;
    }
    await remember(k, info);
    return info;
  });
}

// ---------- pagine ----------
const here = () => { try { return decodeURIComponent(location.hash.slice(1)); } catch (e) { return ""; } };
async function load(refresh) {
  const path = inside(here()) ? here() : cfg.root, mine = ++ticket;
  gathering++; near.clear(); $("msg").textContent = "Carico…"; $("dirs").replaceChildren(); $("grid").replaceChildren(); $("dates").replaceChildren(); items = [];
  // in alto: nome della cartella aperta e tasto per risalire di un livello
  $("crumbs").textContent = path.split("/").pop() || "Inizio";
  const up = path.slice(0, path.lastIndexOf("/"));
  $("back").style.visibility = path === cfg.root ? "hidden" : "visible";
  $("back").onclick = goBack;
  try { const d = await list(path, refresh); if (mine !== ticket) return; items = d; $("q").value = ""; draw(); }
  catch (e) { if (mine === ticket) $("msg").textContent = e.message; }
}
function tile(list_, n) {
  const i = list_[n], t = el("div", null, () => show(list_, n)); t.className = "t";
  const im = el("img"); t.append(im); lazyThumb(im, i);
  if (i.kind === "vid") { const p = el("span"); p.className = "play"; p.setAttribute("aria-label", "Video " + i.name); t.append(p); }
  return t;
}
let gathering = 0;
// «Nome»: griglia in ordine di nome. «Data»: le stesse foto raggruppate per giorno di scatto. Le cartelle restano in cima.
function draw() {
  const q = $("q").value.toLowerCase(), shown = items.filter(i => i.name.toLowerCase().includes(q));
  media = shown.filter(i => i.kind !== "dir");
  $("dates").replaceChildren(); $("grid").replaceChildren(); gathering++;
  $("msg").textContent = shown.length ? "" : "Nessuna foto o video qui.";
  $("dirs").replaceChildren(...shown.filter(i => i.kind === "dir").map(i => el("div", "📁 " + i.name, () => location.hash = enc(i.path))));
  const list_ = media;
  if ($("sort").value === "date") { if (list_.length) drawDates(list_); return; }
  $("grid").replaceChildren(...list_.map((i, n) => tile(list_, n)));
}
// legge i metadati di tutti, a tre per volta
async function readAll(list_, alive, each) {
  let next = 0;
  async function worker() {
    while (next < list_.length && alive()) {
      const i = list_[next++];
      let d = null;
      try { d = await metadata(i); } catch (e) {}
      if (alive()) each(i, d);
    }
  }
  await Promise.all([worker(), worker(), worker()]);
}
function takenAt(d) {
  const g = /^(\d{1,2})\/(\d{1,2})\/(\d{4}),? (\d{1,2}):(\d\d)/.exec(d?.["Scattata"] || d?.["Girato"] || "");
  return g ? new Date(+g[3], g[2] - 1, +g[1], +g[4], +g[5]).getTime() : 0;
}
async function drawDates(list_) {
  const mine = gathering, alive = () => mine === gathering;
  const dated = [];
  try {
    await readAll(list_, alive, (i, d) => { dated.push({i, t: takenAt(d)}); $("msg").textContent = `Leggo le date: ${dated.length} di ${list_.length}`; });
    if (!alive()) return;
    dated.sort((a, b) => !a.t - !b.t || b.t - a.t || a.i.name.localeCompare(b.i.name));
    const ordered = dated.map(x => x.i);
    let month = "", day = "", grid = null;
    dated.forEach((x, n) => {
      const date = new Date(x.t);
      const m = x.t ? date.toLocaleDateString("it-IT", {month: "long", year: "numeric"}) : "Senza data di scatto";
      const d = x.t ? date.toLocaleDateString("it-IT", {weekday: "long", day: "numeric"}) : "";
      if (m !== month) { $("dates").append(el("h2", m)); month = m; day = null; }
      if (d !== day) { if (d) $("dates").append(el("h3", d)); day = d; grid = el("div"); grid.className = "g"; $("dates").append(grid); }
      grid.append(tile(ordered, n));
    });
    $("msg").textContent = "";
  } catch (e) { if (alive()) $("msg").textContent = e.message; }
}

// ---------- colonne della griglia: due dita che si allargano = foto più grandi ----------
const COLUMNS = "foto-2000-colonne";
const setColumns = n => document.documentElement.style.setProperty("--col", `repeat(${n},minmax(0,1fr))`);
if (+localStorage.getItem(COLUMNS)) setColumns(+localStorage.getItem(COLUMNS));
let spread = 0;
const apart = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
for (const id of ["grid", "dates"]) {
  $(id).addEventListener("touchstart", e => { spread = e.touches.length === 2 ? apart(e.touches) : 0; }, {passive: true});
  $(id).addEventListener("touchmove", e => {
    if (!spread || e.touches.length !== 2) return;
    e.preventDefault();
    const now = apart(e.touches), step = now > spread * 1.3 ? -1 : now < spread / 1.3 ? 1 : 0;
    if (!step) return;
    spread = now;
    const x = (e.touches[0].clientX + e.touches[1].clientX) / 2, y = (e.touches[0].clientY + e.touches[1].clientY) / 2;
    const tile_ = document.elementFromPoint(x, y)?.closest(".t"), grid = tile_?.parentElement || e.target.closest("#grid,.g");
    if (!grid) return;
    const count = getComputedStyle(grid).gridTemplateColumns.split(" ").length;
    const n = Math.max(2, Math.min(Math.max(7, count), count + step));
    const top = tile_?.getBoundingClientRect().top;
    setColumns(n); localStorage.setItem(COLUMNS, n);
    // la foto sotto le dita resta dov'era
    if (tile_) scrollBy(0, tile_.getBoundingClientRect().top - top);
  }, {passive: false});
  $(id).addEventListener("touchend", () => spread = 0, {passive: true});
}
// Safari ingrandirebbe tutta la pagina
for (const type of ["gesturestart", "gesturechange"]) $("app").addEventListener(type, e => e.preventDefault());

// ---------- visore ----------
let viewing = [], shownBlob = null, zoom = {s: 1, x: 0, y: 0};
const near = new Map();  // foto vicine già scaricate, per scorrere senza attese
function fetchPhoto(i) {
  if (!near.has(i.path)) { const p = download(i); near.set(i.path, p); p.catch(() => near.delete(i.path)); }
  while (near.size > 3) near.delete(near.keys().next().value);
  return near.get(i.path);
}
function clearStage() { $("stage").replaceChildren(); $("stage").className = ""; if (viewUrl) URL.revokeObjectURL(viewUrl); viewUrl = ""; shownBlob = null; zoom = {s: 1, x: 0, y: 0}; $("orig").textContent = "Condividi"; }
async function show(list_, n) {
  if (n < 0 || n >= list_.length) return;
  viewing = list_; at = n;
  const i = list_[n];
  clearStage(); $("view").style.display = "flex";
  if (infoOpen()) info();
  if (i.kind === "vid") return playVideo(i);
  $("stage").append(el("span", "Scarico…"));
  try {
    const blob = await fetchPhoto(i);
    if (viewing[at] !== i || $("view").style.display === "none") return;
    clearStage(); shownBlob = blob; viewUrl = URL.createObjectURL(blob);
    const m = el("img"); m.src = viewUrl; m.draggable = false; $("stage").className = "photo"; $("stage").append(m);
    const next = list_[n + 1];
    if (next?.kind === "img" && next.size < 40e6) fetchPhoto(next);
  } catch (e) { if (viewing[at] === i) $("stage").textContent = e.message; }
}
const videoUrl = i => "__video?" + new URLSearchParams({path: i.path, size: i.size, type: MIME[ext(i.name)] || "video/mp4"});
async function playVideo(i) {
  const fail = () => { if (viewing[at] === i) $("stage").replaceChildren(el("p", "Non riesco a riprodurlo qui. Tocca «Condividi» per scaricarlo e aprirlo in VLC. Con «Info» vedi i metadati.")); };
  if (!(await videoReady)) return fail();
  if (viewing[at] !== i || $("view").style.display === "none") return;
  const v = el("video"); v.controls = true; v.playsInline = true; v.preload = "metadata"; v.onerror = fail;
  v.src = videoUrl(i);
  $("stage").replaceChildren(v);
}
const videoReady = (async () => {
  if (!navigator.serviceWorker) return false;
  navigator.serviceWorker.addEventListener("message", e => { if (e.data === "credenziali") e.ports[0].postMessage(cfg && auth ? {auth, url: cfg.url, root: cfg.root} : null); });
  navigator.serviceWorker.startMessages();
  try {
    await navigator.serviceWorker.register("video-sw.js");
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller)
      await new Promise(ok => { navigator.serviceWorker.addEventListener("controllerchange", ok, {once: true}); setTimeout(ok, 3000); });
    return !!navigator.serviceWorker.controller;
  } catch (e) { return false; }
})();
async function share() {
  const i = viewing[at];
  if (shownBlob) return saveBlob(shownBlob, i.name);
  if (i.kind !== "vid") return;
  if (i.size > 200e6 && !confirm(`Il file pesa ${Math.round(i.size / 1e6)} MB e va scaricato per intero. Continuo?`)) return;
  $("orig").textContent = "Scarico…"; $("orig").disabled = true;
  try {
    const blob = await download(i);
    // Safari apre il menu Condividi solo subito dopo un tocco: serve un secondo tocco
    if (viewing[at] === i) { shownBlob = blob; $("orig").textContent = "Apri in…"; }
  } catch (e) { $("orig").textContent = "Riprova"; }
  $("orig").disabled = false;
}

// ---------- zoom e scorrimento ----------
const fingers = new Map();
let start = null, lastTap = 0;
const photo = () => $("stage").className === "photo" ? $("stage").querySelector("img") : null;
function apply(dragX = 0, smooth = false) {
  const im = photo(); if (!im) return;
  const maxX = im.clientWidth * (zoom.s - 1) / 2, maxY = im.clientHeight * (zoom.s - 1) / 2;
  zoom.x = Math.max(-maxX, Math.min(maxX, zoom.x)); zoom.y = Math.max(-maxY, Math.min(maxY, zoom.y));
  im.style.transition = smooth ? "transform .18s" : "none";
  im.style.transform = `translate(${zoom.x + dragX}px,${zoom.y}px) scale(${zoom.s})`;
}
function measure() {
  const p = [...fingers.values()], r = $("stage").getBoundingClientRect();
  const x = p.reduce((a, f) => a + f.x, 0) / p.length - r.left - r.width / 2, y = p.reduce((a, f) => a + f.y, 0) / p.length - r.top - r.height / 2;
  return {x, y, d: p.length > 1 ? Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) : 0};
}
function rebase(extra) { start = {...measure(), zoom: {...zoom}, ...extra}; }
$("stage").onpointerdown = e => {
  if (!photo()) return;
  $("stage").setPointerCapture(e.pointerId);
  const first = !fingers.size;
  fingers.set(e.pointerId, {x: e.clientX, y: e.clientY});
  rebase(first ? {from: e.clientX, fromY: e.clientY, pinched: false} : {from: start.from, fromY: start.fromY, pinched: true});
};
$("stage").onpointermove = e => {
  if (!fingers.has(e.pointerId)) return;
  fingers.set(e.pointerId, {x: e.clientX, y: e.clientY});
  const now = measure();
  if (start.d && now.d) {
    const s = Math.max(1, Math.min(8, start.zoom.s * now.d / start.d)), k = s / start.zoom.s;
    zoom = {s, x: now.x - (start.x - start.zoom.x) * k, y: now.y - (start.y - start.zoom.y) * k};
    apply();
  } else if (zoom.s > 1) {
    zoom.x = start.zoom.x + now.x - start.x; zoom.y = start.zoom.y + now.y - start.y; apply();
  } else if (!start.pinched) apply(e.clientX - start.from);
};
$("stage").onpointerup = $("stage").onpointercancel = e => {
  if (!fingers.delete(e.pointerId)) return;
  if (fingers.size) return rebase({from: start.from, fromY: start.fromY, pinched: true});
  const dx = e.clientX - start.from, dy = e.clientY - start.fromY;
  if (e.type === "pointerup" && !start.pinched && Math.hypot(dx, dy) < 8) {
    if (Date.now() - lastTap < 300) {
      const r = $("stage").getBoundingClientRect(), x = e.clientX - r.left - r.width / 2, y = e.clientY - r.top - r.height / 2;
      zoom = zoom.s > 1 ? {s: 1, x: 0, y: 0} : {s: 2.5, x: -x * 1.5, y: -y * 1.5};
      lastTap = 0; return apply(0, true);
    }
    lastTap = Date.now();
  }
  if (zoom.s === 1 && !start.pinched && e.type === "pointerup" && Math.abs(dx) > 60) {
    const to = at + (dx < 0 ? 1 : -1);
    if (to >= 0 && to < viewing.length) return show(viewing, to);
  }
  apply(0, true);
};
// nella foto (o video) aperta: dito in su mostra le informazioni; dito in giù chiude prima quelle, poi la foto.
// Con la foto ingrandita il dito la sposta soltanto.
const infoOpen = () => $("info").style.display === "block";
const closeInfo = () => $("info").style.display = "none";
function verticalSwipe(area, allowed, act) {
  let from = null;
  $(area).addEventListener("touchstart", e => { from = e.touches.length === 1 && allowed(e) ? {x: e.touches[0].clientX, y: e.touches[0].clientY} : null; }, {passive: true});
  $(area).addEventListener("touchmove", e => { if (e.touches.length > 1) from = null; }, {passive: true});
  $(area).addEventListener("touchend", e => {
    if (!from) return;
    const dx = e.changedTouches[0].clientX - from.x, dy = e.changedTouches[0].clientY - from.y;
    from = null;
    if (Math.abs(dy) >= 90 && Math.abs(dy) >= 2 * Math.abs(dx)) act(dy > 0);
  });
}
verticalSwipe("stage", () => !photo() || zoom.s === 1, down => {
  if (down) infoOpen() ? closeInfo() : hide();
  else if (!infoOpen()) info();
});
// sul riquadro delle informazioni: in giù lo chiude, ma solo se non sta scorrendo il testo o la mini mappa
verticalSwipe("info", e => $("info").scrollTop <= 0 && !e.target.closest("#mini"), down => { if (down) closeInfo(); });
function saveBlob(blob, name) {
  const file = new File([blob], name, {type: blob.type});
  if (navigator.canShare?.({files: [file]})) return navigator.share({files: [file]}).catch(() => {});
  const a = el("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
let mm = null;
function newMap(box) {
  const m = L.map(box);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {maxZoom: 19, referrerPolicy: "origin", attribution: "© OpenStreetMap"}).addTo(m);
  return m;
}
async function info() {
  const i = viewing[at], box = $("info"); box.style.display = "block"; box.textContent = "Leggo i metadati…";
  try {
    const d = await metadata(i);
    if (i !== viewing[at]) return;
    const source = await recall(key("s2", i));
    if (i !== viewing[at]) return;
    box.replaceChildren();
    for (const [k, v] of Object.entries(source ? {...d, Miniatura: source.text} : d)) {
      const row = el("div");
      row.append(el("b", k === "gps" ? "Luogo" : k), el("span", k === "gps" ? v.join(", ") : v));
      box.append(row);
    }
    const link = (text, href) => { const a = el("a", text); a.href = href; if (href.startsWith("https")) { a.target = "_blank"; a.rel = "noreferrer"; } box.append(a); return a; };
    // apre l'app kDrive sulla ricerca di questo nome (formato preso dal codice di ios-kDrive)
    if (cfg.drive) link("Cerca in kDrive", `https://ksuite.infomaniak.com/all/kdrive/app/drive/${cfg.drive}/search?q=` + enc(JSON.stringify({query: i.name})));
    if (!d.gps) return;
    const [lat, lon] = d.gps, ll = lat + "," + lon;
    const apple = "https://maps.apple.com/?ll=" + ll + "&q=" + enc(i.name);
    if (navigator.share) box.append(el("a", "Apri con…", () => navigator.share({title: i.name, text: ll, url: apple}).catch(() => {})));
    const mini = el("div"); mini.id = "mini"; box.append(mini);
    if (mm) mm.remove();
    mm = newMap(mini).setView(d.gps, 14); L.circleMarker(d.gps).addTo(mm);
  } catch (e) { box.textContent = e.message; }
}
function hide() { $("view").style.display = "none"; fingers.clear(); clearStage(); }
// ---------- accesso ----------
const form = $("login");
function saved() { try { return JSON.parse(localStorage.getItem("foto-2000")) || {}; } catch (e) { return {}; } }
for (const k of ["user", "drive"]) if (saved()[k]) form.elements[k].value = saved()[k];
form.hidden = false;
form.onsubmit = async ev => {
  ev.preventDefault();
  const f = form.elements, user = f.user.value.trim(), drive = f.drive.value.replace(/\D/g, "");
  if (!drive) { $("loginmsg").textContent = "Scrivi il numero del tuo kDrive."; return; }
  // indirizzo fisso: la password va solo a Infomaniak
  const url = `https://${drive}.connect.kdrive.infomaniak.com`;
  // la cartella scelta vale solo per lo stesso indirizzo e lo stesso utente
  const old = saved(), known = old.url === url && old.user === user && typeof old.root === "string";
  const root = known ? old.root : "";
  cfg = {url, user, root, drive};
  auth = "Basic " + btoa(String.fromCharCode(...new TextEncoder().encode(user + ":" + f.password.value)));
  $("loginmsg").textContent = "Mi collego…";
  let gone = false;
  try { await list(inside(here()) ? here() : root, true); }
  catch (e) {
    if (e.status === 404 && root) gone = true;  // cartella spostata: si sceglie di nuovo
    else { $("loginmsg").textContent = e instanceof TypeError ? "Il browser non riesce a leggere questo indirizzo (rete o blocco di kDrive)." : e.message; return; }
  }
  seen = Date.now();
  f.password.value = ""; $("loginmsg").textContent = ""; form.hidden = true;
  if (known && !gone) enter(root); else pick("", gone ? "La cartella di prima non c'è più: scegline un'altra." : "");
};
// dopo 24 ore senza tocchi l'app si richiude e dimentica la password (è solo in memoria: ricaricare basta)
const IDLE = 24 * 3600 * 1000;
let seen = Date.now();
const expire = () => { if (auth && Date.now() - seen > IDLE) $("logout").onclick(); };
const touched = () => { expire(); seen = Date.now(); };
for (const type of ["pointerdown", "keydown", "scroll"]) addEventListener(type, touched, {capture: true, passive: true});
document.addEventListener("visibilitychange", () => { if (!document.hidden) expire(); });
setInterval(expire, 60000);
// l'app sulla Home non ha il tasto ricarica: questo riscarica i file saltando la memoria del browser
async function updateApp() {
  $("loginmsg").textContent = "Aggiorno…";
  const files = [location.pathname, "index.html", "app.js", "meta.js", "style.css", "video-sw.js", "vendor/leaflet.js", "vendor/leaflet.css"];
  try {
    for (const f of files) if (!(await fetch(f, {cache: "reload"})).ok) throw 0;
    location.reload();
  } catch (e) { $("loginmsg").textContent = "Aggiornamento non riuscito: controlla la rete e riprova."; }
}
// indietro = cartella superiore; avanti = riapre quella da cui si è appena tornati
let forward = [];
const current = () => picking ? picked : inside(here()) ? here() : cfg.root;
const goTo = path => picking ? pick(path) : location.hash = path === cfg.root ? "" : enc(path);
function goBack() {
  const path = current();
  if (path === (picking ? "" : cfg.root)) return;
  forward.push(path); goTo(path.slice(0, path.lastIndexOf("/")));
}
function goForward() {
  const next = forward.at(-1);
  if (next === undefined || next.slice(0, next.lastIndexOf("/")) !== current()) return;
  forward.pop(); goTo(next);
}
// gesto laterale: non nella foto aperta (ha il suo) o sui campi
let side = null;
addEventListener("touchstart", e => {
  const off = !form.hidden || $("view").style.display === "flex" || e.target.closest("input,select,button,#more");
  side = e.touches.length === 1 && !off ? {x: e.touches[0].clientX, y: e.touches[0].clientY} : null;
}, {passive: true});
addEventListener("touchmove", e => { if (e.touches.length > 1) side = null; }, {passive: true});
addEventListener("touchcancel", () => side = null, {passive: true});
addEventListener("touchend", e => {
  if (!side) return;
  const dx = e.changedTouches[0].clientX - side.x, dy = e.changedTouches[0].clientY - side.y;
  side = null;
  if (Math.abs(dx) > 80 && Math.abs(dx) > 2 * Math.abs(dy)) dx > 0 ? goBack() : goForward();
}, {passive: true});
// trascinando verso il basso dall'inizio della pagina: all'accesso aggiorna l'app, dentro rilegge la cartella.
// Nella foto aperta il dito serve ad altro, quindi lì non fa niente.
let pull = null;
function refresh() {
  if (!form.hidden) return updateApp();
  listings.clear();
  return picking ? pick(picked) : load(true);
}
addEventListener("touchstart", e => {
  const busy = $("view").style.display === "flex";
  pull = e.touches.length === 1 && scrollY <= 0 && !busy ? {x: e.touches[0].clientX, y: e.touches[0].clientY, ready: false} : null;
}, {passive: true});
addEventListener("touchmove", e => {
  if (!pull) return;
  const dx = e.touches[0].clientX - pull.x, dy = e.touches[0].clientY - pull.y;
  if (e.touches.length > 1 || scrollY > 0) { pull = null; $("pull").hidden = true; return; }
  pull.ready = dy > 90 && dy > 2 * Math.abs(dx);
  $("pull").hidden = dy < 30;
  $("pull").textContent = pull.ready ? "Rilascia per aggiornare" : "Trascina per aggiornare";
}, {passive: true});
for (const type of ["touchend", "touchcancel"]) addEventListener(type, e => {
  const go = pull && pull.ready && e.type === "touchend";
  pull = null; $("pull").hidden = true;
  if (go) refresh();
}, {passive: true});
function enter(root) {
  cfg.root = root;
  localStorage.setItem("foto-2000", JSON.stringify(cfg));
  checkUpdates();
  picking = false; $("picker").hidden = true; $("pickdirs").replaceChildren(); $("app").hidden = false; load();
}
// all'avvio chiede al registro ufficiale npm qual è l'ultima versione di Leaflet (non invia nessun dato tuo).
// L'app non si aggiorna da sola: servirebbe darle il permesso di scrivere su GitHub.
async function checkUpdates() {
  try {
    const r = await fetch("https://registry.npmjs.org/leaflet/latest", {credentials: "omit", referrerPolicy: "no-referrer"});
    const latest = (await r.json()).version;
    if (!/^\d+\.\d+\.\d+$/.test(latest) || latest === L.version) return;
    $("update").textContent = `È uscita una versione nuova della libreria delle mappe (Leaflet ${latest}, qui c'è la ${L.version}). Chiedi a Claude di aggiornarla.`;
    $("update").hidden = false;
  } catch (e) {}  // senza rete per il controllo, l'app funziona lo stesso
}
// scelta della cartella: si naviga solo tra le cartelle e si conferma quella delle foto
let picking = false, previous = null, picked = "";
async function pick(path, note) {
  picking = true; cfg.root = ""; picked = path;
  const mine = ++ticket; gathering++;
  $("app").hidden = true; $("picker").hidden = false; $("pickcancel").hidden = previous === null;
  const back = el("button", "‹", goBack);
  back.style.visibility = path ? "visible" : "hidden"; back.setAttribute("aria-label", "Indietro");
  $("pickpath").replaceChildren(back, el("div", path.split("/").pop() || "kDrive"));
  $("pickuse").textContent = path ? `Usa «${path.split("/").pop()}»` : "Usa tutto il drive";
  $("pickuse").disabled = true; $("pickdirs").replaceChildren(); $("pickmsg").textContent = "Carico…";
  try {
    const dirs = (await list(path)).filter(i => i.kind === "dir");
    if (mine !== ticket) return;
    $("pickdirs").replaceChildren(...dirs.map(i => el("div", "📁 " + i.name, () => pick(i.path))));
    $("pickmsg").textContent = note || (dirs.length ? "" : "Nessuna sottocartella.");
    $("pickuse").disabled = false; $("pickuse").onclick = () => { previous = null; location.hash = ""; enter(path); };
  } catch (e) { if (mine === ticket) $("pickmsg").textContent = e.message; }
}
$("change").onclick = () => { previous = cfg.root; $("more").open = false; pick(previous); };
$("pickcancel").onclick = () => { const back = previous; previous = null; enter(back); };
$("logout").onclick = () => { auth = ""; cfg = null; location.hash = ""; location.reload(); };
$("wipe").onclick = async () => { await cache("readwrite", s => s.clear()); used = 0; $("msg").textContent = "Cache svuotata."; };
// menu «⋯» aperto: il primo tocco fuori lo chiude soltanto; anche dopo aver scelto una voce si chiude
document.addEventListener("click", e => {
  if (!$("more").open || e.target.closest("#more summary")) return;
  const inside = e.target.closest("#more");
  $("more").open = false;
  if (!inside) { e.preventDefault(); e.stopPropagation(); }
}, true);
$("close").onclick = hide; $("prev").onclick = () => show(viewing, at - 1); $("next").onclick = () => show(viewing, at + 1);
$("meta").onclick = () => infoOpen() ? closeInfo() : info();
$("orig").onclick = share;
$("q").oninput = draw; $("sort").onchange = draw; $("reload").onclick = () => load(true);
onkeydown = e => { if ($("view").style.display !== "flex") return; if (e.key === "Escape") hide(); if (e.key === "ArrowLeft") show(viewing, at - 1); if (e.key === "ArrowRight") show(viewing, at + 1); };
onhashchange = () => { if (!cfg || picking) return; gathering++; hide(); load(); };
