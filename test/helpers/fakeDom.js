// A very small stand-in for the browser's document: just enough for the dashboard's own page code (ui.js, shell.js, pages) to build
// a page in Node. It is not a browser: layout, CSS and events are not simulated.
class FNode { constructor() { this.children = []; this.attrs = {}; this.parent = null; this._text = ''; } }
export class FEl extends FNode {
  constructor(tag) {
    super();
    this.tag = tag; this.className = ''; this.listeners = {}; this.dataset = {};
    this.style = { setProperty() {}, removeProperty() {} };
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  append(...c) { for (const x of c) if (x instanceof FNode) { x.parent = this; this.children.push(x); } }
  replaceChildren(...c) { this.children = []; this.append(...c); }
  get firstChild() { return this.children[0] ?? null; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parent = null; return c; }
  remove() { this.parent?.removeChild(this); }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); } // recorded, so a test can fire them
  contains() { return false; }
  closest() { return null; }
  set textContent(v) { this._text = v; this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent ?? '').join(''); }
  get isConnected() { return true; }
}
class FText extends FNode { constructor(t) { super(); this._text = t; } get textContent() { return this._text; } }

/** Installs the globals the dashboard code expects and returns the document root. Call once per test file, before importing pages. */
export function installFakeDom() {
  const dom = new FEl('root');
  const store = new Map();
  globalThis.Node = FNode;
  globalThis.document = {
    createElement: (t) => new FEl(t), createElementNS: (ns, t) => new FEl(t), createTextNode: (t) => new FText(t),
    getElementById: () => new FEl('x'), querySelector: () => null, getElementsByTagName: () => [], addEventListener() {},
    querySelectorAll: (sel) => findAll(dom, (n) => n.className?.split(' ').includes(sel.slice(1))),
    documentElement: new FEl('html'), body: new FEl('body'),
  };
  globalThis.window = globalThis;
  globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.location = { hash: '' };
  return dom;
}

export function findAll(node, pred, out = []) { if (pred(node)) out.push(node); for (const c of node.children ?? []) findAll(c, pred, out); return out; }
export const byClass = (node, cls) => findAll(node, (n) => n.className?.split(' ').includes(cls));
export const textOf = (node) => node.textContent;
