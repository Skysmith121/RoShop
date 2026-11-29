// Slash commands. QR codes are uploaded through a command so the image goes straight to the bot as a
// command option. Only the server owner may use it (changing a payment QR is a sensitive change, and
// Discord has no equivalent of the dashboard's recent-login check).

export function buildCommands(djs) {
  const qr = new djs.SlashCommandBuilder()
    .setName('roshop-qr')
    .setDescription('Server owner only: upload a payment QR code for a payment method')
    .addStringOption((o) => o.setName('method').setDescription('Payment method').setRequired(true).setAutocomplete(true))
    .addAttachmentOption((o) => o.setName('image').setDescription('QR code image (PNG, JPG, WEBP or GIF, max 5 MB)').setRequired(true))
    .setDefaultMemberPermissions(djs.PermissionFlagsBits.ManageGuild)
    .setDMPermission(false);
  return [qr.toJSON()];
}

export async function registerCommands(client, djs) {
  await client.application.commands.set(buildCommands(djs));
}
