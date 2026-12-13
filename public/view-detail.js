// The right pane: shows the view of what is selected (a job, a machine, a project group, a config notice) or an empty state. A view
// is built when the selection changes and then only updated, so what the user is reading (and selecting) stays put.

import { h, setAttr, setData } from './dom.js';
import { icon } from './icons.js';
import { mountEmpty } from './view-empty.js';
import { mountGroup } from './view-group.js';
import { mountJob } from './view-job.js';
import { mountJobs } from './view-jobs.js';
import { mountMachine } from './view-machine.js';
import { mountNotice } from './view-notice.js';
import { mountOverview } from './view-overview.js';
import { mountRun } from './view-run.js';

// root: the #detail element. host: { select(row), back(), openJobs(filter), setJobsFilter(filter) }.
export function mount(root, host) {
  const back = h('button', { class: 'back', type: 'button' }, icon('back'), 'Back');
  back.addEventListener('click', () => host.back());
  const slot = h('div', { class: 'slot' });
  const empty = mountEmpty();
  root.append(back, slot);
  const FACTORY = { job: () => mountJob(host), run: () => mountRun(host), jobs: () => mountJobs(host), machine: () => mountMachine(host), group: () => mountGroup(host), notice: () => mountNotice(host), overview: () => mountOverview(host) };
  let current = null; // { key, type, view }
  let at = -1; // the index in the list of the row the pane shows

  return {
    // resolved: from resolveSelection (null: nothing to show); key: identity of the selection; emptyKind: 'machines' | 'selection'.
    update(resolved, key, ctx, emptyKind = 'selection') {
      if (!resolved) {
        if (current || !slot.firstChild) {
          current = null;
          at = -1;
          slot.replaceChildren(empty.el);
        }
        empty.show(emptyKind);
        return;
      }
      if (!current || current.key !== key) {
        // The new pane rises from the side the arrow key came from: moving down the list it rises from below, up from above.
        const index = Number.isInteger(ctx.rowIndex) ? ctx.rowIndex : -1;
        setData(root, 'dir', index >= 0 && at >= 0 && index < at ? 'up' : 'down');
        at = index;
        const view = FACTORY[resolved.type]();
        current = { key, type: resolved.type, view };
        slot.replaceChildren(view.el);
        root.scrollTop = 0;
      }
      current.view.update(resolved, ctx);
    },
    // The slide-over opened: the keyboard goes to its Back button.
    focusBack() {
      back.focus({ preventScroll: true });
    },
    // A choice made inside the pane (a job in a machine's list, a machine card) replaced the view the focus was in: the focus goes to
    // the title of the new one, so the keyboard and a screen reader are where the content is, not at the top of the page.
    focusHeading() {
      const heading = slot.querySelector('h2');
      if (!heading) return;
      setAttr(heading, 'tabindex', '-1');
      heading.focus({ preventScroll: true });
    },
  };
}
