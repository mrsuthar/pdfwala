'use strict';

const { Name, PDFString, Dict, Stream, Parser, EOF, CHAR_CLASS } = require('./parser');
const { loadFont, FALLBACK_FONT } = require('./font');

const MAX_FORM_DEPTH = 12;
// Gap (as a fraction of the font size) that is read as a word space.
const SPACE_GAP = 0.145;
// Two runs are on the same line when their vertical extents overlap by at least
// this fraction of the smaller one. A run is taken to reach from DESCENT below
// its baseline to ASCENT above it (fractions of the font size).
const LINE_OVERLAP = 0.5;
const ASCENT = 0.8;
const DESCENT = 0.2;
// A run repeating the previous one within this distance (fraction of the font
// size) is an overprint, as used for fake bold, and is not emitted again.
const OVERPRINT = 0.15;

// CJK ideographs, kana and their punctuation (including full-width forms)
const isCjk = code =>
    (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xffef);

/**
 * Walks page content streams and collects the text they show, in drawing order.
 * Line breaks and word spaces are inferred from where each run of text lands.
 */
class TextExtractor {
    constructor(doc) {
        this.doc = doc;
        this.text = '';
        this.tail = 0;
        this.hasLast = false;
        this.lastX = 0;
        this.lastY = 0;
        this.lastSize = 0;
        this.lastStr = '';
        this.lastStartX = 0;
        this.lastStartY = 0;
        this.activeForms = new Set();

        // graphics state
        this.ca = 1;
        this.cb = 0;
        this.cc = 0;
        this.cd = 1;
        this.ce = 0;
        this.cf = 0;
        this.font = FALLBACK_FONT;
        this.fontSize = 0;
        this.charSpace = 0;
        this.wordSpace = 0;
        this.scale = 1;
        this.leading = 0;
        this.stack = [];

        // text matrix and line matrix
        this.ta = 1;
        this.tb = 0;
        this.tc = 0;
        this.td = 1;
        this.te = 0;
        this.tf = 0;
        this.la = 1;
        this.lb = 0;
        this.lc = 0;
        this.ld = 1;
        this.le = 0;
        this.lf = 0;
    }

    save() {
        this.stack.push([
            this.ca, this.cb, this.cc, this.cd, this.ce, this.cf,
            this.font, this.fontSize, this.charSpace, this.wordSpace, this.scale, this.leading
        ]);
    }

    restore() {
        const s = this.stack.pop();
        if (!s) return;
        this.ca = s[0];
        this.cb = s[1];
        this.cc = s[2];
        this.cd = s[3];
        this.ce = s[4];
        this.cf = s[5];
        this.font = s[6];
        this.fontSize = s[7];
        this.charSpace = s[8];
        this.wordSpace = s[9];
        this.scale = s[10];
        this.leading = s[11];
    }

    concat(a, b, c, d, e, f) {
        const ca = this.ca;
        const cb = this.cb;
        const cc = this.cc;
        const cd = this.cd;
        this.ca = a * ca + b * cc;
        this.cb = a * cb + b * cd;
        this.cc = c * ca + d * cc;
        this.cd = c * cb + d * cd;
        this.ce = e * ca + f * cc + this.ce;
        this.cf = e * cb + f * cd + this.cf;
    }

    nextLine(tx, ty) {
        this.le = tx * this.la + ty * this.lc + this.le;
        this.lf = tx * this.lb + ty * this.ld + this.lf;
        this.ta = this.la;
        this.tb = this.lb;
        this.tc = this.lc;
        this.td = this.ld;
        this.te = this.le;
        this.tf = this.lf;
    }

