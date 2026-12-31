'use strict';

/**
 * Test suite. Plain Node, no test framework: `npm test`.
 *
 * The PDFs in test/fixtures were produced by ReportLab and PyMuPDF, so every
 * check here reads files written by software other than this library.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PDFKit = require('..');
const { PDFKitError } = PDFKit;

const fixture = name => path.join(__dirname, 'fixtures', name);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfwala-'));
const tmp = name => path.join(tmpDir, name);

const PAGE = n => [
    `Page ${n} heading`,
    'The quick brown fox jumps over the lazy dog.',
    'Accents: café naïve Zürich',
    'Words placed one by one',
    `MARKER-${n}`,
    'An efficient office workflow'
];

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

async function rejects(promise, type) {
    try {
        await promise;
    } catch (err) {
        assert.ok(err instanceof PDFKitError, `expected PDFKitError, got ${err}`);
        assert.strictEqual(err.type, type);
        return;
    }
    assert.fail(`expected a ${type} error`);
}

test('intoarray returns the text line by line', async () => {
    const lines = await new PDFKit().intoarray(fixture('basic.pdf'));
    assert.deepStrictEqual(lines, [...PAGE(1), '', ...PAGE(2), '', ...PAGE(3)]);
});

test('intopages returns one string per page', async () => {
    const pages = await new PDFKit().intopages(fixture('basic.pdf'));
    assert.deepStrictEqual(pages, [1, 2, 3].map(n => PAGE(n).join('\n')));
});

test('a Buffer can be passed instead of a path', async () => {
    const kit = new PDFKit();
    const bytes = fs.readFileSync(fixture('basic.pdf'));
    assert.strictEqual(await kit.getPageCount(bytes), 3);
    assert.strictEqual(await kit.getPageCount(new Uint8Array(bytes)), 3);
    assert.strictEqual((await kit.getMetadata(bytes)).filename, null);
    assert.ok((await kit.convertToText(bytes)).includes('MARKER-3'));

    // a view into the middle of a larger buffer, and a bare ArrayBuffer
    const padded = Buffer.concat([Buffer.alloc(100, 0x20), bytes, Buffer.alloc(50, 0x20)]);
    const view = new Uint8Array(padded.buffer, padded.byteOffset + 100, bytes.length);
    assert.strictEqual(await kit.getPageCount(view), 3);
    const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
    assert.strictEqual(await kit.getPageCount(arrayBuffer), 3);
});

test('getPageCount', async () => {
    assert.strictEqual(await new PDFKit().getPageCount(fixture('basic.pdf')), 3);
    assert.strictEqual(await new PDFKit().getPageCount(fixture('unicode.pdf')), 1);
});

test('searchText honours case sensitivity', async () => {
    const kit = new PDFKit();
    const file = fixture('basic.pdf');
    assert.deepStrictEqual(await kit.searchText(file, 'marker-2'), ['MARKER-2']);
    assert.deepStrictEqual(await kit.searchText(file, 'marker-2', { caseSensitive: true }), []);
    assert.deepStrictEqual(await kit.searchText(file, 'MARKER-2', { caseSensitive: true }), ['MARKER-2']);
    assert.strictEqual((await kit.searchText(file, 'QUICK')).length, 3);
    assert.strictEqual((await kit.searchText(file, 'efficient office')).length, 3);
});

test('findText reports page and line of each match', async () => {
    const matches = await new PDFKit().findText(fixture('basic.pdf'), 'marker');
    assert.deepStrictEqual(matches, [
        { page: 1, line: 5, text: 'MARKER-1' },
        { page: 2, line: 5, text: 'MARKER-2' },
        { page: 3, line: 5, text: 'MARKER-3' }
    ]);
    const file = fixture('basic.pdf');
    assert.deepStrictEqual(await new PDFKit().findText(file, 'marker', { caseSensitive: true }), []);
    assert.strictEqual((await new PDFKit().findText(file, 'MARKER', { caseSensitive: true })).length, 3);
});

test('getMetadata', async () => {
    const meta = await new PDFKit().getMetadata(fixture('basic.pdf'));
    assert.strictEqual(meta.totalPages, 3);
    assert.strictEqual(meta.filename, 'basic.pdf');
    assert.strictEqual(meta.textLength, meta.totalText.length);
    assert.ok(meta.totalText.includes('MARKER-3'));
    assert.strictEqual(meta.encrypted, false);
    assert.ok(/^\d\.\d$/.test(meta.version));
    assert.strictEqual(meta.info.Title, 'Fixture Tïtle');
    assert.strictEqual(meta.info.Author, 'pdfwala');
});

test('Unicode text from an embedded TrueType font', async () => {
    const lines = await new PDFKit().intoarray(fixture('unicode.pdf'));
    assert.deepStrictEqual(lines, ['Unicode: € 100 — Ελληνικά, Привет']);
});

test('object streams and cross-reference streams', async () => {
    const kit = new PDFKit();
    assert.deepStrictEqual(await kit.intoarray(fixture('objstm.pdf')), await kit.intoarray(fixture('basic.pdf')));
});

test('damaged cross-reference data is rebuilt', async () => {
    const kit = new PDFKit();
    assert.deepStrictEqual(await kit.intoarray(fixture('badxref.pdf')), await kit.intoarray(fixture('basic.pdf')));
});

test('encrypted files that need no password open directly', async () => {
    const kit = new PDFKit();
    const expected = await kit.intoarray(fixture('basic.pdf'));
    for (const name of ['rc4.pdf', 'aes128.pdf']) {
        assert.deepStrictEqual(await kit.intoarray(fixture(name)), expected, name);
        assert.strictEqual((await kit.getMetadata(fixture(name))).encrypted, true);
        assert.strictEqual((await kit.getMetadata(fixture(name))).info.Title, 'Fixture Tïtle');
        // the owner password works too, and a wrong one is no obstacle when none is needed
        assert.deepStrictEqual(await new PDFKit({ password: 'owner' }).intoarray(fixture(name)), expected, name);
    }
});

test('password protected files', async () => {
    const file = fixture('aes256.pdf');
    const expected = await new PDFKit().intoarray(fixture('basic.pdf'));
    await rejects(new PDFKit().intoarray(file), 'PasswordError');
    await rejects(new PDFKit({ password: 'wrong' }).intoarray(file), 'PasswordError');
    assert.deepStrictEqual(await new PDFKit({ password: 'secret' }).intoarray(file), expected);
    assert.deepStrictEqual(await new PDFKit({ password: 'owner' }).intoarray(file), expected);
});

test('extractPages writes the chosen pages in the chosen order', async () => {
    const kit = new PDFKit();
    const out = tmp('picked.pdf');
    await kit.extractPages(fixture('basic.pdf'), out, [3, 1]);
    assert.strictEqual(await kit.getPageCount(out), 2);
    assert.deepStrictEqual(await kit.intopages(out), [PAGE(3).join('\n'), PAGE(1).join('\n')]);
    assert.ok(fs.readFileSync(out).latin1Slice(0, 5) === '%PDF-');
});

test('extractPages skips out-of-range pages and allows repeats', async () => {
    const kit = new PDFKit();
    const out = tmp('repeat.pdf');
    const warnings = [];
    const original = console.warn;
    console.warn = message => warnings.push(message);
    try {
        await kit.extractPages(fixture('objstm.pdf'), out, [2, 2, 0, 7]);
    } finally {
        console.warn = original;
    }
    assert.strictEqual(warnings.length, 2);
    assert.deepStrictEqual(await kit.intopages(out), [PAGE(2).join('\n'), PAGE(2).join('\n')]);
});

test('extractPages decrypts, so the result needs no password', async () => {
    const out = tmp('unlocked.pdf');
    await new PDFKit({ password: 'secret' }).extractPages(fixture('aes256.pdf'), out, [2]);
    const meta = await new PDFKit().getMetadata(out);
    assert.strictEqual(meta.encrypted, false);
    assert.strictEqual(meta.totalText, PAGE(2).join('\n'));
});

test('extractPages keeps fonts for Unicode pages', async () => {
    const kit = new PDFKit();
    const out = tmp('unicode.pdf');
    await kit.extractPages(fixture('unicode.pdf'), out, [1]);
    assert.deepStrictEqual(await kit.intoarray(out), await kit.intoarray(fixture('unicode.pdf')));
});

test('convertToText returns the text or writes it to a file', async () => {
    const kit = new PDFKit();
    const text = await kit.convertToText(fixture('basic.pdf'));
    assert.ok(text.startsWith('Page 1 heading\n'));
    const out = tmp('basic.txt');
    assert.strictEqual(await kit.convertToText(fixture('basic.pdf'), out), '');
    assert.strictEqual(fs.readFileSync(out, 'utf8'), text);
});

test('argument and file errors', async () => {
    const kit = new PDFKit();
    await rejects(kit.intoarray(fixture('missing.pdf')), 'FileNotFound');
    await rejects(kit.intoarray(__filename), 'InvalidFileType');
    await rejects(kit.searchText(fixture('basic.pdf'), ''), 'InvalidSearchTerm');
    await rejects(kit.findText(fixture('basic.pdf'), ''), 'InvalidSearchTerm');
    await rejects(kit.extractPages(fixture('basic.pdf'), '', [1]), 'InvalidOutputPath');
    await rejects(kit.extractPages(fixture('basic.pdf'), tmp('x.pdf'), []), 'InvalidPageNumbers');
    await rejects(kit.extractPages(fixture('basic.pdf'), tmp('x.pdf'), 1), 'InvalidPageNumbers');
    await rejects(kit.searchText(fixture('basic.pdf'), 42), 'InvalidSearchTerm');
    await rejects(kit.intoarray(null), 'FileNotFound');
    // the file is checked before the search term, in both search methods
    await rejects(kit.searchText(fixture('missing.pdf'), ''), 'FileNotFound');
    await rejects(kit.findText(fixture('missing.pdf'), ''), 'FileNotFound');
    assert.strictEqual(new PDFKit(null).password, '');

    // the extension check ignores case
    const upper = tmp('UPPER.PDF');
    fs.copyFileSync(fixture('basic.pdf'), upper);
    assert.strictEqual(await kit.getPageCount(upper), 3);
});

/**
 * Assemble a one-page PDF around a raw content stream, for cases no ordinary
 * PDF writer will produce.
 * @param {string|Buffer} content - Content stream bytes
 * @param {Object} [options]
 * @param {string} [options.streamDict] - Extra entries for the content stream dictionary
 * @param {string} [options.font] - Font dictionary body
 */
