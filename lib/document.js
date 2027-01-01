'use strict';

const { Name, PDFString, Ref, Dict, Stream, Parser, EOF, CHAR_CLASS } = require('./parser');
const { decodeStream } = require('./filters');
const { Decryptor } = require('./crypt');

const INHERITABLE = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];
// Object numbers are limited to 10 digits by the cross-reference table format.
const MAX_OBJECT_NUMBER = 9999999999;
// Stops a page tree that lists the same subtree over and over from growing without bound.
const MAX_PAGES = 1000000;

// PDFDocEncoding differs from Latin-1 only in these ranges.
const PDF_DOC_LOW = '\u02d8\u02c7\u02c6\u02d9\u02dd\u02db\u02da\u02dc'; // 0x18-0x1f
const PDF_DOC_HIGH =
    '\u2022\u2020\u2021\u2026\u2014\u2013\u0192\u2044\u2039\u203a\u2212\u2030\u201e\u201c\u201d\u2018' +
    '\u2019\u201a\u2122\ufb01\ufb02\u0141\u0152\u0160\u0178\u017d\u0131\u0142\u0153\u0161\u017e\ufffd\u20ac'; // 0x80-0xa0

/**
 * Decode a PDF "text string" (document info values and the like).
 */
function decodeTextString(bytes) {
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        const body = Buffer.from(bytes.subarray(2, 2 + ((bytes.length - 2) & ~1)));
        return body.swap16().toString('utf16le');
    }
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        return bytes.subarray(2).toString('utf16le');
    }
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        return bytes.subarray(3).toString('utf8');
    }
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
        const c = bytes[i];
        if (c >= 0x18 && c <= 0x1f) out += PDF_DOC_LOW[c - 0x18];
        else if (c >= 0x80 && c <= 0xa0) out += PDF_DOC_HIGH[c - 0x80];
        else out += String.fromCharCode(c);
    }
    return out;
}

function startsWith(buf, pos, word) {
    if (pos + word.length > buf.length) return false;
    for (let i = 0; i < word.length; i++) {
        if (buf[pos + i] !== word.charCodeAt(i)) return false;
    }
    return true;
}

/**
 * Whether stream bytes are plain rather than encrypted: a zlib header when the
 * stream is compressed, the start of an XML packet otherwise.
 */
function looksUnencrypted(raw, filtered) {
    if (raw.length < 2) return true;
    if (filtered) return (raw[0] & 0x0f) === 8 && ((raw[0] << 8) | raw[1]) % 31 === 0;
    let i = 0;
    if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) i = 3;
    while (i < raw.length && (raw[i] === 0x20 || raw[i] === 0x0a || raw[i] === 0x0d || raw[i] === 0x09)) i++;
    return raw[i] === 0x3c;
}

class PDFDocument {
    /**
     * @param {Buffer} buf - Complete PDF file contents
     * @param {Object} [options]
     * @param {string} [options.password] - Password for encrypted documents
     */
    constructor(buf, options = {}) {
        this.buf = buf;
        this.xref = new Map();
        this.cache = new Map();
        this.objStms = new Map();
        this.loading = new Set();
        this.trailer = new Dict();
        this.crypt = null;
        this.rebuilt = false;
        this.pendingObjStms = null;
        this.pages = null;
        this.fontCache = new Map();
        this.resolve = this.resolve.bind(this);
        this.open(options.password || '');
    }

