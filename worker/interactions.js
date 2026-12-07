// POST /discord: Discord HTTP Interactions.
//
// Every request is checked with Discord's Ed25519 signature BEFORE anything else happens. A handler returns the initial
// answer straight away (a modal, a deferred reply, a deferred update) and does any slow work after that in ctx.waitUntil(),
// finishing through the interaction token. Discord allows 3 seconds for that first answer; nothing slow runs before it.

import { HttpError, jsonResponse, readText } from './http.js';

export const MAX_SKEW_SECONDS = 300; // a signed request older (or newer) than this is refused, so a captured one cannot be replayed later
const MAX_BODY = 256 * 1024;
const DEDUPE_MS = 15 * 60_000; // an interaction token lives 15 minutes; the same interaction id is never handled twice in that time

export const T = Object.freeze({ PING: 1, COMMAND: 2, COMPONENT: 3, AUTOCOMPLETE: 4, MODAL: 5 });
export const R = Object.freeze({ PONG: 1, MESSAGE: 4, DEFER_MESSAGE: 5, DEFER_UPDATE: 6, UPDATE_MESSAGE: 7, AUTOCOMPLETE: 8, MODAL: 9 });
export const EPHEMERAL = 64;

/** Ready-made first answers. */
export const say = (content) => ({ type: R.MESSAGE, data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
export const deferEphemeral = () => ({ type: R.DEFER_MESSAGE, data: { flags: EPHEMERAL } });
export const deferUpdate = () => ({ type: R.DEFER_UPDATE });
export const choices = (list) => ({ type: R.AUTOCOMPLETE, data: { choices: list } });
/** A private message with full content (embeds, buttons, menus): `api` is a Discord API body, e.g. from toApi(). */
export const ephemeral = (api) => ({ type: R.MESSAGE, data: { ...api, flags: EPHEMERAL } });
/** Replace the message the pressed button or menu sits on. */
export const updateMessage = (api) => ({ type: R.UPDATE_MESSAGE, data: api });
/** Open a form. `data` is the modal JSON. */
export const showModal = (data) => ({ type: R.MODAL, data });

const hexToBytes = (hex) => {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

// Workers and Node both support WebCrypto Ed25519; older Workers runtimes only know it as NODE-ED25519, so both names are tried once.
const ALGORITHMS = [{ name: 'Ed25519' }, { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' }];
const keyCache = new Map(); // public key hex -> Promise<{ key, algorithm }>

function loadKey(publicKeyHex) {
  if (!keyCache.has(publicKeyHex)) {
    keyCache.set(publicKeyHex, (async () => {
      const raw = hexToBytes(publicKeyHex);
      if (!raw || raw.length !== 32) throw new Error('bad public key');
      let last;
      for (const algorithm of ALGORITHMS) {
        try { return { key: await globalThis.crypto.subtle.importKey('raw', raw, algorithm, false, ['verify']), algorithm }; } catch (e) { last = e; }
      }
      throw last;
    })().catch((e) => { keyCache.delete(publicKeyHex); throw e; }));
  }
  return keyCache.get(publicKeyHex);
}

/** true only for a genuine Discord signature over (timestamp + body). Never throws. */
export async function verifySignature({ publicKey, signature, timestamp, body }) {
  try {
    const sig = hexToBytes(signature);
    if (!sig || sig.length !== 64 || typeof timestamp !== 'string' || timestamp === '') return false;
    const { key, algorithm } = await loadKey(publicKey);
    return await globalThis.crypto.subtle.verify(algorithm, key, sig, new TextEncoder().encode(timestamp + body));
  } catch { return false; }
}

/** The person who pressed a button or ran a command, as Discord states it in the payload. Roles come with it, no lookup needed. */
export const actorOf = (interaction) => ({ userId: interaction.member?.user?.id ?? interaction.user?.id ?? null, roles: interaction.member?.roles ?? [], permissions: interaction.member?.permissions ?? '0' });

/**
 * handlers: {
 *   commands:     { [name]: (interaction, tools) => response },
 *   autocomplete: { [name]: (interaction, tools) => response },
 *   component:    (interaction, tools) => response | undefined   // buttons and select menus, routed by custom_id
 *   modal:        (interaction, tools) => response | undefined
 * }
 * tools: { ctx, rest, db, config, logger, background(promise) }
 */
export function createInteractionEndpoint({ config, db, rest, logger, handlers = {}, now = () => Date.now() }) {
  const stamp = (ctx, kind, code) => {
    const p = db.endpoint.stamp(kind, code).catch((e) => logger.warn('could not record endpoint status', { error: e }));
    ctx?.waitUntil?.(p);
  };

  async function handle(request, ctx) {
    if (!config.discordPublicKey) return jsonResponse(503, { error: 'not_configured', message: 'DISCORD_PUBLIC_KEY is not set on the Worker.' });
    if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed');

    const signature = request.headers.get('x-signature-ed25519');
    const timestamp = request.headers.get('x-signature-timestamp');
    const body = await readText(request, MAX_BODY);
    const fresh = /^\d{9,12}$/.test(timestamp ?? '') && Math.abs(now() / 1000 - Number(timestamp)) <= MAX_SKEW_SECONDS;
    if (!fresh || !(await verifySignature({ publicKey: config.discordPublicKey, signature, timestamp, body }))) {
      stamp(ctx, 'error', 'bad_signature');
      return jsonResponse(401, { error: 'invalid_signature' });
    }

    let interaction;
    try { interaction = JSON.parse(body); } catch { return jsonResponse(400, { error: 'invalid_json' }); }
    if (!interaction || typeof interaction !== 'object' || !Number.isInteger(interaction.type)) return jsonResponse(400, { error: 'invalid_interaction' });

    if (interaction.type === T.PING) { stamp(ctx, 'ping'); return jsonResponse(200, { type: R.PONG }); }

    // Discord can deliver the same interaction twice (for example after a slow answer). The second one is ignored.
    try {
      if (!(await db.sessions.useNonce(`i:${interaction.id}`, now() + DEDUPE_MS))) return jsonResponse(200, answerFor(interaction.type, say('That was already handled.')));
    } catch (e) { logger.warn('interaction de-duplication unavailable', { error: e }); } // the database being down must not drop a real click
    stamp(ctx, 'interaction');

    const tools = { ctx, rest, db, config, logger, background: (promise) => ctx?.waitUntil?.(promise.catch((e) => logger.error('background work failed', { error: e }))) };
    try {
      const response = await route(interaction, tools);
      return jsonResponse(200, response ?? answerFor(interaction.type, say('That action is not available right now.')));
    } catch (e) {
      logger.error('interaction failed', { type: interaction.type, name: interaction.data?.name, error: e });
      stamp(ctx, 'error', 'handler_failed');
      return jsonResponse(200, answerFor(interaction.type, say('Something went wrong. Nothing was changed. Please try again.')));
    }
  }

  /** An autocomplete or modal-less type cannot show a message, so a refusal there is an empty answer. */
  function answerFor(type, message) {
    return type === T.AUTOCOMPLETE ? choices([]) : message;
  }

  async function route(interaction, tools) {
    const name = interaction.data?.name;
    switch (interaction.type) {
      case T.COMMAND: return handlers.commands?.[name]?.(interaction, tools);
      case T.AUTOCOMPLETE: return (await handlers.autocomplete?.[name]?.(interaction, tools)) ?? choices([]);
      case T.COMPONENT: return handlers.component?.(interaction, tools);
      case T.MODAL: return handlers.modal?.(interaction, tools);
      default: return undefined;
    }
  }

  return { handle };
}
