'use strict';

const zlib = require('zlib');
const { Name, Dict } = require('./parser');

// No single stream is allowed to expand beyond this. Page content, fonts and
// cross-reference data are far smaller; the cap only stops decompression bombs.
const MAX_OUTPUT = 256 * 1024 * 1024;

function tooLarge() {
    return new Error('Stream expands beyond the supported size');
}

/**
 * Growable byte buffer for the decoders that emit one byte at a time.
 */
class ByteSink {
    constructor(hint) {
        this.buf = Buffer.allocUnsafe(Math.max(256, Math.min(hint, MAX_OUTPUT)));
        this.length = 0;
    }

    grow(extra) {
        if (this.length + extra > MAX_OUTPUT) throw tooLarge();
        let size = this.buf.length * 2;
        while (size < this.length + extra) size *= 2;
        const next = Buffer.allocUnsafe(Math.min(size, MAX_OUTPUT));
        this.buf.copy(next, 0, 0, this.length);
        this.buf = next;
    }

    push(byte) {
        if (this.length === this.buf.length) this.grow(1);
        this.buf[this.length++] = byte;
    }

    fill(byte, count) {
        if (this.length + count > this.buf.length) this.grow(count);
        this.buf.fill(byte, this.length, this.length + count);
        this.length += count;
    }

    done() {
        return this.buf.subarray(0, this.length);
    }
}

