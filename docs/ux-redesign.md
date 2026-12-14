# UX redesign, round 1: alerts, readable jobs and a page you can steer by

Status: Brief 1 (alerts and readable titles, with the Running and Waiting list sections) is built on branch `ux-1`; Briefs 2 and 3 are spec. It builds on the `steer-speed` branch, which has merged: that branch changes
`public/list-model.js`, `public/journal-model.js` and `public/view-jobs.js`, and adds `public/steer-model.js` and
`public/view-steer.js`. Where its figures go in the new layout is in [layout.md, "Where the steering figures go"](ux-redesign/layout.md#where-the-steering-figures-go).

All names are invented. The dispatching machine is `main` (Windows), the Windows build machine is `builder`, and the Mac is
`mac-mini`. The project is `app`, and its branches (worktrees) are `docs`, `parser` and `ui-pass`.

## Recommendation

1. **Replace "Needs attention" with alerts.** An alert is a grouped notification with a severity and a read state, behind a
   bell in the command bar. Grouping cuts the pile: a dead dispatcher's waiting jobs make one alert, a failing command's
   repeats make one alert, and so does a branch's gate. An alert hides when it is read, when its cause ends (fixed since,
   the machine is back, the job started) or 24 hours after its last occurrence. The read state lives in the browser
   (`localStorage`). The server stays GET-only.
2. **Give every job a readable title.** A pure `jobTitle()` strips the launcher (`powershell -NoProfile -File`, `bash -c`,
   `cmd /c`), keeps the script or test name and turns a gate into "gate". The full command stays in the job pane.
3. **Make the Overview answer the four steering questions in order**:
   - What needs me?
   - Is the work split the way I want, and is a machine idle while jobs wait?
   - What waits, and why?
   - What runs?

   Running and Waiting become separate everywhere. The counters become Running, Waiting, Idle while waiting and Alerts.
4. **Calm the visuals.** The background stops showing mood; red appears only on unread errors. The beams are off by
   default. No row shows more than one sub-line with three facts, and no card more than four numbers.

## What the audit found

Taken from the running page (1440 × 900 and 390 × 844) and the owner's screenshots, on a busy day: 6 running, 14 waiting,
5 failed and 20 branches.

| # | Problem | Where |
|---|---|---|
| 1 | Titles are raw command lines. Nine "Needs attention" rows read `powershell -NoProfile -File sc…` and cannot be told apart. One row is a whole `bash -c 'T=$(mktemp -d); …'` script. | `list-model.js` `runRow` uses `title: e.label`, and the producer's `label` is the command |
| 2 | "Needs attention" is a pile. It mixes failures, waits, "dispatcher gone", idle machines and policy warnings. Five rows come from one dead dispatcher, and the same failing test appears twice. It is capped at 10 rows plus "+N more", it has no read state, and a row leaves only after an hour. | `list-model.js` `attentionAll`, `capAttention` |
| 3 | The same job is listed twice: a waiting job whose dispatcher is gone is in Needs attention and in Running. | `journalAttention` and `runningJobs` |
| 4 | "Running" holds 21 rows, 14 of them waiting, while the counter above says "6 running". The Overview's "Running now" cards show only waiting jobs ("0 · 3 queued"). | `RUNNING_SORT` includes `queued`; `view-overview.js` |
| 5 | One state has two names: the counter says "queued" and the rows say "waiting". Other repeated or mixed words are "Running now", "running", "<1m", "no total", "stale", "not answering", "last seen" and "Job split". | `format.js`, `list-model.js`, `view-overview.js` |
| 6 | The fleet total is said five times: in the eyebrow badge, the counters, the Overview row, the lede and the footer. | `index.html` `#estat`, `#fstat` |
| 7 | The red glow stays for an hour after any failure, so the page looks alarmed after the failure is handled. It competes with the red that marks failures. | `style.css` `html[data-mood]`, `.win::after`; `shader.js` `uWarm` |
| 8 | The rolling digits enter the accessibility tree: a counter's accessible name reads "7 0 1 2 3 4 5 6 7 8 9 running on 3 machines". On the Ghidra card the elapsed time renders as "3⁶m ⁵0s". | `motion.js` ticker |
| 9 | There are too many numbers per card. A machine card shows CPU, a sparkline, MEM, GPU and a policy note. A job card shows "<1m" twice and "no total". The run pane's capacity line packs seven figures. | `view-overview.js`, `view-run.js` |
| 10 | Some facts contradict each other: the Ghidra pane says "Log quiet for 1d 4h" for a run that started 3 minutes ago, with CPU at "0.0 cores". | `view-job.js` facts |
| 11 | On a narrow screen only 2 of the 4 counters show, titles cut after about 12 characters, and the bell has no place. | `style.css` ≤900 rules |
| 12 | Projects lists 20 branches, and 12 of them say only "idle". | `groupRow` |
| 13 | The Jobs pane has filters but no sort, no state filter and no branch filter. A saved choice lives only in the URL. | `view-jobs.js`, `url.js` |
| 14 | A list row leaves a blank gap after the selected row while rows exit (seen once). | `dom.js` `syncList` exit |