function makePdf(content, options = {}) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'latin1');
    const font = options.font || '/Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding';
    const objects = [
        '<</Type/Catalog/Pages 2 0 R>>',
        '<</Type/Pages/Kids[3 0 R]/Count 1>>',
        '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
        null,
        `<<${font}>>`
    ];
    const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
    const offsets = [];
    let position = parts[0].length;
    const add = chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'latin1');
        parts.push(buf);
        position += buf.length;
    };
    objects.forEach((body, i) => {
        offsets.push(position);
        add(`${i + 1} 0 obj\n`);
        if (body === null) {
            add(`<</Length ${data.length}${options.streamDict || ''}>>\nstream\n`);
            add(data);
            add('\nendstream');
        } else {
            add(body);
        }
        add('\nendobj\n');
    });
    const xref = position;
    add(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
    for (const offset of offsets) add(String(offset).padStart(10, '0') + ' 00000 n \n');
    add(`trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`);
    return Buffer.concat(parts);
}

const textOf = async (content, options) => (await new PDFKit().intopages(makePdf(content, options)))[0];

test('line breaks and word spaces are inferred from positions', async () => {
    // words placed one at a time, then a second line
    assert.strictEqual(
        await textOf('BT /F1 10 Tf 1 0 0 1 72 700 Tm (Hello) Tj 1 0 0 1 100 700 Tm (World) Tj 1 0 0 1 72 688 Tm (Next) Tj ET'),
        'Hello World\nNext'
    );
    // kerning inside a word is not a space; a wide adjustment is
    assert.strictEqual(await textOf('BT /F1 10 Tf 72 700 Td [(Ke) -20 (rn) -400 (ed)] TJ ET'), 'Kern ed');
    // a superscript stays on its line
    assert.strictEqual(
        await textOf('BT /F1 10 Tf 72 700 Td (note) Tj /F1 6 Tf 0 4 Td 19 0 Td (3) Tj ET'),
        'note3'
    );
});

