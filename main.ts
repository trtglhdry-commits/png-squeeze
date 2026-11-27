// png-squeeze: smallest-lossless-PNG encoder for 1280x720 screenshots.
// Own PNG decoder (via node:zlib inflate for the stored input), colour-type /
// palette reduction, per-row filter search, and a lazy-match deflater with
// dynamic Huffman codes. Deterministic: no clock, no randomness, no env
// variation (env only selects input/output dirs, defaulting to /input,
// /output as the grader provides them).
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280, H = 720;
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- checksums ----------
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function adler32(buf, start, end) {
  let a = 1, b = 0;
  for (let i = start; i < end; i++) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- bit writer (LSB-first into bytes) ----------
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  bit(b) {
    this.acc |= (b & 1) << this.nbits;
    if (++this.nbits === 8) { this.bytes.push(this.acc); this.acc = 0; this.nbits = 0; }
  }
  bits(value, count) { // value's low `count` bits, LSB first
    for (let i = 0; i < count; i++) this.bit((value >> i) & 1);
  }
  huff(code, len) { // Huffman code: bits emitted MSB first
    for (let i = len - 1; i >= 0; i--) this.bit((code >> i) & 1);
  }
  finish() {
    if (this.nbits) this.bytes.push(this.acc);
    return Buffer.from(this.bytes);
  }
}

// ---------- length-limited Huffman via package-merge ----------
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  syms.sort((a, b) => (freq[a] - freq[b]) || (a - b));
  // items: {f, s:[symbols]} sorted by f ascending
  // Package-merge: keep the smallest 2n-2 items each round (n = symbol
  // count). Keeping only n-1 degenerates for small alphabets (a 2-symbol
  // alphabet would lose one symbol entirely).
  let prev = syms.map((s) => ({ f: freq[s], s: [s] }));
  const m = syms.length;
  const keep = 2 * m - 2;
  for (let level = 1; level < maxLen; level++) {
    const packaged = [];
    for (let i = 0; i + 1 < prev.length; i += 2) {
      packaged.push({ f: prev[i].f + prev[i + 1].f, s: prev[i].s.concat(prev[i + 1].s) });
    }
    // merge packaged (sorted) with base list (sorted), keep smallest `keep`
    const merged = [];
    let a = 0, b = 0;
    const base = syms.map((s) => ({ f: freq[s], s: [s] }));
    while (merged.length < keep && (a < packaged.length || b < base.length)) {
      if (b >= base.length || (a < packaged.length && packaged[a].f <= base[b].f)) merged.push(packaged[a++]);
      else merged.push(base[b++]);
    }
    prev = merged;
  }
  for (const item of prev) for (const s of item.s) len[s]++;
  // Any symbol with freq>0 must have length>=1; package-merge guarantees it
  // when maxLen is large enough (15 >= log2(288)).
  return len;
}
function canonicalCodes(len) {
  const n = len.length;
  const maxLen = Math.max(0, ...len);
  const blCount = new Uint32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (len[i]) blCount[len[i]]++;
  const nextCode = new Uint32Array(maxLen + 2);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    if (len[i]) codes[i] = nextCode[len[i]]++;
  }
  return codes;
}

// ---------- deflate length / distance tables ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenCodeOf(len) {
  // largest code whose base <= len (258 maps to 28)
  if (len >= 258) return 28;
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCodeOf(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

// ---------- PNG decode ----------
function decodePng(buf) {
  let pos = 8;
  let w = 0, h = 0, colorType = 6;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4); colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const ch = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : 4;
  const stride = w * ch;
  const out = Buffer.alloc(w * h * 4);
  let src = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[src++];
    const row = raw.subarray(src, src + stride);
    src += stride;
    const prev = y > 0 ? out.subarray((y - 1) * w * 4, y * w * 4) : null;
    const dst = out.subarray(y * w * 4, (y + 1) * w * 4);
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 4; c++) {
        const i = x * 4 + c;
        let v;
        if (ch === 4) v = c < 3 ? row[x * 4 + c] : row[x * 4 + 3];
        else if (ch === 3) v = c < 3 ? row[x * 3 + c] : 255;
        else if (ch === 1) v = row[x];
        else if (ch === 2) v = c < 3 ? row[x * 2] : row[x * 2 + 1];
        else v = row[i];
        const a = c >= ch ? 0 : (x > 0 ? dst[i - 4] : 0);
        const b = prev ? prev[i] : 0;
        const cc = prev && x > 0 ? prev[i - 4] : 0;
        let p;
        if (filter === 0) p = v;
        else if (filter === 1) p = (v + a) & 255;
        else if (filter === 2) p = (v + b) & 255;
        else if (filter === 3) p = (v + ((a + b) >> 1)) & 255;
        else {
          const pa = Math.abs(b - cc), pb = Math.abs(a - cc), pc = Math.abs(a + b - 2 * cc);
          const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : cc);
          p = (v + pr) & 255;
        }
        dst[i] = p;
      }
    }
  }
  return out;
}

