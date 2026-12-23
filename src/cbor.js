'use strict';
/**
 * A tiny, strict CBOR reader for WebAuthn (attestation objects and COSE keys). Decode only.
 * Hostile input cannot make it loop, recurse deeply or allocate much: every length is checked against the bytes that exist,
 * nesting is limited, and only the types WebAuthn uses are accepted. Anything else throws.
 */
const MAX_DEPTH = 8;
const MAX_ITEMS = 64;

function readHead(buf, pos) {
  if (pos >= buf.length) throw new Error('cbor: truncated');
  const b = buf[pos];
  const major = b >> 5;
  const info = b & 0x1f;
  let len;
  let next = pos + 1;
  if (info < 24) len = info;
  else if (info === 24) { if (next + 1 > buf.length) throw new Error('cbor: truncated'); len = buf[next]; next += 1; }
  else if (info === 25) { if (next + 2 > buf.length) throw new Error('cbor: truncated'); len = buf.readUInt16BE(next); next += 2; }
  else if (info === 26) { if (next + 4 > buf.length) throw new Error('cbor: truncated'); len = buf.readUInt32BE(next); next += 4; }
  else throw new Error('cbor: unsupported length');
  return { major, len, next };
}

function decodeItem(buf, pos, depth) {
  if (depth > MAX_DEPTH) throw new Error('cbor: too deep');
  const { major, len, next } = readHead(buf, pos);
  switch (major) {
    case 0: return { value: len, end: next };
    case 1: return { value: -1 - len, end: next };
    case 2: {
      if (next + len > buf.length) throw new Error('cbor: truncated');
      return { value: buf.subarray(next, next + len), end: next + len };
    }
    case 3: {
      if (next + len > buf.length) throw new Error('cbor: truncated');
      return { value: buf.toString('utf8', next, next + len), end: next + len };
    }
    case 4: {
      if (len > MAX_ITEMS) throw new Error('cbor: too many items');
      const arr = [];
      let p = next;
      for (let i = 0; i < len; i++) { const r = decodeItem(buf, p, depth + 1); arr.push(r.value); p = r.end; }
      return { value: arr, end: p };
    }
    case 5: {
      if (len > MAX_ITEMS) throw new Error('cbor: too many items');
      const map = new Map();
      let p = next;
      for (let i = 0; i < len; i++) {
        const k = decodeItem(buf, p, depth + 1); p = k.end;
        if (typeof k.value !== 'number' && typeof k.value !== 'string') throw new Error('cbor: bad key');
        if (map.has(k.value)) throw new Error('cbor: duplicate key');
        const v = decodeItem(buf, p, depth + 1); p = v.end;
        map.set(k.value, v.value);
      }
      return { value: map, end: p };
    }
    case 7: {
      const info = buf[pos] & 0x1f;
      if (info === 20) return { value: false, end: next };
      if (info === 21) return { value: true, end: next };
      if (info === 22) return { value: null, end: next };
      throw new Error('cbor: unsupported simple value');
    }
    default: throw new Error('cbor: unsupported type');
  }
}

/** Decodes the first item. Returns { value, length } where length is how many bytes it used. */
function decodeFirst(buf, offset) {
  if (!Buffer.isBuffer(buf)) throw new Error('cbor: not a buffer');
  const start = offset || 0;
  const r = decodeItem(buf, start, 0);
  return { value: r.value, length: r.end - start };
}

module.exports = { decodeFirst };
