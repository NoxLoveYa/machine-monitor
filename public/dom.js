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

// `el.hidden = …` only when it differs: setting `hidden` to true again writes the attribute again.
export const setHidden = (el, hidden) => {
  if (el.hidden !== hidden) el.hidden = hidden;
};

// Writes a data-* attribute (by its dataset name) only when it differs; `null`/`undefined`/`false` removes it.
export function setData(el, name, value) {
  if (value === null || value === undefined || value === false) {
    if (name in el.dataset) delete el.dataset[name];
  } else if (el.dataset[name] !== String(value)) {
    el.dataset[name] = String(value);
  }
}

// Keeps `parent`'s children in step with `items`: reuses the element of an item with the same key, moves an element only when its
// place changed, and keeps the focus on a moved element. A key that repeats gets "#2", "#3", ... in list order (skipping a
// key already taken, even a real "a#2"), so two items never share an element and a second identical sync moves nothing.
//   fx (optional): { enter(el), exit(el) }. A new element gets enter(el) once it is in the list; a removed one is handed to exit(el)
//   (which leaves it in the DOM for a while, marked data-exit) instead of el.remove(). Exiting elements are not part of the list.
export function syncList(parent, items, keyOf, create, update, fx = null) {
  const alive = () => [...parent.children].filter((el) => !('exit' in el.dataset));
  const existing = new Map(alive().map((el) => [el.dataset.key, el]));
  const want = [];
  const added = [];
  const seen = new Map();
  const used = new Set();
  for (const item of items) {
    const base = String(keyOf(item));
    // Bump until free: a real key such as "a#2" next to a repeated "a" must not be handed out twice.
    let key = base;
    let n = seen.get(base) || 1;
    while (used.has(key)) key = `${base}#${++n}`;
    seen.set(base, n);
    used.add(key);
    let el = existing.get(key);
    if (!el) {
      el = create(item);
      el.dataset.key = key;
      added.push(el);
    }
    update(el, item);
    want.push(el);
  }
  const keep = new Set(want);
  for (const el of existing.values()) if (!keep.has(el)) (fx ? fx.exit : (x) => x.remove())(el);
  let kids = alive();
  if (want.some((el, i) => kids[i] !== el)) {
    keepFocus(() => {
      want.forEach((el, i) => {
        if (kids[i] === el) return;
        // The next element of the list after this place (exiting ones are skipped), or the end.
        const before = kids[i] || null;
        parent.insertBefore(el, before);
        kids = alive();
      });
    });
  }
  if (fx) for (const el of added) fx.enter(el);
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
