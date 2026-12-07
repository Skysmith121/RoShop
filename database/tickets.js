// Tickets, click locks, order drafts and ticket timers: the state the Worker needs because it has no memory between requests.
// All times are passed in as ISO strings by the caller (one clock for the whole request), so nothing here reads the clock.

const COLUMNS = { status: 'status', claimerId: 'claimer_id', reviewerId: 'reviewer_id', fulfillerId: 'fulfiller_id', proofMessageId: 'proof_message_id', rejections: 'rejections', messageId: 'message_id', closedAt: 'closed_at' };

export const ticketFromRow = (r) => (r ? {
  ticketId: r.ticket_id, guildId: r.guild_id, channelId: r.channel_id, messageId: r.message_id ?? null, customerId: r.customer_id, serviceId: r.service_id,
  status: r.status, claimerId: r.claimer_id ?? null, reviewerId: r.reviewer_id ?? null, fulfillerId: r.fulfiller_id ?? null, proofMessageId: r.proof_message_id ?? null,
  rejections: Number(r.rejections ?? 0), resolution: r.resolution ? JSON.parse(r.resolution) : null, version: Number(r.version), createdAt: r.created_at, updatedAt: r.updated_at, closedAt: r.closed_at ?? null,
} : null);

export function createTicketStore({ q, batch }) {
  const TIMER_UPSERT = `INSERT INTO ticket_timers (ticket_id, kind, due_at, attempts, created_at) VALUES (?1, ?2, ?3, 0, ?4)
                        ON CONFLICT (ticket_id, kind) DO UPDATE SET due_at = excluded.due_at, attempts = 0`;

  // ---------------------------------------------------------------- tickets
  /** The ticket of a channel plus its shop's config, in ONE round trip. */
  async function contextByChannel(channelId, guildId) {
    const [t, s] = (await batch([
      { sql: 'SELECT * FROM tickets WHERE channel_id = ?1 AND guild_id = ?2', params: [channelId, guildId] },
      { sql: 'SELECT config FROM shops WHERE guild_id = ?1', params: [guildId] },
    ])).map((r) => r.rows);
    return { ticket: ticketFromRow(t[0]), config: s[0] ? JSON.parse(s[0].config) : null };
  }

  async function getById(ticketId) {
    const { rows } = await q('SELECT * FROM tickets WHERE ticket_id = ?1', [ticketId]);
    return ticketFromRow(rows[0]);
  }

  async function listOpenByCustomer(guildId, customerId) {
    const { rows } = await q("SELECT channel_id FROM tickets WHERE guild_id = ?1 AND customer_id = ?2 AND status <> 'Closed' LIMIT 10", [guildId, customerId]);
    return rows.map((r) => r.channel_id);
  }

  /** One atomic write: the ticket, its first timer, and the draft it came from (marked done, kept briefly so a repeat click is answered). */
  async function create({ ticket, timer, draftId, draftPayload, draftExpiresAt, at }) {
    const statements = [{
      sql: `INSERT INTO tickets (ticket_id, guild_id, channel_id, message_id, customer_id, service_id, status, version, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?8)`,
      params: [ticket.ticketId, ticket.guildId, ticket.channelId, ticket.messageId, ticket.customerId, ticket.serviceId, ticket.status, at],
    }];
    if (timer) statements.push({ sql: TIMER_UPSERT, params: [ticket.ticketId, timer.kind, timer.dueAt, at] });
    if (draftId) statements.push({ sql: "UPDATE order_drafts SET state = 'done', payload = ?2, expires_at = ?3 WHERE draft_id = ?1", params: [draftId, JSON.stringify(draftPayload), draftExpiresAt] });
    await batch(statements);
  }

  /**
   * Optimistic update: applies only if the ticket is still at expectedVersion, and bumps the version. `timers` run in the same
   * transaction and only when the update applied. Returns true when applied.
   * patch: any of status, claimerId, reviewerId, fulfillerId, proofMessageId, rejections, messageId, closedAt, resolution (object | null)
   */
  async function update(ticketId, expectedVersion, patch, at, { setTimers = [], clearTimerKinds = [] } = {}) {
    const sets = []; const params = [ticketId, expectedVersion, at];
    const add = (col, value) => { params.push(value); sets.push(`${col} = ?${params.length}`); };
    for (const [key, col] of Object.entries(COLUMNS)) if (key in patch) add(col, patch[key]);
    if ('resolution' in patch) add('resolution', patch.resolution ? JSON.stringify(patch.resolution) : null);
    const statements = [{ sql: `UPDATE tickets SET ${sets.length ? `${sets.join(', ')}, ` : ''}version = version + 1, updated_at = ?3 WHERE ticket_id = ?1 AND version = ?2`, params }];
    const applied = `EXISTS (SELECT 1 FROM tickets WHERE ticket_id = ?1 AND version = ?5)`;
    for (const t of setTimers) {
      statements.push({
        sql: `INSERT INTO ticket_timers (ticket_id, kind, due_at, attempts, created_at) SELECT ?1, ?2, ?3, 0, ?4 WHERE ${applied}
              ON CONFLICT (ticket_id, kind) DO UPDATE SET due_at = excluded.due_at, attempts = 0`,
        params: [ticketId, t.kind, t.dueAt, at, expectedVersion + 1],
      });
    }
    for (const kind of clearTimerKinds) statements.push({ sql: `DELETE FROM ticket_timers WHERE ticket_id = ?1 AND kind = ?2 AND ${applied.replace('?5', '?3')}`, params: [ticketId, kind, expectedVersion + 1] });
    const results = await batch(statements);
    return results[0].changes === 1;
  }

  // ---------------------------------------------------------------- click locks
  /** true when this holder now owns the lock (a free one, or one whose time ran out). Never blocks. */
  async function acquireLock(key, holder, at, expiresAt) {
    const { changes } = await q(
      `INSERT INTO ticket_locks (ticket_id, holder, acquired_at, expires_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (ticket_id) DO UPDATE SET holder = excluded.holder, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at
       WHERE ticket_locks.expires_at <= excluded.acquired_at`,
      [key, holder, at, expiresAt],
    );
    return changes === 1;
  }
  const releaseLock = (key, holder) => q('DELETE FROM ticket_locks WHERE ticket_id = ?1 AND holder = ?2', [key, holder]);
  const purgeLocks = async (at) => (await q('DELETE FROM ticket_locks WHERE expires_at <= ?1', [at])).changes;

  // ---------------------------------------------------------------- order drafts
  /** A customer has one unconfirmed draft at a time: a new one replaces the old one, atomically. */
  async function putDraft(d) {
    await batch([
      { sql: "DELETE FROM order_drafts WHERE guild_id = ?1 AND user_id = ?2 AND state IN ('looking_up', 'confirm')", params: [d.guildId, d.userId] },
      { sql: 'INSERT INTO order_drafts (draft_id, guild_id, user_id, service_id, game_key, state, payload, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)', params: [d.draftId, d.guildId, d.userId, d.serviceId, d.gameKey ?? null, d.state, JSON.stringify(d.payload), d.at, d.expiresAt] },
    ]);
  }
  async function getDraft(draftId) {
    const { rows } = await q('SELECT * FROM order_drafts WHERE draft_id = ?1', [draftId]);
    const r = rows[0];
    return r ? { draftId: r.draft_id, guildId: r.guild_id, userId: r.user_id, serviceId: r.service_id, gameKey: r.game_key ?? null, state: r.state, payload: JSON.parse(r.payload), createdAt: r.created_at, expiresAt: r.expires_at } : null;
  }
  /** Compare-and-set on the state: true only for the one caller that moved it. This is what stops a second ticket from a double click. */
  async function moveDraft(draftId, userId, from, to, at) {
    return (await q('UPDATE order_drafts SET state = ?4 WHERE draft_id = ?1 AND user_id = ?2 AND state = ?3 AND expires_at > ?5', [draftId, userId, from, to, at])).changes === 1;
  }
  const saveDraftPayload = (draftId, state, payload) => q('UPDATE order_drafts SET state = ?2, payload = ?3 WHERE draft_id = ?1', [draftId, state, JSON.stringify(payload)]);
  const deleteDraft = (draftId) => q('DELETE FROM order_drafts WHERE draft_id = ?1', [draftId]);
  const purgeDrafts = async (at) => (await q('DELETE FROM order_drafts WHERE expires_at <= ?1', [at])).changes;

  // ---------------------------------------------------------------- timers
  const setTimer = (ticketId, kind, dueAt, at) => q(TIMER_UPSERT, [ticketId, kind, dueAt, at]);
  const clearTimers = (ticketId, kinds) => q(`DELETE FROM ticket_timers WHERE ticket_id = ?1 AND kind IN (${kinds.map((_, i) => `?${i + 2}`).join(',')})`, [ticketId, ...kinds]);
  const deleteTimer = (ticketId, kind) => q('DELETE FROM ticket_timers WHERE ticket_id = ?1 AND kind = ?2', [ticketId, kind]);
  async function dueTimers(at, limit) {
    const { rows } = await q('SELECT ticket_id, kind, due_at, attempts FROM ticket_timers WHERE due_at <= ?1 ORDER BY due_at LIMIT ?2', [at, limit]);
    return rows.map((r) => ({ ticketId: r.ticket_id, kind: r.kind, dueAt: r.due_at, attempts: Number(r.attempts) }));
  }
  /** Lease a due timer by pushing its due time forward; true for the one run that got it. If that run dies, the timer simply comes due again. */
  async function claimTimer(timer, leaseUntil) {
    return (await q('UPDATE ticket_timers SET due_at = ?4, attempts = attempts + 1 WHERE ticket_id = ?1 AND kind = ?2 AND due_at = ?3', [timer.ticketId, timer.kind, timer.dueAt, leaseUntil])).changes === 1;
  }

  const purgeSnapshots = async (at) => (await q('DELETE FROM guild_snapshots WHERE expires_at <= ?1', [at])).changes;

  return { contextByChannel, getById, listOpenByCustomer, create, update, acquireLock, releaseLock, purgeLocks, putDraft, getDraft, moveDraft, saveDraftPayload, deleteDraft, purgeDrafts, setTimer, clearTimers, deleteTimer, dueTimers, claimTimer, purgeSnapshots };
}
