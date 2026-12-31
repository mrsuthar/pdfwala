'use strict';

const { Name, PDFString, Dict, Stream, Parser, EOF } = require('./parser');
const { ENCODINGS, WIN_ANSI, STANDARD, SYMBOL, glyphToUnicode } = require('./encodings');
const { standardMetrics } = require('./metrics');

// Narrowest unmapped glyph (1/1000 em) that is taken for a word gap.
const GAP_GLYPH = 200;

function bytesToInt(bytes) {
    let value = 0;
    for (let i = 0; i < bytes.length; i++) value = value * 256 + bytes[i];
    return value;
}

function utf16beUnits(bytes) {
    const units = [];
    if (bytes.length === 1) {
        units.push(bytes[0]);
    } else {
        for (let i = 0; i + 1 < bytes.length; i += 2) units.push((bytes[i] << 8) | bytes[i + 1]);
    }
    return units;
}

function destinationText(value) {
    if (value instanceof PDFString) {
        const text = String.fromCharCode.apply(null, utf16beUnits(value.bytes));
        // U+0000 is how some writers say "no mapping"; a no-break space reads as a space
        if (text === '\0') return '';
        return text === '\u00a0' ? ' ' : text;
    }
    if (value instanceof Name) return glyphToUnicode(value.name);
    if (typeof value === 'number') return String.fromCodePoint(value);
    return '';
}

/**
 * Parse a CMap program (ToUnicode or an embedded encoding CMap).
 */
function parseCMap(data) {
    const p = new Parser(data, 0, false);
    const cmap = { spaces: [], map: new Map(), ranges: [], srcBytes: 0 };
    for (;;) {
        const token = p.parseObject();
        if (token === EOF) break;
        if (token === 'begincodespacerange') {
            for (;;) {
                const lo = p.parseObject();
                if (!(lo instanceof PDFString)) break;
                const hi = p.parseObject();
                if (!(hi instanceof PDFString)) break;
                cmap.spaces.push({ n: lo.bytes.length, lo: bytesToInt(lo.bytes), hi: bytesToInt(hi.bytes) });
            }
        } else if (token === 'beginbfchar') {
            for (;;) {
                const src = p.parseObject();
                if (!(src instanceof PDFString)) break;
                const dst = p.parseObject();
                if (dst === EOF) break;
                if (src.bytes.length > cmap.srcBytes) cmap.srcBytes = src.bytes.length;
                cmap.map.set(bytesToInt(src.bytes), destinationText(dst));
            }
        } else if (token === 'beginbfrange') {
            for (;;) {
                const lo = p.parseObject();
                if (!(lo instanceof PDFString)) break;
                const hi = p.parseObject();
                if (!(hi instanceof PDFString)) break;
                const dst = p.parseObject();
                if (dst === EOF) break;
                if (lo.bytes.length > cmap.srcBytes) cmap.srcBytes = lo.bytes.length;
                const first = bytesToInt(lo.bytes);
                const last = Math.min(bytesToInt(hi.bytes), first + 0xffff);
                if (Array.isArray(dst)) {
                    for (let i = 0; i < dst.length && first + i <= last; i++) {
                        cmap.map.set(first + i, destinationText(dst[i]));
                    }
                } else if (dst instanceof PDFString) {
                    const units = utf16beUnits(dst.bytes);
                    if (!units.length) continue;
                    if (last - first > 255) {
                        cmap.ranges.push({ first, last, units });
                    } else {
                        const tail = units.length - 1;
                        const base = units[tail];
                        for (let code = first; code <= last; code++) {
                            units[tail] = (base + code - first) & 0xffff;
                            cmap.map.set(code, String.fromCharCode.apply(null, units));
                        }
                    }
                }
            }
        }
    }
    return cmap;
}

