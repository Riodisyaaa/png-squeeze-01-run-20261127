// png-squeeze: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Strategy, per instance (all fixed effort, no clock, no environment reads):
//   1. Decode the input (a stored colour-type-6 PNG) to raw RGBA.
//   2. Reduce the colour type when the pixels allow it: a palette (type 3,
//      with tRNS when any alpha is below 255) when there are at most 256
//      distinct RGBA colours — tried in three index orderings (greedy
//      nearest-neighbour, luminance, frequency) with the smallest kept;
//      grey (type 0) or grey+alpha (type 4) when R == G == B on every
//      pixel; plain RGB (type 2) when every alpha is 255; otherwise
//      RGBA (type 6). Fully transparent pixels keep their exact RGB in
//      every representation.
//   3. Filter every row. Several strategies are tried (adaptive per-row
//      minimum signed-sum, fixed Paeth, fixed Up, fixed Sub) and the one
//      whose deflated stream is smallest wins — the signed-sum heuristic
//      is only a proxy for compressed size.
//   4. Deflate at zlib level 9, trying the default, filtered and RLE
//      strategies on the winning stream and keeping the smallest result.
// Only Node built-ins are used. Output is deterministic: same input bytes
// always produce the same output bytes.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC-32 (PNG's ISO 3309) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- Paeth predictor (PNG filter 4) ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ---- Decode a PNG to RGBA (bit depth 8, colour types 0/2/3/4/6) ----
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8; // skip the signature
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idatParts = [];
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const idat = idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts);
  const raw = inflateSync(idat);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * channels;
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= channels ? samples[o + i - channels] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= channels ? samples[o + i - channels] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        samples[o + i] = raw[src + i] + ((a + b) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= channels ? samples[o + i - channels] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= channels ? samples[p + i - channels] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Palette.
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---- Analyse the pixels: grey? opaque? how many distinct colours? ----
function analyse(rgba) {
  let grey = true;
  let allOpaque = true;
  const seen = new Set();
  let distinct = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) allOpaque = false;
    if (distinct <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) | 0;
      if (!seen.has(key)) {
        seen.add(key);
        distinct++;
      }
    }
  }
  return { grey, allOpaque, distinct };
}

// ---- Reduce RGBA to candidate representations ----
// Returns an array of forms { colourType, bpp, samples, palette, trns }:
// one form, or three palette orderings when the image has at most 256 colours.
function reduce(rgba, width, height) {
  const n = width * height;
  const { grey, allOpaque, distinct } = analyse(rgba);
  // Grey first: grey bytes are already numerically ordered, so a grey
  // stream filters far better than palette indices in first-seen order.
  if (grey && allOpaque) {
    const samples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) samples[i] = rgba[d];
    return [{ colourType: 0, bpp: 1, samples, palette: null, trns: null }];
  }
  if (grey && !allOpaque && distinct > 256) {
    const samples = new Uint8Array(n * 2);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      samples[s] = rgba[d];
      samples[s + 1] = rgba[d + 3];
    }
    return [{ colourType: 4, bpp: 2, samples, palette: null, trns: null }];
  }
  if (distinct <= 256) {
    // Palette. Three index orderings are tried (the caller keeps the
    // smallest deflated result): a greedy nearest-neighbour walk through
    // RGBA space, luminance order, and frequency order. Neighbouring
    // pixels usually hold close indices under at least one of them, which
    // the Sub and Up filters turn into small residuals.
    const indexOf = new Map();
    const pal = [];
    const counts = [];
    const rawIdx = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) | 0;
      let idx = indexOf.get(key);
      if (idx === undefined) {
        idx = pal.length;
        indexOf.set(key, idx);
        pal.push([rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]]);
        counts.push(1);
      } else {
        counts[idx]++;
      }
      rawIdx[i] = idx;
    }
    const m = pal.length;
    const lum = (e) => 299 * pal[e][0] + 587 * pal[e][1] + 114 * pal[e][2];
    const orderings = [];
    // Greedy nearest-neighbour walk.
    {
      const order = new Int32Array(m);
      const used = new Uint8Array(m);
      let cur = 0;
      order[0] = 0;
      used[0] = 1;
      for (let k = 1; k < m; k++) {
        let best = -1;
        let bestD = Infinity;
        const cr = pal[cur][0];
        const cg = pal[cur][1];
        const cb = pal[cur][2];
        const ca = pal[cur][3];
        for (let e = 0; e < m; e++) {
          if (used[e]) continue;
          const dr = pal[e][0] - cr;
          const dg = pal[e][1] - cg;
          const db = pal[e][2] - cb;
          const da = pal[e][3] - ca;
          const d = dr * dr + dg * dg + db * db + da * da;
          if (d < bestD) {
            bestD = d;
            best = e;
          }
        }
        order[k] = best;
        used[best] = 1;
        cur = best;
      }
      orderings.push(order);
    }
    // Luminance order, transparent entries first (so tRNS stays short).
    orderings.push(
      Int32Array.from({ length: m }, (_, e) => e).sort((x, y) => {
        const tx = pal[x][3] === 255 ? 1 : 0;
        const ty = pal[y][3] === 255 ? 1 : 0;
        if (tx !== ty) return tx - ty;
        if (tx === 0 && pal[x][3] !== pal[y][3]) return pal[x][3] - pal[y][3];
        return lum(x) - lum(y) || x - y;
      }),
    );
    // Frequency order, most used first.
    orderings.push(Int32Array.from({ length: m }, (_, e) => e).sort((x, y) => counts[y] - counts[x] || x - y));
    const forms = [];
    for (const order of orderings) {
      const remap = new Uint8Array(m);
      for (let k = 0; k < m; k++) remap[order[k]] = k;
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) samples[i] = remap[rawIdx[i]];
      const palette = new Uint8Array(m * 3);
      const trns = new Uint8Array(m);
      let needTrns = false;
      for (let k = 0; k < m; k++) {
        const e = order[k];
        palette[k * 3] = pal[e][0];
        palette[k * 3 + 1] = pal[e][1];
        palette[k * 3 + 2] = pal[e][2];
        trns[k] = pal[e][3];
        if (pal[e][3] !== 255) needTrns = true;
      }
      forms.push({ colourType: 3, bpp: 1, samples, palette, trns: needTrns ? trns : null });
    }
    return forms;
  }
  if (allOpaque) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      samples[s] = rgba[d];
      samples[s + 1] = rgba[d + 1];
      samples[s + 2] = rgba[d + 2];
    }
    return [{ colourType: 2, bpp: 3, samples, palette: null, trns: null }];
  }
  return [{ colourType: 6, bpp: 4, samples: rgba, palette: null, trns: null }];
}

