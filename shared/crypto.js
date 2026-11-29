// Authenticated encryption and hashing with Web Crypto, so the same code runs in Node and Workers.
// One secret (ENCRYPTION_KEY) yields separate keys per purpose through HKDF. Every ciphertext is
// bound to its row through AES-GCM "additional data", so rows cannot be swapped in the database.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64urlEncode(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(text) {
  const pad = '='.repeat((4 - (text.length % 4)) % 4);
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class VaultError extends Error {
  constructor(message) { super(message); this.name = 'VaultError'; }
}

/**
 * secret: the current ENCRYPTION_KEY value (at least 32 characters). version: its integer version.
 * previous: optional { secret, version } so data written with an older key can still be read.
 */
export function createVault({ secret, version = 1, previous = null }) {
  if (typeof secret !== 'string' || secret.length < 32) throw new VaultError('ENCRYPTION_KEY must be at least 32 characters.');
  const sources = new Map([[version, secret]]);
  if (previous?.secret) sources.set(previous.version, previous.secret);
  const keys = new Map();

  async function keyFor(purpose, keyVersion) {
    const id = `${purpose}:${keyVersion}`;
    if (keys.has(id)) return keys.get(id);
    const ikm = sources.get(keyVersion);
    if (!ikm) throw new VaultError('No encryption key is configured for this record.');
    const base = await globalThis.crypto.subtle.importKey('raw', enc.encode(ikm), 'HKDF', false, ['deriveKey']);
    const key = await globalThis.crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('roshop-v1'), info: enc.encode(id) },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
    );
    keys.set(id, key);
    return key;
  }

  return {
    currentVersion: version,
    /** aad: text that identifies the row this value belongs to (for example `guildId:channelId`). */
    async encrypt(purpose, plaintext, aad) {
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const key = await keyFor(purpose, version);
      const sealed = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(plaintext));
      return { ciphertext: b64urlEncode(new Uint8Array(sealed)), iv: b64urlEncode(iv), keyVersion: version };
    },
    async decrypt(purpose, record, aad) {
      try {
        const key = await keyFor(purpose, record.keyVersion);
        const opened = await globalThis.crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: b64urlDecode(record.iv), additionalData: enc.encode(aad) }, key, b64urlDecode(record.ciphertext),
        );
        return dec.decode(opened);
      } catch (e) {
        if (e instanceof VaultError) throw e;
        throw new VaultError('Could not decrypt the stored value.');
      }
    },
  };
}