function cmapLookup(cmap, code) {
    const hit = cmap.map.get(code);
    if (hit !== undefined) return hit;
    const ranges = cmap.ranges;
    for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i];
        if (code >= r.first && code <= r.last) {
            const units = r.units.slice();
            units[units.length - 1] = (units[units.length - 1] + code - r.first) & 0xffff;
            const text = String.fromCharCode.apply(null, units);
            cmap.map.set(code, text);
            return text;
        }
    }
    return undefined;
}

/**
 * Build a glyph-id -> text table from an embedded TrueType font's cmap.
 * Used as a last resort for CID fonts that ship without a ToUnicode map.
 */
function trueTypeGlyphMap(data) {
    const map = new Map();
    if (data.length < 12) return map;
    const numTables = data.readUInt16BE(4);
    let cmapOffset = -1;
    for (let i = 0; i < numTables; i++) {
        const rec = 12 + i * 16;
        if (rec + 16 > data.length) return map;
        if (data.latin1Slice(rec, rec + 4) === 'cmap') cmapOffset = data.readUInt32BE(rec + 8);
    }
    if (cmapOffset < 0) return map;

    const count = data.readUInt16BE(cmapOffset + 2);
    let best = -1;
    let bestScore = -1;
    for (let i = 0; i < count; i++) {
        const rec = cmapOffset + 4 + i * 8;
        const platform = data.readUInt16BE(rec);
        const encoding = data.readUInt16BE(rec + 2);
        const offset = cmapOffset + data.readUInt32BE(rec + 4);
        const format = data.readUInt16BE(offset);
        if (format !== 4 && format !== 12) continue;
        let score = 0;
        if (platform === 3 && encoding === 10) score = 4;
        else if (platform === 0 && format === 12) score = 3;
        else if (platform === 3 && encoding === 1) score = 2;
        else if (platform === 0) score = 1;
        else continue;
        if (score > bestScore) {
            bestScore = score;
            best = offset;
        }
    }
    if (best < 0) return map;

    const add = (gid, code) => {
        if (gid !== 0 && !map.has(gid)) map.set(gid, String.fromCodePoint(code));
    };
    if (data.readUInt16BE(best) === 4) {
        const segCount = data.readUInt16BE(best + 6) >> 1;
        const ends = best + 14;
        const starts = ends + segCount * 2 + 2;
        const deltas = starts + segCount * 2;
        const offsets = deltas + segCount * 2;
        for (let s = 0; s < segCount; s++) {
            const end = data.readUInt16BE(ends + s * 2);
            const start = data.readUInt16BE(starts + s * 2);
            const delta = data.readUInt16BE(deltas + s * 2);
            const rangeOffset = data.readUInt16BE(offsets + s * 2);
            for (let code = start; code <= end && code < 0xffff; code++) {
                let gid;
                if (rangeOffset === 0) {
                    gid = (code + delta) & 0xffff;
                } else {
                    const at = offsets + s * 2 + rangeOffset + (code - start) * 2;
                    if (at + 2 > data.length) break;
                    gid = data.readUInt16BE(at);
                    if (gid !== 0) gid = (gid + delta) & 0xffff;
                }
                add(gid, code);
            }
        }
    } else {
        const groups = data.readUInt32BE(best + 12);
        for (let g = 0; g < groups; g++) {
            const rec = best + 16 + g * 12;
            if (rec + 12 > data.length) break;
            const start = data.readUInt32BE(rec);
            const end = Math.min(data.readUInt32BE(rec + 4), start + 0xffff, 0x10ffff);
            const gid = data.readUInt32BE(rec + 8);
            for (let code = start; code <= end; code++) add(gid + code - start, code);
        }
    }
    return map;
}