// ---------- colour-type / palette reduction ----------
// Returns {type, bpp, data, palette, trns} where data holds one byte per
// pixel per channel in the chosen format (palette: indices).
// Palette entries are ordered by luminance (transparent entries first), so
// neighbouring colours get neighbouring indices and filters stay small.
// When every non-opaque pixel is fully transparent in one single colour
// value that no opaque pixel uses, the alpha channel is dropped and that
// value is keyed by tRNS instead.
function reduce(rgba) {
  const npix = W * H;
  let allOpaque = true, allGrey = true;
  const counts = new Map();
  for (let i = 0; i < npix; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (counts.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  // Single fully-transparent colour value usable as a tRNS key?
  let trnsKey = null;
  if (!allOpaque) {
    let key = -1, ok = true;
    for (let i = 0; i < npix && ok; i++) {
      const a = rgba[i * 4 + 3];
      if (a === 255) continue;
      if (a !== 0) { ok = false; break; }
      const v = allGrey ? rgba[i * 4] : ((rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2]);
      if (key === -1) key = v; else if (key !== v) ok = false;
    }
    if (ok && key !== -1) {
      let clash = false;
      for (let i = 0; i < npix; i++) {
        if (rgba[i * 4 + 3] !== 255) continue;
        const v = allGrey ? rgba[i * 4] : ((rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2]);
        if (v === key) { clash = true; break; }
      }
      if (!clash) trnsKey = { grey: allGrey, value: key };
    }
  }
  if (counts.size <= 256) {
    if (allGrey && allOpaque) {
      // Grey, opaque: type 0 directly, no palette overhead.
      const data = new Uint8Array(npix);
      for (let i = 0; i < npix; i++) data[i] = rgba[i * 4];
      return { type: 0, bpp: 1, data, palette: null, trns: null };
    }
    // Palette by luminance, transparent entries first (short tRNS).
    const lum = (key) => 299 * ((key >>> 24) & 255) + 587 * ((key >>> 16) & 255) + 114 * ((key >>> 8) & 255);
    const entries = [...counts.entries()].sort((x, y) => {
      const ax = x[0] & 255, ay = y[0] & 255;
      const ta = ax === 255 ? 1 : 0, tb = ay === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && ax !== ay) return ax - ay;
      return lum(x[0]) - lum(y[0]) || (x[0] - y[0]);
    });
    const indexOf = new Map();
    const plte = new Uint8Array(entries.length * 3);
    let transparent = 0;
    entries.forEach(([key], idx) => {
      indexOf.set(key, idx);
      plte[idx * 3] = (key >>> 24) & 255;
      plte[idx * 3 + 1] = (key >>> 16) & 255;
      plte[idx * 3 + 2] = (key >>> 8) & 255;
      if ((key & 255) !== 255) transparent = idx + 1;
    });
    const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), ([key]) => key & 255);
    const data = new Uint8Array(npix);
    for (let i = 0; i < npix; i++) {
      const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      data[i] = indexOf.get(key);
    }
    return { type: 3, bpp: 1, data, palette: plte, trns };
  }
  if (allGrey) {
    if (allOpaque || trnsKey !== null) {
      const data = new Uint8Array(npix);
      for (let i = 0; i < npix; i++) data[i] = rgba[i * 4];
      const trns = trnsKey !== null ? Uint8Array.of(0, trnsKey.value) : null;
      return { type: 0, bpp: 1, data, palette: null, trns };
    }
    const data = new Uint8Array(npix * 2);
    for (let i = 0; i < npix; i++) { data[i * 2] = rgba[i * 4]; data[i * 2 + 1] = rgba[i * 4 + 3]; }
    return { type: 4, bpp: 2, data, palette: null, trns: null };
  }
  if (allOpaque || trnsKey !== null) {
    const data = new Uint8Array(npix * 3);
    for (let i = 0; i < npix; i++) {
      data[i * 3] = rgba[i * 4]; data[i * 3 + 1] = rgba[i * 4 + 1]; data[i * 3 + 2] = rgba[i * 4 + 2];
    }
    const v = trnsKey !== null ? trnsKey.value : 0;
    const trns = trnsKey !== null ? Uint8Array.of(0, (v >>> 16) & 255, 0, (v >>> 8) & 255, 0, v & 255) : null;
    return { type: 2, bpp: 3, data, palette: null, trns };
  }
  return { type: 6, bpp: 4, data: Buffer.from(rgba), palette: null, trns: null };
}

