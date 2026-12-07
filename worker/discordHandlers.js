// What the Worker does for each Discord command. /roshop-qr lives here; /cancel, buttons, menus and forms come from the ticket service.

import { choices, deferEphemeral, say } from './interactions.js';
import { liveOwnerId } from './tickets.js';

const QR_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_QR_BYTES = 5 * 1024 * 1024;
const CDN_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']); // only Discord's own file hosts are ever downloaded from
const NO_MENTIONS = { parse: [] };

const optionOf = (interaction, name) => interaction.data?.options?.find((o) => o.name === name);

export { liveOwnerId };

/** tickets: the ticket service (worker/tickets.js). Without it, buttons, forms and /cancel answer "not available yet". */
export function createDiscordHandlers({ db, rest, logger, fetchImpl = globalThis.fetch, tickets = null }) {
  const userOf = (i) => i.member?.user?.id ?? null;

  async function qrAutocomplete(interaction) {
    const guildId = interaction.guild_id;
    if (!guildId || !userOf(interaction)) return choices([]);
    const [shop, owner] = await Promise.all([db.getShop(guildId), liveOwnerId(rest, guildId)]);
    if (!shop || owner !== userOf(interaction)) return choices([]);
    const typed = String(optionOf(interaction, 'method')?.value ?? '').toLowerCase();
    return choices(shop.config.paymentMethods.filter((m) => m.label.toLowerCase().includes(typed)).slice(0, 25).map((m) => ({ name: m.label.slice(0, 100), value: m.id })));
  }

  /** The first answer is immediate; the owner check, download, upload and saving all happen after it. */
  function qrCommand(interaction, { background }) {
    background(runQr(interaction));
    return deferEphemeral();
  }

  async function runQr(interaction) {
    const finish = (content) => rest.editOriginal(interaction.application_id, interaction.token, { content, allowed_mentions: NO_MENTIONS });
    const guildId = interaction.guild_id;
    let posted = null;
    try {
      if (!guildId) return await finish('Use this command in a server.');
      const owner = await liveOwnerId(rest, guildId);
      if (owner === null) return await finish('Could not confirm who owns this server right now. Nothing was changed. Please try again in a moment.');
      // Changing a payment QR is sensitive. In the dashboard it needs a recent login; Discord has no such step, so only the owner may do it here.
      if (owner !== userOf(interaction)) return await finish('Only the server owner can upload payment QR codes.');
      const shop = await db.getShop(guildId);
      if (!shop) return await finish('This server has not been set up in the RoShop dashboard yet.');
      const method = shop.config.paymentMethods.find((m) => m.id === optionOf(interaction, 'method')?.value);
      if (!method) return await finish('Choose one of the payment methods from the list. Add methods in the dashboard first.');
      const attachment = interaction.data.resolved?.attachments?.[optionOf(interaction, 'image')?.value];
      const type = String(attachment?.content_type ?? '').split(';')[0];
      let host = '';
      try { host = new URL(attachment?.url).hostname; } catch { /* no usable URL */ }
      if (!attachment || !QR_TYPES.has(type) || !(attachment.size <= MAX_QR_BYTES) || !CDN_HOSTS.has(host)) return await finish('Please upload a PNG, JPG, WEBP or GIF image under 5 MB.');

      const res = await fetchImpl(attachment.url, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`download failed (${res.status})`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length === 0 || bytes.length > MAX_QR_BYTES) throw new Error('bad size');

      const channelId = shop.config.ticket.paymentChannelId;
      posted = await rest.createMessageWithFiles(channelId, { content: `QR code for **${method.label}**`, allowed_mentions: NO_MENTIONS }, [{ name: String(attachment.filename ?? 'qr.png').slice(0, 100), type, bytes }]);
      const previous = method.qr;
      method.qr = { channelId, messageId: posted.id };
      if (!(await db.updateShopConfig(guildId, shop.config))) throw new Error('shop missing');
      posted = null; // saved: from here on it must not be deleted
      if (previous && previous.messageId !== method.qr.messageId) await rest.deleteMessage(previous.channelId, previous.messageId).catch(() => {});
      await finish(`Saved the QR code for **${method.label}**. New tickets will show it.`);
    } catch (e) {
      logger.error('qr upload failed', { error: e });
      if (posted) await rest.deleteMessage(posted.channel_id ?? '', posted.id).catch(() => {});
      await finish('Could not save the QR code. Nothing was changed; please try again.').catch(() => {});
    }
  }

  const notYet = () => say('This is being moved and is not available yet. Nothing was changed.');

  return {
    commands: { 'roshop-qr': qrCommand, cancel: tickets ? tickets.cancelCommand : notYet },
    autocomplete: { 'roshop-qr': qrAutocomplete },
    component: tickets ? tickets.component : notYet,
    modal: tickets ? tickets.modal : notYet,
  };
}
