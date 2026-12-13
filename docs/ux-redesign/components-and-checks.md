# UX redesign: components and acceptance checks

Part of [the UX redesign](../ux-redesign.md). The check numbers are the ones the build briefs cite.

## 6. Components: keep, change, remove

| File | Fate | What |
|---|---|---|
| `public/notify-model.js` | **new** | `deriveAlerts(state, now)`: the rules in [alerts.md](alerts.md#rules). Pure. |
| `public/notify-store.js` | **new** | The `localStorage` store: read state, history log, `storage` event sync, reset on bad JSON. |
| `public/view-notify.js` | **new** | Bell button, panel (popover or sheet), toast, Unread / All / History tabs. |
| `public/label.js` | **new** | `jobTitle`, `jobChips`, short placement words. Pure. |
| `public/list-model.js` | change | Remove `attentionAll`, `capAttention`, `policyRow`, `journalAttention`, `ATTENTION_*`; split Running and Waiting; Branches holds active ones only; titles from `label.js`; three-part sub-line. |
| `public/view-glance.js` | change | Counters become Running, Waiting, Idle while waiting and Alerts; 2 × 2 grid at 900 px or less. |
| `public/view-overview.js` | change | Lede rules, "Needs you", machine lanes, compact Waiting and Running, Today line; remove the job cards. |
| `public/view-jobs.js` | change | Tabs, state, branch and wave filters, sort, group, Save view; host `view-steer.js` in Steering. |
| `public/view-run.js` | change | Title from `label.js`; command first in facts; Where and why in 4 lines; desktop decision line; the alert's state with a Read button. |
| `public/view-job.js` | change | Hide contradicting facts; hide empty tiles. |
| `public/view-machine.js` | change | Connection fact; waiting-for-this-machine list; the machine's alerts. |
| `public/view-notice.js` | change | Keep only the config notices; the `notice:attention` and `notice:policy` panes go to the alert panel. |
| `public/palette.js`, `palette-ui.js` | change | The empty-query group "Needs attention" becomes "Unread alerts"; add actions "Open alerts" and "Mark all read". |
| `public/url.js` | change | `#sel=alerts`, `#sel=alert:<id>`; Jobs `t`, `st`, `b`, `w`, `s`, `g`. Old `f=attention` opens the alerts. |
| `public/motion.js` | change | Mark the digit strips `aria-hidden` with a hidden text value; no roll for elapsed times. |
| `public/shader.js`, `bg-beams.js` | change | Off by default; no mood input. |
| `public/format.js` | change | Glossary words ([layout.md, "5. One name, one place"](layout.md#5-one-name-one-place)); "queued" never shown. |
| `public/style.css` | change | Remove the mood, spill, edge and eyebrow rules; add `.bell`, `.alerts`, `.toast`, `.lane`, `.crow` (compact row) and the 2 × 2 glance. |
| `public/index.html` | change | Bell in `.cmd`; alert panel `<dialog>`; toast region; remove `.eyebrow`, `.gb`, `#estat`, `#fstat`. |
| `src/server.mjs` | change | Add the new modules to `FILES` (the static allow-list). No new route. |
| `public/view-steer.js`, `steer-model.js` | keep | As built on `steer-speed`; placed in Jobs › Steering. |
| `public/view-banner.js` | keep | The strip for a config error and for "monitor not answering". |
| `public/view-group.js` | keep, rename words | "branch" wording; "Gates today" line. |
| `public/model.js`, `journal-model.js`, `history.js`, `sparkline.js`, `dom.js`, `keys.js`, `announce.js`, `icons.js` | keep | `keys.js` adds `n`, `r`, `Shift+R`. |
| `README.md` "The page", `docs/job-journal.md` "On the page" | change | Describe alerts instead of Needs attention; the new counters and words. |

## 7. Acceptance checks

Each check is a `node --test` assertion. Most are on the pure modules (`notify-model`, `notify-store`, `label`,
`list-model`). The rest use `test/support/fake-dom.mjs`.

Alerts:

1. A failure alert marked read is not counted in the bell and is not in the Overview's "Needs you".
2. A read failure alert becomes unread when the same command fails again in the same branch.
3. A wait alert read at 15 min becomes unread when the wait passes 60 min, and its severity is `error`.
4. A failure with a later `ok` of the same `commandKey`, project and worktree has no open alert. History holds it with
   `end: 'fixed'` and the passing run as `ref`.
5. Two failures of one command in one branch give one alert with `count: 2`.
6. A gate that failed because one of its jobs failed gives one alert (the gate's), and that job is in its `items`.
7. Five live entries with the same origin pid and `dispatcherGone` give one alert. With `dispatcherGone` for less than
   2 min, they give none.
8. Waits of 9 min give no alert. A wait of 10 min gives a warning, and one of 60 min gives an error.
9. A fail-first run that failed gives no alert. A fail-first run that passed gives a warning.
10. A machine offline for one poll gives no alert. After 2 polls and 30 s it gives a `critical` alert, which resolves
    when the machine answers.
11. An unread error whose `lastAt` is more than 24 h old is not open. History holds it with `end: 'expired'`.
12. The bell count equals the number of rows in the Unread tab with severity `warning` or above.
13. `deriveAlerts` returns the same list, in the same order, for the same `(state, now)`.
14. When `mm.alerts.v1` holds invalid JSON, the page renders, the store resets, and no error reaches the console.
15. The History log never holds more than 300 records or any record older than 7 days.
16. A key that comes back within 5 min of resolving keeps its id. A key that comes back after that gets a new id.

Labels and list:

17. No list row title, job pane heading, alert title or palette result starts with `powershell`, `pwsh`, `bash -c`,
    `cmd /c` or `node `. The test covers every `label` and `command` in `test/fixtures/journal-100`.
18. The example table in [layout.md, "Job titles"](layout.md#job-titles-publiclabeljs-pure) holds: `jobTitle` gives each listed title.
19. The list has no section with id `attention`. It has `running` and `waiting` as separate sections, and the Running
    section's row count equals the Running counter.
20. No rendered text contains the word "queued".
21. A row's sub-line has at most three ` · `-separated parts. A row has at most one chip.
22. No job appears in two list sections, apart from a failed job that is both in Recently finished and in its alert
    (an alert is not a list section).

Visuals and accessibility:

23. With an empty `localStorage`, the shader does not start and `html` has no `data-mood` attribute.
24. Every digit strip of a counter is inside an `aria-hidden="true"` element. The counter button's accessible name is
    "6 running" (the value and its words only).
25. At 390 × 844 the four counters are visible without horizontal scrolling, and the bell is visible.
26. The job pane never shows a fact "Log quiet for" a span longer than the job's elapsed time.

Jobs pane:

27. `s=wait` puts the entry with the oldest `times.requested` among the waiting ones first.
28. Save view, a reload with an empty fragment, and Reset: the saved view applies after the reload, and Reset clears
    `mm.jobs.view`.
29. The Wave filter is hidden when no entry has a `wave`.

