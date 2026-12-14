// Keyboard shortcuts. `keyAction` decides what a key press means (pure, tested); `mountKeys` listens and calls the handlers.
// Single-character keys never fire in a text field or with Ctrl/Alt/Meta, and can be turned off (WCAG 2.1.4); Ctrl/Cmd K, Esc and
// the arrow keys of the tab list are not single-character shortcuts and always work.

const STORE_KEY = 'mm.keys';
const VIEW_KEYS = { 1: 'projects', 2: 'machines', 3: 'activity' };

// Is the target a place where typing is text (so a letter is not a shortcut)?
export const isTyping = (el) => Boolean(el) && (/^(input|textarea|select)$/i.test(el.tagName || el.tag || '') || el.isContentEditable === true);

// A key event -> one of 'palette-toggle', 'palette', 'help', 'escape', 'alerts', 'read', 'read-all', `view:<name>`, or null. The
// letters are not shortcuts, except the alert keys (n opens the panel; r and Shift+R read, which the page answers only while the
// panel is open, so that "run" still starts a search): a letter typed from the list starts a search, so its first character must
// reach the field (the arrow keys move the selection).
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
  if (key === 'n') return 'alerts';
  if (key === 'r') return 'read';
  if (key === 'R' && e.shiftKey) return 'read-all'; // Caps Lock makes an "R" without Shift: that is not the chord
  if (key in VIEW_KEYS) return `view:${VIEW_KEYS[key]}`;
  return null;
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
