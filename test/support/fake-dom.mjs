// A small fake DOM for the page's tests (public/*.js touch only this much): elements with attributes (data-* is the same store as
// `dataset`), children, simple selectors, events that bubble, focus that is lost when the focused node leaves the tree, a <dialog>,
// and a counter of every write (`writes.count`) so a test can prove that a code path left the DOM alone.
// Not a test file: it has no tests; the test runner only loads it.

export const writes = { count: 0 };
const write = () => {
  writes.count++;
};

const kebab = (s) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

// ---- selectors: tag, .class, #id, [attr], [attr="v"], [data-x], :not(compound); `a b`, `a > b`, `a, b` ----
function matchCompound(el, comp) {
  const tag = /^[a-z][\w-]*|^\*/i.exec(comp)?.[0];
  if (tag && tag !== '*' && tag.toLowerCase() !== el.tag) return false;
  for (const m of comp.slice(tag ? tag.length : 0).matchAll(/:not\(([^)]*)\)|\.([\w-]+)|#([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)) {
    const [, not, cls, id, attr, value] = m;
    if (not !== undefined) {
      if (matchCompound(el, not)) return false;
    } else if (cls !== undefined) {
      if (!el.classes.has(cls)) return false;
    } else if (id !== undefined) {
      if (el.attrs.id !== id) return false;
    } else if (!(attr in el.attrs) || (value !== undefined && el.attrs[attr] !== value)) return false;
  }
  return true;
}

function parts(text) {
  const out = [];
  let comb = null;
  for (const tok of text.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/)) {
    if (tok === '>') comb = '>';
    else {
      out.push({ comp: tok, comb: out.length ? comb || ' ' : null });
      comb = null;
    }
  }
  return out;
}

function matchAt(el, list, i) {
  if (!matchCompound(el, list[i].comp)) return false;
  if (i === 0) return true;
  if (list[i].comb === '>') return Boolean(el.parent) && matchAt(el.parent, list, i - 1);
  for (let p = el.parent; p; p = p.parent) if (matchAt(p, list, i - 1)) return true;
  return false;
}

const matchesSelector = (el, selector) => el.tag !== '#text' && selector.split(',').some((s) => matchAt(el, parts(s), parts(s).length - 1));

// ---- elements ----
export class El {
  constructor(tag, doc) {
    this.tag = tag;
    this.doc = doc;
    this.children = [];
    this.parent = null;
    this.attrs = {};
    this.listeners = {};
    this.classes = new Set();
    this.own = '';
    this.value = '';
    this.tabIndex = 0;
    this.offsetWidth = 0;
    this.offsetLeft = 0;
    this.root = false;
    this.dataset = new Proxy(this.attrs, {
      get: (a, k) => a[`data-${kebab(String(k))}`],
      has: (a, k) => `data-${kebab(String(k))}` in a,
      set: (a, k, v) => {
        write();
        a[`data-${kebab(String(k))}`] = String(v);
        return true;
      },
      deleteProperty: (a, k) => {
        if (`data-${kebab(String(k))}` in a) write();
        delete a[`data-${kebab(String(k))}`];
        return true;
      },
    });
    this.style = { props: {}, setProperty: (name, value) => { write(); this.style.props[name] = String(value); }, getPropertyValue: (name) => this.style.props[name] ?? '' };
    this.classList = {
      add: (c) => this.classList.toggle(c, true),
      remove: (c) => this.classList.toggle(c, false),
      toggle: (c, force) => {
        const on = force ?? !this.classes.has(c);
        if (on === this.classes.has(c)) return on;
        write();
        if (on) this.classes.add(c);
        else this.classes.delete(c);
        return on;
      },
      contains: (c) => this.classes.has(c),
    };
  }

  get isConnected() {
    let n = this;
    while (n.parent) n = n.parent;
    return n.root;
  }

  get className() {
    return [...this.classes].join(' ');
  }

  set className(v) {
    write();
    this.classes = new Set(String(v).split(/\s+/).filter(Boolean));
  }

  get hidden() {
    return 'hidden' in this.attrs;
  }

  set hidden(v) {
    write();
    if (v) this.attrs.hidden = '';
    else delete this.attrs.hidden;
  }

  get id() {
    return this.attrs.id ?? '';
  }

  get firstChild() {
    return this.children[0] ?? null;
  }

  get lastChild() {
    return this.children[this.children.length - 1] ?? null;
  }

  get firstElementChild() {
    return this.children.find((c) => c.tag !== '#text') ?? null;
  }

  get textContent() {
    return this.own + this.children.map((c) => c.textContent).join('');
  }

  set textContent(v) {
    write();
    this.#drop(this.children);
    this.children = [];
    this.own = String(v);
  }