// ---------- filter strategies ----------
// Filter one row of samples under filter `f` into `dest` (length rowBytes).
function filterRowInto(f, row, prev, bpp, dest) {
  for (let x = 0; x < row.length; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v = row[x];
    if (f === 1) v = (v - a) & 255;
    else if (f === 2) v = (v - b) & 255;
    else if (f === 3) v = (v - ((a + b) >> 1)) & 255;
    else if (f === 4) {
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      v = (v - pr) & 255;
    }
    dest[x] = v;
  }
}
function signedSum(t) {
  let s = 0;
  for (let i = 0; i < t.length; i++) s += t[i] < 128 ? t[i] : 256 - t[i];
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
// Build the filtered stream for one filter choice: a fixed filter number,
// 'minsum' (minimum signed-byte sum per row), 'pairs' (fewest distinct
// neighbouring byte pairs per row), or 'brute' (each row tried under all
// five filters, the one whose zlib level-4 stream with the preceding 32 KiB
// as dictionary is smallest wins). Deterministic; ties go to the lower type.
function buildFiltered(data, bpp, choice) {
  const rowBytes = W * bpp;
  const out = new Uint8Array((rowBytes + 1) * H);
  const trials = [];
  for (let f = 0; f < 5; f++) trials.push(new Uint8Array(rowBytes));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < H; y++) {
    const row = data.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? data.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    const at = y * (rowBytes + 1);
    let bestF = 0;
    if (typeof choice === 'number') {
      bestF = choice;
    } else if (choice === 'minsum' || choice === 'pairs') {
      let best = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRowInto(f, row, prev, bpp, trials[f]);
        const cost = choice === 'minsum' ? signedSum(trials[f]) : pairsOf(trials[f], seen, ++stamp);
        if (cost < best) { best = cost; bestF = f; }
      }
    } else { // brute
      const before = out.subarray(Math.max(0, at - 32768), at);
      let best = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRowInto(f, row, prev, bpp, trials[f]);
        const trial = Buffer.alloc(rowBytes + 1);
        trial[0] = f;
        trial.set(trials[f], 1);
        const opts = before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before };
        const cost = deflateSync(trial, opts).length;
        if (cost < best) { best = cost; bestF = f; }
      }
    }
    filterRowInto(bestF, row, prev, bpp, trials[bestF]);
    out[at] = bestF;
    out.set(trials[bestF], at + 1);
  }
  return out;
}
// Screen every filter choice by whole-image zlib level 6 and keep the
// smallest (first on a tie); the winner is then written by our own deflater.
const FILTER_CHOICES = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];
function bestFiltered(data, bpp) {
  let best = null, bestScore = Infinity;
  for (const choice of FILTER_CHOICES) {
    const f = buildFiltered(data, bpp, choice);
    const score = deflateSync(f, { level: 6 }).length;
    if (score < bestScore) { bestScore = score; best = f; }
  }
  return best;
}

// ---------- deflate: lazy-match LZ77 + dynamic Huffman ----------
// One block covers BLOCK input bytes; blocks are independent (fresh hash
// chains), which also bounds memory. Two parse passes per block: the first
// plain lazy parse gives symbol frequencies, the second re-parses with the
// resulting code lengths as its cost model, then emits with final lengths.
const BLOCK = 262144;
const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 1024, GOOD_LEN = 258, MAX_DIST = 32768;

