// A small in-memory imitation of the parts of discord.js that RoShop uses. It lets tests drive the
// bot end to end. It reflects MY understanding of the discord.js API, not the real library, so
// passing tests here do not prove the real library accepts every call.

let seq = 100000000000000000n;
export const nextId = () => String((seq += 1n));

class Builder {
  constructor() { this.data = {}; }
  toJSON() { return structuredClone(this.data); }
}
const chain = (cls, names) => { for (const [method, key] of names) cls.prototype[method] = function set(v) { this.data[key] = v; return this; }; };

export function createFakeDjs() {
  class EmbedBuilder extends Builder {
    constructor() { super(); this.data.fields = []; }
    addFields(...f) { this.data.fields.push(...f.flat()); return this; }
  }
  chain(EmbedBuilder, [['setTitle', 'title'], ['setDescription', 'description'], ['setColor', 'color'], ['setFooter', 'footer']]);
  EmbedBuilder.prototype.setImage = function setImage(url) { this.data.image = { url }; return this; };
  EmbedBuilder.prototype.setThumbnail = function setThumbnail(url) { this.data.thumbnail = { url }; return this; };
  class ActionRowBuilder extends Builder {
    constructor() { super(); this.data.components = []; }
    addComponents(...c) { this.data.components.push(...c.flat().map((x) => x.toJSON())); return this; }
  }
  class ButtonBuilder extends Builder {}
  chain(ButtonBuilder, [['setCustomId', 'custom_id'], ['setLabel', 'label'], ['setStyle', 'style'], ['setDisabled', 'disabled']]);
  class StringSelectMenuBuilder extends Builder { addOptions(o) { this.data.options = [...(this.data.options ?? []), ...[o].flat()]; return this; } }
  chain(StringSelectMenuBuilder, [['setCustomId', 'custom_id'], ['setPlaceholder', 'placeholder']]);
  class ModalBuilder extends Builder {
    constructor() { super(); this.data.components = []; }
    addComponents(...c) { this.data.components.push(...c.flat().map((x) => x.toJSON())); return this; }
  }
  chain(ModalBuilder, [['setCustomId', 'custom_id'], ['setTitle', 'title']]);
  class TextInputBuilder extends Builder {}
  chain(TextInputBuilder, [['setCustomId', 'custom_id'], ['setLabel', 'label'], ['setStyle', 'style'], ['setRequired', 'required'], ['setMaxLength', 'max_length'], ['setMinLength', 'min_length'], ['setPlaceholder', 'placeholder']]);
  class AttachmentBuilder { constructor(buffer, opts) { this.attachment = buffer; this.name = opts?.name; } }
  class SlashCommandBuilder extends Builder {
    constructor() { super(); this.data.options = []; }
    addStringOption(fn) { const opt = optionBuilder('string'); fn(opt); this.data.options.push(opt.toJSON()); return this; }
    addAttachmentOption(fn) { const opt = optionBuilder('attachment'); fn(opt); this.data.options.push(opt.toJSON()); return this; }
    setName(n) { this.data.name = n; return this; }
    setDescription(d) { this.data.description = d; return this; }
    setDefaultMemberPermissions(p) { this.data.default_member_permissions = String(p); return this; }
    setDMPermission(v) { this.data.dm_permission = v; return this; }
  }
  const optionBuilder = (type) => {
    const o = new Builder(); o.data.type = type;
    o.setName = (v) => { o.data.name = v; return o; }; o.setDescription = (v) => { o.data.description = v; return o; };
    o.setRequired = (v) => { o.data.required = v; return o; }; o.setAutocomplete = (v) => { o.data.autocomplete = v; return o; };
    return o;
  };
  return {
    EmbedBuilder, ActionRowBuilder, ButtonBuilder, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, AttachmentBuilder, SlashCommandBuilder,
    ButtonStyle: { Primary: 1, Secondary: 2, Success: 3, Danger: 4 },
    TextInputStyle: { Short: 1, Paragraph: 2 },
    ChannelType: { GuildText: 0, GuildCategory: 4 },
    PermissionFlagsBits: { Administrator: 8n, ManageGuild: 32n, ViewChannel: 1024n, SendMessages: 2048n, EmbedLinks: 16384n, AttachFiles: 32768n, ReadMessageHistory: 65536n, ManageChannels: 16n, ManageRoles: 268435456n, ManageWebhooks: 536870912n },
    WebhookType: { Incoming: 1 },
    MessageFlags: { Ephemeral: 64 },
    GatewayIntentBits: { Guilds: 1, GuildMessages: 512, MessageContent: 32768 },
    Events: { GuildCreate: 'guildCreate', GuildDelete: 'guildDelete', ChannelCreate: 'channelCreate', ChannelUpdate: 'channelUpdate', ChannelDelete: 'channelDelete', RoleCreate: 'roleCreate', RoleUpdate: 'roleUpdate', RoleDelete: 'roleDelete', ClientReady: 'ready', InteractionCreate: 'interactionCreate', ShardReady: 'shardReady', ShardResume: 'shardResume', ShardReconnecting: 'shardReconnecting', ShardDisconnect: 'shardDisconnect', ShardError: 'shardError', Error: 'error', Invalidated: 'invalidated' },
  };
}

