// Small DOM helpers. Machine data is only ever set as text or attribute values, never as HTML. Nothing runs at import time.

export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    // Handlers go through addEventListener and looks through classes (CSS), so an `on…` or `style` attribute is never written.
    if (/^on/i.test(k) || k === 'style') throw new Error(`h(): the "${k}" attribute is not allowed`);
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid) el.append(kid);
  return el;
}

export const setText = (el, text) => {
  if (el.textContent !== text) el.textContent = text;
};

// Writes an attribute only when it differs; `null`/`undefined`/`false` removes it.
export function setAttr(el, name, value) {
  if (value === null || value === undefined || value === false) {
    if (el.getAttribute(name) !== null) el.removeAttribute(name);
    return;
  }
  const text = value === true ? '' : String(value);
  if (el.getAttribute(name) !== text) el.setAttribute(name, text);
}

// Removes the entries of `map` whose key is not in `keep`: a machine or disk that went away must not stay in memory.
export function prune(map, keep) {
  const keys = new Set(keep);
  for (const key of [...map.keys()]) if (!keys.has(key)) map.delete(key);
}

// Runs `move` (which reorders elements) and gives the focus back to the element that had it: moving a node blurs it.
export function keepFocus(move) {
  const active = typeof document === 'undefined' ? null : document.activeElement;
  move();
  if (active && active !== document.activeElement && active.isConnected && typeof active.focus === 'function') active.focus({ preventScroll: true });
}

// Keeps `parent`'s children in step with `items`: reuses the element of an item with the same key, moves an element only when its
// place changed, and keeps the focus on a moved element.
export function syncList(parent, items, keyOf, create, update) {
  const existing = new Map([...parent.children].map((el) => [el.dataset.key, el]));
  const want = [];
  for (const item of items) {
    const key = String(keyOf(item));
    let el = existing.get(key);
    if (!el) {
      el = create(item);
      el.dataset.key = key;
    }
    update(el, item);
    want.push(el);
  }
  const keep = new Set(want);
  for (const el of existing.values()) if (!keep.has(el)) el.remove();
  if (want.some((el, i) => parent.children[i] !== el)) {
    keepFocus(() => {
      want.forEach((el, i) => {
        if (parent.children[i] !== el) parent.insertBefore(el, parent.children[i] || null);
      });
    });
  }
}

// Marks an element for a moment (a jump from the fleet strip or the feed): CSS draws the ring once, then the mark goes.
export function ring(el, ms = 1300) {
  el.dataset.ring = '';
  setTimeout(() => {
    delete el.dataset.ring;
  }, ms);
}

// Does the page have a clipboard to copy to? (Not on plain http off localhost.)
export const canCopy = () => typeof navigator !== 'undefined' && Boolean(navigator.clipboard && navigator.clipboard.writeText);
