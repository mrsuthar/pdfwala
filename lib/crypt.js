'use strict';

/**
 * Standard security handler (password based encryption): RC4 40-128 bit,
 * AES-128 and AES-256. Hashing and AES come from Node's built-in crypto.
 */

const crypto = require('crypto');
const { Name, Dict, PDFString } = require('./parser');

const PAD = Buffer.from([
    0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
    0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a
]);

const md5 = data => crypto.createHash('md5').update(data).digest();

function rc4(key, data) {
    const s = new Uint8Array(256);
    for (let i = 0; i < 256; i++) s[i] = i;
    let j = 0;
    for (let i = 0; i < 256; i++) {
        j = (j + s[i] + key[i % key.length]) & 0xff;
        const t = s[i];
        s[i] = s[j];
        s[j] = t;
    }
    const out = Buffer.allocUnsafe(data.length);
    let a = 0;
    let b = 0;
    for (let k = 0; k < data.length; k++) {
        a = (a + 1) & 0xff;
        b = (b + s[a]) & 0xff;
        const t = s[a];
        s[a] = s[b];
        s[b] = t;
        out[k] = data[k] ^ s[(s[a] + s[b]) & 0xff];
    }
    return out;
}

function aesCbcDecrypt(key, data) {
    if (data.length < 32) return Buffer.alloc(0);
    const iv = data.subarray(0, 16);
    const bodyLength = (data.length - 16) & ~15;
    const decipher = crypto.createDecipheriv(key.length === 32 ? 'aes-256-cbc' : 'aes-128-cbc', key, iv);
    decipher.setAutoPadding(false);
    const out = Buffer.concat([decipher.update(data.subarray(16, 16 + bodyLength)), decipher.final()]);
    const pad = out[out.length - 1];
    if (pad >= 1 && pad <= 16 && pad <= out.length) return out.subarray(0, out.length - pad);
    return out;
}

function padPassword(bytes) {
    return Buffer.concat([bytes, PAD]).subarray(0, 32);
}

/**
 * Byte forms to try for a password. Before AES-256 the format does not say how
 * characters outside Latin-1 are encoded, and writers differ.
 */
function passwordForms(password) {
    const latin1 = Buffer.from(password, 'latin1');
    const utf8 = Buffer.from(password, 'utf8');
    return latin1.equals(utf8) ? [latin1] : [latin1, utf8];
}

// ISO 32000-2 algorithm 2.B
function hashR6(password, salt, userData) {
    let k = crypto.createHash('sha256').update(password).update(salt).update(userData).digest();
    for (let round = 0; ; ) {
        const block = Buffer.concat([password, k, userData]);
        const k1 = Buffer.alloc(block.length * 64);
        for (let i = 0; i < 64; i++) block.copy(k1, i * block.length);
        const cipher = crypto.createCipheriv('aes-128-cbc', k.subarray(0, 16), k.subarray(16, 32));
        cipher.setAutoPadding(false);
        const e = Buffer.concat([cipher.update(k1), cipher.final()]);
        let mod = 0;
        for (let i = 0; i < 16; i++) mod += e[i];
        const algo = ['sha256', 'sha384', 'sha512'][mod % 3];
        k = crypto.createHash(algo).update(e).digest();
        round++;
        if (round >= 64 && e[e.length - 1] <= round - 32) break;
    }
    return k.subarray(0, 32);
}

