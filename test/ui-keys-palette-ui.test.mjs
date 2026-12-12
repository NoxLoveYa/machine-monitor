import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { installDom, settle } from './support/fake-dom.mjs';
import { keyAction, mountKeys } from '../public/keys.js';
import { mountPalette } from '../public/palette-ui.js';

let dom;
before(() => {
  dom = installDom();
});
after(() => dom.restore());

// ---- keyAction: the keys that open the palette ----

test('keyAction: Ctrl/Cmd K toggles the palette, also on a layout without a Latin k; Ctrl+Shift+K is the browser\'s', () => {
  assert.equal(keyAction({ key: 'k', ctrlKey: true }), 'palette-toggle');
  assert.equal(keyAction({ key: 'K', metaKey: true }), 'palette-toggle');
  assert.equal(keyAction({ key: 'л', code: 'KeyK', ctrlKey: true }), 'palette-toggle', 'a Russian layout: the physical key');
  assert.equal(keyAction({ key: 'K', code: 'KeyK', ctrlKey: true, shiftKey: true }), null, 'Ctrl+Shift+K opens the console in Firefox');
  assert.equal(keyAction({ key: 'k', ctrlKey: true, altKey: true }), null);
  assert.equal(keyAction({ key: 'л', code: 'KeyK' }), null, 'no modifier: not a shortcut');
});

// ---- mountKeys: one listener on the document ----

test('mountKeys: ignores a composing IME, a handled event and typing; prevents the default only for a key that was handled', () => {
  const ran = [];
  let result = true;
  const state = { keysOn: true, paletteOpen: false };
  mountKeys({ keysOn: () => state.keysOn, paletteOpen: () => state.paletteOpen, run: (action) => (ran.push(action), result) });
  const press = (init) => dom.fire('keydown', init);

  assert.equal(press({ key: '1' }).defaultPrevented, true, '1: handled');
  assert.deepEqual(ran, ['view:projects']);
  ran.length = 0;

  assert.equal(press({ key: '1', isComposing: true }).defaultPrevented, false);
  assert.equal(press({ key: '1', keyCode: 229 }).defaultPrevented, false, 'an IME reports keyCode 229');
  assert.equal(press({ key: '1', defaultPrevented: true }).defaultPrevented, true, 'it was already handled by someone else; left as it is');
  assert.deepEqual(ran, [], 'none of them reached the handler');

  const input = dom.document.createElement('input');
  input.tagName = 'INPUT';
  assert.equal(press({ key: '1', target: input }).defaultPrevented, false, 'a letter typed in a field is text');
  const editable = Object.assign(dom.document.createElement('div'), { isContentEditable: true });
  assert.equal(press({ key: '2', target: editable }).defaultPrevented, false);
  assert.deepEqual(ran, []);
  assert.equal(press({ key: 'k', ctrlKey: true, target: input }).defaultPrevented, true, 'Ctrl K works in a field');
  assert.deepEqual(ran, ['palette-toggle']);
  ran.length = 0;

  assert.equal(press({ key: 'x' }).defaultPrevented, false, 'a key with no meaning is left to the browser');
  assert.deepEqual(ran, []);

  result = false; // the host did not use the key (Esc with no filter): the browser keeps it
  assert.equal(press({ key: 'Escape' }).defaultPrevented, false);
  assert.deepEqual(ran, ['escape']);
  result = true;
  ran.length = 0;

  state.keysOn = false;
  assert.equal(press({ key: '1' }).defaultPrevented, false, 'single keys can be turned off');
  assert.equal(press({ key: 'k', ctrlKey: true }).defaultPrevented, true, 'Ctrl K cannot');
  state.keysOn = true;
  state.paletteOpen = true;
  ran.length = 0;
  assert.equal(press({ key: '1' }).defaultPrevented, false, 'the open dialog has the keyboard');
  assert.equal(press({ key: 'k', ctrlKey: true }).defaultPrevented, true);
  assert.deepEqual(ran, ['palette-toggle']);
});

// ---- palette-ui ----

const entry = (id, title, type = 'machine') => ({ id, type, title, sub: '', keywords: '', target: { kind: type, id } });