const jsonOf = (x) => (x?.toJSON ? x.toJSON() : x);

export function createFakeWorld({ guildId, ownerId, botId = '888888888888888888', djs = createFakeDjs() }) {
  const world = { djs, guildId, ownerId, botId, files: new Map(), deleted: [], channels: new Map(), interactions: [], handlers: {}, loginCalls: 0, loginPlan: [], members: new Map(), webhooks: new Map(), noManageWebhooks: false, everyoneCanView: false };

  class FakeMessage {
    constructor(channel, payload) {
      this.id = nextId(); this.channelId = channel.id; this.channel = channel; this.author = { id: payload.authorId ?? botId };
      this.attachments = new Map(); this.edits = 0;
      this.apply(payload);
      (payload.files ?? []).forEach((f, i) => { const url = `https://cdn.fake/${this.id}/${i}/${f.name}`; world.files.set(url, { buffer: f.attachment, contentType: /\.png$/.test(f.name) ? 'image/png' : 'image/jpeg' }); this.attachments.set(String(i), { url, name: f.name, contentType: world.files.get(url).contentType }); });
      for (let i = 0; i < (payload.attachmentCount ?? 0); i += 1) this.attachments.set(String(100 + i), { url: `https://cdn.fake/user/${this.id}/${i}`, name: `proof${i}.png`, contentType: 'image/png' });
      this.attachments.first = function first() { return [...this.values()][0]; };
    }
    apply(p) {
      if (p.content !== undefined) this.content = p.content;
      if (p.embeds) this.embeds = p.embeds.map(jsonOf);
      if (p.components) this.components = p.components.map(jsonOf);
      this.allowedMentions = p.allowedMentions;
    }
    async edit(p) { if (this.gone) throw Object.assign(new Error('Unknown Message'), { code: 10008 }); this.apply(p); this.edits += 1; return this; }
    async delete() { this.gone = true; this.channel.msgs.delete(this.id); }
  }

  class FakeChannel {
    constructor(guild, opts) {
      Object.assign(this, { id: nextId(), guild, name: opts.name, type: opts.type, topic: opts.topic ?? null, parentId: opts.parent ?? null, overwrites: opts.permissionOverwrites ?? [] });
      this.msgs = new Map(); this.sent = [];
      this.messages = {
        fetch: async (arg) => {
          if (typeof arg === 'string') { const m = this.msgs.get(arg); if (!m) throw Object.assign(new Error('Unknown Message'), { code: 10008 }); return m; }
          let all = [...this.msgs.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1)); // newest first, like Discord
          if (arg?.before) all = all.filter((m) => BigInt(m.id) < BigInt(arg.before));
          all = all.slice(0, arg?.limit ?? 50);
          this.fetchedPages = (this.fetchedPages ?? 0) + 1;
          const col = new Map(all.map((m) => [m.id, m]));
          col.first = () => all[0];
          return col;
        },
      };
      this.permissionOverwrites = {
        edit: async (id, perms) => { this.overwrites = [...this.overwrites.filter((o) => o.id !== id), { id, edited: perms }]; },
        set: async (list) => { this.overwrites = list; },
      };
    }
    async send(payload) { const m = new FakeMessage(this, payload); this.msgs.set(m.id, m); this.sent.push(m); return m; }
    /** A message written by a person (for example a customer uploading a payment screenshot). */
    async postAs(authorId, payload = {}) { const m = new FakeMessage(this, { ...payload, authorId }); this.msgs.set(m.id, m); return m; }
    async fetchWebhooks() { return new Map([...world.webhooks.values()].filter((h) => h.channelId === this.id).map((h) => [h.id, h])); }
    async createWebhook({ name }) { const h = makeHook(this, name, botId); world.webhooks.set(h.id, h); return h; }
    async setTopic(t) { this.topic = t; return this; }
    async delete() { world.deleted.push(this.id); this.guild.channels.cache.delete(this.id); world.channels.delete(this.id); }
    permissionsFor(who) {
      const P = djs.PermissionFlagsBits;
      if (who?.id === guildId) return { has: (bit) => (bit === P.ViewChannel ? world.everyoneCanView : false) }; // @everyone
      return { has: (bit) => !(bit === P.ManageWebhooks && world.noManageWebhooks) };
    }
  }
  const makeHook = (channel, name, applicationId) => {
    const h = { id: nextId(), name, type: 1, channelId: channel.id, guildId, applicationId, token: `tok_${nextId()}_abcdefghijklmnop` };
    h.delete = async () => { world.webhooks.delete(h.id); };
    return h;
  };

  const guild = {
    id: guildId, ownerId, name: 'Fake Guild',
    roles: { cache: new Map(), everyone: { id: guildId } },
    members: {
      me: { id: botId },
      fetchMe: async () => ({ id: botId }),
      fetch: async (id) => {
        const m = world.members.get(id);
        if (!m) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return { id, roles: { cache: new Map(m.roles.map((r) => [r, { id: r }])) } };
      },
    },
    channels: {
      cache: new Map(),
      fetch: async () => guild.channels.cache,
      create: async (opts) => {
        if (world.failChannelCreate) { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); }
        const c = new FakeChannel(guild, opts);
        guild.channels.cache.set(c.id, c); world.channels.set(c.id, c); return c;
      },
    },
  };
  guild.roles.cache.keys = Map.prototype.keys;

  const makeClient = () => {
    const handlers = {};
    const c = {
      user: { id: botId },
      guilds: { cache: new Map([[guildId, guild]]) },
      channels: { cache: world.channels, fetch: async (id) => { const ch = world.channels.get(id); if (!ch) throw Object.assign(new Error('Unknown Channel'), { code: 10003 }); return ch; } },
      application: { id: botId, commands: { set: async (cmds) => { world.commands = cmds; } } },
      fetchWebhook: async (id) => { const h = world.webhooks.get(id); if (!h) throw Object.assign(new Error('Unknown Webhook'), { code: 10015 }); return h; },
      ws: { ping: 42 },
      on(name, fn) { (handlers[name] ??= []).push(fn); return c; },
      once(name, fn) { (handlers[name] ??= []).push(fn); return c; },
      emit(name, ...args) { (handlers[name] ?? []).forEach((fn) => fn(...args)); },
      async login() {
        world.loginCalls += 1;
        const next = world.loginPlan.shift();
        if (next) throw next;
      },
      async destroy() { world.destroyed = true; },
      isReady: () => true,
    };
    return c;
  };
  const client = makeClient();

  let ix = 0;
  /** Build a fake interaction. kind: button | select | modal | command | autocomplete */
  function interaction({ kind, userId, roleIds = [], admin = false, customId, values, fields = {}, channelId = null, options = {}, inGuild = true, id }) {
    const calls = [];
    const me = {
      id: id ?? `ix-${++ix}`, guildId: inGuild ? guildId : null, guild: inGuild ? guild : null, channelId, customId, values, commandName: options.commandName,
      user: { id: userId }, member: { roles: { cache: new Map(roleIds.map((r) => [r, { id: r }])) } },
      get channel() { return world.channels.get(channelId); },
      memberPermissions: { has: (bit) => admin && bit === 8n },
      deferred: false, replied: false, calls,
      isAutocomplete: () => kind === 'autocomplete', isChatInputCommand: () => kind === 'command', isButton: () => kind === 'button',
      isStringSelectMenu: () => kind === 'select', isModalSubmit: () => kind === 'modal', isRepliable: () => true,
      fields: { getTextInputValue: (k) => { if (!(k in fields)) throw new Error('Component not found'); return fields[k]; } },
      options: { getString: (k) => options[k], getAttachment: (k) => options[k], getFocused: () => options.focused ?? '' },
      async reply(p) { me.replied = true; calls.push(['reply', p]); },
      async deferReply(p) { me.deferred = true; calls.push(['deferReply', p]); },
      async editReply(p) { calls.push(['editReply', p]); },
      async followUp(p) { calls.push(['followUp', p]); },
      async deferUpdate() { me.deferred = true; calls.push(['deferUpdate']); },
      async showModal(m) { calls.push(['showModal', m.toJSON()]); },
      async respond(choices) { calls.push(['respond', choices]); },
    };
    world.interactions.push(me);
    return me;
  }
  const said = (i) => i.calls.filter(([k]) => ['reply', 'followUp', 'editReply'].includes(k)).map(([, p]) => p.content ?? '').join(' | ');

  return { world, client, makeClient, guild, FakeChannel, interaction, said, djs };
}