// ---- Filter one row with the given filter type into `out` ----
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Sum of the filtered row's bytes read as signed values, absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---- Filter the whole image under one strategy ----
// strategy: 'minsum' (cheapest filter per row by signed-sum), 'pairs'
// (cheapest by fewest distinct byte pairs), 'brute' (cheapest by the actual
// zlib level-4 size of the row, with the previous 32 KiB of filtered data
// as its dictionary), or a fixed filter type 0..4 for every row.
function filterImage(samples, width, height, bpp, strategy) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type;
    if (strategy === 'minsum' || strategy === 'pairs' || strategy === 'brute') {
      let bestCost = Infinity;
      type = 0;
      const before = strategy === 'brute' ? raw.subarray(Math.max(0, at - 32768), at) : null;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        let cost;
        if (strategy === 'minsum') {
          cost = signedSum(trial[t].subarray(1));
        } else if (strategy === 'pairs') {
          cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
        } else {
          cost = deflateSync(trial[t], before.length === 0 ? { level: 6, memLevel: 9 } : { level: 6, memLevel: 9, dictionary: before }).length;
        }
        if (cost < bestCost) {
          bestCost = cost;
          type = t;
        }
      }
      raw.set(trial[type], at);
    } else {
      type = strategy;
      filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      raw[at] = type;
    }
  }
  return raw;
}

// The fewest-distinct-pairs heuristic's cost: how many distinct pairs of
// neighbouring bytes a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---- Encode a PNG: only IHDR, PLTE, tRNS, IDAT, IEND ----
function encodePng(width, height, colourType, palette, trns, idat) {
  const chunks = [];
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  chunks.push(['IHDR', ihdr]);
  if (palette !== null) chunks.push(['PLTE', palette]);
  if (trns !== null) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

// ---- Compress one instance ----
// Try every candidate form and several filter strategies, and keep the
// smallest deflated result: the signed-sum heuristic is only a proxy for
// compressed size, and on screenshots a fixed filter sometimes beats it.
// Then try extra zlib strategies on each form's minsum stream.
function compressInstance(rgba, width, height) {
  const forms = reduce(rgba, width, height);
  let bestForm = null;
  let best = null;
  let bestRaw = null;
  for (const form of forms) {
    const { bpp, samples } = form;
    let minsumRaw = null;
    for (const strategy of ['minsum', 'pairs', 'brute', 4, 2, 1, 0, 3]) {
      const raw = filterImage(samples, width, height, bpp, strategy);
      const z = deflateSync(raw, { level: 9, memLevel: 9 });
      if (best === null || z.length < best.length) {
        best = z;
        bestForm = form;
        bestRaw = raw;
      }
      if (strategy === 'minsum') minsumRaw = raw;
    }
    // Extra zlib strategies on this form's minsum stream and on the
    // winning stream so far.
    for (const raw of minsumRaw === bestRaw ? [minsumRaw] : [minsumRaw, bestRaw]) {
      for (const strategy of [zlibConstants.Z_FILTERED, zlibConstants.Z_RLE]) {
        const z = deflateSync(raw, { level: 9, memLevel: 9, strategy });
        if (z.length < best.length) {
          best = z;
          bestForm = form;
        }
      }
    }
  }
  return encodePng(width, height, bestForm.colourType, bestForm.palette, bestForm.trns, best);
}

// ---- Main: /input/<id>/image.png -> /output/<id>/image.png ----
// If an instance fails to compress for any reason, fall back to copying
// its input file: the copy is a valid PNG of the exact pixels, so the
// instance stays answered (at 0 points) instead of failing the whole run.
for (const id of readdirSync(INPUT_DIR).sort()) {
  const src = join(INPUT_DIR, id, 'image.png');
  const dstDir = join(OUTPUT_DIR, id);
  mkdirSync(dstDir, { recursive: true });
  const dst = join(dstDir, 'image.png');
  try {
    const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(src)));
    const png = compressInstance(rgba, width, height);
    writeFileSync(dst, png);
  } catch {
    try {
      writeFileSync(dst, readFileSync(src));
    } catch {
      // No input file to copy; leave the instance unanswered.
    }
  }
}
