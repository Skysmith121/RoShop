// Routes Discord interactions to the right handler. Every custom ID is checked against a strict
// pattern, so malformed or forged IDs never reach the handlers.

const ORDER_BUTTON = /^rs:order:([a-z0-9_]{1,24})$/;
const TICKET_BUTTON = /^rs:t:(paid|verify|unpaid|success|fail|force|already|proof)$/;
const SERVICE_ID = /^[a-z0-9_]{1,24}$/;
const MODAL = /^rs:modal:[a-z0-9_]{1,24}$/;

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
        return;
      }
      if (interaction.isButton?.()) {
        const order = ORDER_BUTTON.exec(interaction.customId);
        if (order) { await tickets.startOrder(interaction, order[1]); return; }
        const action = TICKET_BUTTON.exec(interaction.customId);
        if (action) { await tickets.ticketButton(interaction, action[1]); return; }
        await reply(interaction, 'This button is no longer valid.');
        return;
      }
      if (interaction.isStringSelectMenu?.()) {
        const choice = interaction.values?.[0];
        if (interaction.customId === 'rs:svc' && typeof choice === 'string' && SERVICE_ID.test(choice)) { await tickets.startOrder(interaction, choice); return; }
        await reply(interaction, 'This menu is no longer valid.');
        return;
      }
      if (interaction.isModalSubmit?.()) {
        if (MODAL.test(interaction.customId)) { await tickets.submitOrder(interaction); return; }
        await reply(interaction, 'This form is no longer valid.');
      }
    } catch (e) {
      logger.error('interaction failed', { error: e, kind: interaction?.customId ?? interaction?.commandName });
      await reply(interaction, 'Something went wrong. Please try again.');
    }
  };
}
