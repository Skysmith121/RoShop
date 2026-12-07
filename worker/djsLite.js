// Just enough of discord.js's message builders to run bot/discord/ui.js unchanged on the Worker, producing plain Discord API JSON.
// (ui.js is handed its builder library, so the ticket cards, buttons and forms look exactly as they did on the Render bot.)

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const json = (v) => (v && typeof v.toJSON === 'function' ? v.toJSON() : v);
const list = (a) => (a.length === 1 && Array.isArray(a[0]) ? a[0] : a);

class EmbedBuilder {
  constructor() { this.d = { fields: [] }; }
  setTitle(t) { this.d.title = t; return this; }
  setDescription(t) { this.d.description = t; return this; }
  setColor(c) { this.d.color = c; return this; }
  setFooter(f) { this.d.footer = f; return this; }
  setThumbnail(url) { this.d.thumbnail = { url }; return this; }
  setImage(url) { this.d.image = { url }; return this; }
  addFields(...f) { this.d.fields.push(...list(f)); return this; }
  toJSON() { return clean({ ...this.d, fields: this.d.fields.length ? this.d.fields : undefined }); }
}
class ButtonBuilder {
  constructor() { this.d = { type: 2 }; }
  setCustomId(v) { this.d.custom_id = v; return this; }
  setLabel(v) { this.d.label = v; return this; }
  setStyle(v) { this.d.style = v; return this; }
  toJSON() { return { ...this.d }; }
}
class StringSelectMenuBuilder {
  constructor() { this.d = { type: 3, options: [] }; }
  setCustomId(v) { this.d.custom_id = v; return this; }
  setPlaceholder(v) { this.d.placeholder = v; return this; }
  addOptions(...o) { this.d.options.push(...list(o)); return this; }
  toJSON() { return { ...this.d }; }
}
class TextInputBuilder {
  constructor() { this.d = { type: 4 }; }
  setCustomId(v) { this.d.custom_id = v; return this; }
  setLabel(v) { this.d.label = v; return this; }
  setRequired(v) { this.d.required = v; return this; }
  setStyle(v) { this.d.style = v; return this; }
  setMaxLength(v) { this.d.max_length = v; return this; }
  setMinLength(v) { this.d.min_length = v; return this; }
  setPlaceholder(v) { this.d.placeholder = v; return this; }
  toJSON() { return { ...this.d }; }
}
class ActionRowBuilder {
  constructor() { this.c = []; }
  addComponents(...c) { this.c.push(...list(c)); return this; }
  toJSON() { return { type: 1, components: this.c.map(json) }; }
}
class ModalBuilder {
  constructor() { this.d = {}; this.rows = []; }
  setCustomId(v) { this.d.custom_id = v; return this; }
  setTitle(v) { this.d.title = v; return this; }
  addComponents(...r) { this.rows.push(...list(r)); return this; }
  toJSON() { return { ...this.d, components: this.rows.map(json) }; }
}

export const djsLite = Object.freeze({
  EmbedBuilder, ButtonBuilder, StringSelectMenuBuilder, TextInputBuilder, ActionRowBuilder, ModalBuilder,
  ButtonStyle: Object.freeze({ Primary: 1, Secondary: 2, Success: 3, Danger: 4 }),
  TextInputStyle: Object.freeze({ Short: 1, Paragraph: 2 }),
});

/** A ui.js message ({ content, embeds, components, allowedMentions }) as a Discord API body. */
export function toApi(message) {
  const { embeds, components, allowedMentions, files, ...rest } = message;
  return clean({ ...rest, embeds: embeds?.map(json), components: components?.map(json), allowed_mentions: allowedMentions });
}
/** A modal builder as the body of a "show modal" response. */
export const modalData = (modal) => json(modal);