  // A node that leaves the tree loses the focus (and its children's), as in a browser.
  #drop(nodes) {
    const active = this.doc.activeElement;
    for (const n of nodes) {
      for (let a = active; a; a = a.parent) if (a === n) this.doc.activeElement = this.doc.body;
      n.parent = null;
    }
  }

  append(...kids) {
    write();
    for (const k of kids) {
      const n = typeof k === 'string' ? this.doc.createTextNode(k) : k;
      n.remove();
      n.parent = this;
      this.children.push(n);
    }
  }

  insertBefore(kid, before) {
    write();
    kid.remove();
    const at = before ? this.children.indexOf(before) : -1;
    kid.parent = this;
    this.children.splice(at < 0 ? this.children.length : at, 0, kid);
  }

  remove() {
    if (!this.parent) return;
    write();
    const p = this.parent;
    this.#dropFrom();
    p.children = p.children.filter((c) => c !== this);
    this.parent = null;
  }

  #dropFrom() {
    for (let a = this.doc.activeElement; a; a = a.parent) if (a === this) this.doc.activeElement = this.doc.body;
  }

  replaceChildren(...kids) {
    write();
    this.#drop(this.children);
    this.children = [];
    this.own = '';
    this.append(...kids);
  }

  setAttribute(k, v) {
    write();
    this.attrs[k] = String(v);
  }

  removeAttribute(k) {
    if (k in this.attrs) write();
    delete this.attrs[k];
  }

  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }

  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }

  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
  }

  // Runs the listeners of this node and its ancestors, the way a bubbling event does. Returns the event.
  dispatch(type, init = {}) {
    const e = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...init };
    for (let n = this; n; n = n.parent) for (const fn of [...(n.listeners[type] || [])]) fn(e);
    return e;
  }

  click() {
    return this.dispatch('click');
  }

  contains(node) {
    for (let n = node; n; n = n.parent) if (n === this) return true;
    return false;
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    for (let n = this; n; n = n.parent) if (matchesSelector(n, selector)) return n;
    return null;
  }

  querySelectorAll(selector, out = []) {
    for (const c of this.children) {
      if (matchesSelector(c, selector)) out.push(c);
      c.querySelectorAll(selector, out);
    }
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  focus() {
    if (this.isConnected && !this.closest('[inert]')) this.doc.activeElement = this;
  }

  scrollIntoView() {}

  all(pred, out = []) {
    if (pred(this)) out.push(this);
    for (const c of this.children) c.all(pred, out);
    return out;
  }
}

// A <dialog>: showModal remembers the focus, close gives it back (when that element can take it) and fires `close` in a later task,
// as a browser does (so a handler that runs right after close() acts before the event).
export class Dialog extends El {
  open = false;
  #before = null;

  showModal() {
    this.open = true;
    this.#before = this.doc.activeElement;
  }

  // The non-modal form (the alert panel): open, the page stays usable.
  show() {
    this.open = true;
    this.#before = this.doc.activeElement;
  }

  close() {
    if (!this.open) return;
    this.open = false;
    const back = this.#before;
    this.#before = null;
    // An opener that cannot take the focus leaves it on the field inside the (now hidden) dialog, as Chrome does until its next
    // focus fix-up; the `close` event sees that.
    if (back && back.isConnected && !back.closest('[inert]')) this.doc.activeElement = back;
    else if (!this.doc.activeElement || !this.contains(this.doc.activeElement)) this.doc.activeElement = this.doc.body;
    queueMicrotask(() => this.dispatch('close'));
  }
}

// Lets the queued `close` events run.
export const settle = () => new Promise((resolve) => setImmediate(resolve));

// Installs `document`, `window` and what the page reads from them; `restore()` puts back what was there.
// -> { document, window, restore, fire(type, init), fireWindow(type, init) }
export function installDom() {
  const names = ['document', 'window', 'location', 'history', 'matchMedia', 'CSS'];
  const saved = Object.fromEntries(names.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  writes.count = 0;
  const docListeners = {};
  const winListeners = {};
  const document = {
    hidden: false,
    activeElement: null,
    createElement: (tag) => (tag === 'dialog' ? new Dialog(tag, document) : new El(tag, document)),
    createElementNS: (ns, tag) => new El(tag, document),
    createTextNode: (text) => Object.assign(new El('#text', document), { own: String(text) }),
    getElementById: (id) => document.body.all((n) => n.attrs.id === id)[0] ?? null,
    querySelector: (s) => document.body.querySelector(s),
    querySelectorAll: (s) => document.body.querySelectorAll(s),
    addEventListener: (type, fn) => (docListeners[type] ||= []).push(fn),
  };
  document.body = new El('body', document);
  document.body.root = true;
  document.activeElement = document.body;
  document.documentElement = new El('html', document);
  const window = { addEventListener: (type, fn) => (winListeners[type] ||= []).push(fn) };
  const set = (k, v) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  set('document', document);
  set('window', window);
  set('location', { pathname: '/', search: '', hash: '' });
  set('history', { replaceState: (s, t, url) => { globalThis.location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; } });
  set('CSS', { escape: (s) => String(s) });
  return {
    document,
    window,
    // A keydown (or any event) on the document: `target` defaults to <body>. Returns the event.
    fire(type, init = {}) {
      const e = { type, target: document.body, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...init };
      for (const fn of [...(docListeners[type] || [])]) fn(e);
      return e;
    },
    fireWindow(type, init = {}) {
      for (const fn of [...(winListeners[type] || [])]) fn({ type, ...init });
    },
    restore() {
      for (const [k, d] of Object.entries(saved)) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete globalThis[k];
      }
    },
  };
}