## Parts

| File | Holds |
|---|---|
| [ux-redesign/layout.md](ux-redesign/layout.md) | §1 information architecture and the Overview; §3 sorting and filtering; §4 readability (titles, rows, numbers, visuals, narrow width); §5 one name per concept; where the steering figures go |
| [ux-redesign/alerts.md](ux-redesign/alerts.md) | §2 alerts: derivation, rules, grouping, read and hidden states, storage, the bell panel |
| [ux-redesign/components-and-checks.md](ux-redesign/components-and-checks.md) | §6 components to keep, change or remove; §7 acceptance checks 1–29 |

## 8. Build briefs, ranked by daily value

The briefs run in this order. Each ends with `node --test` green and the leak scan clean. Each starts from `main` after
`steer-speed` has merged.

### Brief 1: Alerts and readable titles (largest gain)

Why first: the owner's explicit ask. The pile of raw commands is the main source of "messy".

- **Files:**
  - new: `public/label.js`, `public/notify-model.js`, `public/notify-store.js`, `public/view-notify.js`;
  - changed: `public/list-model.js` (remove attention; titles from `label.js`), `view-glance.js` (Alerts counter
    only; the other counters in Brief 2), `index.html` (bell, panel, toast), `style.css` (`.bell`, `.alerts`, `.toast`),
    `palette.js`, `url.js`, `keys.js`, `view-notice.js`, `view-run.js` (title, alert state), `app.js` (wiring),
    `src/server.mjs` (`FILES`);
  - docs: README "The page".
