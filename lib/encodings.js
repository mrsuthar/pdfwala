'use strict';

/**
 * Built-in single-byte encodings and glyph-name -> Unicode lookup.
 */

function asciiBase() {
    const table = new Array(256).fill('');
    for (let i = 0x20; i < 0x7f; i++) table[i] = String.fromCharCode(i);
    return table;
}

function withHighHalf(chars, from) {
    const table = asciiBase();
    const list = Array.from(chars);
    for (let i = 0; i < list.length; i++) {
        table[from + i] = list[i] === '\0' ? '' : list[i];
    }
    return table;
}

// Windows code page 1252
const WIN_ANSI = (() => {
    const table = withHighHalf(
        '€\0‚ƒ„…†‡ˆ‰Š‹Œ\0Ž\0\0‘’“”•–—˜™š›œ\0žŸ',
        0x80
    );
    for (let i = 0xa0; i < 0x100; i++) table[i] = String.fromCharCode(i);
    table[0xa0] = ' ';
    table[0xad] = '-';
    // the codes Windows-1252 leaves unassigned all show a bullet in PDF
    for (const code of [0x7f, 0x81, 0x8d, 0x8f, 0x90, 0x9d]) table[code] = '•';
    return table;
})();

const MAC_ROMAN = withHighHalf(
    'ÄÅÇÉÑÖÜáàâäãåçéè' +
        'êëíìîïñóòôöõúùûü' +
        '†°¢£§•¶ß®©™´¨≠ÆØ' +
        '∞±≤≥¥µ∂∑∏π∫ªºΩæø' +
        '¿¡¬√ƒ≈∆«»… ÀÃÕŒœ' +
        '–—“”‘’÷◊ÿŸ⁄¤‹›ﬁﬂ' +
        '‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ' +
        '\0ÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ',
    0x80
);

const STANDARD = (() => {
    const table = asciiBase();
    table[0x27] = '’';
    table[0x60] = '‘';
    const high = {
        0xa1: '¡', 0xa2: '¢', 0xa3: '£', 0xa4: '⁄', 0xa5: '¥', 0xa6: 'ƒ', 0xa7: '§', 0xa8: '¤',
        0xa9: "'", 0xaa: '“', 0xab: '«', 0xac: '‹', 0xad: '›', 0xae: 'ﬁ', 0xaf: 'ﬂ', 0xb1: '–',
        0xb2: '†', 0xb3: '‡', 0xb4: '·', 0xb6: '¶', 0xb7: '•', 0xb8: '‚', 0xb9: '„', 0xba: '”',
        0xbb: '»', 0xbc: '…', 0xbd: '‰', 0xbf: '¿', 0xc1: '`', 0xc2: '´', 0xc3: 'ˆ', 0xc4: '˜',
        0xc5: '¯', 0xc6: '˘', 0xc7: '˙', 0xc8: '¨', 0xca: '˚', 0xcb: '¸', 0xcd: '˝', 0xce: '˛',
        0xcf: 'ˇ', 0xd0: '—', 0xe1: 'Æ', 0xe3: 'ª', 0xe8: 'Ł', 0xe9: 'Ø', 0xea: 'Œ', 0xeb: 'º',
        0xf1: 'æ', 0xf5: 'ı', 0xf8: 'ł', 0xf9: 'ø', 0xfa: 'œ', 0xfb: 'ß'
    };
    for (const code in high) table[code] = high[code];
    return table;
})();

const SYMBOL = (() => {
    const table = new Array(256).fill('');
    const low =
        ' !∀#∃%&∋()∗+,−./0123456789:;<=>?' +
        '≅ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ[∴]⊥_' +
        '‾αβχδεφγηιϕκλμνοπθρστυϖωξψζ{|}∼';
    const high =
        '€ϒ′≤⁄∞ƒ♣♦♥♠↔←↑→↓' +
        '°±″≥×∝∂•÷≠≡≈…│─↵' +
        'ℵℑℜ℘⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉' +
        '∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓' +
        '◊〈®©™∑';
    Array.from(low).forEach((ch, i) => (table[0x20 + i] = ch));
    Array.from(high).forEach((ch, i) => (table[0xa0 + i] = ch));
    table[0xf1] = '〉';
    table[0xf2] = '∫';
    return table;
})();