test('a large heading over a small caption is two lines', async () => {
    assert.strictEqual(
        await textOf('BT /F1 48 Tf 1 0 0 1 72 700 Tm (42%) Tj /F1 10 Tf 1 0 0 1 72 686 Tm (conversion rate) Tj ET'),
        '42%\nconversion rate'
    );
    assert.strictEqual(
        await textOf('BT /F1 30 Tf 1 0 0 1 72 700 Tm (1.) Tj /F1 12 Tf 1 0 0 1 101.5 700 Tm (Introduction) Tj ET'),
        '1. Introduction'
    );
});

test('bullets, no-break spaces and ligatures read as plain text', async () => {
    // code 0x7F is a bullet in WinAnsi; 0xA0 is a no-break space
    assert.strictEqual(
        await textOf('BT /F1 10 Tf 72 700 Td (Intro) Tj 0 -12 Td (\\177) Tj 10 0 Td (First\\240item) Tj ET'),
        'Intro\n\u2022 First item'
    );
    const font = '/Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Type/Encoding/Differences[1/fi/ffl]>>';
    assert.strictEqual(await textOf('BT /F1 10 Tf 72 700 Td (ef\\001cient ba\\002e) Tj ET', { font }), 'efficient baffle');
    assert.deepStrictEqual(
        await new PDFKit().searchText(makePdf('BT /F1 10 Tf 72 700 Td (ef\\001cient) Tj ET', { font }), 'efficient'),
        ['efficient']
    );
});