function inflate(data, raw) {
    const options = { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: MAX_OUTPUT };
    try {
        return raw ? zlib.inflateRawSync(data, options) : zlib.inflateSync(data, options);
    } catch (err) {
        if (err && err.code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge();
        throw err;
    }
}

const isTooLarge = err => /beyond the supported size/.test(err.message);

const hasZlibHeader = data => data.length > 2 && (data[0] & 0x0f) === 8 && ((data[0] << 8) | data[1]) % 31 === 0;

function flate(data) {
    // some writers leave an end-of-line between "stream" and the data proper
    let offset = 0;
    while (offset < 4 && !hasZlibHeader(data.subarray(offset)) && (data[offset] === 10 || data[offset] === 13 || data[offset] === 32)) {
        offset++;
    }
    if (offset > 0 && hasZlibHeader(data.subarray(offset))) data = data.subarray(offset);

    // Z_SYNC_FLUSH lets truncated streams yield whatever could be inflated.
    try {
        return inflate(data, false);
    } catch (err) {
        if (isTooLarge(err)) throw err;
    }
    if (!hasZlibHeader(data)) {
        // no zlib wrapper at all: some writers emit bare deflate data
        return inflate(data, true);
    }
    // A zlib header followed by a failure: the checksum is wrong or the data is
    // damaged part-way. Raw inflate skips the checksum.
    const body = data.subarray(2);
    try {
        return inflate(body, true);
    } catch (err) {
        if (isTooLarge(err)) throw err;
    }
    // Damaged in the middle: keep what precedes the damage. Find the longest
    // prefix that still inflates.
    let low = 0;
    let high = body.length;
    let best = null;
    while (low < high) {
        const mid = (low + high + 1) >> 1;
        try {
            best = inflate(body.subarray(0, mid), true);
            low = mid;
        } catch (err) {
            if (isTooLarge(err)) throw err;
            high = mid - 1;
        }
    }
    if (best && best.length) return best;
    throw new Error('Stream data is not valid Flate (zlib) data');
}

function asciiHex(data) {
    const out = Buffer.allocUnsafe((data.length >> 1) + 1);
    let n = 0;
    let high = -1;
    for (let i = 0; i < data.length; i++) {
        const c = data[i];
        if (c === 0x3e) break;
        let v;
        if (c >= 0x30 && c <= 0x39) v = c - 0x30;
        else if (c >= 0x41 && c <= 0x46) v = c - 0x37;
        else if (c >= 0x61 && c <= 0x66) v = c - 0x57;
        else continue;
        if (high < 0) {
            high = v;
        } else {
            out[n++] = (high << 4) | v;
            high = -1;
        }
    }
    if (high >= 0) out[n++] = high << 4;
    return out.subarray(0, n);
}

function ascii85(data) {
    const out = new ByteSink(data.length);
    const group = [0, 0, 0, 0, 0];
    let count = 0;
    let i = 0;
    if (data[0] === 0x3c && data[1] === 0x7e) i = 2; // optional "<~" prefix
    for (; i < data.length; i++) {
        const c = data[i];
        if (c === 0x7e) break; // "~>"
        if (c <= 0x20) continue;
        if (c === 0x7a && count === 0) {
            out.fill(0, 4);
            continue;
        }
        if (c < 0x21 || c > 0x75) continue;
        group[count++] = c - 0x21;
        if (count === 5) {
            const v = (((group[0] * 85 + group[1]) * 85 + group[2]) * 85 + group[3]) * 85 + group[4];
            out.push((v >>> 24) & 0xff);
            out.push((v >>> 16) & 0xff);
            out.push((v >>> 8) & 0xff);
            out.push(v & 0xff);
            count = 0;
        }
    }
    if (count > 1) {
        for (let k = count; k < 5; k++) group[k] = 84;
        const v = (((group[0] * 85 + group[1]) * 85 + group[2]) * 85 + group[3]) * 85 + group[4];
        const bytes = [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
        for (let k = 0; k < count - 1; k++) out.push(bytes[k]);
    }
    return out.done();
}

function runLength(data) {
    const out = new ByteSink(data.length * 2);
    let i = 0;
    while (i < data.length) {
        const len = data[i++];
        if (len === 128) break;
        if (len < 128) {
            const stop = Math.min(data.length, i + len + 1);
            for (; i < stop; i++) out.push(data[i]);
        } else if (i < data.length) {
            out.fill(data[i++], 257 - len);
        }
    }
    return out.done();
}

function lzw(data, earlyChange) {
    const out = new ByteSink(data.length * 4);
    const prefix = new Int32Array(4096);
    const suffix = new Uint8Array(4096);
    const stack = new Uint8Array(4098);
    let nextCode = 258;
    let codeBits = 9;
    let prev = -1;
    let bitBuf = 0;
    let bitCount = 0;
    let pos = 0;

    for (;;) {
        while (bitCount < codeBits && pos < data.length) {
            bitBuf = (bitBuf << 8) | data[pos++];
            bitCount += 8;
        }
        if (bitCount < codeBits) break;
        const code = (bitBuf >>> (bitCount - codeBits)) & ((1 << codeBits) - 1);
        bitCount -= codeBits;
        bitBuf &= (1 << bitCount) - 1;

        if (code === 257) break;
        if (code === 256) {
            nextCode = 258;
            codeBits = 9;
            prev = -1;
            continue;
        }

        if (prev < 0) {
            // the first code after a clear must be a plain byte
            if (code > 255) break;
            out.push(code);
            prev = code;
            continue;
        }
        // The only code allowed to be missing from the table is the very next
        // one to be defined. Anything beyond that is corrupt data.
        if (code > nextCode) break;

        let sp = 0;
        let cur = code;
        if (code === nextCode) {
            // not in the table yet: the previous string plus its own first byte
            cur = prev;
            let first = prev;
            while (first > 255) first = prefix[first];
            stack[sp++] = first;
        }
        // every prefix is a lower code than the entry it belongs to, so this ends
        while (cur > 255 && sp < 4097) {
            stack[sp++] = suffix[cur];
            cur = prefix[cur];
        }
        stack[sp++] = cur;
        const firstByte = cur;
        while (sp > 0) out.push(stack[--sp]);

        if (nextCode < 4096) {
            prefix[nextCode] = prev;
            suffix[nextCode] = firstByte;
            nextCode++;
        }
        prev = code;

        const limit = nextCode + earlyChange;
        if (limit >= 2048) codeBits = 12;
        else if (limit >= 1024) codeBits = 11;
        else if (limit >= 512) codeBits = 10;
        else codeBits = 9;
    }
    return out.done();
}

/**
 * Undo a PNG (10-15) or TIFF (2) predictor.
 */
function unpredict(data, params) {
    const predictor = params.predictor;
    if (predictor < 2) return data;
    const colors = params.colors;
    const bpc = params.bpc;
    const columns = params.columns;
    // Parameters come straight from the file: refuse anything that is not a
    // sensible image geometry rather than compute sizes from it.
    const valid =
        Number.isInteger(colors) && colors >= 1 && colors <= 64 &&
        Number.isInteger(columns) && columns >= 1 && columns <= 0x7fffffff &&
        (bpc === 1 || bpc === 2 || bpc === 4 || bpc === 8 || bpc === 16);
    if (!valid) throw new Error('Invalid predictor parameters');
    const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
    const rowBytes = Math.ceil((columns * colors * bpc) / 8);
    if (rowBytes > MAX_OUTPUT) throw tooLarge();

    if (predictor === 2) {
        if (bpc !== 8) throw new Error('TIFF predictor is only supported for 8 bits per component');
        const out = Buffer.from(data);
        for (let row = 0; row + rowBytes <= out.length; row += rowBytes) {
            for (let i = bpp; i < rowBytes; i++) {
                out[row + i] = (out[row + i] + out[row + i - bpp]) & 0xff;
            }
        }
        return out;
    }

    // PNG predictors: every row is prefixed by a byte naming its filter. A final
    // row that is cut short is still decoded as far as it goes.
    const rows = Math.ceil(data.length / (rowBytes + 1));
    const out = Buffer.alloc(Math.max(0, data.length - rows));
    let src = 0;
    let dst = 0;
    for (let r = 0; r < rows; r++) {
        const type = data[src++];
        const n = Math.min(rowBytes, data.length - src);
        const prevRow = dst - rowBytes;
        switch (type) {
            case 1:
                for (let i = 0; i < n; i++) {
                    const left = i >= bpp ? out[dst + i - bpp] : 0;
                    out[dst + i] = (data[src + i] + left) & 0xff;
                }
                break;
            case 2:
                for (let i = 0; i < n; i++) {
                    const up = r > 0 ? out[prevRow + i] : 0;
                    out[dst + i] = (data[src + i] + up) & 0xff;
                }
                break;
            case 3:
                for (let i = 0; i < n; i++) {
                    const left = i >= bpp ? out[dst + i - bpp] : 0;
                    const up = r > 0 ? out[prevRow + i] : 0;
                    out[dst + i] = (data[src + i] + ((left + up) >> 1)) & 0xff;
                }
                break;
            case 4:
                for (let i = 0; i < n; i++) {
                    const left = i >= bpp ? out[dst + i - bpp] : 0;
                    const up = r > 0 ? out[prevRow + i] : 0;
                    const upLeft = r > 0 && i >= bpp ? out[prevRow + i - bpp] : 0;
                    const p = left + up - upLeft;
                    const pa = Math.abs(p - left);
                    const pb = Math.abs(p - up);
                    const pc = Math.abs(p - upLeft);
                    const paeth = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
                    out[dst + i] = (data[src + i] + paeth) & 0xff;
                }
                break;
            default:
                data.copy(out, dst, src, src + n);
        }
        src += n;
        dst += n;
    }
    return out;
}

function predictorParams(parms, resolve) {
    if (!(parms instanceof Dict)) return null;
    const num = (key, fallback) => {
        const v = resolve(parms.get(key));
        return typeof v === 'number' ? v : fallback;
    };
    return {
        predictor: num('Predictor', 1),
        colors: num('Colors', 1),
        bpc: num('BitsPerComponent', 8),
        columns: num('Columns', 1),
        earlyChange: num('EarlyChange', 1)
    };
}

/**
 * Run a stream's filter chain.
 * @param {Buffer} data - Raw (already decrypted) stream bytes
 * @param {Dict} dict - Stream dictionary
 * @param {Function} resolve - Resolves indirect references
 * @returns {Buffer} Decoded bytes
 */
function decodeStream(data, dict, resolve) {
    let filters = resolve(dict.get('Filter'));
    if (filters === undefined || filters === null) return data;
    if (!Array.isArray(filters)) filters = [filters];
    let parms = resolve(dict.get('DecodeParms'));
    if (parms === undefined) parms = resolve(dict.get('DP'));
    if (!Array.isArray(parms)) parms = [parms];

    for (let i = 0; i < filters.length; i++) {
        const filter = resolve(filters[i]);
        const name = filter instanceof Name ? filter.name : '';
        const p = predictorParams(resolve(parms[i]), resolve);
        switch (name) {
            case 'FlateDecode':
            case 'Fl':
                data = flate(data);
                if (p) data = unpredict(data, p);
                break;
            case 'LZWDecode':
            case 'LZW':
                data = lzw(data, p ? p.earlyChange : 1);
                if (p) data = unpredict(data, p);
                break;
            case 'ASCIIHexDecode':
            case 'AHx':
                data = asciiHex(data);
                break;
            case 'ASCII85Decode':
            case 'A85':
                data = ascii85(data);
                break;
            case 'RunLengthDecode':
            case 'RL':
                data = runLength(data);
                break;
            case 'Crypt':
                break; // handled by the security handler
            default:
                throw new Error(`Unsupported stream filter: ${name || 'unknown'}`);
        }
    }
    return data;
}

module.exports = { decodeStream };
