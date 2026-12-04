// Routes Discord interactions to the right handler. Every custom ID is checked against a strict
// pattern, so malformed or forged IDs never reach the handlers.

const ORDER_BUTTON = /^rs:order:([a-z0-9_]{1,24})$/;
const TICKET_BUTTON = /^rs:t:(pay|submitproof|claim|review|verify|reject|startful|success|fail|force|already|paid|unpaid|proof)$/;
const DRAFT_BUTTON = /^rs:c:(ok|no|retry):([a-z2-7]{10})$/;
const REASON_MODAL = /^rs:r:(reject|cancel)$/;
const SERVICE_ID = /^[a-z0-9_]{1,24}$/;
const MODAL = /^rs:modal:[a-z0-9_]{1,24}(?::[a-z0-9_]{1,24})?$/;
const GAME_ID = /^[a-z0-9_]{1,24}$/;

export function createInteractionHandler({ djs, tickets, runtime, logger }) {
  const EPHEMERAL = djs.MessageFlags.Ephemeral;
  const reply = async (interaction, content) => {
    try { await (interaction.deferred || interaction.replied ? interaction.followUp({ content, flags: EPHEMERAL }) : interaction.reply({ content, flags: EPHEMERAL })); } catch { /* the interaction may have expired */ }
  };

  return async function onInteraction(interaction) {
    try {
      if (runtime.isDuplicate(interaction.id)) return;
      if (!interaction.guildId) {
        if (interaction.isRepliable?.()) await reply(interaction, 'RoShop only works inside a server.');
        return;
      }
      if (interaction.isAutocomplete?.()) { await tickets.qrAutocomplete(interaction); return; }
      if (interaction.isChatInputCommand?.()) {
        if (interaction.commandName === 'roshop-qr') await tickets.qrCommand(interaction);
        else if (interaction.commandName === 'cancel') await tickets.cancelCommand(interaction);
        return;
      }
      if (interaction.isButton?.()) {
        const order = ORDER_BUTTON.exec(interaction.customId);
        if (order) { await tickets.startOrder(interaction, order[1]); return; }
        const draft = DRAFT_BUTTON.exec(interaction.customId);
        if (draft) { await tickets.draftButton(interaction, draft[1], draft[2]); return; }
        const action = TICKET_BUTTON.exec(interaction.customId);
        if (action) { await tickets.ticketButton(interaction, action[1]); return; }
        await reply(interaction, 'This button is no longer valid.');
        return;
      }
      if (interaction.isStringSelectMenu?.()) {
        const choice = interaction.values?.[0];
        if (interaction.customId === 'rs:pay') { await tickets.selectPayment(interaction); return; }
        if (interaction.customId === 'rs:game' && typeof choice === 'string' && GAME_ID.test(choice)) { await tickets.selectGame(interaction, choice); return; }
        if (interaction.customId === 'rs:svc' && typeof choice === 'string' && SERVICE_ID.test(choice)) { await tickets.startOrder(interaction, choice); return; }
        await reply(interaction, 'This menu is no longer valid.');
        return;
      }
      if (interaction.isModalSubmit?.()) {
        const reason = REASON_MODAL.exec(interaction.customId);
        if (reason) { await tickets.reasonSubmit(interaction, reason[1]); return; }
        if (MODAL.test(interaction.customId)) { await tickets.submitOrder(interaction); return; }
        await reply(interaction, 'This form is no longer valid.');
      }
    } catch (e) {
      logger.error('interaction failed', { error: e, kind: interaction?.customId ?? interaction?.commandName });
      await reply(interaction, 'Something went wrong. Please try again.');
    }
  };
}