class Font {
    /**
     * @param {PDFDocument} doc
     * @param {Dict} dict - Font dictionary
     */
    constructor(doc, dict) {
        this.text = '';
        this.width = 0; // advance of the last decoded string, in 1/1000 text units
        this.count = 0; // glyphs in the last decoded string
        this.spaces = 0; // single-byte 0x20 codes in the last decoded string
        this.composite = false;

        const resolve = doc.resolve;
        const subtype = resolve(dict.get('Subtype'));
        const subtypeName = subtype instanceof Name ? subtype.name : '';
        const baseFont = resolve(dict.get('BaseFont'));
        const fontName = baseFont instanceof Name ? baseFont.name.replace(/^[A-Z]{6}\+/, '') : '';

        let toUnicode = null;
        const toUnicodeStream = resolve(dict.get('ToUnicode'));
        if (toUnicodeStream instanceof Stream) {
            try {
                toUnicode = parseCMap(doc.streamData(toUnicodeStream));
            } catch (err) {
                toUnicode = null;
            }
        }

        if (subtypeName === 'Type0') {
            this.initComposite(doc, dict, toUnicode);
        } else {
            this.initSimple(doc, dict, toUnicode, subtypeName, fontName);
        }
    }

    initSimple(doc, dict, toUnicode, subtypeName, fontName) {
        const resolve = doc.resolve;
        const encoding = resolve(dict.get('Encoding'));
        let table;
        let differences = null;
        if (encoding instanceof Name && ENCODINGS[encoding.name]) {
            table = ENCODINGS[encoding.name];
        } else if (encoding instanceof Dict) {
            const base = resolve(encoding.get('BaseEncoding'));
            if (base instanceof Name && ENCODINGS[base.name]) table = ENCODINGS[base.name];
            differences = resolve(encoding.get('Differences'));
        }
        const descriptor = resolve(dict.get('FontDescriptor'));
        if (!table) table = this.builtInEncoding(doc, descriptor);
        if (!table) {
            if (/^Symbol/.test(fontName)) table = SYMBOL;
            else if (subtypeName === 'TrueType') table = WIN_ANSI;
            else table = STANDARD;
        }
        table = table.slice();

        if (Array.isArray(differences)) {
            let code = 0;
            for (const item of differences) {
                const value = resolve(item);
                if (typeof value === 'number') {
                    code = value;
                } else if (value instanceof Name) {
                    if (code >= 0 && code < 256) table[code] = glyphToUnicode(value.name);
                    code++;
                }
            }
        }
        if (toUnicode) {
            for (let code = 0; code < 256; code++) {
                const text = cmapLookup(toUnicode, code);
                if (text !== undefined) table[code] = text;
            }
        }
        this.table = table;

        // widths
        const missing = descriptor instanceof Dict ? resolve(descriptor.get('MissingWidth')) : undefined;
        const widthArray = resolve(dict.get('Widths'));
        const widths = new Float64Array(256);
        if (Array.isArray(widthArray)) {
            let scale = 1;
            if (subtypeName === 'Type3') {
                const matrix = resolve(dict.get('FontMatrix'));
                if (Array.isArray(matrix) && typeof matrix[0] === 'number') scale = Math.abs(matrix[0]) * 1000;
            }
            widths.fill(typeof missing === 'number' ? missing * scale : 0);
            const first = resolve(dict.get('FirstChar')) | 0;
            for (let i = 0; i < widthArray.length && first + i < 256; i++) {
                const w = resolve(widthArray[i]);
                if (typeof w === 'number' && first + i >= 0) widths[first + i] = w * scale;
            }
        } else {
            // a standard font used without embedded metrics: size each code by the
            // character it stands for
            const metrics = standardMetrics(fontName);
            for (let code = 0; code < 256; code++) {
                let width = metrics.byCode ? metrics.byCode[code] : metrics.byChar.get(table[code]);
                if (!width && table[code]) width = metrics.byChar.get(table[code].normalize('NFD')[0]);
                widths[code] = width || metrics.fallback;
            }
        }
        this.widths = widths;
    }