    open(password) {
        const buf = this.buf;
        const header = buf.indexOf('%PDF-', 0, 'latin1');
        if (header < 0 || header > 1024) {
            throw new Error('Not a PDF file (missing %PDF header)');
        }
        const versionMatch = /^(\d\.\d)/.exec(buf.latin1Slice(header + 5, header + 8));
        this.version = versionMatch ? versionMatch[1] : '1.4';

        try {
            const tail = buf.lastIndexOf('startxref', buf.length, 'latin1');
            if (tail < 0) throw new Error('startxref not found');
            const offset = new Parser(buf, tail + 9, false).parseObject();
            if (typeof offset !== 'number') throw new Error('bad startxref');
            this.readXrefChain(offset);
            // The catalog itself may sit in an encrypted object stream, so it
            // cannot be read yet: only check that the trailer points at one.
            const root = this.trailer.get('Root');
            if (!(root instanceof Dict) && !(root instanceof Ref && this.xref.get(root.num))) {
                throw new Error('missing document catalog');
            }
        } catch (err) {
            this.rebuild();
        }

        this.setupEncryption(password);
        if (this.pendingObjStms) this.indexObjStms();

        this.catalog = this.resolveRoot();
        if (!(this.catalog instanceof Dict) && !this.rebuilt) {
            // the cross-reference data looked fine but led nowhere
            this.rebuild();
            this.setupEncryption(password);
            this.indexObjStms();
            this.catalog = this.resolveRoot();
        }
        if (!(this.catalog instanceof Dict)) {
            throw new Error('Document catalog not found; the file is too damaged to read');
        }
        const catalogVersion = this.resolve(this.catalog.get('Version'));
        if (catalogVersion instanceof Name && /^\d\.\d$/.test(catalogVersion.name) && catalogVersion.name > this.version) {
            this.version = catalogVersion.name;
        }
    }

    setupEncryption(password) {
        this.crypt = null;
        this.encryptNum = -1;
        this.encryptMetadata = true;
        const encrypt = this.trailer.get('Encrypt');
        if (encrypt === undefined || encrypt === null) return;
        const encryptDict = this.resolve(encrypt);
        if (!(encryptDict instanceof Dict)) throw new Error('Encryption dictionary is missing');
        const ids = this.resolve(this.trailer.get('ID'));
        const fileId = Array.isArray(ids) && ids[0] instanceof PDFString ? ids[0].bytes : Buffer.alloc(0);
        this.encryptMetadata = this.resolve(encryptDict.get('EncryptMetadata')) !== false;
        this.cryptFilters = this.resolve(encryptDict.get('CF'));
        const crypt = new Decryptor(encryptDict, fileId, password, this.resolve);
        // anything parsed so far was read without decryption
        this.cache.clear();
        this.objStms.clear();
        if (encrypt instanceof Ref) {
            this.encryptNum = encrypt.num;
            this.cache.set(encrypt.num, encryptDict);
        }
        this.crypt = crypt;
    }

    resolveRoot() {
        return this.resolve(this.trailer.get('Root'));
    }

    // ---- cross-reference data -------------------------------------------------

    readXrefChain(offset) {
        const seen = new Set();
        const queue = [offset];
        while (queue.length) {
            const at = queue.shift();
            if (typeof at !== 'number' || seen.has(at) || at < 0 || at >= this.buf.length) continue;
            seen.add(at);
            const dict = this.readXrefSection(at);
            for (const key of dict.keys()) {
                if (!this.trailer.has(key)) this.trailer.set(key, dict.get(key));
            }
            const hybrid = dict.get('XRefStm');
            if (typeof hybrid === 'number') queue.push(hybrid);
            const prev = dict.get('Prev');
            if (typeof prev === 'number') queue.push(prev);
        }
    }