const ENCODINGS = {
    WinAnsiEncoding: WIN_ANSI,
    MacRomanEncoding: MAC_ROMAN,
    StandardEncoding: STANDARD
};

// ---- glyph names -------------------------------------------------------------

const GLYPHS = new Map();

(() => {
    const table =
        'space 20 exclam 21 quotedbl 22 numbersign 23 dollar 24 percent 25 ampersand 26 quotesingle 27 ' +
        'parenleft 28 parenright 29 asterisk 2A plus 2B comma 2C hyphen 2D period 2E slash 2F zero 30 ' +
        'one 31 two 32 three 33 four 34 five 35 six 36 seven 37 eight 38 nine 39 colon 3A semicolon 3B ' +
        'less 3C equal 3D greater 3E question 3F at 40 bracketleft 5B backslash 5C bracketright 5D ' +
        'asciicircum 5E underscore 5F grave 60 braceleft 7B bar 7C braceright 7D asciitilde 7E ' +
        'nbspace 20 nonbreakingspace 20 exclamdown A1 cent A2 sterling A3 currency A4 yen A5 brokenbar A6 ' +
        'section A7 dieresis A8 copyright A9 ordfeminine AA guillemotleft AB logicalnot AC sfthyphen 2D ' +
        'softhyphen 2D registered AE macron AF degree B0 plusminus B1 twosuperior B2 threesuperior B3 ' +
        'acute B4 mu B5 paragraph B6 periodcentered B7 cedilla B8 onesuperior B9 ordmasculine BA ' +
        'guillemotright BB onequarter BC onehalf BD threequarters BE questiondown BF AE C6 Eth D0 ' +
        'multiply D7 Oslash D8 Thorn DE germandbls DF ae E6 eth F0 divide F7 oslash F8 thorn FE ' +
        'Dcroat 110 dcroat 111 Hbar 126 hbar 127 dotlessi 131 IJ 132 ij 133 kgreenlandic 138 Ldot 13F ' +
        'ldot 140 Lslash 141 lslash 142 napostrophe 149 Eng 14A eng 14B OE 152 oe 153 Tbar 166 tbar 167 ' +
        'longs 17F florin 192 dotlessj 237 circumflex 2C6 caron 2C7 breve 2D8 dotaccent 2D9 ring 2DA ' +
        'ogonek 2DB tilde 2DC hungarumlaut 2DD theta1 3D1 Upsilon1 3D2 phi1 3D5 omega1 3D6 sigma1 3C2 ' +
        'endash 2013 emdash 2014 quoteleft 2018 quoteright 2019 quotesinglbase 201A quotereversed 201B ' +
        'quotedblleft 201C quotedblright 201D quotedblbase 201E dagger 2020 daggerdbl 2021 bullet 2022 ' +
        'onedotenleader 2024 twodotenleader 2025 ellipsis 2026 perthousand 2030 minute 2032 second 2033 ' +
        'guilsinglleft 2039 guilsinglright 203A fraction 2044 zerosuperior 2070 foursuperior 2074 ' +
        'franc 20A3 lira 20A4 peseta 20A7 dong 20AB Euro 20AC euro 20AC Ifraktur 2111 afii61352 2116 ' +
        'weierstrass 2118 Rfraktur 211C trademark 2122 Omega 3A9 estimated 212E aleph 2135 ' +
        'oneeighth 215B threeeighths 215C fiveeighths 215D seveneighths 215E arrowleft 2190 arrowup 2191 ' +
        'arrowright 2192 arrowdown 2193 arrowboth 2194 carriagereturn 21B5 arrowdblleft 21D0 ' +
        'arrowdblup 21D1 arrowdblright 21D2 arrowdbldown 21D3 arrowdblboth 21D4 universal 2200 ' +
        'partialdiff 2202 existential 2203 emptyset 2205 Delta 394 gradient 2207 element 2208 ' +
        'notelement 2209 product 220F summation 2211 minus 2212 asteriskmath 2217 radical 221A ' +
        'proportional 221D infinity 221E angle 2220 logicaland 2227 logicalor 2228 intersection 2229 ' +
        'union 222A integral 222B therefore 2234 similar 223C congruent 2245 approxequal 2248 ' +
        'notequal 2260 equivalence 2261 lessequal 2264 greaterequal 2265 propersubset 2282 ' +
        'propersuperset 2283 notsubset 2284 reflexsubset 2286 reflexsuperset 2287 circleplus 2295 ' +
        'circlemultiply 2297 perpendicular 22A5 dotmath 22C5 angleleft 2329 angleright 232A ' +
        'visiblespace 2423 lozenge 25CA spade 2660 club 2663 heart 2665 diamond 2666 ' +
        'ff FB00 fi FB01 fl FB02 ffi FB03 ffl FB04 ' +
        // names used by TeX math and symbol fonts
        'circlecopyrt A9 negationslash 338 epsilon1 3F5 bardbl 2016 prime 2032 lscript 2113 mapsto 21A6 ' +
        'arrownortheast 2197 arrowsoutheast 2198 owner 220B minusplus 2213 nabla 2207 similarequal 2243 ' +
        'lessmuch 226A greatermuch 226B precedes 227A follows 227B circleminus 2296 circledot 2299 ' +
        'turnstileleft 22A2 star 22C6 ceilingleft 2308 ceilingright 2309 floorleft 230A floorright 230B ' +
        'openbullet 25E6 angbracketleft 27E8 angbracketright 27E9 ' +
        // further names from the Adobe Glyph List
        'middot B7 hyphenminus 2D mu1 B5 Idot 130 Ohorn 1A0 ohorn 1A1 Uhorn 1AF uhorn 1B0 Aringacute 1FA ' +
        'aringacute 1FB AEacute 1FC aeacute 1FD Oslashacute 1FE oslashacute 1FF tonos 384 dieresistonos 385 ' +
        'figuredash 2012 horizontalbar 2015 afii00208 2015 underscoredbl 2017 exclamdbl 203C overline 203E ' +
        'nsuperior 207F colonmonetary 20A1 won 20A9 afii57636 20AA afii61248 2105 afii61289 2113 Ohm 2126 ' +
        'increment 2206 suchthat 220B bulletoperator 2219 block 2588 ltshade 2591 shade 2592 dkshade 2593 ' +
        'filledbox 25A0 H22073 25A1 H18543 25AA H18551 25AB filledrect 25AC triagup 25B2 triagrt 25BA ' +
        'triagdn 25BC triaglf 25C4 circle 25CB H18533 25CF invbullet 25D8 invcircle 25D9 smileface 263A ' +
        'invsmileface 263B sun 263C female 2640 male 2642 musicalnote 266A musicalnotedbl 266B ' +
        'checkmark 2713 radicalex 203E arrowupdn 2195 arrowupdnbse 21A8 orthogonal 221F revlogicalnot 2310 ' +
        'integraltp 2320 integralbt 2321 house 2302 Scedilla 15E scedilla 15F Tcommaaccent 162 tcommaaccent 163';
    const parts = table.split(' ');
    for (let i = 0; i < parts.length; i += 2) {
        GLYPHS.set(parts[i], String.fromCodePoint(parseInt(parts[i + 1], 16)));
    }

    const upper = 'Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho'.split(' ');
    const upperRest = 'Sigma Tau Upsilon Phi Chi Psi Omega'.split(' ');
    upper.forEach((name, i) => {
        GLYPHS.set(name, String.fromCharCode(0x391 + i));
        if (name !== 'Mu') GLYPHS.set(name.toLowerCase(), String.fromCharCode(0x3b1 + i));
    });
    upperRest.forEach((name, i) => {
        GLYPHS.set(name, String.fromCharCode(0x3a3 + i));
        GLYPHS.set(name.toLowerCase(), String.fromCharCode(0x3c3 + i));
    });

    // superior and inferior digits
    const digits = 'zero one two three four five six seven eight nine'.split(' ');
    const superior = [0x2070, 0xb9, 0xb2, 0xb3, 0x2074, 0x2075, 0x2076, 0x2077, 0x2078, 0x2079];
    digits.forEach((name, i) => {
        GLYPHS.set(name + 'superior', String.fromCharCode(superior[i]));
        GLYPHS.set(name + 'inferior', String.fromCharCode(0x2080 + i));
    });

    // Cyrillic "afii" names: the alphabet in order, with Io slotted in after Ie
    let upperCode = 0x410;
    let lowerCode = 0x430;
    for (let n = 0; n < 33; n++) {
        if (n === 6) {
            GLYPHS.set('afii10023', '\u0401');
            GLYPHS.set('afii10071', '\u0451');
        } else {
            GLYPHS.set('afii' + (10017 + n), String.fromCharCode(upperCode++));
            GLYPHS.set('afii' + (10065 + n), String.fromCharCode(lowerCode++));
        }
    }
})();