// A page with a tab bar, two job rows' worth of room, and a mounted palette whose index the test can change.
function page() {
  const { document } = dom;
  const body = document.body;
  body.replaceChildren();
  document.activeElement = body;
  const listbox = document.createElement('div');
  listbox.attrs.id = 'list';
  const rows = document.createElement('div');
  listbox.append(rows);
  const dialog = document.createElement('dialog');
  const button = document.createElement('button');
  button.hidden = true;
  body.append(listbox, button, dialog);
  const host = { items: [entry('a', 'Alpha'), entry('b', 'Beta'), entry('c', 'Gamma')], chosen: [], keysOn: () => true, index() { return this.items; }, choose(item) { this.chosen.push(item.id); } };
  const palette = mountPalette(dialog, button, host);
  const input = dialog.querySelector('.pal-input');
  const list = dialog.querySelector('.pal-list');
  const row = (key) => {
    const el = document.createElement('div');
    el.dataset.key = key;
    el.attrs.tabindex = '0';
    rows.append(el);
    return el;
  };
  const ids = () => list.children.map((o) => o.attrs.id);
  const selected = () => list.children.filter((o) => o.attrs['aria-selected'] === 'true').map((o) => o.textContent.trim().split(' ')[0]);
  const type = (text) => {
    input.value = text;
    input.dispatch('input');
  };
  const keydown = (init) => input.dispatch('keydown', init);
  return { palette, dialog, button, host, input, list, listbox, row, ids, selected, type, keydown, status: dialog.querySelector('[role="status"]') };
}

test('palette: aria-activedescendant follows the selection, wraps, and survives a refresh while the list changes around it', () => {
  const p = page();
  p.palette.open();
  assert.equal(p.ids().length, 0, 'an empty query lists only views and filters: none in this index');
  p.type('a'); // Alpha, Beta, Gamma all contain an "a"
  const opts = p.list.children;
  assert.equal(opts.length, 3);
  assert.equal(p.input.attrs['aria-activedescendant'], opts[0].attrs.id, 'the first result is selected');
  assert.equal(opts[0].attrs['aria-selected'], 'true');
  p.keydown({ key: 'ArrowDown' });
  assert.equal(p.input.attrs['aria-activedescendant'], opts[1].attrs.id);
  assert.equal(opts[0].attrs['aria-selected'], 'false');
  p.keydown({ key: 'ArrowUp' });
  p.keydown({ key: 'ArrowUp' });
  assert.equal(p.input.attrs['aria-activedescendant'], opts[2].attrs.id, 'wraps to the last');
  assert.equal(p.input.attrs['aria-controls'], p.list.attrs.id);

  // a poll adds a machine in front: the selected option stays the selected one
  const kept = opts[2];
  p.host.items = [entry('z', 'Zeta'), ...p.host.items];
  p.palette.refresh();
  assert.equal(p.list.children.length, 4);
  assert.equal(p.list.children.find((o) => o === kept) !== undefined, true, 'the element is reused');
  assert.equal(p.input.attrs['aria-activedescendant'], kept.attrs.id, 'still Gamma');
  assert.equal(kept.attrs['aria-selected'], 'true');
  // the selected one disappears: the first becomes selected
  p.host.items = p.host.items.filter((i) => i.id !== 'c');
  p.palette.refresh();
  assert.equal(p.input.attrs['aria-activedescendant'], p.list.children[0].attrs.id);
});

test('palette: Enter chooses the selection, but not while an IME composes; aria-expanded, the status and the empty text follow the results', () => {
  const p = page();
  p.palette.open();
  assert.equal(p.input.attrs['aria-expanded'], 'false', 'nothing listed');
  p.type('a');
  assert.equal(p.input.attrs['aria-expanded'], 'true');
  assert.equal(p.status.textContent, '3 results');
  p.type('beta');
  assert.equal(p.list.children.length, 1);
  assert.equal(p.status.textContent, '1 result', 'singular');
  p.type('nothing like it');
  assert.equal(p.input.attrs['aria-expanded'], 'false');
  assert.equal(p.status.textContent, 'No results');
  assert.equal(p.dialog.querySelector('.pal-empty').hidden, false);
  p.type('beta');
  p.keydown({ key: 'Enter', isComposing: true });
  p.keydown({ key: 'Enter', keyCode: 229 });
  assert.deepEqual(p.host.chosen, [], 'Enter that confirms an IME candidate is not a choice');
  const e = p.keydown({ key: 'Enter' });
  assert.equal(e.defaultPrevented, true);
  assert.deepEqual(p.host.chosen, ['b']);
  assert.equal(p.dialog.open, false, 'a choice closes the dialog');

  p.palette.open({ help: true });
  assert.equal(p.input.attrs['aria-expanded'], 'false', 'the shortcuts help is shown instead of a list');
  assert.equal(p.input.attrs['aria-activedescendant'], undefined);
});

test('palette: the backdrop closes it only when the press and the release both hit the dialog', () => {
  const p = page();
  p.palette.open();
  p.input.dispatch('mousedown'); // a drag that starts in the field ...
  p.dialog.dispatch('click'); // ... and ends on the backdrop
  assert.equal(p.dialog.open, true);
  p.dialog.dispatch('mousedown');
  p.input.dispatch('click');
  assert.equal(p.dialog.open, true, 'press on the backdrop, release in the field');
  p.dialog.dispatch('mousedown');
  p.dialog.dispatch('click');
  assert.equal(p.dialog.open, false);
});