    show(bytes) {
        const font = this.font;
        font.decode(bytes);
        if (font.count === 0) return;
        const advance =
            (font.width * 0.001 * this.fontSize + font.count * this.charSpace + font.spaces * this.wordSpace) *
            this.scale;

        // text space -> device space
        const ma = this.ta * this.ca + this.tb * this.cc;
        const mb = this.ta * this.cb + this.tb * this.cd;
        const mc = this.tc * this.ca + this.td * this.cc;
        const md = this.tc * this.cb + this.td * this.cd;
        const x = this.te * this.ca + this.tf * this.cc + this.ce;
        const y = this.te * this.cb + this.tf * this.cd + this.cf;
        const run = Math.sqrt(ma * ma + mb * mb);
        const rise = Math.sqrt(mc * mc + md * md);
        const size = Math.abs(this.fontSize) * rise;
        const str = font.text;

        this.te += advance * this.ta;
        this.tf += advance * this.tb;
        // A run that produced no text leaves the reference point where it was, so
        // the gap it occupies is still seen by whatever text comes next.
        if (str.length === 0) return;

        if (this.hasLast && run > 0 && rise > 0) {
            const dx = x - this.lastX;
            const dy = y - this.lastY;
            // offset of this run's start from the end of the previous one,
            // along the writing direction and towards the top of the glyphs
            const along = (dx * ma + dy * mb) / run;
            const up = (dx * mc + dy * md) / rise;
            const prev = this.lastSize;
            const small = size < prev ? size : prev;
            const overlap =
                Math.min(ASCENT * prev, up + ASCENT * size) - Math.max(-DESCENT * prev, up - DESCENT * size);
            // the last character is tracked separately: reading it back from the
            // growing string would force it to be flattened on every call
            const tail = this.tail;

            if (str === this.lastStr) {
                const ox = x - this.lastStartX;
                const oy = y - this.lastStartY;
                if (ox * ox + oy * oy < OVERPRINT * OVERPRINT * size * size) return;
            }
            if (overlap < LINE_OVERLAP * small || (small === 0 && up !== 0)) {
                if (tail !== 10) this.text += '\n';
            } else if ((along > SPACE_GAP * small || along < -(size > prev ? size : prev)) && tail !== 32 && tail !== 10) {
                // Chinese and Japanese are written without word spaces; a gap between
                // two such characters is only justification
                const head = str.charCodeAt(0);
                if (head !== 32 && !(isCjk(tail) && isCjk(head))) this.text += ' ';
            }
        }
        this.text += str;
        this.tail = str.charCodeAt(str.length - 1);
        this.hasLast = true;
        this.lastSize = size;
        this.lastStr = str;
        this.lastStartX = x;
        this.lastStartY = y;
        this.lastX = x + advance * ma;
        this.lastY = y + advance * mb;
    }

    setFont(name, fonts, cache) {
        let font = cache.get(name);
        if (!font) {
            const entry = fonts instanceof Dict ? fonts.get(name) : undefined;
            font = entry === undefined ? FALLBACK_FONT : loadFont(this.doc, entry);
            cache.set(name, font);
        }
        this.font = font;
    }

