// png-squeeze: a lossless PNG recompressor for make.fun's png-squeeze-01-run-20261127.
//
// One run answers a whole set of 8 screenshots (1280x720 RGBA) read from
// /input/<id>/image.png (or $MAKEFUN_INPUT_DIR) and writes /output/<id>/image.png
// (or $MAKEFUN_OUTPUT_DIR). Each answer is bit-for-bit the same image, in as few
// bytes as the program can manage, using only chunks the checker reads
// (IHDR, PLTE, tRNS, IDAT, IEND), bit depth 8, no interlacing, one zlib stream.
//
// Pipeline per instance:
//   1. decode the input PNG to RGBA (any accepted colour type, any filter),
//   2. analyse it: opaque? grey? at most 256 colours?
//   3. try the lossless forms it admits: a palette (entries ordered by count, and
//      by luminance), grey / grey+alpha / RGB / RGBA, with a tRNS key where one
//      fully transparent value lets the alpha channel go,
//   4. screen every form's filter choices (each row unfiltered, one fixed filter,
//      minimum-sum, fewest-distinct-pairs, brute force per row) by zlib level 6,
//   5. re-encode the winning filtered data with a custom deflate encoder
//      (hash-chain match finder, lazy matching, two cost passes, dynamic
//      Huffman), keeping it only when it beats zlib level 9 on the same data,
//   6. write the PNG.
//
// Determinism: the program reads no clock, no environment value as a source of
// variation, and no file outside /input and its own source. Every choice is a
// pure function of the input bytes, and every search budget is bounded by the
// amount of work (bytes, rows, chain steps), never by elapsed time, so two
// executions write the same bytes.
//
// Node 22, erasable-syntax TypeScript only, Node built-ins only (fs, path, zlib).

import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, PNG's) and Adler-32 (zlib's), built from first principles.
// ---------------------------------------------------------------------------

const CRC_TABLE: Int32Array = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG file writing: signature, then chunks with length, type and CRC.
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  data[10] = 0; // compression
  data[11] = 0; // filter method
  data[12] = 0; // no interlace
  return data;
}

// ---------------------------------------------------------------------------
// PNG decoding: the input PNG to RGBA, whatever accepted colour type and
// filter it uses. Throws on anything the contest does not read.
// ---------------------------------------------------------------------------

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): DecodedImage {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  let idatStarted = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('cut short chunk');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails its CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('IHDR twice');
      if (len !== 13) throw new Error('IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      if (!(header.colourType in CHANNELS)) throw new Error('unknown colour type');
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('bad compression/filter/interlace');
    } else if (type === 'PLTE') {
      if (header === null || header.colourType !== 3) throw new Error('PLTE without colour type 3');
      if (idatStarted) throw new Error('PLTE after IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE');
      palette = data;
    } else if (type === 'tRNS') {
      if (header === null) throw new Error('tRNS before IHDR');
      if (idatStarted) throw new Error('tRNS after IDAT');
      if (header.colourType === 3) {
        if (palette === null) throw new Error('tRNS before PLTE');
        if (len > palette.length / 3) throw new Error('tRNS longer than PLTE');
      } else if (header.colourType === 0) {
        if (len !== 2 || data[0] !== 0) throw new Error('bad tRNS for grey');
      } else if (header.colourType === 2) {
        if (len !== 6 || data[0] !== 0 || data[2] !== 0 || data[4] !== 0) throw new Error('bad tRNS for RGB');
      } else {
        throw new Error('tRNS with this colour type');
      }
      trns = data;
    } else if (type === 'IDAT') {
      idatStarted = true;
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('IEND is not empty');
      ended = true;
    } else {
      throw new Error(`unread chunk ${type}`);
    }
  }
  if (!ended) throw new Error('no IEND');
  if (header === null || idat.length === 0) throw new Error('no IHDR or IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong length');

  // Unfilter in place, row by row.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  // Expand the samples to RGBA.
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
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette image without PLTE');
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
      if (e >= entries) throw new Error('palette index past the palette');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Analysis: what the image holds, and the lossless forms it admits.
// ---------------------------------------------------------------------------

interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c) ?? 0 };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (a grey sample or an RGB triple) the image
 * may key by tRNS instead of carrying an alpha channel: every pixel is opaque
 * or exactly that value at alpha 0, and no opaque pixel holds that value.
 * Null when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

interface PaletteForm {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

/** A palette's entries in the order a trial writes them: transparent entries
 * first (by alpha), then by `order` — most frequent first, or by luminance. */
function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): PaletteForm {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) ?? 0;
  return { plte, trns, indices };
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: Array<number | 'minsum' | 'pairs' | 'brute'>;
}

/** The forms an image admits, each with the filter choices to screen it with. */
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance'] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: order === 'count' ? [0] : [0, 'minsum', 'brute'],
      });
    }
    // A palette holds a grey image in a third of the bytes of RGB or less, so
    // a non-grey palette image is never also tried as channels.
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering: the five PNG row filters, the screening heuristics, and the
// per-row brute force that weighs each filter by a small zlib run.
// ---------------------------------------------------------------------------

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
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

/** The sum of a filtered row's bytes read as signed (-128 to 127), absolute. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** How many distinct pairs of neighbouring bytes a filtered row holds. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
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

// How many bytes written before a row brute force compresses its trials after.
const BRUTE_CONTEXT = 32768;
// The zlib level brute force weighs a row's trials at.
const BRUTE_LEVEL = 4;

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples),
 * each row behind its filter byte, by `choice`: a filter type (0 to 4) for
 * every row, or 'minsum', 'pairs' or 'brute' per row, the lower type on a tie.
 */
function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice,
  raw: Uint8Array = new Uint8Array(height * (width * bpp + 1)),
): Uint8Array {
  const stride = width * bpp;
  const trial: Uint8Array[] = [];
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
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], {
          level: BRUTE_LEVEL,
          memLevel: 9,
          dictionary: before.length === 0 ? undefined : before,
        }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** The zlib setting every choice is screened by. */
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY });

/** The bytes a form's PLTE and tRNS chunks take in its file. */
function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

interface Screened {
  form: Form;
  choice: FilterChoice;
  data: Uint8Array;
  bytes: number;
  zlib: Uint8Array; // the level-6 stream the screen weighed the winner by
}

/**
 * The screen's winner for an image: its form, filter choice and filtered
 * data, weighed by a zlib level-6 stream plus its PLTE/tRNS chunks; the first
 * on a tie. Brute force is screened unless `brute` is false.
 */
function screen(rgba: Uint8Array, width: number, height: number, brute = true): Screened {
  let best: Screened | null = null;
  let spare: Uint8Array | null = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      if (!brute && choice === 'brute') continue;
      const data =
        spare !== null && spare.length === size
          ? filtered(form.samples, width, height, form.bpp, choice, spare)
          : filtered(form.samples, width, height, form.bpp, choice);
      spare = null;
      const weighed = deflateSync(data, SCREEN);
      const bytes = weighed.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = {
          form,
          choice,
          data,
          bytes,
          zlib: new Uint8Array(weighed.buffer, weighed.byteOffset, weighed.length),
        };
      } else {
        spare = data;
      }
    }
  }
  if (best === null) throw new Error('no form screened');
  return best;
}

// ---------------------------------------------------------------------------
// Deflate, written from the format itself: a lazy-matching encoder in the
// manner of zopfli's first passes, kept small and fast enough for a 60-second
// wall.
//
// A block is parsed twice. The first pass prices matches with the fixed
// Huffman lengths and collects symbol frequencies; the second prices them
// with the dynamic lengths those frequencies give, and its sequence is the
// one emitted, under fresh dynamic tables. Matches come from a hash chain
// over the previous 32 KiB, walked at most CHAIN steps, with a lazy step:
// a match is taken only when the next position does not beat it. Block size
// and chain length are fixed amounts of work, so the run time depends only
// on the input bytes, never on the clock.
// ---------------------------------------------------------------------------

// One deflate block's worth of input: the whole image in one block, so long
// matches (repeated rows and backgrounds) are never cut by a boundary and
// one Huffman table covers the image. A block's tables still fit the image
// because a screenshot's statistics are fairly steady across it.
const BLOCK_SIZE = 1 << 24;
// Hash-chain steps walked per position while looking for a match.
const CHAIN_LIMIT = 1024;
// Lazy matching is tried at every length: a match is taken only when the
// next position does not beat it.
const LAZY_LIMIT = 258;