test('palette: the focus goes back to the opener; when the opener is gone or leaving, to the list; a choice that moved the focus keeps it', async () => {
  // 1. the opener is still there
  let p = page();
  let a = p.row('job:m/1');
  a.focus();
  p.palette.open();
  assert.equal(dom.document.activeElement, p.input);
  p.palette.close();
  await settle();
  assert.equal(dom.document.activeElement, a);

  // 2. the opener's row was redrawn while the dialog was open: the old one is leaving (inert, data-exit): the list gets the focus
  p = page();
  a = p.row('job:m/1');
  a.focus();
  p.palette.open();
  a.dataset.exit = '';
  a.attrs.inert = '';
  p.palette.close();
  await settle();
  assert.equal(dom.document.activeElement, p.listbox, 'not lost to <body>');

  // 3. the opener is gone: the list
  p = page();
  a = p.row('job:m/1');
  a.focus();
  p.palette.open();
  a.remove();
  p.palette.close();
  await settle();
  assert.equal(dom.document.activeElement, p.listbox);

  // 4. a choice moved the focus itself: the palette leaves it there
  p = page();
  a = p.row('job:m/1');
  const target = p.row('job:m/2');
  a.focus();
  p.palette.open();
  p.host.choose = () => target.focus();
  p.type('a');
  p.keydown({ key: 'Enter' });
  await settle();
  assert.equal(dom.document.activeElement, target);

  // 5. the opener is gone while the slide-over is open: the list is inert, so the pane's Back button
  p = page();
  const win = dom.document.createElement('div');
  win.attrs.id = 'win';
  win.dataset.detail = '';
  const pane = dom.document.createElement('div');
  pane.attrs.id = 'detail';
  const back = dom.document.createElement('button');
  back.className = 'back';
  pane.append(back);
  win.append(pane);
  dom.document.body.append(win);
  a = p.row('job:m/1');
  a.focus();
  p.palette.open();
  a.remove();
  p.palette.close();
  await settle();
  assert.equal(dom.document.activeElement, back);
});
test('palette: an empty query lists under headings, a prefix lists one kind, a typed query is one ranked list; options carry an icon and a right-hand word', () => {
  const p = page();
  p.host.items = [{ ...entry('m1', 'Alpha'), attention: true, icon: 'server', tone: 'orange', right: 'Linux' }, { ...entry('v1', 'Projects', 'view'), key: '1', icon: 'branch', right: 'view' }, entry('f1', 'Show running only', 'filter')];
  p.palette.open();
  const heads = () => p.list.children.filter((k) => k.classes.has('sec')).map((k) => k.textContent);
  assert.deepEqual(heads(), ['Needs attention', 'Go to', 'Show']);
  assert.equal(p.list.children.filter((k) => k.attrs.role === 'option').length, 3, 'headings are not options');
  const first = p.list.children.find((k) => k.attrs.role === 'option');
  assert.ok(first.querySelector('.ico svg'), 'an icon');
  // A listbox holds options only: the headings are hidden from assistive technology and each option below one is described by it.
  for (const k of p.list.children.filter((k) => k.attrs.role !== 'option')) assert.equal(k.attrs['aria-hidden'], 'true');
  const described = p.list.children.filter((k) => k.attrs.role === 'option').map((k) => p.list.children.find((x) => x.attrs.id === k.attrs['aria-describedby'])?.textContent);
  assert.deepEqual(described, ['Needs attention', 'Go to', 'Show']);
  assert.equal(first.querySelector('.ico').dataset.tone, 'orange');
  assert.equal(first.querySelector('.type').textContent, 'Linux');
  assert.equal(p.list.children.find((k) => k.textContent.startsWith('Projects')).querySelector('.type').textContent, '1', 'a view shows its key');
  p.type('@');
  assert.deepEqual(heads(), ['Machines']);
  p.type('a');
  assert.deepEqual(heads(), [], 'a typed query lists by match, without headings');
  assert.equal(p.list.children.some((k) => 'aria-describedby' in k.attrs), false, 'and no option points at a heading');
  p.type('');
  assert.deepEqual(heads(), ['Needs attention', 'Go to', 'Show'], 'and back');
});

test('palette: the host is asked to hold the background still while it is open, and to let it go when it closes; a typed text marks the list so titles dim and the match stands out', async () => {
  const p = page();
  const calls = [];
  p.host.hold = (on) => calls.push(on);
  p.palette.open();
  p.palette.open(); // a second open while open does not hold twice
  assert.deepEqual(calls, [true]);
  assert.equal('query' in p.list.dataset, false, 'no text: titles are bright');
  p.type('al');
  assert.equal(p.list.dataset.query, '', 'a text: titles are dimmed, the matched letters (mark) are bright');
  p.type('>');
  assert.equal('query' in p.list.dataset, false, 'a prefix alone is not a text');
  p.dialog.close();
  await new Promise((resolve) => setImmediate(resolve)); // the dialog's `close` event is a microtask later
  assert.deepEqual(calls, [true, false]);
});
