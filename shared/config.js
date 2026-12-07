// Environment loading and validation. Errors name the variable, never its value.

export class ConfigError extends Error {
  constructor(problems) {
    super(`Invalid configuration:\n - ${problems.join('\n - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

function reader(env, problems) {
  const isProd = env.NODE_ENV === 'production';
  const str = (name, { required = true, min = 1, fallback } = {}) => {
    const v = (env[name] ?? '').trim();
    if (!v) { if (required && fallback === undefined) problems.push(`${name} is required`); return fallback ?? ''; }
    if (v.length < min) problems.push(`${name} is too short (at least ${min} characters)`);
    return v;
  };
  const url = (name, { required = true } = {}) => {
    const v = str(name, { required });
    if (!v) return '';
    try {
      const u = new URL(v);
      if (isProd && u.protocol !== 'https:') problems.push(`${name} must use https in production`);
      if (!['http:', 'https:'].includes(u.protocol)) problems.push(`${name} must be an http(s) URL`);
      return u.origin;
    } catch { problems.push(`${name} is not a valid URL`); return ''; }
  };
  const port = () => {
    const raw = (env.PORT ?? '3000').trim();
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 65535) { problems.push('PORT must be a number between 0 and 65535'); return 3000; }
    return n;
  };
  const bool = (name, fallback = false) => {
    const v = (env[name] ?? '').trim().toLowerCase();
    return v === '' ? fallback : ['1', 'true', 'yes'].includes(v);
  };
  return { str, url, port, bool, isProd };
}

export function loadBotConfig(env = process.env) {
  const problems = [];
  const r = reader(env, problems);
  const cfg = {
    isProduction: r.isProd,
    port: r.port(),
    logLevel: r.str('LOG_LEVEL', { required: false, fallback: 'info' }),
    discordToken: r.str('DISCORD_BOT_TOKEN', { min: 30 }),
    dashboardUrl: r.url('DASHBOARD_URL'),
    botToDashboardSecret: r.str('BOT_TO_DASHBOARD_SECRET', { min: 32 }),
    allowOwnerSelfResolve: r.bool('ALLOW_OWNER_SELF_RESOLVE', false),
    // Message Content is needed to see payment-proof attachments. If Discord rejects the intent the
    // bot reconnects without it and reports detection as unavailable.
    requestMessageContent: r.bool('REQUEST_MESSAGE_CONTENT', true),
    botVersion: r.str('BOT_VERSION', { required: false, fallback: 'dev' }),
  };
  if (problems.length) throw new ConfigError(problems);
  return Object.freeze(cfg);
}

/** The Worker receives its settings as bindings (env), not process.env. */
export function loadWorkerConfig(env) {
  const problems = [];
  const r = reader({ ...env, PORT: '3000' }, problems);
  const cfg = {
    isProduction: r.isProd,
    logLevel: r.str('LOG_LEVEL', { required: false, fallback: 'info' }),
    baseUrl: r.url('BASE_URL'),
    discordClientId: r.str('DISCORD_CLIENT_ID'),
    discordClientSecret: r.str('DISCORD_CLIENT_SECRET', { min: 20 }),
    discordApiBase: r.str('DISCORD_API_BASE', { required: false, fallback: 'https://discord.com/api/v10' }),
    botToDashboardSecret: r.str('BOT_TO_DASHBOARD_SECRET', { min: 32 }),
    // Discord HTTP Interactions. Optional while the old Render bot still exists: without them POST /discord answers 503.
    discordToken: r.str('DISCORD_TOKEN', { required: false, min: 30, fallback: '' }),
    discordPublicKey: r.str('DISCORD_PUBLIC_KEY', { required: false, fallback: '' }).toLowerCase(),
    allowOwnerSelfResolve: r.bool('ALLOW_OWNER_SELF_RESOLVE', false), // testing aid: lets the owner resolve their own order
    // Optional hardening. 0 (the default) = one Discord login covers the whole session; sensitive changes are still owner/role-checked live.
    // A number of minutes (for example 10) makes sensitive changes ask for a login that recent, as older versions always did.
    reauthWindowMinutes: Number(r.str('REAUTH_WINDOW_MINUTES', { required: false, fallback: '0' })) || 0,
    encryptionKey: r.str('ENCRYPTION_KEY', { min: 32 }),
    encryptionKeyVersion: Number(r.str('ENCRYPTION_KEY_VERSION', { required: false, fallback: '1' })),
    encryptionKeyPrevious: r.str('ENCRYPTION_KEY_PREVIOUS', { required: false, fallback: '' }),
    encryptionKeyPreviousVersion: Number(r.str('ENCRYPTION_KEY_PREVIOUS_VERSION', { required: false, fallback: '0' })),
  };
  if (cfg.discordPublicKey && !/^[0-9a-f]{64}$/.test(cfg.discordPublicKey)) problems.push('DISCORD_PUBLIC_KEY must be the 64-character hex Public Key from the Discord Developer Portal');
  if (cfg.discordClientId && !/^\d{17,20}$/.test(cfg.discordClientId)) problems.push('DISCORD_CLIENT_ID must be the numeric Application ID');
  if (!Number.isInteger(cfg.encryptionKeyVersion) || cfg.encryptionKeyVersion < 1) problems.push('ENCRYPTION_KEY_VERSION must be a positive whole number');
  if (cfg.encryptionKeyPrevious && cfg.encryptionKeyPrevious.length < 32) problems.push('ENCRYPTION_KEY_PREVIOUS is too short (at least 32 characters)');
  if (problems.length) throw new ConfigError(problems);
  return Object.freeze(cfg);
}