// Deflate length codes 257-285: base length and extra bits, by code - 257.
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Deflate distance codes 0-29: base distance and extra bits.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// The length code a length takes (lengths 3..258). Codes run to 285, past a
// byte, so this is a Uint16Array: a Uint8Array would wrap 285 to 29.
const LENGTH_CODE: Uint16Array = (() => {
  const code = new Uint16Array(259);
  for (let c = 0; c < 29; c++) {
    const base = LENGTH_BASE[c];
    const next = c === 28 ? 259 : LENGTH_BASE[c + 1];
    for (let l = base; l < next; l++) code[l] = 257 + c;
  }
  return code;
})();
// The distance code a distance takes (distances 1..32768).
const DIST_CODE: Uint8Array = (() => {
  const code = new Uint8Array(32769);
  for (let c = 0; c < 30; c++) {
    const base = DIST_BASE[c];
    const next = c === 29 ? 32769 : DIST_BASE[c + 1];
    for (let d = base; d < next; d++) code[d] = c;
  }
  return code;
})();

// Fixed Huffman lengths (RFC 1951 section 3.2.6).
const FIXED_LITLEN: Uint8Array = (() => {
  const lengths = new Uint8Array(288);
  for (let i = 0; i < 144; i++) lengths[i] = 8;
  for (let i = 144; i < 256; i++) lengths[i] = 9;
  for (let i = 256; i < 280; i++) lengths[i] = 7;
  for (let i = 280; i < 288; i++) lengths[i] = 8;
  return lengths;
})();
const FIXED_DIST: Uint8Array = new Uint8Array(30).fill(5);

/** A Huffman code: lengths per symbol and the canonical code per symbol. */
interface Huffman {
  lengths: Uint8Array;
  codes: Uint32Array;
}

/**
 * Code lengths for `freqs` (at most `maxBits` bits), by the textbook tree
 * build with zlib's overflow repair: lengths over the limit are folded back
 * by moving counts down from the longest length below the limit.
 */
