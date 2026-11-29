// Minimal structured logger. Never logs secrets, tokens, cookies or message content.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SENSITIVE = /token|secret|authorization|cookie|password|signature|api[_-]?key|ciphertext|webhook/i;
const WEBHOOK_URL = /(discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/)[A-Za-z0-9_-]+/gi;
const redactString = (s) => s.replace(WEBHOOK_URL, '$1[redacted]');

function clean(value, depth = 0) {
  if (value == null) return value;
  if (value instanceof Error) return { name: value.name, message: redactString(String(value.message)).slice(0, 300) };
  if (typeof value === 'string') { const v = redactString(value); return v.length > 300 ? `${v.slice(0, 300)}...` : v; }
  if (typeof value !== 'object') return value;
  if (depth > 2) return '[object]';
  if (Array.isArray(value)) return value.slice(0, 10).map((v) => clean(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE.test(k) ? '[redacted]' : clean(v, depth + 1);
  return out;
}

export function createLogger(name, level = 'info', sink = console) {
  const min = LEVELS[level] ?? LEVELS.info;
  const emit = (lvl, msg, fields) => {
    if (LEVELS[lvl] < min) return;
    const line = JSON.stringify({ t: new Date().toISOString(), lvl, svc: name, msg, ...(fields ? { f: clean(fields) } : {}) });
    (lvl === 'error' || lvl === 'warn' ? sink.error : sink.log).call(sink, line);
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
  };
}

export const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