    readXrefSection(offset) {
        const buf = this.buf;
        const p = new Parser(buf, offset, false);
        p.skipWs();
        const xref = this.xref;

        if (startsWith(buf, p.pos, 'xref')) {
            p.pos += 4;
            for (;;) {
                const first = p.parseObject();
                if (first === 'trailer') break;
                const count = p.parseObject();
                if (typeof first !== 'number' || typeof count !== 'number') {
                    throw new Error('Malformed cross-reference table');
                }
                for (let i = 0; i < count; i++) {
                    const entryOffset = p.parseObject();
                    const gen = p.parseObject();
                    const kind = p.parseObject();
                    if (typeof entryOffset !== 'number' || (kind !== 'n' && kind !== 'f')) {
                        throw new Error('Malformed cross-reference entry');
                    }
                    const num = first + i;
                    if (xref.has(num)) continue;
                    xref.set(num, kind === 'n' ? { type: 1, offset: entryOffset, gen } : null);
                }
            }
            const dict = new Parser(buf, p.pos).parseObject();
            if (!(dict instanceof Dict)) throw new Error('Malformed trailer');
            return dict;
        }

        const stream = this.parseIndirectAt(offset).value;
        if (!(stream instanceof Stream)) throw new Error('Cross-reference stream expected');
        const dict = stream.dict;
        const data = this.streamData(stream);
        const widths = this.resolve(dict.get('W'));
        if (!Array.isArray(widths) || widths.length < 3) throw new Error('Malformed cross-reference stream');
        const w0 = widths[0];
        const w1 = widths[1];
        const w2 = widths[2];
        const fieldOk = w => Number.isInteger(w) && w >= 0 && w <= 8;
        const entryBytes = w0 + w1 + w2;
        if (!fieldOk(w0) || !fieldOk(w1) || !fieldOk(w2) || entryBytes === 0) {
            throw new Error('Malformed cross-reference stream');
        }
        const size = this.resolve(dict.get('Size'));
        let index = this.resolve(dict.get('Index'));
        if (!Array.isArray(index)) index = [0, size];
        let pos = 0;
        for (let s = 0; s + 1 < index.length; s += 2) {
            const first = index[s];
            // the data itself bounds how many entries there can be
            const count = Math.min(index[s + 1], Math.floor((data.length - pos) / entryBytes));
            if (!Number.isInteger(first) || first < 0 || first > MAX_OBJECT_NUMBER || !(count >= 0)) {
                throw new Error('Malformed cross-reference stream');
            }
            for (let i = 0; i < count; i++) {
                if (pos + entryBytes > data.length) break;
                let type = 1;
                if (w0 > 0) {
                    type = 0;
                    for (let k = 0; k < w0; k++) type = type * 256 + data[pos++];
                }
                let f1 = 0;
                for (let k = 0; k < w1; k++) f1 = f1 * 256 + data[pos++];
                let f2 = 0;
                for (let k = 0; k < w2; k++) f2 = f2 * 256 + data[pos++];
                const num = first + i;
                if (xref.has(num)) continue;
                if (type === 1) xref.set(num, { type: 1, offset: f1, gen: f2 });
                else if (type === 2) xref.set(num, { type: 2, stm: f1, index: f2 });
                else xref.set(num, null);
            }
        }
        return dict;
    }

    /**
     * Fallback for files whose cross-reference data is missing or wrong:
     * scan the whole file for "n g obj" markers.
     */
    rebuild() {
        this.rebuilt = true;
        this.xref = new Map();
        this.cache.clear();
        this.objStms.clear();
        const buf = this.buf;
        const text = buf.latin1Slice(0, buf.length);
        const found = [];
        // Bounded and anchored on a non-digit, so a long run of digits or blanks
        // cannot make the scan backtrack.
        const re = /(?<![0-9])(\d{1,10})[ \t\r\n\f\0]{1,32}(\d{1,5})[ \t\r\n\f\0]{1,32}obj(?![A-Za-z0-9])/g;
        let m;
        while ((m = re.exec(text))) {
            const num = +m[1];
            const entry = { type: 1, offset: m.index, gen: +m[2] };
            this.xref.set(num, entry);
            found.push({ num, offset: m.index, bodyStart: re.lastIndex });
        }

        const trailer = new Dict();
        const merge = dict => {
            for (const key of dict.keys()) trailer.set(key, dict.get(key));
        };
        const objStms = [];
        let catalogRef = null;
        for (let i = 0; i < found.length; i++) {
            const item = found[i];
            if (this.xref.get(item.num).offset !== item.offset) continue; // superseded
            const limit = i + 1 < found.length ? found[i + 1].offset : text.length;
            const head = text.slice(item.bodyStart, Math.min(limit, item.bodyStart + 4096));
            const isXref = /\/Type\s*\/XRef\b/.test(head);
            const isObjStm = /\/Type\s*\/ObjStm\b/.test(head);
            const isCatalog = /\/Type\s*\/Catalog\b/.test(head);
            if (isObjStm) objStms.push(item.num);
            if (isCatalog) catalogRef = new Ref(item.num, 0);
            if (isXref) {
                try {
                    const value = new Parser(buf, item.bodyStart).parseObject();
                    if (value instanceof Dict) merge(value);
                } catch (err) {
                    // ignore unreadable candidates
                }
            }
        }
        const trailerRe = /trailer/g;
        while ((m = trailerRe.exec(text))) {
            try {
                const value = new Parser(buf, trailerRe.lastIndex).parseObject();
                if (value instanceof Dict) merge(value);
            } catch (err) {
                // ignore unreadable candidates
            }
        }
        if (catalogRef && !(trailer.get('Root') instanceof Ref && this.xref.has(trailer.get('Root').num))) {
            trailer.set('Root', catalogRef);
        }
        this.trailer = trailer;
        this.pendingObjStms = objStms;
    }