function codeLengths(freqs: Uint32Array, maxBits: number): Uint8Array {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  // Symbols that occur, by frequency; one symbol alone gets length 1.
  let used = 0;
  let only = -1;
  for (let i = 0; i < n; i++) {
    if (freqs[i] > 0) {
      used++;
      only = i;
    }
  }
  if (used === 0) return lengths;
  if (used === 1) {
    lengths[only] = 1;
    return lengths;
  }
  // Smallest-first heap of tree nodes, by (frequency, depth): a node is a
  // symbol index, or n + a running number for a merged pair. Frequencies of
  // merged nodes live in nodeFreq: the input array holds symbols only.
  const heapFreq = new Float64Array(2 * n);
  const heapDepth = new Int32Array(2 * n);
  const heapSym = new Int32Array(2 * n);
  const nodeFreq = new Float64Array(2 * n);
  for (let i = 0; i < n; i++) nodeFreq[i] = freqs[i];
  let heapSize = 0;
  const push = (freq: number, depth: number, sym: number): void => {
    let i = heapSize++;
    heapFreq[i] = freq;
    heapDepth[i] = depth;
    heapSym[i] = sym;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapFreq[p] < heapFreq[i] || (heapFreq[p] === heapFreq[i] && heapDepth[p] <= heapDepth[i])) break;
      const tf = heapFreq[p];
      const td = heapDepth[p];
      const ts = heapSym[p];
      heapFreq[p] = heapFreq[i];
      heapDepth[p] = heapDepth[i];
      heapSym[p] = heapSym[i];
      heapFreq[i] = tf;
      heapDepth[i] = td;
      heapSym[i] = ts;
      i = p;
    }
  };
  const pop = (): number => {
    const top = heapSym[0];
    heapSize--;
    heapFreq[0] = heapFreq[heapSize];
    heapDepth[0] = heapDepth[heapSize];
    heapSym[0] = heapSym[heapSize];
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < heapSize && (heapFreq[l] < heapFreq[m] || (heapFreq[l] === heapFreq[m] && heapDepth[l] < heapDepth[m]))) m = l;
      if (r < heapSize && (heapFreq[r] < heapFreq[m] || (heapFreq[r] === heapFreq[m] && heapDepth[r] < heapDepth[m]))) m = r;
      if (m === i) break;
      const tf = heapFreq[m];
      const td = heapDepth[m];
      const ts = heapSym[m];
      heapFreq[m] = heapFreq[i];
      heapDepth[m] = heapDepth[i];
      heapSym[m] = heapSym[i];
      heapFreq[i] = tf;
      heapDepth[i] = td;
      heapSym[i] = ts;
      i = m;
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freqs[i] > 0) push(freqs[i], 0, i);
  // Depths of merged nodes, and each symbol's parent, to read lengths back.
  const parent = new Int32Array(2 * n).fill(-1);
  const nodeDepth = new Int32Array(2 * n);
  let next = n;
  while (heapSize > 1) {
    const a = pop();
    const b = pop();
    const depth = Math.max(nodeDepth[a], nodeDepth[b]) + 1;
    nodeDepth[next] = depth;
    nodeFreq[next] = nodeFreq[a] + nodeFreq[b];
    parent[a] = next;
    parent[b] = next;
    push(nodeFreq[next], depth, next);
    next++;
  }
  for (let i = 0; i < n; i++) {
    if (freqs[i] === 0) continue;
    let d = 0;
    let p = i;
    while (parent[p] !== -1) {
      d++;
      p = parent[p];
    }
    lengths[i] = d;
  }
  // Fold lengths over the limit back, zlib's way.
  let overflow = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxBits) overflow++;
  if (overflow > 0) {
    const blCount = new Int32Array(maxBits + 1);
    for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[Math.min(lengths[i], maxBits)]++;
    // Two over-long codes are paid for by one shorter code split in two.
    do {
      let m = maxBits - 1;
      while (m > 0 && blCount[m] === 0) m--;
      blCount[m]--;
      blCount[m + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
    // Reassign lengths by frequency: the most frequent symbols get the
    // shortest lengths the counts allow.
    const order: number[] = [];
    for (let i = 0; i < n; i++) if (freqs[i] > 0) order.push(i);
    order.sort((a, b) => freqs[b] - freqs[a] || a - b);
    let at = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      for (let k = 0; k < blCount[bits]; k++) lengths[order[at++]] = bits;
    }
    for (let i = 0; i < n; i++) if (freqs[i] === 0) lengths[i] = 0;
  }
  return lengths;
}

/** Canonical Huffman codes for `lengths` (code bits written low to high). */
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const maxBits = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    codes[i] = nextCode[len]++;
  }
  return codes;
}

/** A bit writer: bits go low to high into a growing byte array. */
class BitWriter {
  bytes: number[] = [];
  private bitBuffer = 0;
  private bitCount = 0;

  writeBits(value: number, count: number): void {
    this.bitBuffer |= (value & ((1 << count) - 1)) << this.bitCount;
    this.bitCount += count;
    while (this.bitCount >= 8) {
      this.bytes.push(this.bitBuffer & 0xff);
      this.bitBuffer >>>= 8;
      this.bitCount -= 8;
    }
  }

  /** The bytes so far, with the last partial byte flushed. */
  finish(): Uint8Array {
    if (this.bitCount > 0) {
      this.bytes.push(this.bitBuffer & 0xff);
      this.bitBuffer = 0;
      this.bitCount = 0;
    }
    return Uint8Array.from(this.bytes);
  }
}

/** Reverse `count` bits of `value` (Huffman codes are written high to low). */
function reverseBits(value: number, count: number): number {
  let out = 0;
  for (let i = 0; i < count; i++) {
    out = (out << 1) | (value & 1);
    value >>>= 1;
  }
  return out;
}

// One parsed token: a literal byte, or a match of `length` at `distance`.
interface Token {
  lit: number; // literal byte, or -1 for a match
  length: number;
  distance: number;
}

/**
 * The longest match at `pos` in `data` (positions before `pos`, at most
 * 32768 back), walking the hash chain at most CHAIN_LIMIT steps. The chain
 * may already hold `pos` itself (inserted before the search); a candidate
 * equal to `pos` is a match at distance 0, which deflate cannot use, so it
 * is skipped. Returns [length, distance], length 0 when no match of 3 or
 * more exists.
 */