- **Decisions:**
  - the rule table in [alerts.md, "Rules"](ux-redesign/alerts.md#rules), as written;
  - the store in `localStorage`;
  - read on click or on opening the target;
  - 24 h expiry;
  - toasts only for `critical` and `error`.
- **Tests:**
  - new: `test/ui-notify-model.test.mjs` (checks 1–13, 16), `test/ui-notify-store.test.mjs` (14, 15),
    `test/ui-label.test.mjs` (17, 18);
  - updated: `ui-list-model.test.mjs` and `ui-app-render.test.mjs` (19, 22), and `ui-keys-palette-ui.test.mjs`.

### Brief 2: The Overview as a steering page, and calm visuals

Why second: it makes split, idle and waiting visible at a glance once alerts carry the problems.

- **Files:** `public/view-overview.js` (lede, Needs you, lanes, Waiting and Running rows, Today), `view-glance.js`
  (Running, Waiting, Idle), `list-model.js` (Running and Waiting split, Branches active only, three-part sub-line),
  `view-machine.js` (Connection, waiting for it), `view-job.js` (contradicting facts, empty tiles), `format.js`
  (glossary), `motion.js` (aria-hidden digits, no elapsed roll), `shader.js`, `bg-beams.js` (off by default, no mood),
  `style.css` (remove mood, spill and eyebrow; add `.lane`, `.crow`; 2 × 2 glance), `index.html` (remove the eyebrow and
  footer stats); docs: README "The page" and "Background".
- **Decisions:**
  - the counters and their order;
  - lanes instead of cards;
  - "queued" never shown;
  - the beams off by default.
- **Tests:**
  - `ui-app-render.test.mjs` (19–21, 23–25);
  - `ui-view-job.test.mjs` (26);
  - `ui-shader.test.mjs` (23);
  - `ui-static.test.mjs`: the contrast checks still hold without the glow.

### Brief 3: Jobs pane sort, filter, group and tabs

Why third: daily use, but one click down. It depends on the `steer-speed` blocks being merged.

- **Files:** `public/view-jobs.js` (tabs, toolbar, group headers), `journal-model.js` (`filterEntries` with `st`, `b`,
  `w`; a new `sortEntries`), `url.js` (`t`, `st`, `b`, `w`, `s`, `g`), `view-steer.js` (mounted in Steering, no logic
  change), `view-group.js` ("Gates today"), `style.css`; docs: README "The Jobs pane".
- **Decisions:**
  - the default sort;
  - the group-by options;
  - "Save view" in `localStorage`;
  - a Wave filter that shows only when the data has it.
- **Tests:** `ui-jobs-render.test.mjs` (27–29), and `ui-journal-model.test.mjs` for sort and filter. The
  `journal-100` counts in `expected.json` must not change.

## Risks

- **"Dispatcher gone" may be a false positive** for fresh waiting entries (seen on entries 2 min old). The 2-minute grace
  and the per-dispatcher grouping keep this to one alert. If it persists, check the collector's `ownerAlive` against the
  producer's process model before trusting the alert.
- **The read state differs between browsers.** It is acceptable while one person reads the page. Swap the store behind
  `notify-store.js` if that changes.
- **The journal window is 100 entries.** A failure that leaves the window leaves the derived alerts. The History log in
  `localStorage` keeps its record: it is recorded when it was open and is marked `expired`.
- **Title rules are heuristics.** An unknown launcher falls back to the label, which is no worse than today. The
  label-corpus test guards against regressions.
- **The briefs conflict with `steer-speed`** in `list-model.js` and `view-jobs.js`. Start them only after it merges.

## Owner's answers (they override the recommendations below)

1. **Read state:** per browser (`localStorage`). No server store.
2. **Background beams:** keep them as they are today. They are not part of this redesign; leave their behaviour unchanged.
3. **An unread failure that nobody fixed** hides after **8 hours** (not 24 h). Read, fixed since, or the cause ending still
   hide it sooner.
4. **Waves:** yes. The producer writes an optional `wave` field per entry (free text, at most 40 characters, optional in
   `job-journal/1`); the Wave filter shows once entries carry it.
5. **The word on the page:** "branch".

## Questions for the owner (answered above)

1. **Read state: one browser, or shared?** Do you read the monitor from more than one browser or device (a phone over
   `--lan`)? Recommendation: per browser, in `localStorage`, now. Add the server store later only if you do.
2. **Background beams:** off by default, or remove them? Recommendation: off by default and kept as an opt-in, with no
   link to fleet state.
3. **Expiry of an unread failure that nobody fixed:** 24 h? Recommendation: 24 h. It is the same as `keepFinishedHours`
   for Ghidra rows.
4. **Waves:** should the producer write an optional `wave` field per entry? The journal has none, so the Wave filter
   stays hidden. Recommendation: yes, as free text of 40 characters at most, in `job-journal/1` as an optional field.
5. **The word:** "branch" or "worktree" on the page? Recommendation: "branch". It is the word you use, and the worktree
   label is the branch name in practice.