function hash3(d, p) {
  return (((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & HASH_MASK) >>> 0;
}

// Parse one block [start, end) of `data`. `litLen`/`distLen` are code
// lengths for cost-aware lazy matching, or null for plain length-based lazy.
// Returns {sLit, sDist, sExt, sDExt, n, litFreq, distFreq}.
function parseBlock(data, start, end, litLen, distLen) {
  const n = end - start;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const cap = Math.max(n, 1);
  const sLit = new Int32Array(cap), sDist = new Int32Array(cap);
  const sExt = new Int32Array(cap), sDExt = new Int32Array(cap);
  const litFreq = new Uint32Array(286), distFreq = new Uint32Array(30);
  let nsym = 0;

  function insert(p) {
    if (p + 2 >= end) return;
    const h = hash3(data, p);
    prev[p - start] = head[h];
    head[h] = p;
  }
  function findMatch(p, limit) {
    // longest match at p among chain heads; limit = max length allowed
    let bestLen = 0, bestDist = 0;
    if (p + 2 >= end) return [0, 0];
    const h = hash3(data, p);
    let cand = head[h];
    let chain = 0;
    const maxLen = Math.min(limit, end - p);
    while (cand >= 0 && p - cand <= MAX_DIST && chain++ < MAX_CHAIN) {
      let l = 0;
      while (l < maxLen && data[cand + l] === data[p + l]) l++;
      if (l > bestLen) {
        bestLen = l; bestDist = p - cand;
        if (l >= GOOD_LEN || l === maxLen) break;
      }
      cand = prev[cand - start];
    }
    return [bestLen, bestDist];
  }
  function matchCost(len, dist) {
    const lc = lenCodeOf(len);
    const dc = distCodeOf(dist);
    return litLen[257 + lc] + LEN_EXT[lc] + distLen[dc] + DIST_EXT[dc];
  }

  let pos = start;
  while (pos < end) {
    let takeLen = 0, takeDist = 0;
    if (pos + 2 < end) {
      const [len1, dist1] = findMatch(pos, 258);
      if (len1 >= 3) {
        if (litLen === null) {
          // plain lazy: look one ahead, prefer the longer match
          let len2 = 0;
          if (pos + 1 + 2 < end) [len2] = findMatch(pos + 1, 258);
          if (len2 <= len1) { takeLen = len1; takeDist = dist1; }
        } else {
          // cost-aware lazy
          let costAhead = litLen[data[pos + 1]]; // literal at pos+1 (approx)
          if (pos + 1 + 2 < end) {
            const [len2, dist2] = findMatch(pos + 1, 258);
            if (len2 >= 3) costAhead = matchCost(len2, dist2);
            else costAhead = litLen[data[pos + 1]];
          } else if (pos + 1 < end) {
            costAhead = litLen[data[pos + 1]];
          }
          const costHere = matchCost(len1, dist1);
          const costLit = litLen[data[pos]];
          if (costHere <= costLit + costAhead) { takeLen = len1; takeDist = dist1; }
        }
      }
    }
    if (takeLen >= 3) {
      const lc = lenCodeOf(takeLen), dc = distCodeOf(takeDist);
      sLit[nsym] = 257 + lc;
      sExt[nsym] = takeLen - LEN_BASE[lc];
      sDist[nsym] = dc;
      sDExt[nsym] = takeDist - DIST_BASE[dc];
      litFreq[257 + lc]++; distFreq[dc]++;
      nsym++;
      for (let k = 0; k < takeLen; k++) insert(pos + k);
      pos += takeLen;
    } else {
      const b = data[pos];
      sLit[nsym] = b; sDist[nsym] = -1; sExt[nsym] = 0; sDExt[nsym] = 0;
      litFreq[b]++;
      nsym++;
      insert(pos);
      pos++;
    }
  }
  litFreq[256]++; // end of block
  return { sLit, sDist, sExt, sDExt, n: nsym, litFreq, distFreq };
}

// Emit one dynamic-Huffman block for the parsed symbols.
function emitBlock(bw, parsed, isFinal) {
  const { sLit, sDist, sExt, sDExt, n, litFreq, distFreq } = parsed;
  // Make sure the distance alphabet is non-empty (a block with no matches).
  let distFreq2 = distFreq;
  if (distFreq.every((f) => f === 0)) {
    distFreq2 = Uint32Array.from(distFreq); distFreq2[0] = 1;
  }
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq2, 15);
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;

  // RLE the combined lit/dist code lengths with 16/17/18.
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const clFreq = new Uint32Array(19);
  const rle = []; // [symbol, extraBits, extraValue]
  for (let i = 0; i < all.length;) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const t = Math.min(left, 138); rle.push([18, 7, t - 11]); clFreq[18]++; left -= t; }
      if (left >= 3) { rle.push([17, 3, left - 3]); clFreq[17]++; left = 0; }
      while (left-- > 0) { rle.push([0, 0, 0]); clFreq[0]++; }
    } else {
      rle.push([v, 0, 0]); clFreq[v]++;
      let left = run - 1;
      while (left >= 3) { const t = Math.min(left, 6); rle.push([16, 2, t - 3]); clFreq[16]++; left -= t; }
      while (left-- > 0) { rle.push([v, 0, 0]); clFreq[v]++; }
    }
    i += run;
  }
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  const clLen = huffmanLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;

  bw.bit(isFinal ? 1 : 0);
  bw.bits(2, 2); // BTYPE = 10 dynamic
  bw.bits(hlit - 257, 5);
  bw.bits(hdist - 1, 5);
  bw.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.bits(clLen[CL_ORDER[i]], 3);
  for (const [sym, eb, ev] of rle) {
    bw.huff(clCode[sym], clLen[sym]);
    if (eb) bw.bits(ev, eb);
  }
  for (let i = 0; i < n; i++) {
    const s = sLit[i];
    bw.huff(litCode[s], litLen[s]);
    if (s >= 257) {
      const lc = s - 257;
      if (LEN_EXT[lc]) bw.bits(sExt[i], LEN_EXT[lc]);
      const d = sDist[i];
      bw.huff(distCode[d], distLen[d]);
      if (DIST_EXT[d]) bw.bits(sDExt[i], DIST_EXT[d]);
    }
  }
  bw.huff(litCode[256], litLen[256]); // end of block
}