function longestMatch(
  data: Uint8Array,
  pos: number,
  head: Int32Array,
  prev: Int32Array,
  maxLength: number,
  chainLimit: number,
): [number, number] {
  const n = data.length;
  if (pos + 3 > n) return [0, 0];
  const hash = ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & 32767;
  let bestLen = 0;
  let bestDist = 0;
  let steps = chainLimit;
  let cand = head[hash];
  const limit = Math.max(0, pos - 32768);
  while (cand >= limit && steps-- > 0) {
    if (cand !== pos && data[cand + bestLen] === data[pos + bestLen]) {
      let len = 0;
      const max = Math.min(maxLength, n - pos);
      while (len < max && data[cand + len] === data[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = pos - cand;
        // A long match shortens the walk left, zlib's way, but the search
        // goes on: a still longer match (up to 258) is worth finding.
        if (len >= 32) steps = Math.min(steps, 256);
      }
    }
    cand = prev[cand];
  }
  return bestLen >= 3 ? [bestLen, bestDist] : [0, 0];
}

/**
 * Parse `data` greedily with one lazy step, pricing literals and matches by
 * `litLen` and `distLen` (code lengths in bits). Returns the tokens and the
 * literal/length and distance frequencies they use. Every position is
 * inserted into the chain exactly once: at the top of its turn, or as part
 * of a match it lies inside, so the chain never holds a position twice.
 */
function parseBlock(
  data: Uint8Array,
  litLen: Uint8Array,
  distLen: Uint8Array,
  chainLimit: number,
): { tokens: Token[]; litFreq: Uint32Array; distFreq: Uint32Array } {
  const n = data.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const insert = (p: number): void => {
    if (p + 3 > n) return;
    const hash = ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & 32767;
    prev[p] = head[hash];
    head[hash] = p;
  };
  const tokens: Token[] = [];
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let pos = 0;
  while (pos < n) {
    insert(pos);
    let [len, dist] = longestMatch(data, pos, head, prev, Math.min(258, n - pos), chainLimit);
    let lazyTook = false;
    if (len >= 3 && len < LAZY_LIMIT && pos + 1 < n) {
      // Lazy: the chain already holds `pos`, so the next position's search
      // sees every candidate before it and nothing of itself.
      const [len2, dist2] = longestMatch(data, pos + 1, head, prev, Math.min(258, n - pos - 1), chainLimit);
      if (len2 > len) {
        tokens.push({ lit: data[pos], length: 0, distance: 0 });
        litFreq[data[pos]]++;
        pos++;
        len = len2;
        dist = dist2;
        lazyTook = true;
      }
    }
    if (len >= 3) {
      // The lazy step moved to a position never inserted: insert it now.
      if (lazyTook) insert(pos);
      tokens.push({ lit: -1, length: len, distance: dist });
      litFreq[LENGTH_CODE[len]]++;
      distFreq[DIST_CODE[dist]]++;
      // Insert every position the match covers, so later matches can use it.
      for (let k = 1; k < len; k++) insert(pos + k);
      pos += len;
    } else {
      tokens.push({ lit: data[pos], length: 0, distance: 0 });
      litFreq[data[pos]]++;
      pos++;
    }
  }
  return { tokens, litFreq, distFreq };
}

// ---------------------------------------------------------------------------
// Block emission: one dynamic-Huffman deflate block, then the zlib wrapper.
// ---------------------------------------------------------------------------

// The order the code-length code's lengths are written in (RFC 1951 3.2.7).
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * Run-length encode the literal/length and distance code lengths into the
 * code-length alphabet (symbols 0-18), returning the encoded symbols with
 * their extra bits, and the frequencies of the symbols used.
 */
function rleCodeLengths(
  litLengths: Uint8Array,
  litCount: number,
  distLengths: Uint8Array,
  distCount: number,
): { symbols: number[]; extras: number[]; freq: Uint32Array } {
  const symbols: number[] = [];
  const extras: number[] = [];
  const freq = new Uint32Array(19);
  const push = (sym: number, extra = 0): void => {
    symbols.push(sym);
    extras.push(extra);
    freq[sym]++;
  };
  const all = new Uint8Array(litCount + distCount);
  all.set(litLengths.subarray(0, litCount), 0);
  all.set(distLengths.subarray(0, distCount), litCount);
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    const total = run;
    if (v === 0) {
      // Long zero runs take 18 (11-138), medium ones 17 (3-10), the rest 0.
      while (run >= 11) {
        const take = Math.min(run, 138);
        push(18, take - 11);
        run -= take;
      }
      if (run >= 3) {
        push(17, run - 3);
        run = 0;
      }
      while (run > 0) {
        push(0);
        run--;
      }
    } else {
      push(v);
      run--;
      // Repeats of a nonzero length take 16 (3-6 copies), the rest literal.
      while (run >= 3) {
        const take = Math.min(run, 6);
        push(16, take - 3);
        run -= take;
      }
      while (run > 0) {
        push(v);
        run--;
      }
    }
    i += total;
  }
  return { symbols, extras, freq };
}

