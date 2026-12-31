'use strict';

/**
 * PDF object model and the tokenizer/parser that reads it out of a Buffer.
 *
 * JS representation of PDF values:
 *   null / boolean / number  -> JS primitives
 *   name                     -> Name
 *   string                   -> PDFString (raw bytes)
 *   array                    -> JS array
 *   dictionary               -> Dict
 *   stream                   -> Stream
 *   indirect reference       -> Ref
 *   keyword / operator       -> plain JS string
 */

class Name {
    constructor(name) {
        this.name = name;
    }
}

class PDFString {
    constructor(bytes) {
        this.bytes = bytes;
    }
}

class Ref {
    constructor(num, gen) {
        this.num = num;
        this.gen = gen;
    }
}

class Dict {
    constructor() {
        this.map = Object.create(null);
    }

    get(key) {
        return this.map[key];
    }

    set(key, value) {
        this.map[key] = value;
    }

    has(key) {
        return key in this.map;
    }

    keys() {
        return Object.keys(this.map);
    }
}

class Stream {
    constructor(dict, start, end) {
        this.dict = dict;
        this.start = start; // offset of the first data byte in the source buffer
        this.end = end; // offset just past the last data byte
        this.num = 0; // object number, needed to derive the decryption key
        this.gen = 0;
        this.source = null; // set when the stream does not live in the main file buffer
    }
}

// Character classes: 1 = whitespace, 2 = delimiter, 0 = regular.
const CHAR_CLASS = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) CHAR_CLASS[c] = 1;
for (const c of '()<>[]{}/%') CHAR_CLASS[c.charCodeAt(0)] = 2;

const HEX_VALUE = new Int8Array(256).fill(-1);
for (let i = 0; i < 10; i++) HEX_VALUE[48 + i] = i;
for (let i = 0; i < 6; i++) {
    HEX_VALUE[65 + i] = 10 + i;
    HEX_VALUE[97 + i] = 10 + i;
}

const EOF = Symbol('EOF');
const POW10 = [1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15];
const MAX_DEPTH = 1000;

class Parser {
    /**
     * @param {Buffer} buf - Data to parse
     * @param {number} [pos=0] - Offset to start at
     * @param {boolean} [allowRefs=true] - Recognise "n g R" indirect references
     */
    constructor(buf, pos = 0, allowRefs = true) {
        this.buf = buf;
        this.pos = pos;
        this.end = buf.length;
        this.allowRefs = allowRefs;
        this.depth = 0;
    }

    skipWs() {
        const buf = this.buf;
        const end = this.end;
        let pos = this.pos;
        while (pos < end) {
            const c = buf[pos];
            if (CHAR_CLASS[c] === 1) {
                pos++;
            } else if (c === 0x25) {
                // comment runs to end of line
                pos++;
                while (pos < end && buf[pos] !== 10 && buf[pos] !== 13) pos++;
            } else {
                break;
            }
        }
        this.pos = pos;
    }

