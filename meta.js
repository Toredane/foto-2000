"use strict";
// Lettura dei metadati da pezzi di file. read(inizio, lunghezza) -> Promise<Uint8Array>
const dv = b => new DataView(b.buffer, b.byteOffset, b.byteLength);
const str = (b, a, z) => new TextDecoder().decode(b.subarray(a, z));
const num = (b, p, n) => { let x = 0; for (let i = 0; i < n; i++) x = x * 256 + b[p + i]; return x; };

function tiffTags(t) {
  const le = str(t, 0, 2) === "II";
  if (!le && str(t, 0, 2) !== "MM") return {};
  const v = dv(t), sizes = {1:1, 2:1, 3:2, 4:4, 5:8, 7:1, 9:4, 10:8};
  function ifd(off) {
    const tags = {};
    if (!off || off + 2 > t.length) return tags;
    const n = v.getUint16(off, le);
    for (let i = 0; i < n; i++) {
      const p = off + 2 + 12 * i;
      if (p + 12 > t.length) break;
      const tag = v.getUint16(p, le), type = v.getUint16(p + 2, le), count = v.getUint32(p + 4, le);
      const size = (sizes[type] || 0) * count;
      if (!size || size > 4096) continue;
      const at = size <= 4 ? p + 8 : v.getUint32(p + 8, le);
      if (at + size > t.length) continue;
      if (type === 2) tags[tag] = str(t, at, at + size).split("\0")[0].trim();
      else {
        const out = [];
        for (let k = 0; k < count; k++) {
          if (type === 5 || type === 10) {
            const f = type === 5 ? "getUint32" : "getInt32", a = v[f](at + 8 * k, le), b = v[f](at + 8 * k + 4, le);
            out.push(b ? a / b : 0);
          } else if (type === 3) out.push(v.getUint16(at + 2 * k, le));
          else if (type === 4) out.push(v.getUint32(at + 4 * k, le));
          else if (type === 9) out.push(v.getInt32(at + 4 * k, le));
          else out.push(t[at + k]);
        }
        tags[tag] = out;
      }
    }
    return tags;
  }
  const one = (d, k) => Array.isArray(d[k]) ? d[k][0] : d[k];
  const main = ifd(v.getUint32(4, le)), sub = ifd(one(main, 0x8769)), gps = ifd(one(main, 0x8825)), m = {};
  const date = sub[0x9003] || main[0x0132];
  if (date) m["Scattata"] = date.replace(/^(\d{4}):(\d\d):(\d\d)/, "$3/$2/$1");
  const camera = [main[0x010F], main[0x0110]].filter(Boolean).join(" ");
  if (camera) m["Fotocamera"] = camera;
  if (sub[0xA434]) m["Obiettivo"] = sub[0xA434];
  const shot = [], s = one(sub, 0x829A);
  if (one(sub, 0x920A)) shot.push(+one(sub, 0x920A).toFixed(2) + " mm");
  if (one(sub, 0x829D)) shot.push("f/" + +one(sub, 0x829D).toFixed(1));
  if (s) shot.push(s < 1 ? "1/" + Math.round(1 / s) + " s" : s + " s");
  if (one(sub, 0x8827)) shot.push("ISO " + one(sub, 0x8827));
  if (shot.length) m["Scatto"] = shot.join(" · ");
  const deg = (k, ref, neg) => {
    const a = gps[k];
    if (!a || a.length < 3) return null;
    const d = a[0] + a[1] / 60 + a[2] / 3600;
    return gps[ref] === neg ? -d : d;
  };
  const lat = deg(2, 1, "S"), lon = deg(4, 3, "W");
  if (lat !== null && lon !== null && (lat || lon)) m.gps = [+lat.toFixed(6), +lon.toFixed(6)];
  return m;
}

function* boxes(d, start = 0, end = d.length) {
  while (start + 8 <= end) {
    let size = num(d, start, 4), head = 8;
    const type = String.fromCharCode(...d.subarray(start + 4, start + 8));
    if (size === 1 && start + 16 <= end) { size = num(d, start + 8, 8); head = 16; }
    else if (size === 0) size = end - start;
    if (size < head) return;
    yield [type, start + head, Math.min(start + size, end)];
    start += size;
  }
}

async function topBox(read, total, wanted) {
  let pos = 0;
  for (let i = 0; i < 64; i++) {
    const h = await read(pos, 16);
    if (h.length < 8) break;
    let size = num(h, 0, 4), head = 8;
    if (size === 1 && h.length >= 16) { size = num(h, 8, 8); head = 16; }
    else if (size === 0) size = total - pos;
    if (size < head) break;
    if (str(h, 4, 8) === wanted) return read(pos + head, Math.min(size - head, 32 << 20));
    pos += size;
    if (pos >= total) break;
  }
  return new Uint8Array(0);
}

