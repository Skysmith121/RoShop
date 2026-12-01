// Ticket state is kept in Discord itself so it survives restarts without any database:
//  - the channel topic holds who the ticket belongs to and where its control message is
//  - the control message footer holds the status and, once staff resolve it, the pending resolution
// Pure functions: no discord.js import.

import { TICKET_STATUS } from '../../shared/constants.js';
import { REFERENCE_ID_RE, SNOWFLAKE_RE, ITEM_ID_RE } from '../../shared/ids.js';
import { normalizeIsoTimestamp } from '../../shared/validation.js';

// The footer stores the INDEX, so new stages are only ever appended: tickets written by older versions stay readable.
const STATUS_ORDER = [
  TICKET_STATUS.OPEN, TICKET_STATUS.AWAITING_PAYMENT, TICKET_STATUS.VERIFYING_PAYMENT, TICKET_STATUS.PROCESSING_ORDER, TICKET_STATUS.CLOSED,
  TICKET_STATUS.ORDER_SUBMITTED, TICKET_STATUS.PROOF_SUBMITTED, TICKET_STATUS.UNDER_REVIEW, TICKET_STATUS.AWAITING_FULFILLMENT, TICKET_STATUS.FULFILLING,
];
// Tickets created before the order workflow existed carry one of these; they mean the same thing as the stage on the right.
const LEGACY_STATUS = {
  [TICKET_STATUS.OPEN]: TICKET_STATUS.AWAITING_PAYMENT,
  [TICKET_STATUS.VERIFYING_PAYMENT]: TICKET_STATUS.UNDER_REVIEW,
  [TICKET_STATUS.PROCESSING_ORDER]: TICKET_STATUS.AWAITING_FULFILLMENT,
};
export const normalizeStatus = (status) => LEGACY_STATUS[status] ?? status;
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

/** What the order workflow has recorded so far. Small enough to live in the control message footer. */
export const emptyFlow = () => ({ methodId: null, methodMsgId: null, proofMessageId: null, usedProofIds: [], reviewerId: null, fulfillerId: null, claimerId: null, rejections: 0 });
const MAX_USED_PROOFS = 5;

// Once the payment is verified there is no way back to the payment steps, so the payment method, its instructions message and the
// proof bookkeeping (pm, pmm, pf, pu) are no longer needed to recover the ticket and are left out to keep the footer short.
// decodeFooter still reads them from tickets written before this (or at an earlier stage).
const PAST_PAYMENT = new Set([TICKET_STATUS.AWAITING_FULFILLMENT, TICKET_STATUS.FULFILLING, TICKET_STATUS.CLOSED]);

/** resolution: { referenceId, processedAt, outcome, ambiguous?, force? } or null; flow: see emptyFlow */
export function encodeFooter({ status, resolution = null, flow = null }) {
  const parts = ['RoShop ticket', `st=${STATUS_ORDER.indexOf(status)}`];
  if (flow) {
    if (!PAST_PAYMENT.has(normalizeStatus(status))) {
      if (flow.methodId) parts.push(`pm=${flow.methodId}`);
      if (flow.methodMsgId) parts.push(`pmm=${flow.methodMsgId}`);
      if (flow.proofMessageId) parts.push(`pf=${flow.proofMessageId}`);
      if (flow.usedProofIds?.length) parts.push(`pu=${flow.usedProofIds.slice(-MAX_USED_PROOFS).join(',')}`);
    }
    if (flow.reviewerId) parts.push(`rv=${flow.reviewerId}`);
    if (flow.fulfillerId) parts.push(`fu=${flow.fulfillerId}`);
    if (flow.claimerId) parts.push(`cl=${flow.claimerId}`);
    if (flow.rejections) parts.push(`rj=${Math.min(99, flow.rejections)}`);
  }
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
  const snow = (v) => (SNOWFLAKE_RE.test(v ?? '') ? v : null);
  const flow = emptyFlow();
  flow.methodId = ITEM_ID_RE.test(kv.pm ?? '') ? kv.pm : null;
  flow.methodMsgId = snow(kv.pmm);
  flow.proofMessageId = snow(kv.pf);
  flow.usedProofIds = (kv.pu ?? '').split(',').filter((v) => SNOWFLAKE_RE.test(v)).slice(-MAX_USED_PROOFS);
  flow.reviewerId = snow(kv.rv);
  flow.fulfillerId = snow(kv.fu);
  flow.claimerId = snow(kv.cl);
  flow.rejections = Number.isInteger(Number(kv.rj)) ? Math.max(0, Math.min(99, Number(kv.rj))) : 0;
  return { status: normalizeStatus(STATUS_ORDER[idx]), resolution, flow };
}
