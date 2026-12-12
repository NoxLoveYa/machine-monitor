// Keyboard shortcuts. `keyAction` decides what a key press means (pure, tested); `mountKeys` listens and calls the handlers.
// Single-character keys never fire in a text field or with Ctrl/Alt/Meta, and can be turned off (WCAG 2.1.4); Ctrl/Cmd K, Esc and
// the arrow keys of the tab list are not single-character shortcuts and always work.

const STORE_KEY = 'mm.keys';
const VIEW_KEYS = { 1: 'projects', 2: 'machines', 3: 'activity' };

// Is the target a place where typing is text (so a letter is not a shortcut)?
export const isTyping = (el) => Boolean(el) && (/^(input|textarea|select)$/i.test(el.tagName || el.tag || '') || el.isContentEditable === true);

// A key event -> one of 'palette-toggle', 'palette', 'help', 'escape', 'next', 'prev', `view:<name>`, or null.
// `paletteOpen`: the dialog has the keyboard, so only its own toggle key counts here.
export function keyAction(e, { keysOn = true, paletteOpen = false, typing = false } = {}) {
  const key = String(e.key);
  // Ctrl/Cmd K, also on a layout without a Latin "k" (the physical key); Ctrl+Shift+K belongs to the browser (the console).
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (key.toLowerCase() === 'k' || e.code === 'KeyK')) return 'palette-toggle';
  if (paletteOpen) return null;
  if (key === 'Escape') return typing ? null : 'escape';
  if (e.ctrlKey || e.altKey || e.metaKey || typing || !keysOn) return null;
  if (key === '/') return 'palette';
  if (key === '?') return 'help';
  if (key in VIEW_KEYS) return `view:${VIEW_KEYS[key]}`;
  if (key === 'j') return 'next';
  if (key === 'k') return 'prev';
  return null;
}

// The index to focus after `current` (-1: nothing focused) in a list of `count` rows: first row when nothing is focused, then one
// step in the direction, never past either end. -1 when the list is empty.
export function stepIndex(count, current, dir) {
  if (count <= 0) return -1;
  if (current < 0) return dir > 0 ? 0 : count - 1;
  return Math.max(0, Math.min(count - 1, current + dir));
}

export function readKeysOn() {
  try {
    return localStorage.getItem(STORE_KEY) !== 'off';
  } catch {
    return true; // storage that is blocked only loses the preference
  }
}

export function saveKeysOn(on) {
  try {
    if (on) localStorage.removeItem(STORE_KEY);
    else localStorage.setItem(STORE_KEY, 'off');
  } catch {
    /* the preference then lasts until the page is closed */
  }
}

// handlers: { keysOn(), paletteOpen(), run(action, event) }. One listener on the document.
export function mountKeys(handlers) {
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return; // 229: an IME is composing
    const action = keyAction(e, { keysOn: handlers.keysOn(), paletteOpen: handlers.paletteOpen(), typing: isTyping(e.target) });
    if (action && handlers.run(action, e) !== false) e.preventDefault();
  });
}