    indexObjStms() {
        // Later in the file means newer, and newer definitions win: go through
        // the object streams from the last one back.
        const offsetOf = num => {
            const entry = this.xref.get(num);
            return entry && entry.type === 1 ? entry.offset : -1;
        };
        const list = (this.pendingObjStms || []).slice().sort((a, b) => offsetOf(b) - offsetOf(a));
        this.pendingObjStms = null;
        for (const stmNum of list) {
            let info;
            try {
                info = this.loadObjStm(stmNum);
            } catch (err) {
                continue;
            }
            if (!info) continue;
            const stmOffset = offsetOf(stmNum);
            for (let i = 0; i < info.nums.length; i++) {
                const num = info.nums[i];
                if (!Number.isInteger(num) || num < 0) continue;
                const existing = this.xref.get(num);
                // keep a newer object stream's copy, or a top-level object written after this stream
                if (existing && (existing.type === 2 || existing.offset > stmOffset)) continue;
                if (num === stmNum) continue;
                this.xref.set(num, { type: 2, stm: stmNum, index: i });
                this.cache.delete(num);
            }
        }
        if (!(this.resolveRoot() instanceof Dict)) {
            for (const [num, entry] of this.xref) {
                if (!entry || entry.type !== 2) continue;
                const value = this.getObject(num);
                const type = value instanceof Dict ? value.get('Type') : null;
                if (type instanceof Name && type.name === 'Catalog') {
                    this.trailer.set('Root', new Ref(num, 0));
                    break;
                }
            }
        }
    }

    // ---- objects ---------------------------------------------------------------

    parseIndirectAt(offset, expectNum) {
        const buf = this.buf;
        const p = new Parser(buf, offset);
        const num = p.parseObject();
        const gen = p.parseObject();
        const keyword = p.parseObject();
        if (typeof num !== 'number' || typeof gen !== 'number' || keyword !== 'obj') {
            throw new Error(`No object at offset ${offset}`);
        }
        if (expectNum !== undefined && num !== expectNum) {
            throw new Error(`Object ${expectNum} expected at offset ${offset}, found ${num}`);
        }
        let value = p.parseObject();
        if (typeof value === 'string' || value === EOF) value = null; // "endobj" straight away: empty object
        if (value instanceof Dict) {
            p.skipWs();
            if (startsWith(buf, p.pos, 'stream')) {
                let start = p.pos + 6;
                if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
                else if (buf[start] === 0x0a || buf[start] === 0x0d) start += 1;
                value = new Stream(value, start, this.findStreamEnd(value, start));
                value.num = num;
                value.gen = gen;
            }
        }
        return { num, gen, value };
    }

    findStreamEnd(dict, start) {
        const buf = this.buf;
        let length;
        try {
            length = this.resolve(dict.get('Length'));
        } catch (err) {
            length = undefined;
        }
        if (typeof length === 'number' && length >= 0 && start + length <= buf.length) {
            let pos = start + length;
            while (pos < buf.length && CHAR_CLASS[buf[pos]] === 1) pos++;
            if (startsWith(buf, pos, 'endstream')) return start + length;
        }
        // /Length is missing or wrong: look for the keyword instead, without
        // running on into the objects that follow this one.
        let limit = buf.indexOf('endobj', start, 'latin1');
        if (limit < 0) limit = buf.length;
        if (typeof length === 'number' && length >= 0 && start + length <= limit) {
            let pos = start + length;
            while (pos < limit && CHAR_CLASS[buf[pos]] === 1) pos++;
            if (pos === limit) return start + length; // correct length, "endstream" left out
        }
        // (the chance of "endobj" turning up inside the stream's own data is negligible)
        let end = buf.subarray(start, limit).indexOf('endstream', 0, 'latin1');
        if (end < 0) return limit;
        end += start;
        if (buf[end - 1] === 0x0a) end--;
        if (buf[end - 1] === 0x0d) end--;
        return Math.max(start, end);
    }