// Deflate `data` (already filtered scanlines) into a zlib stream.
function deflateZlib(data) {
  const bw = new BitWriter();
  bw.bits(0x78, 8); bw.bits(0xda, 8); // zlib header, best-compression hint
  let pos = 0;
  while (pos < data.length) {
    const end = Math.min(pos + BLOCK, data.length);
    const isFinal = end === data.length;
    const p1 = parseBlock(data, pos, end, null, null);
    const litLen1 = huffmanLengths(p1.litFreq, 15);
    const distLen1 = huffmanLengths(p1.distFreq.some((f) => f > 0) ? p1.distFreq : (() => { const d = Uint32Array.from(p1.distFreq); d[0] = 1; return d; })(), 15);
    const p2 = parseBlock(data, pos, end, litLen1, distLen1);
    emitBlock(bw, p2, isFinal);
    pos = end;
  }
  const body = bw.finish();
  const ad = adler32(data, 0, data.length);
  const out = Buffer.alloc(body.length + 4);
  body.copy(out, 0);
  out.writeUInt32BE(ad, body.length);
  return out;
}

// ---------- PNG encode ----------
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}
function encodePng(reduced) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = reduced.type; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (reduced.type === 3) {
    parts.push(chunk('PLTE', reduced.palette));
    if (reduced.trns) parts.push(chunk('tRNS', reduced.trns));
  } else if (reduced.trns) {
    parts.push(chunk('tRNS', reduced.trns));
  }
  const filtered = bestFiltered(reduced.data, reduced.bpp);
  const z = deflateZlib(filtered);
  parts.push(chunk('IDAT', z));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------- main ----------
function main() {
  for (const id of readdirSync(INPUT).sort()) {
    const inFile = join(INPUT, id, 'image.png');
    const rgba = decodePng(readFileSync(inFile));
    const reduced = reduce(rgba);
    const png = encodePng(reduced);
    const outDir = join(OUTPUT, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'image.png'), png);
  }
}
main();