    /**
     * Read the encoding stored inside an embedded Type 1 font program
     * ("dup 59 /comma put"). Fonts with no /Encoding entry rely on it.
     */
    builtInEncoding(doc, descriptor) {
        try {
            const fontFile = descriptor instanceof Dict ? doc.resolve(descriptor.get('FontFile')) : null;
            if (!(fontFile instanceof Stream)) return null;
            const data = doc.streamData(fontFile);
            let clearLength = doc.resolve(fontFile.dict.get('Length1'));
            if (typeof clearLength !== 'number' || clearLength <= 0) clearLength = data.length;
            const program = data.latin1Slice(0, Math.min(clearLength, data.length, 65536));
            if (/\/Encoding\s+StandardEncoding\s+def/.test(program)) return null;
            const table = new Array(256).fill('');
            const entry = /dup\s+(\d+)\s*\/([^\s/]+)\s+put/g;
            let found = 0;
            let m;
            while ((m = entry.exec(program))) {
                const code = +m[1];
                if (code < 256) {
                    table[code] = glyphToUnicode(m[2]);
                    found++;
                }
            }
            return found ? table : null;
        } catch (err) {
            return null;
        }
    }

    initComposite(doc, dict, toUnicode) {
        const resolve = doc.resolve;
        this.composite = true;
        this.toUnicode = toUnicode;
        this.direct = false; // codes are already UTF-16
        this.glyphMap = null;
        this.codeBytes = 2;
        this.codeSpaces = null;

        const encoding = resolve(dict.get('Encoding'));
        const encodingName = encoding instanceof Name ? encoding.name : '';
        let spaces = null;
        if (encoding instanceof Stream) {
            try {
                spaces = parseCMap(doc.streamData(encoding)).spaces;
            } catch (err) {
                spaces = null;
            }
        } else if (/^Uni.*-(UCS2|UTF16)-/.test(encodingName)) {
            this.direct = true;
        } else if (!/^Identity-/.test(encodingName) && toUnicode) {
            spaces = toUnicode.spaces;
        }
        if (spaces && spaces.length) {
            const n = spaces[0].n;
            if (spaces.every(space => space.n === n)) {
                this.codeBytes = Math.max(1, Math.min(4, n));
            } else {
                this.codeBytes = 0;
                this.codeSpaces = spaces;
            }
        }

        // widths
        this.cidWidths = new Map();
        this.defaultWidth = 1000;
        const descendants = resolve(dict.get('DescendantFonts'));
        const cidFont = Array.isArray(descendants) ? resolve(descendants[0]) : null;
        if (cidFont instanceof Dict) {
            const dw = resolve(cidFont.get('DW'));
            if (typeof dw === 'number') this.defaultWidth = dw;
            const w = resolve(cidFont.get('W'));
            if (Array.isArray(w)) {
                for (let i = 0; i < w.length; ) {
                    const first = resolve(w[i++]);
                    const next = resolve(w[i++]);
                    if (Array.isArray(next)) {
                        for (let k = 0; k < next.length; k++) {
                            const value = resolve(next[k]);
                            if (typeof value === 'number') this.cidWidths.set(first + k, value);
                        }
                    } else if (typeof next === 'number') {
                        const value = resolve(w[i++]);
                        if (typeof value === 'number' && next - first < 0x10000) {
                            for (let cid = first; cid <= next; cid++) this.cidWidths.set(cid, value);
                        }
                    } else {
                        break;
                    }
                }
            }

            if (!toUnicode && !this.direct) this.loadGlyphMap(doc, cidFont);
        }
    }

    loadGlyphMap(doc, cidFont) {
        const resolve = doc.resolve;
        try {
            const descriptor = resolve(cidFont.get('FontDescriptor'));
            const fontFile = descriptor instanceof Dict ? resolve(descriptor.get('FontFile2')) : null;
            if (!(fontFile instanceof Stream)) return;
            const byGlyph = trueTypeGlyphMap(doc.streamData(fontFile));
            if (!byGlyph.size) return;
            const cidToGid = resolve(cidFont.get('CIDToGIDMap'));
            if (cidToGid instanceof Stream) {
                const data = doc.streamData(cidToGid);
                const byCid = new Map();
                for (let cid = 0; cid * 2 + 1 < data.length; cid++) {
                    const text = byGlyph.get((data[cid * 2] << 8) | data[cid * 2 + 1]);
                    if (text !== undefined) byCid.set(cid, text);
                }
                this.glyphMap = byCid;
            } else {
                this.glyphMap = byGlyph;
            }
        } catch (err) {
            this.glyphMap = null;
        }
    }