    getObject(num) {
        const cached = this.cache.get(num);
        if (cached !== undefined) return cached;
        const entry = this.xref.get(num);
        if (!entry || this.loading.has(num)) return null;

        this.loading.add(num);
        let value = null;
        try {
            if (entry.type === 1) {
                const parsed = this.parseIndirectAt(entry.offset, num);
                value = parsed.value;
                if (this.crypt && num !== this.encryptNum) this.decryptStrings(value, num, parsed.gen);
            } else {
                value = this.getFromObjStm(entry.stm, entry.index, num);
            }
        } catch (err) {
            if (!this.rebuilt) {
                this.loading.delete(num);
                this.rebuild();
                this.indexObjStms();
                return this.getObject(num);
            }
            value = null;
        } finally {
            this.loading.delete(num);
        }
        if (value === undefined) value = null;
        this.cache.set(num, value);
        return value;
    }

    decryptStrings(value, num, gen) {
        if (value instanceof PDFString) {
            value.bytes = this.crypt.decryptString(value.bytes, num, gen);
        } else if (Array.isArray(value)) {
            for (const item of value) this.decryptStrings(item, num, gen);
        } else if (value instanceof Dict) {
            for (const key in value.map) this.decryptStrings(value.map[key], num, gen);
        } else if (value instanceof Stream) {
            this.decryptStrings(value.dict, num, gen);
        }
    }

    loadObjStm(stmNum) {
        if (this.objStms.has(stmNum)) return this.objStms.get(stmNum);
        let info = null;
        const stream = this.getObject(stmNum);
        if (stream instanceof Stream) {
            const data = this.streamData(stream);
            const count = this.resolve(stream.dict.get('N'));
            const first = this.resolve(stream.dict.get('First'));
            // every entry needs at least a few header bytes, which bounds a bogus /N
            if (typeof count === 'number' && typeof first === 'number' && count >= 0 && count <= data.length) {
                const p = new Parser(data, 0, false);
                const nums = new Array(count);
                const offsets = new Array(count);
                for (let i = 0; i < count; i++) {
                    nums[i] = p.parseObject();
                    offsets[i] = p.parseObject();
                }
                info = { data, nums, offsets, first };
            }
        }
        this.objStms.set(stmNum, info);
        return info;
    }

    getFromObjStm(stmNum, index, num) {
        const info = this.loadObjStm(stmNum);
        if (!info) return null;
        let i = index;
        if (info.nums[i] !== num) i = info.nums.indexOf(num);
        if (i < 0 || typeof info.offsets[i] !== 'number') return null;
        const value = new Parser(info.data, info.first + info.offsets[i]).parseObject();
        return typeof value === 'string' || typeof value === 'symbol' ? null : value;
    }

    /**
     * Follow indirect references until a direct object is reached.
     */
    resolve(value) {
        let hops = 0;
        while (value instanceof Ref) {
            value = this.getObject(value.num);
            if (++hops > 50) return null;
        }
        return value;
    }