test('glyphs without a text mapping do not swallow breaks or gaps', async () => {
    // code 1 is given a glyph name with no known meaning, so it yields no text
    const font = '/Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[1/g999]>>';
    // drawn on its own at the start of a line, like a custom bullet
    assert.strictEqual(
        await textOf('BT /F1 10 Tf 72 700 Td (Intro) Tj 0 -12 Td (\\001) Tj 10 0 Td (item) Tj ET', { font }),
        'Intro\nitem'
    );
    // between two words on one line, it still separates them
    assert.strictEqual(await textOf('BT /F1 10 Tf 72 700 Td (Total) Tj (\\001) Tj (due) Tj ET', { font }), 'Total due');
});

test('text drawn twice for a bold effect is returned once', async () => {
    assert.strictEqual(
        await textOf('BT /F1 10 Tf 1 0 0 1 72 700 Tm (Bold heading) Tj 1 0 0 1 72.3 700 Tm (Bold heading) Tj ET'),
        'Bold heading'
    );
});

test('inline images are skipped without losing the text after them', async () => {
    const image = Buffer.concat([
        Buffer.from('BT /F1 10 Tf 72 700 Td (before) Tj ET\nBI /W 4 /H 2 /BPC 8 /CS /G ID ', 'latin1'),
        Buffer.from([0x45, 0x49, 0x20, 0x28, 0x78, 0x29, 0x20, 0x54]), // image bytes that spell "EI (x) T"
        Buffer.from('\nEI\nBT /F1 10 Tf 72 680 Td (after) Tj ET', 'latin1')
    ]);
    assert.strictEqual(await textOf(image), 'before\nafter');
});

test('hostile input cannot hang the parser', async () => {
    const kit = new PDFKit();
    const within = async (label, promise) => {
        const started = Date.now();
        try {
            await promise;
        } catch (err) {
            assert.ok(err instanceof PDFKitError, `${label}: ${err && err.stack}`);
        }
        assert.ok(Date.now() - started < 3000, `${label} took ${Date.now() - started} ms`);
    };
    // LZW codes that point at themselves
    const lzw = Buffer.from('8010605038241600418290a07010', 'hex');
    await within('LZW cycle', kit.intopages(makePdf(lzw, { streamDict: '/Filter/LZWDecode' })));
    // predictor geometry of zero and of nonsense
    for (const parms of ['/Predictor 2/Columns 0', '/Predictor 2/Columns -4', '/Predictor 12/Columns -9', '/Predictor 12/Columns 1000000000000']) {
        const zlib = require('zlib');
        const pdf = makePdf(zlib.deflateSync(Buffer.alloc(64)), { streamDict: `/Filter/FlateDecode/DecodeParms<<${parms}>>` });
        await within(parms, kit.intopages(pdf));
    }
    // a long run of digits must not make the recovery scan backtrack
    await within('digit run', kit.getPageCount(Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(200000, 0x31)])));
    // a decompression bomb is refused rather than expanded
    const zlib = require('zlib');
    const bomb = zlib.deflateSync(zlib.deflateSync(Buffer.alloc(270 * 1024 * 1024, 0x20)));
    const started = Date.now();
    assert.strictEqual((await kit.intopages(makePdf(bomb, { streamDict: '/Filter[/FlateDecode/FlateDecode]' })))[0], '');
    assert.ok(Date.now() - started < 5000);
});

