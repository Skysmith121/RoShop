// Ticket state is kept in Discord itself so it survives restarts without any database:
//  - the channel topic holds who the ticket belongs to and where its control message is
//  - the control message footer holds the status and, once staff resolve it, the pending resolution
// Pure functions: no discord.js import.

import { TICKET_STATUS } from '../../shared/constants.js';
import { REFERENCE_ID_RE, SNOWFLAKE_RE, ITEM_ID_RE } from '../../shared/ids.js';
import { normalizeIsoTimestamp } from '../../shared/validation.js';

const STATUS_ORDER = [TICKET_STATUS.OPEN, TICKET_STATUS.AWAITING_PAYMENT, TICKET_STATUS.VERIFYING_PAYMENT, TICKET_STATUS.PROCESSING_ORDER, TICKET_STATUS.CLOSED];
const OUTCOME_CODE = { successful: 's', failed: 'f' };
const OUTCOME_FROM_CODE = { s: 'successful', f: 'failed' };

export const TOPIC_PREFIX = 'roshop:v1';

export function encodeTopic({ customerId, serviceId, messageId = null }) {
  return `${TOPIC_PREFIX} c=${customerId} s=${serviceId}${messageId ? ` m=${messageId}` : ''}`;
}

export function decodeTopic(topic) {
  if (typeof topic !== 'string' || !topic.startsWith(`${TOPIC_PREFIX} `)) return null;
  const parts = Object.fromEntries(topic.slice(TOPIC_PREFIX.length + 1).split(' ').map((p) => p.split('=')));
  if (!SNOWFLAKE_RE.test(parts.c ?? '') || !ITEM_ID_RE.test(parts.s ?? '')) return null;
  if (parts.m !== undefined && !SNOWFLAKE_RE.test(parts.m)) return null;
  return { customerId: parts.c, serviceId: parts.s, messageId: parts.m ?? null };
}

/** resolution: { referenceId, processedAt, outcome, ambiguous?, force? } or null */
export function encodeFooter({ status, resolution = null }) {
  const parts = ['RoShop ticket', `st=${STATUS_ORDER.indexOf(status)}`];
  if (resolution) {
    parts.push(`ref=${resolution.referenceId}`, `at=${resolution.processedAt}`, `o=${OUTCOME_CODE[resolution.outcome]}`);
    if (resolution.ambiguous) parts.push('amb=1');
    if (resolution.force) parts.push('f=1');
    if (resolution.done) parts.push('done=1');
  }
  return parts.join(' | ');
}

export function decodeFooter(text) {
  if (typeof text !== 'string' || !text.startsWith('RoShop ticket')) return null;
  const kv = Object.fromEntries(text.split(' | ').slice(1).map((p) => p.split('=')));
  const idx = Number(kv.st);
  if (!Number.isInteger(idx) || idx < 0 || idx >= STATUS_ORDER.length) return null;
  let resolution = null;
  if (kv.ref !== undefined) {
    const processedAt = normalizeIsoTimestamp(kv.at);
    if (!REFERENCE_ID_RE.test(kv.ref) || !processedAt || !OUTCOME_FROM_CODE[kv.o]) return null;
    resolution = { referenceId: kv.ref, processedAt, outcome: OUTCOME_FROM_CODE[kv.o], ambiguous: kv.amb === '1', force: kv.f === '1', done: kv.done === '1' };
  }
  return { status: STATUS_ORDER[idx], resolution };
}