async function heicMeta(read, total) {
  const meta = await topBox(read, total, "meta"), items = {}, locs = {}, m = {};
  for (const [kind, a, b] of boxes(meta, 4)) {
    if (kind === "iinf") {
      for (const [k, c] of boxes(meta, a + (meta[a] === 0 ? 6 : 8), b))
        if (k === "infe" && meta[c] >= 2) {
          const n = meta[c] === 2 ? 2 : 4;
          items[num(meta, c + 4, n)] = str(meta, c + 6 + n, c + 10 + n);
        }
    } else if (kind === "iloc") {
      const v = meta[a], offS = meta[a + 4] >> 4, lenS = meta[a + 4] & 15, baseS = meta[a + 5] >> 4, idxS = v ? meta[a + 5] & 15 : 0;
      let p = a + 6;
      const next = n => { const x = num(meta, p, n); p += n; return x; };
      for (let count = next(v < 2 ? 2 : 4); count > 0 && p < b; count--) {
        const id = next(v < 2 ? 2 : 4), method = v ? next(2) & 15 : 0;
        next(2);
        const base = next(baseS), ext = [];
        for (let e = next(2); e > 0 && p < b; e--) { next(idxS); const off = next(offS); ext.push([base + off, next(lenS)]); }
        if (method === 0 && ext.length) locs[id] = ext[0];
      }
    } else if (kind === "iprp") {
      let best = null;
      for (const [k, c, d] of boxes(meta, a, b))
        if (k === "ipco") for (const [n, e] of boxes(meta, c, d))
          if (n === "ispe") { const w = num(meta, e + 4, 4), h = num(meta, e + 8, 4); if (!best || w * h > best[0] * best[1]) best = [w, h]; }
      if (best) m["Dimensioni"] = best[0] + " × " + best[1];
    }
  }
  for (const id in items) if (items[id] === "Exif" && locs[id]) {
    const raw = await read(locs[id][0], Math.min(locs[id][1], 1 << 20));
    if (raw.length > 4) Object.assign(m, tiffTags(raw.subarray(4 + num(raw, 0, 4))));
  }
  return m;
}

