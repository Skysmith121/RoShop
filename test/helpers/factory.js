import { createD1BindingClient } from '../../database/d1Binding.js';
import { createDatabase } from '../../database/index.js';
import { silentLogger } from '../../shared/logger.js';
import { createFakeD1Binding } from './fakeD1Binding.js';
import { createDefaultConfig } from '../../shared/validation.js';
import { newReferenceId } from '../../shared/ids.js';

export const GUILD = '111111111111111111';
export const GUILD_B = '222222222222222222';

/** A database on the SQLite-backed fake D1 binding (a simulation, not real D1). */
export async function makeDb({ retryDelaysMs = [0, 0], failures = [], now, schema = true } = {}) {
  const binding = createFakeD1Binding({ failures, schema });
  const d1 = createD1BindingClient(binding, { retryDelaysMs, sleep: async () => {} });
  let tick = 0;
  const clock = now ?? (() => new Date(Date.UTC(2026, 10, 25, 12, 0, tick++)).toISOString());
  const db = createDatabase(d1, { now: clock, logger: silentLogger });
  const fake = { db: binding.sqlite, binding, state: binding.state, failNext: binding.failNext, count: (table, where = '1=1') => binding.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n };
  return { fake, binding, d1, db };
}

export async function addShop(db, guildId = GUILD, overrides = {}) {
  const config = { ...createDefaultConfig({ shopName: `Shop ${guildId.slice(0, 3)}`, categoryId: '333333333333333333', paymentChannelId: '444444444444444444' }), ...overrides };
  await db.createShop(guildId, config);
  return config;
}

/** Insert n resolved transactions with increasing timestamps. Returns their IDs. */
export async function addTransactions(db, n, { guildId = GUILD, startSecond = 0 } = {}) {
  const ids = [];
  for (let i = 0; i < n; i += 1) {
    const referenceId = newReferenceId();
    const processedAt = new Date(Date.UTC(2026, 10, 24, 10, 0, startSecond + i)).toISOString();
    const r = await db.recordTransaction({ guildId, referenceId, outcome: i % 4 === 0 ? 'failed' : 'successful', processedAt });
    if (r.status !== 'recorded') throw new Error(`seed failed: ${r.status}`);
    ids.push(referenceId);
  }
  return ids;
}
