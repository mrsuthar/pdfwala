'use strict';

const { Name, PDFString, Ref, Dict, Stream } = require('./parser');

const INHERITABLE = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];

/**
 * Write a number the way PDF requires: plain decimal, never an exponent.
 */
function formatNumber(value) {
    if (!Number.isFinite(value)) return '0';
    const size = Math.abs(value);
    // JavaScript switches to exponent notation at 1e21
    // (written as a real: readers reject integers this large)
    if (size >= 1e21) return BigInt(Math.trunc(value)).toString() + '.0';
    if (Number.isInteger(value)) return String(value);
    // fifteen significant digits: all a double holds reliably
    const decimals = Math.max(0, Math.min(20, 14 - Math.floor(Math.log10(size))));
    const text = value.toFixed(decimals).replace(/0+$/, '').replace(/\.$/, '');
    return text === '-0' || text === '' ? '0' : text;
}

function formatName(name) {
    let out = '/';
    for (let i = 0; i < name.length; i++) {
        const c = name.charCodeAt(i) & 0xff;
        if (c < 0x21 || c > 0x7e || '#()<>[]{}/%'.indexOf(name[i]) >= 0) {
            out += '#' + (c < 16 ? '0' : '') + c.toString(16);
        } else {
            out += name[i];
        }
    }
    return out;
}

/**
 * Build a new PDF holding the given pages of a document.
 *
 * Pages are copied together with everything they reference. Stream data is
 * carried over byte for byte (still compressed), so nothing is re-encoded.
 *
 * @param {PDFDocument} doc - Source document
 * @param {number[]} pageIndexes - Zero-based page indexes, in output order
 * @returns {Buffer} The new PDF file
 */
