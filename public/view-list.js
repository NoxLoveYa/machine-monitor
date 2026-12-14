// The left list: sections (a group each, named by its header) of rows, kept in step with the list model (list-model.js) by key, plus
// the highlight that slides to the selected row. Rows are built once and updated in place; a poll that changes nothing writes nothing.

import { h, setAttr, setData, setHidden, setText, setVar, syncList } from './dom.js';
import { createRow, markRow, updateRow } from './list-row.js';

// root: the #list element (role="listbox"). host: { select(row, event) }. combo (optional): the search field, which controls the list
// as a combobox and mirrors its active row (aria-activedescendant), so the screen reader hears the selection move while the focus
// stays in the field.
export function mount(root, host, combo = null) {
  const hl = h('div', { class: 'hl', 'aria-hidden': 'true' });
  const rows = h('div', { id: 'rows' });
  const empty = h('p', { class: 'list-empty', role: 'presentation', hidden: true });
  root.append(hl, rows, empty);
  let ctx = { animate: false, fx: null };
  let target = null; // the row the highlight goes to; placed once per frame, when the browser has laid the rows out
  let placing = 0;
  let staggered = false;

  // One section: a group named by its header, holding the rows. A group is not a listbox child that a screen reader skips: the rows
  // stay options of the one listbox.
  function createGroup(section) {
    const count = h('span');
    // a collapsible section (a greyed one that most of the time is none of the user's business) opens and closes from its header
    const toggle = h('button', { class: 'sec-toggle', type: 'button', hidden: true });
    toggle.addEventListener('click', () => host.toggleSection && host.toggleSection(section.id));
    const head = h('div', { class: 'sec', id: `sec-${section.id}` }, h('b'), count, toggle);
    const list = h('div', { class: 'grp-rows' });
    const el = h('div', { class: 'grp', role: 'group', 'aria-labelledby': head.id }, head, list);
    el.parts = { head, count, toggle, list };
    return el;
  }

  function updateGroup(el, section) {
    const { head, count, toggle, list } = el.parts;
    setText(head.firstChild, section.title);
    setText(count, String(section.rows.length));
    setHidden(head, Boolean(section.bare)); // still the name of the group for a screen reader (aria-labelledby reads a hidden node)
    setHidden(toggle, !section.collapsible);
    setText(toggle, section.collapsed ? 'Show' : 'Hide');
    setAttr(toggle, 'aria-expanded', section.collapsible ? String(!section.collapsed) : null);
    setAttr(toggle, 'aria-label', section.collapsible ? `${section.collapsed ? 'Show' : 'Hide'} ${section.title}` : null);
    setHidden(list, Boolean(section.collapsed));
    setData(el, 'collapsed', section.collapsed ? '' : null);
    syncList(list, section.rows, (r) => r.key, () => createRow(host), (rowEl, r) => updateRow(rowEl, r, ctx.animate), ctx.animate ? ctx.fx : null);
  }

  const liveRows = () => [...rows.children].filter((g) => !('exit' in g.dataset) && !('collapsed' in g.dataset)).flatMap((g) => [...g.parts.list.children].filter((el) => !('exit' in el.dataset) && el.parts));

  function place() {
    placing = 0;
    if (target && target.isConnected) setVar(hl, 'transform', `translateY(${target.offsetTop}px)`);
  }

  return {
    // list: from buildList. `current`: { key, sel } the selection (key of the row that was chosen, else the first row of `sel`).
    // -> the key of the row that is highlighted, or '' when the selection is not in the list.
    update(list, current, c) {
      ctx = c;
      syncList(rows, list.sections, (s) => s.id, createGroup, updateGroup, c.animate ? c.fx : null);
      const live = liveRows();
      // The first rows of the first draw are marked once (data-bi): the stylesheet staggers their entrance while html[data-boot] is set.
      if (!staggered && live.length) {
        staggered = true;
        live.slice(0, 8).forEach((el, i) => setData(el, 'bi', i));
      }
      const cur = live.find((el) => el.dataset.key === current.key) || live.find((el) => el.parts.row.sel === current.sel) || null;
      for (const el of live) markRow(el, el === cur);
      setAttr(root, 'aria-activedescendant', cur ? cur.id : null);
      if (combo) setAttr(combo, 'aria-activedescendant', cur ? cur.id : null);
      target = cur;
      // offsetTop is a layout read: asked for after this render's writes it would lay the page out an extra time, so it waits for the frame
      if (cur && !placing) placing = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(place) : (place(), 0);
      setVar(hl, 'opacity', cur ? '1' : '0');
      setData(hl, 'tone', cur ? cur.parts.row.tone : null); // the bar of the selection takes the state colour (a data attribute, not an inline style)
      setHidden(empty, list.rows.length > 0 || !c.emptyText);
      setText(empty, list.rows.length ? '' : c.emptyText || '');
      return cur ? cur.dataset.key : '';
    },
    // Scrolls the row with this key into view.
    reveal(key) {
      const el = liveRows().find((x) => x.dataset.key === key);
      if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
    },
  };
}