const ACCENTS = {
    grave: '\u0300',
    acute: '\u0301',
    circumflex: '\u0302',
    tilde: '\u0303',
    macron: '\u0304',
    breve: '\u0306',
    dotaccent: '\u0307',
    dieresis: '\u0308',
    ring: '\u030a',
    hungarumlaut: '\u030b',
    caron: '\u030c',
    cedilla: '\u0327',
    ogonek: '\u0328',
    commaaccent: '\u0326'
};
const GREEK_ACCENTED = /^([A-Za-z]+?)(dieresistonos|tonos|dieresis)$/;
const GREEK_MARKS = { tonos: '\u0301', dieresis: '\u0308', dieresistonos: '\u0308\u0301' };
const ACCENTED = /^([A-Za-z])(grave|acute|circumflex|tilde|macron|breve|dotaccent|dieresis|ring|hungarumlaut|caron|cedilla|ogonek|commaaccent)$/;

function lookupGlyph(name) {
    if (name.length === 1) return name;
    let m = ACCENTED.exec(name);
    if (m) {
        // on g, k, l, n and r the "comma accent" is encoded as a cedilla
        const mark = m[2] === 'commaaccent' && 'GgKkLlNnRr'.indexOf(m[1]) >= 0 ? ACCENTS.cedilla : ACCENTS[m[2]];
        const composed = (m[1] + mark).normalize('NFC');
        if (composed.length === 1) return composed;
    }
    m = GREEK_ACCENTED.exec(name);
    if (m) {
        const base = GLYPHS.get(m[1]);
        if (base !== undefined && base >= '\u0370' && base <= '\u03ff') {
            const composed = (base + GREEK_MARKS[m[2]]).normalize('NFC');
            if (composed.length === 1) return composed;
        }
    }
    m = /^uni((?:[0-9A-F]{4})+)$/.exec(name);
    if (m) {
        let out = '';
        for (let i = 0; i < m[1].length; i += 4) out += String.fromCharCode(parseInt(m[1].substr(i, 4), 16));
        return out;
    }
    m = /^u([0-9A-F]{4,6})$/.exec(name);
    if (m) {
        const code = parseInt(m[1], 16);
        if (code <= 0x10ffff) return String.fromCodePoint(code);
    }
    return undefined;
}

/**
 * Map an Adobe glyph name to the text it represents ('' when unknown).
 */
function glyphToUnicode(name) {
    let value = GLYPHS.get(name);
    if (value !== undefined) return value;

    value = lookupGlyph(name);
    if (value === undefined) {
        const dot = name.indexOf('.');
        const base = dot >= 0 ? name.slice(0, dot) : name;
        if (base !== name) {
            value = base ? glyphToUnicode(base) : '';
        } else if (name.indexOf('_') > 0) {
            value = name
                .split('_')
                .map(part => glyphToUnicode(part))
                .join('');
        } else {
            value = '';
        }
    }
    GLYPHS.set(name, value);
    return value;
}

module.exports = { ENCODINGS, WIN_ANSI, STANDARD, SYMBOL, MAC_ROMAN, glyphToUnicode };