    skipInlineImage(parser) {
        const buf = parser.buf;
        // dictionary part: key/value pairs up to the ID keyword
        const entries = Object.create(null);
        let key = null;
        for (;;) {
            const token = parser.parseObject();
            if (token === EOF) return;
            if (token === 'ID') break;
            if (key === null) {
                key = token instanceof Name ? token.name : null;
            } else {
                entries[key] = token;
                key = null;
            }
        }
        const start = parser.pos + 1; // single whitespace byte after ID
        const endsAt = at => {
            let pos = at;
            while (pos < buf.length && CHAR_CLASS[buf[pos]] === 1) pos++;
            if (buf[pos] !== 0x45 || buf[pos + 1] !== 0x49) return -1; // "EI"
            const after = buf[pos + 2];
            return after === undefined || CHAR_CLASS[after] !== 0 ? pos + 2 : -1;
        };

        // Uncompressed image data has a known size, so it can be stepped over exactly.
        const pick = (short, long) => (entries[short] !== undefined ? entries[short] : entries[long]);
        const width = pick('W', 'Width');
        const height = pick('H', 'Height');
        if (pick('F', 'Filter') === undefined && typeof width === 'number' && typeof height === 'number') {
            const space = pick('CS', 'ColorSpace');
            const spaceName = space instanceof Name ? space.name : '';
            let components = { G: 1, DeviceGray: 1, RGB: 3, DeviceRGB: 3, CMYK: 4, DeviceCMYK: 4 }[spaceName] || 0;
            let bits = pick('BPC', 'BitsPerComponent');
            if (pick('IM', 'ImageMask') === true) {
                components = 1;
                bits = 1;
            }
            if (components && typeof bits === 'number') {
                const end = endsAt(start + height * Math.ceil((width * components * bits) / 8));
                if (end >= 0) {
                    parser.pos = end;
                    return;
                }
            }
        }

        // Otherwise look for the EI keyword, checking that what follows reads
        // like content-stream operators and not like more image data.
        let pos = start;
        for (;;) {
            pos = buf.indexOf('EI', pos, 'latin1');
            if (pos < 0) {
                parser.pos = buf.length;
                return;
            }
            const after = buf[pos + 2];
            if (after === undefined || CHAR_CLASS[after] === 1) {
                let ok = true;
                for (let i = pos + 3; i < pos + 13 && i < buf.length; i++) {
                    const c = buf[i];
                    if (c === 0x7f || (c < 0x20 && CHAR_CLASS[c] !== 1)) {
                        ok = false;
                        break;
                    }
                }
                if (ok) {
                    parser.pos = pos + 2;
                    return;
                }
            }
            pos += 2;
        }
    }

    drawForm(name, resources, depth) {
        const doc = this.doc;
        const xobjects = doc.resolve(resources.get('XObject'));
        if (!(xobjects instanceof Dict)) return;
        const form = doc.resolve(xobjects.get(name));
        if (!(form instanceof Stream) || this.activeForms.has(form) || depth >= MAX_FORM_DEPTH) return;
        const subtype = doc.resolve(form.dict.get('Subtype'));
        if (!(subtype instanceof Name) || subtype.name !== 'Form') return;

        let data;
        try {
            data = doc.streamData(form);
        } catch (err) {
            return;
        }
        let formResources = doc.resolve(form.dict.get('Resources'));
        if (!(formResources instanceof Dict)) formResources = resources;

        this.activeForms.add(form);
        this.save();
        const matrix = doc.resolve(form.dict.get('Matrix'));
        if (Array.isArray(matrix) && matrix.length >= 6) {
            const m = matrix.map(v => doc.resolve(v));
            if (m.every(v => typeof v === 'number')) this.concat(m[0], m[1], m[2], m[3], m[4], m[5]);
        }
        const stackDepth = this.stack.length;
        this.run(data, formResources, depth + 1);
        this.stack.length = Math.min(this.stack.length, stackDepth);
        this.restore();
        this.activeForms.delete(form);
    }

