// The bot's in-memory copy of each shop's in-game purchase settings (the Gamepass Price Calculator).
// It is only a cache: the Worker stays stateless about changes and simply returns the saved settings on every sync. Whenever a sync
// arrives, the new values are compared with what is cached; identical values are a silent no-op, so a Worker restart or refresh can
// never look like a change. Nothing here is stored, sent anywhere or used for payments or transaction records.
import { normalizeInGamePurchases, sameInGamePurchases } from '../shared/inGamePurchases.js';

export function createPricingCache({ logger }) {
  const byGuild = new Map();
  let ready = false;

  /**
   * Take in one shop's configuration. Returns { changed, initial }:
   *   initial: first time this shop is seen (loading, not a change)   changed: the values really differ from the cache
   */
  function observe(guildId, config) {
    const next = normalizeInGamePurchases(config?.inGamePurchases);
    const previous = byGuild.get(guildId);
    if (previous && sameInGamePurchases(previous, next)) return { changed: false, initial: false };
    byGuild.set(guildId, next);
    if (!previous) return { changed: false, initial: true };
    logger.info('in-game purchase settings changed', { guildId, enabled: next.enabled, pricePerRobux: next.pricePerRobux });
    return { changed: true, initial: false };
  }

  return {
    observe,
    /** The first full load after a start is complete: from now on estimates can be trusted. */
    hydrate(shops) { for (const s of shops) observe(s.guildId, s.config); ready = true; },
    isReady: () => ready,
    /** The cached settings for a shop (defaults when none), or null while the first load has not finished. */
    get: (guildId) => (ready ? (byGuild.get(guildId) ?? normalizeInGamePurchases(null)) : null),
    forget: (guildId) => { byGuild.delete(guildId); },
  };
}
