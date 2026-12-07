// Slash command definitions as plain Discord JSON (no discord.js). Registered once with scripts/register-commands.js.
// Both are owner-only. Discord hides them from people without Manage Server, and the handlers re-check the real owner.

const MANAGE_GUILD = String(1 << 5);
const STRING = 3;
const ATTACHMENT = 11;

export const COMMANDS = Object.freeze([
  {
    name: 'roshop-qr', type: 1, contexts: [0], default_member_permissions: MANAGE_GUILD,
    description: 'Server owner only: upload a payment QR code for a payment method',
    options: [
      { type: STRING, name: 'method', description: 'Payment method', required: true, autocomplete: true },
      { type: ATTACHMENT, name: 'image', description: 'QR code image (PNG, JPG, WEBP or GIF, max 5 MB)', required: true },
    ],
  },
  {
    name: 'cancel', type: 1, contexts: [0], default_member_permissions: MANAGE_GUILD,
    description: 'Server owner only: cancel the order in this ticket, even if staff have claimed it',
    options: [{ type: STRING, name: 'reason', description: 'Why the order is cancelled (shown to the customer)', required: true, max_length: 300 }],
  },
]);

export const registerCommands = ({ rest, applicationId }) => rest.putGlobalCommands(applicationId, COMMANDS);