/**
 * The tables one block is written under: the literal/length and distance
 * code lengths from the token frequencies, the run-length encoding of those
 * lengths, and the code-length code's own lengths. The end-of-block symbol
 * is counted among the frequencies, so it always holds a code.
 */
interface BlockPrep {
  litLengths: Uint8Array;
  distLengths: Uint8Array;
  litCount: number;
  distCount: number;
  symbols: number[];
  extras: number[];
  clLengths: Uint8Array;
  clCount: number;
}

function prepareBlock(
  litFreq: Uint32Array,
  distFreq: Uint32Array,
): BlockPrep {
  const lit = litFreq.slice();
  lit[256]++;
  const litLengths = codeLengths(lit, 15);
  const distLengths = codeLengths(distFreq, 15);
  let litCount = 286;
  while (litCount > 257 && litLengths[litCount - 1] === 0) litCount--;
  let distCount = 30;
  while (distCount > 1 && distLengths[distCount - 1] === 0) distCount--;
  const { symbols, extras, freq } = rleCodeLengths(litLengths, litCount, distLengths, distCount);
  const clLengths = codeLengths(freq, 7);
  let clCount = 19;
  while (clCount > 4 && clLengths[CL_ORDER[clCount - 1]] === 0) clCount--;
  return { litLengths, distLengths, litCount, distCount, symbols, extras, clLengths, clCount };
}

// Extra bits of the code-length alphabet's symbols 16, 17 and 18.
const CL_EXTRA_BITS = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 3, 7];

/**
 * Emit one dynamic-Huffman block of `tokens` under `prep` into `writer`.
 * `last` marks the final block of the stream.
 */
function emitBlock(writer: BitWriter, tokens: Token[], prep: BlockPrep, last: boolean): void {
  const litCodes = canonicalCodes(prep.litLengths);
  const distCodes = canonicalCodes(prep.distLengths);
  writer.writeBits(last ? 1 : 0, 1);
  writer.writeBits(2, 2); // dynamic Huffman
  writer.writeBits(prep.litCount - 257, 5);
  writer.writeBits(prep.distCount - 1, 5);
  writer.writeBits(prep.clCount - 4, 4);
  for (let k = 0; k < prep.clCount; k++) writer.writeBits(prep.clLengths[CL_ORDER[k]], 3);
  const clCodes = canonicalCodes(prep.clLengths);
  for (let k = 0; k < prep.symbols.length; k++) {
    const sym = prep.symbols[k];
    writer.writeBits(reverseBits(clCodes[sym], prep.clLengths[sym]), prep.clLengths[sym]);
    if (CL_EXTRA_BITS[sym] > 0) writer.writeBits(prep.extras[k], CL_EXTRA_BITS[sym]);
  }
  for (const token of tokens) {
    if (token.lit >= 0) {
      writer.writeBits(reverseBits(litCodes[token.lit], prep.litLengths[token.lit]), prep.litLengths[token.lit]);
    } else {
      const code = LENGTH_CODE[token.length];
      writer.writeBits(reverseBits(litCodes[code], prep.litLengths[code]), prep.litLengths[code]);
      const extra = LENGTH_EXTRA[code - 257];
      if (extra > 0) writer.writeBits(token.length - LENGTH_BASE[code - 257], extra);
      const dcode = DIST_CODE[token.distance];
      writer.writeBits(reverseBits(distCodes[dcode], prep.distLengths[dcode]), prep.distLengths[dcode]);
      const dextra = DIST_EXTRA[dcode];
      if (dextra > 0) writer.writeBits(token.distance - DIST_BASE[dcode], dextra);
    }
  }
  writer.writeBits(reverseBits(litCodes[256], prep.litLengths[256]), prep.litLengths[256]);
}

