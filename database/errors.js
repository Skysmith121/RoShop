// Errors raised by the database layer.

export class D1Error extends Error {
  constructor(message, { retriable = false, constraint = false } = {}) {
    super(message);
    this.name = 'D1Error';
    this.retriable = retriable;
    this.constraint = constraint;
  }
}

const CONSTRAINT_RE = /constraint failed|UNIQUE constraint|FOREIGN KEY|CHECK constraint|NOT NULL constraint/i;
const TRANSIENT_RE = /network|timeout|timed out|overloaded|temporar|reset|try again|unavailable|too many requests|internal error/i;

/** Wrap whatever the D1 binding threw into a D1Error with useful flags. */
export function toD1Error(e) {
  if (e instanceof D1Error) return e;
  const message = String(e?.message ?? e).replace(/^D1_ERROR:\s*/i, '').slice(0, 300);
  const constraint = CONSTRAINT_RE.test(message);
  return new D1Error(message, { constraint, retriable: !constraint && TRANSIENT_RE.test(message) });
}