test('a page listed twice in the page tree counts twice', async () => {
    const pdf = makePdf('BT /F1 10 Tf 72 700 Td (Twice) Tj ET')
        .toString('latin1')
        .replace('/Kids[3 0 R]/Count 1', '/Kids[3 0 R 3 0 R]/Count 2');
    // the edit shifts every later offset, so this also goes through xref recovery
    assert.deepStrictEqual(await new PDFKit().intopages(Buffer.from(pdf, 'latin1')), ['Twice', 'Twice']);
});

test('data that is not a PDF is rejected cleanly', async () => {
    const kit = new PDFKit();
    await rejects(kit.intoarray(Buffer.from('hello, this is not a pdf')), 'ParseError');
    await rejects(kit.getPageCount(Buffer.alloc(0)), 'PageCountError');
    const bytes = fs.readFileSync(fixture('basic.pdf'));
    await rejects(kit.getMetadata(bytes.subarray(0, 200)), 'MetadataError');
});

test('damaged files give a result or a clean error, quickly', async () => {
    const kit = new PDFKit();
    const original = console.warn;
    console.warn = () => {};
    let seed = 7;
    const random = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed / 0x7fffffff;
    };
    // Reaches below the error wrapping in index.js, where a programming error
    // (TypeError, RangeError...) would otherwise be disguised as a PDFKitError.
    const { PDFDocument } = require('../lib/document');
    const { extractPageText } = require('../lib/text');
    const { buildPdf } = require('../lib/writer');
    const bug = err => err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError;
    let opened = 0;
    try {
        for (const name of ['basic.pdf', 'objstm.pdf', 'aes128.pdf']) {
            const source = fs.readFileSync(fixture(name));
            for (let i = 0; i < 150; i++) {
                let bytes = Buffer.from(source);
                if (i % 2) {
                    bytes = bytes.subarray(0, Math.floor(random() * bytes.length));
                } else {
                    for (let n = 0; n < 12; n++) bytes[Math.floor(random() * bytes.length)] = Math.floor(random() * 256);
                }
                const started = Date.now();
                try {
                    const doc = new PDFDocument(bytes);
                    const pages = doc.getPages();
                    for (const page of pages) assert.strictEqual(typeof extractPageText(doc, page), 'string');
                    const out = buildPdf(doc, pages.length ? [0] : []);
                    assert.strictEqual(out.latin1Slice(0, 5), '%PDF-');
                    opened++;
                } catch (err) {
                    assert.ok(!bug(err) && err.code !== 'ERR_ASSERTION', `${name} #${i}: ${err && err.stack}`);
                }
                assert.ok(Date.now() - started < 2000, `${name} #${i} took too long`);

                // and through the public API every failure must be a PDFKitError
                try {
                    const meta = await kit.getMetadata(bytes);
                    assert.strictEqual(typeof meta.totalText, 'string');
                } catch (err) {
                    assert.ok(err instanceof PDFKitError, `${name} #${i}: ${err && err.stack}`);
                }
            }
        }
    } finally {
        console.warn = original;
    }
    assert.ok(opened > 50, `only ${opened} damaged files were readable; the test is not exercising recovery`);
});

(async () => {
    let failed = 0;
    for (const { name, fn } of tests) {
        try {
            await fn();
            console.log(`  ok    ${name}`);
        } catch (err) {
            failed++;
            console.log(`  FAIL  ${name}\n${err && err.stack}`);
        }
    }
    console.log(`\n${tests.length - failed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
    try {
        for (const name of fs.readdirSync(tmpDir)) fs.unlinkSync(path.join(tmpDir, name));
        fs.rmdirSync(tmpDir);
    } catch (err) {
        // leftover temp files are not a test failure
    }
})();
