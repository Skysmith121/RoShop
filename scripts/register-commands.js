// One-time (and after any change to worker/commands.js): publish RoShop's slash commands to Discord.
//   DISCORD_TOKEN=... DISCORD_CLIENT_ID=... node scripts/register-commands.js
// DISCORD_CLIENT_ID is the Application ID. Safe to run again; it replaces the global command list with the one in the code.
import { COMMANDS, registerCommands } from '../worker/commands.js';
import { createDiscordBotClient } from '../worker/discordRest.js';

const token = (process.env.DISCORD_TOKEN ?? '').trim();
const applicationId = (process.env.DISCORD_CLIENT_ID ?? '').trim();
if (!token || !/^\d{17,20}$/.test(applicationId)) {
  console.error('Set DISCORD_TOKEN (the bot token) and DISCORD_CLIENT_ID (the numeric Application ID).');
  process.exit(1);
}
const rest = createDiscordBotClient({ apiBase: process.env.DISCORD_API_BASE || 'https://discord.com/api/v10', token });
try {
  const done = await registerCommands({ rest, applicationId });
  console.log(`Registered ${done.length} command(s): ${done.map((c) => `/${c.name}`).join(', ')} (of ${COMMANDS.length} defined).`);
} catch (e) {
  console.error(`Could not register commands: ${e.message}${e.status ? ` (HTTP ${e.status}${e.code ? `, code ${e.code}` : ''})` : ''}`);
  process.exit(1);
}
