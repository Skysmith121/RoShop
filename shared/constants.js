// Shared constants. Keep this file free of imports so both services can load it.

export const TICKET_STATUS = Object.freeze({
  OPEN: 'Open',
  AWAITING_PAYMENT: 'Awaiting Payment',
  VERIFYING_PAYMENT: 'Verifying Payment',
  PROCESSING_ORDER: 'Processing Order',
  CLOSED: 'Closed',
  // The order workflow. Each is a distinct stage; none implies another (a screenshot is not a payment, and a
  // verified payment is not a delivery). OPEN, VERIFYING_PAYMENT and PROCESSING_ORDER are kept only so tickets that were
  // created before this workflow can still be read; they are mapped onto the stages below when a ticket is rebuilt.
  ORDER_SUBMITTED: 'Order Submitted',
  PROOF_SUBMITTED: 'Payment Proof Submitted',
  UNDER_REVIEW: 'Payment Under Review',
  AWAITING_FULFILLMENT: 'Awaiting Fulfillment',
  FULFILLING: 'Fulfillment In Progress',
});

export const OUTCOME = Object.freeze({ SUCCESSFUL: 'successful', FAILED: 'failed' });
export const OUTCOMES = Object.freeze(Object.values(OUTCOME));

export const ARCHIVE_THRESHOLD = 100;

export const LIMITS = Object.freeze({
  shopName: 80,
  shopDescription: 500,
  services: 25,
  serviceName: 80,
  serviceDescription: 300,
  servicePrice: 60,
  fieldsPerService: 5, // Discord modals allow at most 5 inputs
  fieldLabel: 45, // Discord modal label limit
  fieldPlaceholder: 100,
  paymentMethods: 10,
  paymentLabel: 60,
  paymentInstructions: 1000,
  staffRoles: 20,
  maxOpenTicketsPerUser: 5,
  closeDelaySeconds: 600,
});

export const FIELD_TYPES = Object.freeze(['text', 'integer', 'decimal', 'roblox_username']);

// Internal request signing
export const SIGNATURE_HEADERS = Object.freeze({
  timestamp: 'x-roshop-timestamp',
  nonce: 'x-roshop-nonce',
  signature: 'x-roshop-signature',
});
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

// Discord permission bits used for the bot invite link
export const BOT_PERMISSION_BITS = Object.freeze({
  ManageChannels: 1n << 4n,
  ViewChannel: 1n << 10n,
  SendMessages: 1n << 11n,
  EmbedLinks: 1n << 14n,
  AttachFiles: 1n << 15n,
  ReadMessageHistory: 1n << 16n,
  ManageRoles: 1n << 28n,
  ManageWebhooks: 1n << 29n,
});

// ---------------------------------------------------------------- RBAC
// Dashboard and ticket permissions. The server owner always holds every scope. Discord's
// Administrator permission grants nothing. Ticket-staff roles carry only `tickets.manage`.
export const SCOPES = Object.freeze([
  'view', 'tickets.manage', 'transactions.resolve', 'transactions.history',
  'settings.edit', 'panel.publish', 'archive.manage', 'webhooks.manage',
]);
export const SCOPE_LABELS = Object.freeze({
  view: 'View the dashboard, bot status and read-only settings',
  'tickets.manage': 'Handle tickets: verify payment, reject payment, check payment proof',
  'transactions.resolve': 'Resolve orders: mark successful or failed',
  'transactions.history': 'View transaction history and statistics',
  'settings.edit': 'Edit shop settings, services and payment methods',
  'panel.publish': 'Publish and update the shop panel',
  'archive.manage': 'Download, confirm and clear transaction archives',
  'webhooks.manage': 'Manage the notification webhook',
});
export const MAX_RBAC_GRANTS = 25;

// ---------------------------------------------------------------- sessions and re-authentication
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // absolute from login (604,800 s); also capped by Discord's own access-token life, and never extended
export const REAUTH_WINDOW_MS = 10 * 60 * 1000; // the window used when REAUTH_WINDOW_MINUTES is set; by default one login covers the whole session
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const DISPLAY_CACHE_MS = 30 * 1000; // only for non-sensitive display information

// ---------------------------------------------------------------- bot task queue
export const TASK_TYPES = Object.freeze(['setup_guild', 'sync_shop', 'publish_panel', 'refresh_guild_info', 'ensure_webhook', 'remove_webhook']);
export const TASK_STATUS = Object.freeze({ QUEUED: 'queued', LEASED: 'leased', SUCCEEDED: 'succeeded', FAILED: 'failed', EXPIRED: 'expired', DEAD: 'dead' });
export const MINUTE = 60 * 1000;
// ttlMs: how long a task may wait. Sensitive tasks expire inside the 10-minute re-auth window.
// userScope: who must be authorised AGAIN by the bot at execution time (null = system task).
export const TASK_POLICY = Object.freeze({
  setup_guild: { ttlMs: 10 * MINUTE, ownerOnly: true, scope: null, dedupe: (g) => `setup:${g}` },
  publish_panel: { ttlMs: 15 * MINUTE, ownerOnly: false, scope: 'panel.publish', dedupe: (g) => `publish:${g}` },
  ensure_webhook: { ttlMs: 10 * MINUTE, ownerOnly: false, scope: 'webhooks.manage', dedupe: (g) => `webhook:${g}` },
  remove_webhook: { ttlMs: 10 * MINUTE, ownerOnly: false, scope: 'webhooks.manage', dedupe: (g) => `webhook:${g}` },
  sync_shop: { ttlMs: 60 * MINUTE, ownerOnly: false, scope: null, dedupe: (g) => `sync:${g}` },
  refresh_guild_info: { ttlMs: 15 * MINUTE, ownerOnly: false, scope: null, dedupe: (g) => `refresh:${g}` },
});
export const LEASE_MS = 60 * 1000;
export const MAX_ATTEMPTS = 8;
export const BACKOFF_BASE_MS = 5_000;
export const BACKOFF_CAP_MS = 5 * MINUTE;
export const POLL_IDLE_MS = 30_000;
export const POLL_ACTIVE_MS = 3_000;
export const ACTIVE_WINDOW_MS = 2 * MINUTE;
// The bot reports a heartbeat this often (even while Discord is down). The dashboard calls the bot offline when the last one is older
// than BOT_STALE_MS: three missed beats, which also matches the 90 s the dashboard has always used for "bot online".
export const BOT_HEARTBEAT_MS = 30_000;
export const BOT_STALE_MS = 90_000;
export const NONCE_TTL_MS = 2 * MAX_CLOCK_SKEW_MS;

export const EVENT_TYPES = Object.freeze(['order_created', 'transaction_resolved']);