    codeText(code) {
        if (this.toUnicode) {
            const text = cmapLookup(this.toUnicode, code);
            if (text !== undefined) return text;
        }
        if (this.direct) return String.fromCharCode(code);
        if (this.glyphMap) return this.glyphMap.get(code) || '';
        return '';
    }

    /**
     * Decode a shown string. Results are left in this.text / width / count / spaces.
     * @param {Buffer} bytes
     */
    decode(bytes) {
        const length = bytes.length;
        let text = '';
        let width = 0;
        let spaces = 0;

        if (!this.composite) {
            const table = this.table;
            const widths = this.widths;
            for (let i = 0; i < length; i++) {
                const code = bytes[i];
                const ch = table[code];
                // a glyph with no text of its own still takes up room: inside a
                // string, one wide enough to be a word gap is read as a space
                if (ch === '' && widths[code] >= GAP_GLYPH && text !== '' && text.charCodeAt(text.length - 1) !== 0x20) {
                    text += ' ';
                } else {
                    text += ch;
                }
                width += widths[code];
                if (code === 0x20) spaces++;
            }
            this.text = text;
            this.width = width;
            this.count = length;
            this.spaces = spaces;
            return;
        }

        const cidWidths = this.cidWidths;
        const defaultWidth = this.defaultWidth;
        let count = 0;
        let i = 0;
        while (i < length) {
            let code = 0;
            let n = this.codeBytes;
            if (n === 0) {
                // mixed-length codes: take the shortest prefix that falls in a code space
                const codeSpaces = this.codeSpaces;
                let matched = 0;
                for (let len = 1; len <= 4 && i + len <= length && !matched; len++) {
                    code = code * 256 + bytes[i + len - 1];
                    for (let s = 0; s < codeSpaces.length; s++) {
                        const space = codeSpaces[s];
                        if (space.n === len && code >= space.lo && code <= space.hi) {
                            matched = len;
                            break;
                        }
                    }
                }
                if (!matched) {
                    matched = 1;
                    code = bytes[i];
                }
                n = matched;
            } else if (n === 2) {
                code = i + 1 < length ? (bytes[i] << 8) | bytes[i + 1] : bytes[i];
            } else {
                for (let k = 0; k < n && i + k < length; k++) code = code * 256 + bytes[i + k];
            }
            i += n;
            count++;
            if (n === 1 && code === 0x20) spaces++;
            let w = cidWidths.get(code);
            if (w === undefined) w = defaultWidth;
            width += w;
            const ch = this.codeText(code);
            if (ch === '' && w >= GAP_GLYPH && text !== '' && text.charCodeAt(text.length - 1) !== 0x20) {
                text += ' ';
            } else {
                text += ch;
            }
        }
        this.text = text;
        this.width = width;
        this.count = count;
        this.spaces = spaces;
    }
}

// Stand-in used when a font resource is missing or unreadable.
const FALLBACK_FONT = Object.create(Font.prototype);
FALLBACK_FONT.composite = false;
FALLBACK_FONT.table = WIN_ANSI;
FALLBACK_FONT.widths = new Float64Array(256).fill(500);

/**
 * Load (and cache) the font behind a resource entry.
 */
function loadFont(doc, ref) {
    const key = ref && typeof ref.num === 'number' ? ref.num : ref;
    let font = doc.fontCache.get(key);
    if (font) return font;
    try {
        const dict = doc.resolve(ref);
        font = dict instanceof Dict ? new Font(doc, dict) : FALLBACK_FONT;
    } catch (err) {
        font = FALLBACK_FONT;
    }
    doc.fontCache.set(key, font);
    return font;
}

module.exports = { Font, loadFont, parseCMap, FALLBACK_FONT };