    /**
     * Stream bytes exactly as stored, minus encryption.
     */
    rawStreamData(stream) {
        const raw = (stream.source || this.buf).subarray(stream.start, stream.end);
        if (!this.crypt || stream.source) return raw;
        const type = stream.dict.get('Type');
        if (type instanceof Name) {
            if (type.name === 'XRef') return raw;
            // With /EncryptMetadata false the metadata is meant to be left readable,
            // but some writers only do that for the document's own metadata and
            // encrypt the rest: go by what the bytes look like.
            if (type.name === 'Metadata' && !this.encryptMetadata && looksUnencrypted(raw, stream.dict.has('Filter'))) return raw;
        }
        // A stream can opt out of (or pick) its encryption with a leading Crypt filter.
        let filter = this.resolve(stream.dict.get('Filter'));
        if (Array.isArray(filter)) filter = this.resolve(filter[0]);
        if (filter instanceof Name && filter.name === 'Crypt') {
            let parms = this.resolve(stream.dict.get('DecodeParms'));
            if (Array.isArray(parms)) parms = this.resolve(parms[0]);
            const name = parms instanceof Dict ? this.resolve(parms.get('Name')) : null;
            const filterName = name instanceof Name ? name.name : 'Identity';
            if (filterName === 'Identity') return raw;
            const entry = this.cryptFilters instanceof Dict ? this.resolve(this.cryptFilters.get(filterName)) : null;
            const cfm = entry instanceof Dict ? this.resolve(entry.get('CFM')) : null;
            const method = cfm instanceof Name ? { V2: 'RC4', AESV2: 'AES', AESV3: 'AES' }[cfm.name] : null;
            if (!method) return raw;
            return this.crypt.decrypt(raw, stream.num, stream.gen, method);
        }
        return this.crypt.decryptStream(raw, stream.num, stream.gen);
    }

    /**
     * Fully decoded stream bytes.
     */
    streamData(stream) {
        return decodeStream(this.rawStreamData(stream), stream.dict, this.resolve);
    }

    // ---- pages -----------------------------------------------------------------

    getPages() {
        if (this.pages) return this.pages;
        const pages = [];
        const treeNums = new Set(); // every object number that is part of the page tree
        const path = new Set(); // /Pages nodes between the root and the current node
        const walk = (ref, inherited, depth) => {
            const node = this.resolve(ref);
            if (!(node instanceof Dict) || depth > 1000) return;
            const type = node.get('Type');
            const typeName = type instanceof Name ? type.name : '';
            const kids = this.resolve(node.get('Kids'));
            if (Array.isArray(kids) && typeName !== 'Page') {
                // The same page may be listed twice; a node inside itself is a cycle.
                if (ref instanceof Ref) {
                    if (path.has(ref.num)) return;
                    path.add(ref.num);
                    treeNums.add(ref.num);
                }
                let next = inherited;
                for (const key of INHERITABLE) {
                    if (node.has(key)) {
                        if (next === inherited) next = Object.assign({}, inherited);
                        next[key] = node.get(key);
                    }
                }
                for (const kid of kids) walk(kid, next, depth + 1);
                if (ref instanceof Ref) path.delete(ref.num);
            } else if (typeName === 'Page' || typeName === '') {
                // (a missing /Type is tolerated; any other type is not a page)
                if (pages.length >= MAX_PAGES) return;
                if (ref instanceof Ref) treeNums.add(ref.num);
                pages.push({ ref: ref instanceof Ref ? ref : null, dict: node, inherited });
            }
        };
        if (!(this.resolve(this.catalog.get('Pages')) instanceof Dict)) {
            throw new Error('Page tree not found; the file is damaged or truncated');
        }
        walk(this.catalog.get('Pages'), {}, 0);
        this.pages = pages;
        this.pageTreeNums = treeNums;
        return pages;
    }

    /**
     * Read a page attribute, falling back to values inherited from the page tree.
     */
    pageAttr(page, key) {
        const own = page.dict.get(key);
        return this.resolve(own !== undefined ? own : page.inherited[key]);
    }

    /**
     * Document information dictionary as plain strings.
     */
    getInfo() {
        const info = {};
        let dict;
        try {
            dict = this.resolve(this.trailer.get('Info'));
        } catch (err) {
            dict = null;
        }
        if (dict instanceof Dict) {
            for (const key of dict.keys()) {
                const value = this.resolve(dict.get(key));
                if (value instanceof PDFString) info[key] = decodeTextString(value.bytes);
                else if (value instanceof Name) info[key] = value.name;
                else if (typeof value === 'number' || typeof value === 'boolean') info[key] = value;
            }
        }
        return info;
    }
}

module.exports = { PDFDocument, decodeTextString };
