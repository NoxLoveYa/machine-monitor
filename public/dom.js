// Small DOM helpers. Machine data is only ever set as text or attribute values, never as HTML. Nothing runs at import time.

export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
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

// Removes the entries of `map` whose key is not in `keep`: a machine or disk that went away must not stay in memory.
export function prune(map, keep) {
  const keys = new Set(keep);
  for (const key of [...map.keys()]) if (!keys.has(key)) map.delete(key);
}

// Keeps `parent`'s children in step with `items`: reuses the element of an item with the same key.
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
  for (const [key, el] of existing) if (!want.includes(el)) el.remove();
  want.forEach((el, i) => {
    if (parent.children[i] !== el) parent.insertBefore(el, parent.children[i] || null);
  });
}