    /**
     * Read the next object or keyword. Returns EOF at the end of the data.
     */
    parseObject() {
        this.skipWs();
        const buf = this.buf;
        if (this.pos >= this.end) return EOF;
        const c = buf[this.pos];

        // number
        if ((c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x2b || c === 0x2e) {
            return this.readNumberOrRef();
        }

        switch (c) {
            case 0x2f: // /
                return this.readName();
            case 0x28: // (
                return this.readLiteralString();
            case 0x5b: // [
                return this.readArray();
            case 0x3c: // <
                if (buf[this.pos + 1] === 0x3c) return this.readDict();
                return this.readHexString();
            case 0x5d: // ]
                this.pos++;
                return ']';
            case 0x3e: // >
                if (buf[this.pos + 1] === 0x3e) {
                    this.pos += 2;
                    return '>>';
                }
                this.pos++;
                return '>';
            case 0x29: // stray )
                this.pos++;
                return ')';
            case 0x7b: // {
                this.pos++;
                return '{';
            case 0x7d: // }
                this.pos++;
                return '}';
            default:
                break;
        }

        // keyword
        const start = this.pos;
        let pos = start + 1;
        while (pos < this.end && CHAR_CLASS[buf[pos]] === 0) pos++;
        this.pos = pos;
        const word = buf.latin1Slice(start, pos);
        if (word === 'true') return true;
        if (word === 'false') return false;
        if (word === 'null') return null;
        return word;
    }

    readNumber() {
        const buf = this.buf;
        const end = this.end;
        let pos = this.pos;
        let sign = 1;
        let c = buf[pos];
        if (c === 0x2d) {
            sign = -1;
            pos++;
            // tolerate "--5", seen in broken producers
            while (buf[pos] === 0x2d) pos++;
        } else if (c === 0x2b) {
            pos++;
        }
        let value = 0;
        let isInt = true;
        while (pos < end) {
            c = buf[pos];
            if (c >= 0x30 && c <= 0x39) {
                value = value * 10 + (c - 0x30);
                pos++;
            } else {
                break;
            }
        }
        if (c === 0x2e && pos < end) {
            isInt = false;
            pos++;
            // Collect the fraction as an integer and divide once, so that "0.3"
            // becomes exactly the double 0.3. Digits past the 15th cannot matter.
            let fraction = 0;
            let digits = 0;
            while (pos < end) {
                c = buf[pos];
                if (c >= 0x30 && c <= 0x39) {
                    if (digits < 15) {
                        fraction = fraction * 10 + (c - 0x30);
                        digits++;
                    }
                    pos++;
                } else if (c === 0x2d) {
                    // "1.2-3" style garbage: ignore the tail
                    pos++;
                } else {
                    break;
                }
            }
            if (digits > 0) value = (value * POW10[digits] + fraction) / POW10[digits];
        }
        this.pos = pos;
        this.lastWasInt = isInt;
        return sign * value;
    }

    readNumberOrRef() {
        const num = this.readNumber();
        if (!this.allowRefs || !this.lastWasInt || num < 0) return num;

        // Look ahead for "<gen> R"
        const buf = this.buf;
        const end = this.end;
        let pos = this.pos;
        let c = buf[pos];
        if (CHAR_CLASS[c] !== 1) return num;
        while (pos < end && CHAR_CLASS[buf[pos]] === 1) pos++;
        c = buf[pos];
        if (c < 0x30 || c > 0x39) return num;
        let gen = 0;
        while (pos < end) {
            c = buf[pos];
            if (c >= 0x30 && c <= 0x39) {
                gen = gen * 10 + (c - 0x30);
                pos++;
            } else {
                break;
            }
        }
        if (CHAR_CLASS[c] !== 1) return num;
        while (pos < end && CHAR_CLASS[buf[pos]] === 1) pos++;
        if (buf[pos] !== 0x52) return num; // R
        if (pos + 1 < end && CHAR_CLASS[buf[pos + 1]] === 0) return num;
        this.pos = pos + 1;
        return new Ref(num, gen);
    }

    readName() {
        const buf = this.buf;
        const start = this.pos + 1;
        let pos = start;
        let hasEscape = false;
        while (pos < this.end) {
            const c = buf[pos];
            if (CHAR_CLASS[c] !== 0) break;
            if (c === 0x23) hasEscape = true;
            pos++;
        }
        this.pos = pos;
        let name = buf.latin1Slice(start, pos);
        if (hasEscape) {
            name = name.replace(/#([0-9a-fA-F]{2})/g, (m, hex) => String.fromCharCode(parseInt(hex, 16)));
        }
        return new Name(name);
    }

    readLiteralString() {
        const buf = this.buf;
        const end = this.end;
        let pos = this.pos + 1;
        const start = pos;

        // Fast path: no escapes and no nested parentheses.
        while (pos < end) {
            const c = buf[pos];
            if (c === 0x29) {
                this.pos = pos + 1;
                return new PDFString(buf.subarray(start, pos));
            }
            if (c === 0x5c || c === 0x28 || c === 0x0d) break;
            pos++;
        }

        const out = [];
        for (let i = start; i < pos; i++) out.push(buf[i]);
        let depth = 1;
        while (pos < end) {
            let c = buf[pos++];
            if (c === 0x5c) {
                c = buf[pos++];
                switch (c) {
                    case 0x6e: out.push(10); break; // \n
                    case 0x72: out.push(13); break; // \r
                    case 0x74: out.push(9); break; // \t
                    case 0x62: out.push(8); break; // \b
                    case 0x66: out.push(12); break; // \f
                    case 0x0d: // line continuation
                        if (buf[pos] === 0x0a) pos++;
                        break;
                    case 0x0a:
                        break;
                    default:
                        if (c >= 0x30 && c <= 0x37) {
                            let v = c - 0x30;
                            for (let k = 0; k < 2; k++) {
                                const d = buf[pos];
                                if (d >= 0x30 && d <= 0x37) {
                                    v = v * 8 + (d - 0x30);
                                    pos++;
                                } else {
                                    break;
                                }
                            }
                            out.push(v & 0xff);
                        } else if (c !== undefined) {
                            out.push(c);
                        }
                }
            } else if (c === 0x28) {
                depth++;
                out.push(c);
            } else if (c === 0x29) {
                if (--depth === 0) break;
                out.push(c);
            } else if (c === 0x0d) {
                // an unescaped end-of-line is always read as a single LF
                if (buf[pos] === 0x0a) pos++;
                out.push(10);
            } else {
                out.push(c);
            }
        }
        this.pos = pos;
        return new PDFString(Buffer.from(out));
    }

    readHexString() {
        const buf = this.buf;
        const end = this.end;
        let pos = this.pos + 1;
        const close = buf.indexOf(0x3e, pos);
        const out = Buffer.allocUnsafe((((close < 0 ? end : close) - pos) >> 1) + 1);
        let n = 0;
        let high = -1;
        while (pos < end) {
            const c = buf[pos++];
            if (c === 0x3e) break;
            const v = HEX_VALUE[c];
            if (v < 0) continue;
            if (high < 0) {
                high = v;
            } else {
                out[n++] = (high << 4) | v;
                high = -1;
            }
        }
        if (high >= 0) out[n++] = high << 4;
        this.pos = pos;
        return new PDFString(out.subarray(0, n));
    }

    readArray() {
        this.pos++;
        if (++this.depth > MAX_DEPTH) throw new Error('PDF structure is nested too deeply');
        const arr = [];
        for (;;) {
            const obj = this.parseObject();
            if (obj === ']' || obj === EOF) break;
            arr.push(obj);
        }
        this.depth--;
        return arr;
    }

    readDict() {
        this.pos += 2;
        if (++this.depth > MAX_DEPTH) throw new Error('PDF structure is nested too deeply');
        const dict = new Dict();
        for (;;) {
            const key = this.parseObject();
            if (key === '>>' || key === EOF) break;
            if (!(key instanceof Name)) continue; // skip junk between entries
            const value = this.parseObject();
            if (value === '>>' || value === EOF) break;
            dict.map[key.name] = value;
        }
        this.depth--;
        return dict;
    }
}

module.exports = { Name, PDFString, Ref, Dict, Stream, Parser, EOF, CHAR_CLASS };
