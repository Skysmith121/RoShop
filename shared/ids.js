
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; // RFC 4648 Base32

export function randomBytes(length) {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

/** Random URL-safe token (default 256 bits). */
export function randomToken(byteLength = 32) {
  let bin = '';
  for (const b of randomBytes(byteLength)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Random Base32 string. 256 is divisible by 32, so masking a byte is unbiased. */
export function randomBase32(length) {
  const bytes = randomBytes(length);
  let out = '';
  for (const b of bytes) out += ALPHABET[b & 31];
  return out;
}

// 16 Base32 characters = 80 bits of randomness.
export const newReferenceId = () => `TRX-${randomBase32(16)}`;
export const newArchiveId = () => `ARCHIVE-${randomBase32(16)}`;
export const newItemId = (prefix) => `${prefix}_${randomBase32(8).toLowerCase()}`;

export const REFERENCE_ID_RE = /^TRX-[A-Z2-7]{16}$/;
export const ARCHIVE_ID_RE = /^ARCHIVE-[A-Z2-7]{16}$/;
export const ITEM_ID_RE = /^[a-z0-9_]{1,24}$/;
export const TASK_ID_RE = /^tsk_[A-Za-z0-9_-]{20,}$/;
export const newTaskId = () => `tsk_${randomToken(18)}`;
export const SNOWFLAKE_RE = /^\d{17,20}$/;