/**
 * Deflate `data` with the lazy-matching encoder, in blocks, wrapped as a
 * zlib stream (header 0x78 0xDA, Adler-32 trailer). `passes` is how many
 * (parse, rebuild costs) rounds each block gets; `chainLimit` bounds the
 * match search per position; `blockSize` bounds a block's input. All default
 * to the values the driver uses, so a run's output depends only on its input.
 */
export function deflateCustom(
  data: Uint8Array,
  opts: { chainLimit?: number; passes?: number; blockSize?: number } = {},
): Uint8Array {
  const chainLimit = opts.chainLimit ?? CHAIN_LIMIT;
  const passes = opts.passes ?? 2;
  const blockSize = opts.blockSize ?? BLOCK_SIZE;
  const writer = new BitWriter();
  if (data.length === 0) {
    // One empty fixed block.
    writer.writeBits(1, 1);
    writer.writeBits(1, 2);
    writer.writeBits(reverseBits(0, 7), 7); // end of block, fixed code 0000000
    const deflate = writer.finish();
    const out = new Uint8Array(2 + deflate.length + 4);
    out[0] = 0x78;
    out[1] = 0xda;
    out.set(deflate, 2);
    new DataView(out.buffer).setUint32(2 + deflate.length, adler32(data));
    return out;
  }
  const blocks = Math.ceil(data.length / blockSize);
  for (let b = 0; b < blocks; b++) {
    const block = data.subarray(b * blockSize, Math.min(data.length, (b + 1) * blockSize));
    const last = b === blocks - 1;
    // The first pass parses greedily under the fixed lengths. Each later
    // pass parses greedily again under the dynamic lengths the previous
    // pass's frequencies gave, and the tokens are written under the last
    // pass's tables.
    let parsed = parseBlock(block, FIXED_LITLEN, FIXED_DIST, chainLimit);
    let litLengths = codeLengths(parsed.litFreq, 15);
    let distLengths = codeLengths(parsed.distFreq, 15);
    for (let p = 1; p < passes; p++) {
      parsed = parseBlock(block, litLengths, distLengths, chainLimit);
      litLengths = codeLengths(parsed.litFreq, 15);
      distLengths = codeLengths(parsed.distFreq, 15);
    }
    const prep = prepareBlock(parsed.litFreq, parsed.distFreq);
    emitBlock(writer, parsed.tokens, prep, last);
  }
  const deflate = writer.finish();
  const out = new Uint8Array(2 + deflate.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflate, 2);
  new DataView(out.buffer).setUint32(2 + deflate.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------------------
// PNG assembly and the driver: one run over the whole set.
// ---------------------------------------------------------------------------

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(inputDir).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(inputDir, id, 'image.png'))));
    const winner = screen(image.rgba, image.width, image.height);
    // The custom deflate earns its place only when it beats zlib level 9,
    // and zlib level 9 only when it beats the level-6 stream the screen
    // already weighed: on some images the higher level loses.
    const zlib9 = deflateSync(winner.data, { level: 9, memLevel: 9 });
    const custom = deflateCustom(winner.data);
    let idat: Uint8Array = winner.zlib;
    if (zlib9.length < idat.length) idat = new Uint8Array(zlib9.buffer, zlib9.byteOffset, zlib9.length);
    if (custom.length < idat.length) idat = custom;
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'image.png'), pngOfForm(image.width, image.height, winner.form, idat));
  }
}

// Run the driver only when this file is the program Node was asked for, so
// the pieces above can also be imported (by a diagnostic, for instance)
// without answering a set.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main();

export { decodePng, screen, filtered, formsOf, codeLengths, parseBlock, prepareBlock, canonicalCodes };
