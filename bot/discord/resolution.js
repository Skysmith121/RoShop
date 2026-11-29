// Transaction resolution state machine. Contains NO Discord or HTTP code of its own, so every
// guarantee below is covered by unit tests with fakes.
//
// Guarantees:
//  - the reference ID and timestamp are created once, persisted to the ticket BEFORE anything is
//    sent to the dashboard, and reused for every retry and after every restart
//  - a ticket is only closed after the dashboard confirms the record is stored
//  - double clicks, duplicate interactions and concurrent clicks start at most one resolution

import { TICKET_STATUS } from '../../shared/constants.js';
import { newReferenceId } from '../../shared/ids.js';

export const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000];

/**
 * deps:
 *  backend.record(payload) -> { status } where status is one of
 *     recorded | already_recorded | possibly_archived | conflict | unknown_shop | unauthorized | invalid | unavailable
 *  store.persist(ticket)   -> writes status + resolution to the ticket's control message (throws on failure)
 *  store.announce(ticket, kind, extra) -> shows "pending" / "ambiguous" / "attention" / "closed" to staff (best effort)
 *  closer.close(ticket)    -> closes the channel after the configured delay (best effort)
 */
export function createResolutionManager({ backend, store, closer, logger, now = () => new Date(), timers = { setTimeout, clearTimeout }, newId = newReferenceId, delays = RETRY_DELAYS_MS }) {
  const inflight = new Set(); // channelIds with a synchronous start or an attempt running

  async function safe(fn, label) {
    try { return await fn(); } catch (e) { logger.warn(label, { error: e }); return undefined; }
  }

  function schedule(ticket, attemptNumber) {
    if (ticket.retryTimer) timers.clearTimeout(ticket.retryTimer);
    const delay = delays[Math.min(attemptNumber, delays.length - 1)];
    ticket.retryTimer = timers.setTimeout(() => { ticket.retryTimer = null; ticket.attemptPromise = attempt(ticket, attemptNumber + 1); }, delay);
    ticket.retryTimer.unref?.();
  }

  async function finalize(ticket) {
    ticket.status = TICKET_STATUS.CLOSED;
    ticket.resolution = { ...ticket.resolution, ambiguous: false, done: true };
    await safe(() => store.persist(ticket), 'persist closed state failed');
    await safe(() => store.announce(ticket, 'closed'), 'announce closed failed');
    await safe(() => closer.close(ticket), 'close failed');
  }

  /** One delivery attempt. Never throws. */
  async function attempt(ticket, attemptNumber = 0) {
    const r = ticket.resolution;
    if (!r || r.done || r.ambiguous || ticket.attempting) return;
    ticket.attempting = true;
    inflight.add(ticket.channelId);
    try {
      let result;
      try {
        result = await backend.record({ guildId: ticket.guildId, referenceId: r.referenceId, outcome: r.outcome, processedAt: r.processedAt, ...(r.force ? { force: true } : {}) });
      } catch (e) {
        logger.warn('backend call threw', { error: e });
        result = { status: 'unavailable' };
      }
      switch (result.status) {
        case 'recorded':
        case 'already_recorded':
          await finalize(ticket);
          return;
        case 'possibly_archived':
          ticket.resolution = { ...r, ambiguous: true };
          await safe(() => store.persist(ticket), 'persist ambiguous state failed');
          await safe(() => store.announce(ticket, 'ambiguous'), 'announce ambiguous failed');
          return;
        case 'conflict':
        case 'invalid':
          ticket.stalled = true; // retrying cannot fix this; the sweeper leaves it for staff
          logger.error('dashboard refused the transaction; staff attention needed', { status: result.status, referenceId: r.referenceId });
          await safe(() => store.announce(ticket, 'attention', { status: result.status }), 'announce attention failed');
          return; // retrying cannot fix this
        default: // unavailable | unknown_shop | unauthorized
          if (attemptNumber === 0 || result.status !== 'unavailable') await safe(() => store.announce(ticket, 'pending', { status: result.status }), 'announce pending failed');
          schedule(ticket, attemptNumber);
      }
    } finally {
      ticket.attempting = false;
      inflight.delete(ticket.channelId);
    }
  }

  /**
   * Staff picked Successful or Failed.
   * Returns { started: true, referenceId } or { started: false, reason }.
   */
  async function begin(ticket, outcome) {
    if (ticket.status === TICKET_STATUS.CLOSED || ticket.resolution || inflight.has(ticket.channelId)) return { started: false, reason: 'already_resolving' };
    inflight.add(ticket.channelId); // synchronous claim: a concurrent click now loses
    try {
      ticket.resolution = { referenceId: newId(), processedAt: now().toISOString(), outcome, ambiguous: false, force: false, done: false };
      try {
        await store.persist(ticket); // the ID must survive a crash before it is ever sent
      } catch (e) {
        ticket.resolution = null;
        logger.error('could not save resolution to the ticket; nothing was sent', { error: e });
        return { started: false, reason: 'persist_failed' };
      }
    } finally {
      inflight.delete(ticket.channelId);
    }
    await safe(() => store.announce(ticket, 'pending', { status: 'sending' }), 'announce pending failed');
    ticket.attemptPromise = attempt(ticket, 0); // callers answer the click first; tests await ticket.attemptPromise
    return { started: true, referenceId: ticket.resolution.referenceId };
  }

  /** Staff answer after a "possibly archived" warning. */
  async function decideAmbiguous(ticket, decision) {
    const r = ticket.resolution;
    if (!r || !r.ambiguous || r.done || inflight.has(ticket.channelId)) return { ok: false };
    if (decision === 'already') { await finalize(ticket); return { ok: true }; }
    if (decision === 'force') {
      ticket.resolution = { ...r, ambiguous: false, force: true };
      await store.persist(ticket);
      ticket.attemptPromise = attempt(ticket, 0);
      return { ok: true };
    }
    return { ok: false };
  }

  /** After a restart: continue every resolution that was in flight. */
  function resume(tickets) {
    for (const t of tickets) {
      if (t.resolution && !t.resolution.done && !t.resolution.ambiguous) { t.stalled = false; t.attemptPromise = attempt(t, 0); }
    }
  }

  /**
   * Safety net, run every minute: retry any unresolved ticket that has no attempt running and no retry
   * scheduled. In-memory timers are an optimisation; the durable truth is the ticket in Discord, so a
   * lost timer can never leave a resolution stuck.
   */
  function sweep(tickets) {
    let started = 0;
    for (const t of tickets) {
      const r = t.resolution;
      if (!r || r.done || r.ambiguous || t.attempting || t.retryTimer || t.stalled) continue;
      t.attemptPromise = attempt(t, 0);
      started += 1;
    }
    return started;
  }

  function stopTimers(tickets) {
    for (const t of tickets) if (t.retryTimer) { timers.clearTimeout(t.retryTimer); t.retryTimer = null; }
  }

  return { begin, attempt, decideAmbiguous, resume, sweep, stopTimers, isBusy: (channelId) => inflight.has(channelId) };
}