    /**
     * Interpret one content stream.
     */
    run(data, resources, depth) {
        const doc = this.doc;
        const parser = new Parser(data, 0, false);
        const fonts = doc.resolve(resources.get('Font'));
        const fontCache = new Map();
        const args = [];

        for (;;) {
            const token = parser.parseObject();
            if (typeof token !== 'string') {
                if (token === EOF) break;
                if (args.length < 64) args.push(token);
                continue;
            }

            switch (token) {
                case 'Tj':
                    if (args[0] instanceof PDFString) this.show(args[0].bytes);
                    break;
                case 'TJ': {
                    const items = args[0];
                    if (Array.isArray(items)) {
                        for (let i = 0; i < items.length; i++) {
                            const item = items[i];
                            if (item instanceof PDFString) {
                                this.show(item.bytes);
                            } else if (typeof item === 'number') {
                                const shift = -item * 0.001 * this.fontSize * this.scale;
                                this.te += shift * this.ta;
                                this.tf += shift * this.tb;
                            }
                        }
                    }
                    break;
                }
                case 'Td':
                    this.nextLine(+args[0] || 0, +args[1] || 0);
                    break;
                case 'TD':
                    this.leading = -(+args[1] || 0);
                    this.nextLine(+args[0] || 0, +args[1] || 0);
                    break;
                case 'Tm':
                    if (args.length >= 6) {
                        this.ta = this.la = +args[0] || 0;
                        this.tb = this.lb = +args[1] || 0;
                        this.tc = this.lc = +args[2] || 0;
                        this.td = this.ld = +args[3] || 0;
                        this.te = this.le = +args[4] || 0;
                        this.tf = this.lf = +args[5] || 0;
                    }
                    break;
                case 'T*':
                    this.nextLine(0, -this.leading);
                    break;
                case "'":
                    this.nextLine(0, -this.leading);
                    if (args[0] instanceof PDFString) this.show(args[0].bytes);
                    break;
                case '"':
                    this.wordSpace = +args[0] || 0;
                    this.charSpace = +args[1] || 0;
                    this.nextLine(0, -this.leading);
                    if (args[2] instanceof PDFString) this.show(args[2].bytes);
                    break;
                case 'Tf':
                    if (args[0] instanceof Name) this.setFont(args[0].name, fonts, fontCache);
                    this.fontSize = +args[1] || 0;
                    break;
                case 'BT':
                    this.ta = this.la = 1;
                    this.tb = this.lb = 0;
                    this.tc = this.lc = 0;
                    this.td = this.ld = 1;
                    this.te = this.le = 0;
                    this.tf = this.lf = 0;
                    break;
                case 'Tc':
                    this.charSpace = +args[0] || 0;
                    break;
                case 'Tw':
                    this.wordSpace = +args[0] || 0;
                    break;
                case 'Tz':
                    this.scale = (+args[0] || 0) / 100;
                    break;
                case 'TL':
                    this.leading = +args[0] || 0;
                    break;
                case 'q':
                    this.save();
                    break;
                case 'Q':
                    this.restore();
                    break;
                case 'cm':
                    if (args.length >= 6) {
                        this.concat(+args[0] || 0, +args[1] || 0, +args[2] || 0, +args[3] || 0, +args[4] || 0, +args[5] || 0);
                    }
                    break;
                case 'Do':
                    if (args[0] instanceof Name) this.drawForm(args[0].name, resources, depth);
                    break;
                case 'BI':
                    this.skipInlineImage(parser);
                    break;
                default:
                    break;
            }
            args.length = 0;
        }
    }
}

/**
 * Extract the text of a single page.
 * @param {PDFDocument} doc
 * @param {Object} page - Entry from doc.getPages()
 * @returns {string}
 */
function extractPageText(doc, page) {
    let contents = doc.resolve(page.dict.get('Contents'));
    if (contents instanceof Stream) contents = [contents];
    if (!Array.isArray(contents)) return '';

    const parts = [];
    for (const item of contents) {
        const stream = doc.resolve(item);
        if (!(stream instanceof Stream)) continue;
        try {
            parts.push(doc.streamData(stream), Buffer.from('\n'));
        } catch (err) {
            // an unreadable content stream only loses its own text
        }
    }
    if (!parts.length) return '';

    let resources = doc.pageAttr(page, 'Resources');
    if (!(resources instanceof Dict)) resources = new Dict();
    const extractor = new TextExtractor(doc);
    extractor.run(parts.length === 2 ? parts[0] : Buffer.concat(parts), resources, 0);

    // Spell out typographic ligatures and turn no-break spaces into plain ones,
    // so the text reads and searches normally.
    let text = extractor.text;
    if (LIGATURE.test(text)) text = text.replace(LIGATURES, tidy);
    return text;
}

// Characters tidied up after extraction: ligatures, no-break spaces and NULs.
const LIGATURE = /[\ufb00-\ufb04\u00a0\0]/;
const LIGATURES = /[\ufb00-\ufb04\u00a0\0]/g;
const LIGATURE_TEXT = ['ff', 'fi', 'fl', 'ffi', 'ffl'];
const tidy = ch => {
    if (ch === '\u00a0') return ' ';
    if (ch === '\0') return '';
    return LIGATURE_TEXT[ch.charCodeAt(0) - 0xfb00];
};

module.exports = { extractPageText };