class Decryptor {
    /**
     * @param {Dict} encrypt - The /Encrypt dictionary (already resolved)
     * @param {Buffer} fileId - First element of the trailer /ID
     * @param {string} password - User or owner password ('' for none)
     * @param {Function} resolve - Resolves indirect references
     */
    constructor(encrypt, fileId, password, resolve) {
        const get = key => resolve(encrypt.get(key));
        const filter = get('Filter');
        if (filter instanceof Name && filter.name !== 'Standard') {
            throw new Error(`Unsupported security handler: ${filter.name}`);
        }

        const v = get('V') || 0;
        const r = get('R') || 2;
        this.revision = r;
        this.streamMethod = 'RC4';
        this.stringMethod = 'RC4';

        if (v >= 4) {
            const cf = get('CF');
            const method = filterName => {
                const fname = get(filterName);
                if (!(fname instanceof Name) || fname.name === 'Identity' || !(cf instanceof Dict)) return 'None';
                const entry = resolve(cf.get(fname.name));
                const cfm = entry instanceof Dict ? resolve(entry.get('CFM')) : null;
                if (!(cfm instanceof Name)) return 'None';
                if (cfm.name === 'V2') return 'RC4';
                if (cfm.name === 'AESV2' || cfm.name === 'AESV3') return 'AES';
                return 'None';
            };
            this.streamMethod = method('StmF');
            this.stringMethod = method('StrF');
        }

        const o = get('O');
        const u = get('U');
        if (!(o instanceof PDFString) || !(u instanceof PDFString)) {
            throw new Error('Encryption dictionary is damaged');
        }

        if (r >= 5) {
            this.fileKey = this.keyR5(password, o.bytes, u.bytes, get('OE'), get('UE'), r);
        } else {
            let bits = get('Length');
            if (typeof bits !== 'number') bits = v >= 4 ? 128 : 40;
            const keyLength = r === 2 && v < 2 ? 5 : Math.max(5, Math.min(16, bits >> 3));
            const p = get('P') | 0;
            const encryptMetadata = get('EncryptMetadata') !== false;
            const derive = padded => {
                const pBytes = Buffer.alloc(4);
                pBytes.writeInt32LE(p);
                const parts = [padded, o.bytes.subarray(0, 32), pBytes, fileId];
                if (r >= 4 && !encryptMetadata) parts.push(Buffer.from([0xff, 0xff, 0xff, 0xff]));
                let key = md5(Buffer.concat(parts));
                if (r >= 3) {
                    for (let i = 0; i < 50; i++) key = md5(key.subarray(0, keyLength));
                }
                return key.subarray(0, keyLength);
            };
            const check = key => {
                if (r === 2) return rc4(key, PAD).equals(u.bytes.subarray(0, 32));
                let data = md5(Buffer.concat([PAD, fileId]));
                for (let i = 0; i < 20; i++) {
                    const k = Buffer.allocUnsafe(key.length);
                    for (let n = 0; n < key.length; n++) k[n] = key[n] ^ i;
                    data = rc4(k, data);
                }
                return data.equals(u.bytes.subarray(0, 16));
            };

            const unlock = bytes => {
                const key = derive(padPassword(bytes));
                if (check(key)) return key;
                // Try it as the owner password: that unlocks the padded user password.
                let ownerKey = md5(padPassword(bytes));
                if (r >= 3) {
                    for (let i = 0; i < 50; i++) ownerKey = md5(ownerKey);
                }
                ownerKey = ownerKey.subarray(0, keyLength);
                let userPad = o.bytes.subarray(0, 32);
                if (r === 2) {
                    userPad = rc4(ownerKey, userPad);
                } else {
                    for (let i = 19; i >= 0; i--) {
                        const k = Buffer.allocUnsafe(keyLength);
                        for (let n = 0; n < keyLength; n++) k[n] = ownerKey[n] ^ i;
                        userPad = rc4(k, userPad);
                    }
                }
                const viaOwner = derive(userPad);
                return check(viaOwner) ? viaOwner : null;
            };
            let key = null;
            for (const bytes of passwordForms(password)) {
                key = unlock(bytes);
                if (key) break;
            }
            this.fileKey = key;
        }

        if (!this.fileKey) {
            const err = new Error(password ? 'Incorrect password' : 'This PDF is password protected');
            err.code = 'PASSWORD';
            throw err;
        }
    }

    keyR5(password, o, u, oe, ue, r) {
        if (!(oe instanceof PDFString) || !(ue instanceof PDFString)) return null;
        const pw = Buffer.from(password, 'utf8').subarray(0, 127);
        const hash =
            r === 5
                ? (salt, extra) => crypto.createHash('sha256').update(pw).update(salt).update(extra).digest()
                : (salt, extra) => hashR6(pw, salt, extra);
        const none = Buffer.alloc(0);
        const unwrap = (key, wrapped) => {
            const decipher = crypto.createDecipheriv('aes-256-cbc', key, Buffer.alloc(16));
            decipher.setAutoPadding(false);
            return Buffer.concat([decipher.update(wrapped.subarray(0, 32)), decipher.final()]);
        };

        if (hash(u.subarray(32, 40), none).equals(u.subarray(0, 32))) {
            return unwrap(hash(u.subarray(40, 48), none), ue.bytes);
        }
        const u48 = u.subarray(0, 48);
        if (hash(o.subarray(32, 40), u48).equals(o.subarray(0, 32))) {
            return unwrap(hash(o.subarray(40, 48), u48), oe.bytes);
        }
        return null;
    }

    decrypt(data, num, gen, method) {
        if (method === 'None') return data;
        let key = this.fileKey;
        if (this.revision < 5) {
            const n = key.length;
            const buf = Buffer.alloc(n + (method === 'AES' ? 9 : 5));
            key.copy(buf);
            buf[n] = num & 0xff;
            buf[n + 1] = (num >> 8) & 0xff;
            buf[n + 2] = (num >> 16) & 0xff;
            buf[n + 3] = gen & 0xff;
            buf[n + 4] = (gen >> 8) & 0xff;
            if (method === 'AES') buf.write('sAlT', n + 5, 'latin1');
            key = md5(buf).subarray(0, Math.min(n + 5, 16));
        }
        return method === 'AES' ? aesCbcDecrypt(key, data) : rc4(key, data);
    }

    decryptString(bytes, num, gen) {
        return this.decrypt(bytes, num, gen, this.stringMethod);
    }

    decryptStream(bytes, num, gen) {
        return this.decrypt(bytes, num, gen, this.streamMethod);
    }
}

module.exports = { Decryptor };