function buildPdf(doc, pageIndexes) {
    const pages = doc.getPages();
    const chunks = [];
    const offsets = [0]; // offsets[n] = byte offset of object n
    let position = 0;

    const emit = chunk => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'latin1') : chunk;
        chunks.push(buf);
        position += buf.length;
    };

    // Object numbers: 1 = catalog, 2 = page tree root, then one per output page.
    let nextNum = 3;
    const pageNums = pageIndexes.map(() => nextNum++);
    const refMap = new Map(); // source object number -> output object number (or 0 for "drop")
    const queue = [];
    // Objects first reached by going *up* a hierarchy (a form field from one of
    // its widgets). They are written last and without the children that were not
    // copied, so that one page does not pull in every sibling in the document.
    const upward = [];
    const upwardNums = new Set();
    let pruneDropped = false;

    // References into the source page tree must not drag the other pages along.
    for (const num of doc.pageTreeNums) refMap.set(num, 0);
    pageIndexes.forEach((pageIndex, i) => {
        const ref = pages[pageIndex].ref;
        if (ref && !refMap.get(ref.num)) refMap.set(ref.num, pageNums[i]);
    });

    const mapRef = (ref, goingUp) => {
        let num = refMap.get(ref.num);
        if (num === undefined) {
            num = nextNum++;
            refMap.set(ref.num, num);
            if (goingUp) {
                upward.push(ref.num);
                upwardNums.add(ref.num);
            } else {
                queue.push(ref.num);
            }
        }
        return num;
    };

    const isDropped = value => value instanceof Ref && refMap.get(value.num) === 0;
    // a destination array starts with the page it points at
    const pointsNowhere = value => Array.isArray(value) && isDropped(value[0]);

    const serialize = (value, depth) => {
        if (depth > 1000) return 'null';
        if (value === null || value === undefined) return 'null';
        if (typeof value === 'number') return formatNumber(value);
        if (typeof value === 'boolean') return value ? 'true' : 'false';
        if (value instanceof Name) return formatName(value.name);
        if (value instanceof PDFString) return '<' + value.bytes.toString('hex') + '>';
        if (value instanceof Ref) {
            const num = mapRef(value, false);
            return num ? `${num} 0 R` : 'null';
        }
        if (Array.isArray(value)) {
            const items = pruneDropped ? value.filter(item => !isDropped(item)) : value;
            return '[' + items.map(item => serialize(item, depth + 1)).join(' ') + ']';
        }
        if (value instanceof Dict) {
            let out = '<<';
            for (const key in value.map) {
                const item = value.map[key];
                // A link to a page that was not copied would otherwise turn into a
                // link to the first page: leave its target out instead.
                if ((key === 'Dest' || key === 'D') && pointsNowhere(item)) continue;
                if (key === 'A' && item instanceof Dict && pointsNowhere(item.map.D)) continue;
                if (key === 'Parent' && item instanceof Ref) {
                    const num = mapRef(item, true);
                    out += '/Parent ' + (num ? `${num} 0 R` : 'null');
                    continue;
                }
                out += formatName(key) + ' ' + serialize(item, depth + 1);
            }
            return out + '>>';
        }
        return 'null';
    };

    const writeObject = (num, value) => {
        offsets[num] = position;
        emit(`${num} 0 obj\n`);
        if (value instanceof Stream) {
            const data = doc.rawStreamData(value);
            const dict = new Dict();
            for (const key in value.dict.map) dict.map[key] = value.dict.map[key];
            dict.map.Length = data.length;
            if (doc.crypt) stripCryptFilter(doc, dict);
            emit(serialize(dict, 0) + '\nstream\n');
            emit(data);
            emit('\nendstream');
        } else {
            emit(serialize(value, 0));
        }
        emit('\nendobj\n');
    };

    const drain = () => {
        for (;;) {
            if (queue.length) {
                const sourceNum = queue.pop();
                writeObject(refMap.get(sourceNum), doc.getObject(sourceNum));
            } else if (upward.length) {
                const sourceNum = upward.pop();
                let value = doc.getObject(sourceNum);
                const kids = value instanceof Dict ? doc.resolve(value.get('Kids')) : null;
                if (Array.isArray(kids)) {
                    const kept = new Dict();
                    for (const key in value.map) kept.map[key] = value.map[key];
                    kept.map.Kids = kids.filter(kid => !(kid instanceof Ref) || refMap.get(kid.num) > 0);
                    value = kept;
                }
                writeObject(refMap.get(sourceNum), value);
            } else {
                return;
            }
        }
    };

    emit(`%PDF-${doc.version}\n%\xe2\xe3\xcf\xd3\n`);

    offsets[2] = position;
    emit(`2 0 obj\n<</Type/Pages/Count ${pageNums.length}/Kids[${pageNums.map(n => `${n} 0 R`).join(' ')}]>>\nendobj\n`);

    // An inherited value that is not already a separate object is written once
    // and shared, instead of being repeated on every page.
    const shared = new Map();
    const share = value => {
        if (value instanceof Ref || !(value instanceof Dict || Array.isArray(value))) return value;
        let num = shared.get(value);
        if (num === undefined) {
            num = nextNum++;
            shared.set(value, num);
            writeObject(num, value);
        }
        // a stand-in reference that maps straight to the shared object
        const ref = new Ref(-num, 0);
        refMap.set(-num, num);
        return ref;
    };

    pageIndexes.forEach((pageIndex, i) => {
        const page = pages[pageIndex];
        const dict = new Dict();
        // inherited attributes have to be written onto the page itself
        for (const key of INHERITABLE) {
            if (page.inherited[key] !== undefined) dict.map[key] = share(page.inherited[key]);
        }
        for (const key in page.dict.map) {
            // /B (article beads) links every page of an article thread together
            if (key !== 'Type' && key !== 'Parent' && key !== 'B') dict.map[key] = page.dict.map[key];
        }
        offsets[pageNums[i]] = position;
        emit(`${pageNums[i]} 0 obj\n<</Type/Page/Parent 2 0 R${serialize(dict, 0).slice(2)}\nendobj\n`);
    });

    // Copy everything the pages reach.
    drain();

    // Layers (optional content): their on/off state lives in the catalog. Without
    // it every layer shows, including ones the source hides by default.
    let catalogExtra = '';
    const layers = doc.resolve(doc.catalog.get('OCProperties'));
    const groups = layers instanceof Dict ? doc.resolve(layers.get('OCGs')) : null;
    if (Array.isArray(groups) && groups.some(group => group instanceof Ref && refMap.get(group.num) > 0)) {
        for (const group of groups) {
            if (group instanceof Ref && refMap.get(group.num) === undefined) refMap.set(group.num, 0);
        }
        pruneDropped = true; // lists of layers lose the ones that were not copied
        catalogExtra = '/OCProperties ' + serialize(layers, 0);
        drain();
    }

    offsets[1] = position;
    emit(`1 0 obj\n<</Type/Catalog/Pages 2 0 R${catalogExtra}>>\nendobj\n`);

    const xrefOffset = position;
    let xref = `xref\n0 ${nextNum}\n0000000000 65535 f \n`;
    for (let num = 1; num < nextNum; num++) {
        xref += String(offsets[num]).padStart(10, '0') + ' 00000 n \n';
    }
    emit(xref);
    emit(`trailer\n<</Size ${nextNum}/Root 1 0 R>>\nstartxref\n${xrefOffset}\n%%EOF\n`);

    return Buffer.concat(chunks);
}

/**
 * The output is not encrypted, so a leading /Crypt filter (and its parameter
 * slot) has to go from a copied stream's dictionary.
 */
function stripCryptFilter(doc, dict) {
    const isCrypt = value => value instanceof Name && value.name === 'Crypt';
    const filter = doc.resolve(dict.map.Filter);
    const parms = doc.resolve(dict.map.DecodeParms);
    if (isCrypt(filter)) {
        delete dict.map.Filter;
        delete dict.map.DecodeParms;
    } else if (Array.isArray(filter) && isCrypt(doc.resolve(filter[0]))) {
        dict.map.Filter = filter.slice(1);
        if (Array.isArray(parms)) dict.map.DecodeParms = parms.slice(1);
        if (filter.length === 1) {
            delete dict.map.Filter;
            delete dict.map.DecodeParms;
        }
    }
}

module.exports = { buildPdf };