// Anteprima già contenuta nelle foto HEIC: la prende e la rimette in un piccolo file HEIC a sé,
// che il browser apre come una foto qualsiasi. Restituisce {file, codec, config, data, turns}, oppure null.
async function heicThumb(read, total) {
  const head = await read(0, Math.min(total, 64 << 10));
  const buffered = async (a, n) => a + n <= head.length ? head.subarray(a, a + n) : read(a, n);
  const meta = await topBox(buffered, total, "meta"), types = {}, locs = {}, assoc = {}, props = [], thumbs = [];
  let primary = 0;
  for (const [kind, a, b] of boxes(meta, 4)) {
    const v = meta[a];
    if (kind === "pitm") primary = num(meta, a + 4, v ? 4 : 2);
    else if (kind === "iref") {
      const n = v ? 4 : 2;
      for (const [k, c] of boxes(meta, a + 4, b)) if (k === "thmb")
        for (let i = 0; i < num(meta, c + n, 2); i++) thumbs.push({from: num(meta, c, n), to: num(meta, c + n + 2 + n * i, n)});
    } else if (kind === "iinf") {
      for (const [k, c] of boxes(meta, a + (v === 0 ? 6 : 8), b)) if (k === "infe" && meta[c] >= 2) {
        const n = meta[c] === 2 ? 2 : 4;
        types[num(meta, c + 4, n)] = str(meta, c + 6 + n, c + 10 + n);
      }
    } else if (kind === "iloc") {
      const offS = meta[a + 4] >> 4, lenS = meta[a + 4] & 15, baseS = meta[a + 5] >> 4, idxS = v ? meta[a + 5] & 15 : 0;
      let p = a + 6;
      const next = n => { const x = num(meta, p, n); p += n; return x; };
      for (let count = next(v < 2 ? 2 : 4); count > 0 && p < b; count--) {
        const id = next(v < 2 ? 2 : 4), method = v ? next(2) & 15 : 0;
        next(2);
        const base = next(baseS), ext = [];
        for (let e = next(2); e > 0 && p < b; e--) { next(idxS); const off = next(offS); ext.push([base + off, next(lenS)]); }
        if (method === 0) locs[id] = ext;
      }
    } else if (kind === "iprp") {
      for (const [k, c, d] of boxes(meta, a, b)) {
        if (k === "ipco") {
          let from = c;
          for (const [type, , end] of boxes(meta, c, d)) { props.push({type, bytes: meta.subarray(from, end)}); from = end; }
        } else if (k === "ipma") {
          const long = meta[c] ? 4 : 2, wide = meta[c + 3] & 1;
          let p = c + 8;
          for (let count = num(meta, c + 4, 4); count > 0 && p < d; count--) {
            const id = num(meta, p, long); p += long;
            const list = assoc[id] ||= [];
            for (let n = meta[p++]; n > 0; n--) {
              const x = num(meta, p, wide ? 2 : 1), top = wide ? 0x8000 : 0x80;
              p += wide ? 2 : 1;
              list.push({index: x & (top - 1), essential: x >= top});
            }
          }
        }
      }
    }
  }
  const thumb = thumbs.find(t => t.to === primary && types[t.from] === "hvc1" && locs[t.from]?.length);
  if (!thumb) return null;
  const size = locs[thumb.from].reduce((s, e) => s + e[1], 0);
  if (!size || size > 1 << 20) return null;
  const parts = [];
  for (const [off, len] of locs[thumb.from]) {
    const part = await buffered(off, len);
    if (part.length !== len) return null;
    parts.push(part);
  }
  const of = id => (assoc[id] || []).map(x => ({...props[x.index - 1], essential: x.essential})).filter(x => x.bytes);
  const own = of(thumb.from);
  const hvcc = own.find(x => x.type === "hvcC");
  if (!hvcc) return null;
  // la rotazione a volte è scritta solo sulla foto grande
  for (const t of ["irot", "imir"]) if (!own.some(x => x.type === t)) own.push(...of(primary).filter(x => x.type === t));
  const config = hvcc.bytes.subarray(8), irot = own.find(x => x.type === "irot");
  // turns: quarti di giro in senso antiorario
  return {file: smallHeic(own, parts, size), codec: hevcCodec(config), config, data: join(parts), turns: irot ? irot.bytes[8] & 3 : 0};
}
// nome del formato come lo vuole il decodificatore video, per esempio hvc1.3.E.L63.B0
function hevcCodec(c) {
  let flags = num(c, 2, 4), reversed = 0;
  for (let i = 0; i < 32; i++) { reversed = reversed * 2 + flags % 2; flags = Math.floor(flags / 2); }
  const limits = [...c.subarray(6, 12)];
  while (limits.length && !limits.at(-1)) limits.pop();
  return ["hvc1", ["", "A", "B", "C"][c[1] >> 6] + (c[1] & 31), reversed.toString(16).toUpperCase(), (c[1] & 32 ? "H" : "L") + c[12],
    ...limits.map(x => x.toString(16).toUpperCase())].join(".");
}
function join(parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const be = (x, n) => Uint8Array.from({length: n}, (_, i) => Math.floor(x / 256 ** (n - 1 - i)) % 256);
const txt = s => new TextEncoder().encode(s);
const box = (type, ...body) => { const b = join(body); return join([be(b.length + 8, 4), txt(type), b]); };
function smallHeic(props, data, size) {
  const ftyp = box("ftyp", txt("heic"), be(0, 4), txt("mif1miafheic"));
  const meta = at => box("meta", be(0, 4),
    box("hdlr", be(0, 8), txt("pict"), be(0, 13)),
    box("pitm", be(0, 4), be(1, 2)),
    box("iloc", be(0, 4), be(0x4400, 2), be(1, 2), be(1, 2), be(0, 2), be(1, 2), be(at, 4), be(size, 4)),
    box("iinf", be(0, 4), be(1, 2), box("infe", be(0x02000000, 4), be(1, 2), be(0, 2), txt("hvc1\0"))),
    box("iprp",
      box("ipco", ...props.map(p => p.bytes)),
      box("ipma", be(0, 4), be(1, 4), be(1, 2), be(props.length, 1), Uint8Array.from(props, (p, i) => (p.essential ? 0x80 : 0) | (i + 1)))));
  return join([ftyp, meta(ftyp.length + meta(0).length + 8), box("mdat", ...data)]);
}

const iso6709 = s => { const g = /^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/.exec(s); return g ? [+g[1], +g[2]] : null; };

async function videoMeta(read, total) {
  const moov = await topBox(read, total, "moov"), m = {}, keys = [];
  const apple = (key, value) => {
    if (key.endsWith("creationdate")) {
      const g = /^(\d{4})-(\d\d)-(\d\d)T([\d:]{8})/.exec(value);
      if (g) m["Girato"] = g[3] + "/" + g[2] + "/" + g[1] + " " + g[4];
    } else if (key.endsWith("ISO6709") && iso6709(value)) m.gps = iso6709(value);
    else if (/\.(make|model)$/.test(key)) m["Fotocamera"] = ((m["Fotocamera"] || "") + " " + value).trim();
  };
  function walk(a, b, depth) {
    for (const [kind, c, d] of boxes(moov, a, b)) {
      if (kind === "mvhd") {
        const long = moov[c] === 1, created = num(moov, c + 4, long ? 8 : 4);
        const scale = num(moov, c + (long ? 20 : 12), 4), dur = num(moov, c + (long ? 24 : 16), long ? 8 : 4);
        if (scale) {
          const s = Math.round(dur / scale), two = x => String(x).padStart(2, "0");
          m["Durata"] = (s >= 3600 ? Math.floor(s / 3600) + ":" + two(Math.floor(s / 60) % 60) : Math.floor(s / 60)) + ":" + two(s % 60);
        }
        if (created > 2082844800 && !m["Girato"]) m["Girato"] = new Date((created - 2082844800) * 1000).toLocaleString("it-IT");
      } else if (kind === "tkhd") {
        const w = num(moov, d - 8, 4), h = num(moov, d - 4, 4);
        if (w && h) m["Dimensioni"] = (w >>> 16) + " × " + (h >>> 16);
      } else if (kind === "\xa9xyz") {
        const g = iso6709(str(moov, c + 4, d));
        if (g) m.gps = g;
      } else if (kind === "keys") {
        for (const [, e, f] of boxes(moov, c + 8, d)) keys.push(str(moov, e, f));
      } else if (kind === "ilst") {
        for (const [n, e, f] of boxes(moov, c, d)) {
          const i = n.split("").reduce((x, ch) => x * 256 + ch.charCodeAt(0), 0) - 1;
          if (i >= 0 && i < keys.length) for (const [k, g, h] of boxes(moov, e, f)) if (k === "data") apple(keys[i], str(moov, g + 8, h));
        }
      } else if (depth < 6 && ["trak", "udta", "mdia"].includes(kind)) walk(c, d, depth + 1);
      else if (depth < 6 && kind === "meta") walk(str(moov, c + 4, c + 8) === "hdlr" ? c : c + 4, d, depth + 1);
    }
  }
  walk(0, moov.length, 0);
  return m;
}

async function imageMeta(read, total, ext) {
  if (ext === "heic" || ext === "heif") return heicMeta(read, total);
  let head = await read(0, Math.min(total, 128 << 10));
  let m = jpegOrOther(head);
  if (!m["Dimensioni"] && total > head.length) { head = await read(0, Math.min(total, 512 << 10)); m = jpegOrOther(head); }
  return m;
}

function jpegOrOther(head) {
  const m = {};
  if (["II", "MM"].includes(str(head, 0, 2))) return tiffTags(head);
  if (head[0] === 0x89 && str(head, 1, 4) === "PNG") m["Dimensioni"] = num(head, 16, 4) + " × " + num(head, 20, 4);
  else if (head[0] === 0xFF && head[1] === 0xD8) {
    let p = 2;
    while (p + 4 <= head.length && head[p] === 0xFF) {
      const mark = head[p + 1], size = num(head, p + 2, 2);
      if (mark === 0xE1 && str(head, p + 4, p + 10) === "Exif\0\0") Object.assign(m, tiffTags(head.subarray(p + 10, p + 2 + size)));
      if (mark >= 0xC0 && mark <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(mark) && p + 9 <= head.length) {
        m["Dimensioni"] = num(head, p + 7, 2) + " × " + num(head, p + 5, 2);
        break;
      }
      if (mark === 0xDA) break;
      p += 2 + size;
    }
  }
  return m;
}

// Anteprima già contenuta nel JPEG (EXIF, IFD1): {bytes, orientation} oppure null.
function exifThumb(head) {
  if (head[0] !== 0xFF || head[1] !== 0xD8) return null;
  let p = 2;
  while (p + 4 <= head.length && head[p] === 0xFF) {
    const mark = head[p + 1], size = num(head, p + 2, 2);
    if (mark === 0xE1 && str(head, p + 4, p + 10) === "Exif\0\0") {
      const t = head.subarray(p + 10, p + 2 + size), le = str(t, 0, 2) === "II", v = dv(t);
      try {
        const first = v.getUint32(4, le), count = v.getUint16(first, le);
        let orientation = 1, off = 0, len = 0;
        for (let i = 0; i < count; i++) if (v.getUint16(first + 2 + 12 * i, le) === 0x0112) orientation = v.getUint16(first + 10 + 12 * i, le);
        const second = v.getUint32(first + 2 + 12 * count, le);
        if (!second) return null;
        for (let i = 0; i < v.getUint16(second, le); i++) {
          const e = second + 2 + 12 * i, tag = v.getUint16(e, le);
          if (tag === 0x0201) off = v.getUint32(e + 8, le);
          if (tag === 0x0202) len = v.getUint32(e + 8, le);
        }
        const bytes = t.subarray(off, off + len);
        return off && len && bytes.length === len && bytes[0] === 0xFF && bytes[1] === 0xD8 ? {bytes, orientation} : null;
      } catch (e) { return null; }
    }
    if (mark === 0xDA) break;
    p += 2 + size;
  }
  return null;
}
