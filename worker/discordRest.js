// Direct Discord REST calls from the Worker, authenticated as the bot (Authorization: Bot <DISCORD_TOKEN>).
// This replaces the old Render bot's discord.js REST traffic. Every call has a timeout, and a 429 is retried at most
// once and only when Discord asks for a short wait (a Worker invocation cannot afford to sit in a long queue).

export class DiscordRestError extends Error {
  constructor(status, code, message) {
    super(message ?? `Discord answered ${status}`);
    this.name = 'DiscordRestError';
    this.status = status;
    this.code = code ?? null; // Discord's own JSON error code, e.g. 10003 Unknown Channel, 50013 Missing Permissions
  }
}

const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));
export const MAX_429_WAIT_MS = 3000;

export function createDiscordBotClient({ apiBase, token, fetchImpl = globalThis.fetch, timeoutMs = 8000, sleep = sleepDefault }) {
  /** body: JSON object, or form: FormData (for file uploads). auth:false for interaction-token endpoints, which carry their own secret. */
  async function request(method, path, { body, form, query, auth = true, reason } = {}) {
    if (!token && auth) throw new DiscordRestError(0, 'no_token', 'DISCORD_TOKEN is not configured');
    const url = `${apiBase}${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
    const headers = {};
    if (auth) headers.authorization = `Bot ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (reason) headers['x-audit-log-reason'] = encodeURIComponent(String(reason).slice(0, 400));
    for (let attempt = 0; ; attempt += 1) {
      const res = await fetchImpl(url, { method, headers, body: form ?? (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 429 && attempt === 0) {
        let wait = Number(res.headers?.get?.('retry-after') ?? NaN);
        if (!Number.isFinite(wait)) { try { wait = Number((await res.json()).retry_after); } catch { wait = NaN; } }
        if (Number.isFinite(wait) && wait * 1000 <= MAX_429_WAIT_MS) { await sleep(Math.max(wait, 0) * 1000); continue; }
      }
      if (res.status === 204) return null;
      let json = null;
      try { json = await res.json(); } catch { /* an empty or non-JSON body */ }
      if (!res.ok) throw new DiscordRestError(res.status, json?.code, json?.message);
      return json;
    }
  }

  return {
    request,
    getGuild: (guildId) => request('GET', `/guilds/${guildId}`),
    getMessage: (channelId, messageId) => request('GET', `/channels/${channelId}/messages/${messageId}`),
    listMessages: (channelId, limit = 15) => request('GET', `/channels/${channelId}/messages`, { query: { limit: String(limit) } }),
    createMessage: (channelId, payload) => request('POST', `/channels/${channelId}/messages`, { body: payload }),
    /** payload goes in payload_json; files: [{ name, type, bytes }] */
    createMessageWithFiles: (channelId, payload, files) => {
      const form = new FormData();
      form.append('payload_json', JSON.stringify({ ...payload, attachments: files.map((f, i) => ({ id: i, filename: f.name })) }));
      files.forEach((f, i) => form.append(`files[${i}]`, new Blob([f.bytes], { type: f.type }), f.name));
      return request('POST', `/channels/${channelId}/messages`, { form });
    },
    deleteMessage: (channelId, messageId) => request('DELETE', `/channels/${channelId}/messages/${messageId}`),
    editMessage: (channelId, messageId, payload) => request('PATCH', `/channels/${channelId}/messages/${messageId}`, { body: payload }),
    createChannel: (guildId, payload, reason) => request('POST', `/guilds/${guildId}/channels`, { body: payload, reason }),
    deleteChannel: (channelId, reason) => request('DELETE', `/channels/${channelId}`, { reason }),
    /** Set one permission overwrite (type 0 = role, 1 = member). allow/deny are permission bit strings. */
    setOverwrite: (channelId, id, overwrite, reason) => request('PUT', `/channels/${channelId}/permissions/${id}`, { body: overwrite, reason }),
    /** The bot's own application: its `flags` say whether the Message Content intent is switched on in the Developer Portal. */
    getApplication: () => request('GET', '/applications/@me'),
    getChannel: (channelId) => request('GET', `/channels/${channelId}`),
    listGuildChannels: (guildId) => request('GET', `/guilds/${guildId}/channels`),
    listGuildRoles: (guildId) => request('GET', `/guilds/${guildId}/roles`),
    getMember: (guildId, userId) => request('GET', `/guilds/${guildId}/members/${userId}`),
    /** Replace a channel's settings; sending permission_overwrites replaces the whole list. */
    modifyChannel: (channelId, payload, reason) => request('PATCH', `/channels/${channelId}`, { body: payload, reason }),
    listChannelWebhooks: (channelId) => request('GET', `/channels/${channelId}/webhooks`),
    createWebhook: (channelId, payload, reason) => request('POST', `/channels/${channelId}/webhooks`, { body: payload, reason }),
    getWebhook: (webhookId) => request('GET', `/webhooks/${webhookId}`),
    deleteWebhook: (webhookId, reason) => request('DELETE', `/webhooks/${webhookId}`, { reason }),
    /** Edit the reply to an interaction (valid for 15 minutes after it). */
    editOriginal: (applicationId, interactionToken, payload) =>
      request('PATCH', `/webhooks/${applicationId}/${interactionToken}/messages/@original`, { body: payload, auth: false }),
    followup: (applicationId, interactionToken, payload) =>
      request('POST', `/webhooks/${applicationId}/${interactionToken}`, { body: payload, auth: false }),
    /** Replace the application's global slash commands (used by scripts/register-commands.js). */
    putGlobalCommands: (applicationId, commands) => request('PUT', `/applications/${applicationId}/commands`, { body: commands }),
  };
}
