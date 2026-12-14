# UX redesign: alerts

Part of [the UX redesign](../ux-redesign.md). Names are invented, as there.

## 2. Alerts (notifications)

### Derivation

A new pure module, `public/notify-model.js`, turns `(state, now)` into a list of open alerts. It is deterministic: the
same input gives the same output, in the same order. It takes over what `freshFailures`, `failFirstPassed`,
`journalAttention`, `troubledMachines`, `noticeRows` and `policyRow` do in `list-model.js` today.

```js
// -> [{ key, sev, kind, title, sub, group, target, count, firstAt, lastAt, items: [sel], resolvedBy? }]
export function deriveAlerts(state, now) {}
```

### Rules

The severities are `critical`, `error`, `warning` and `info`. Only `warning` and above count toward the bell.

| Kind | Severity | Raised when | Group key (one alert per key) | Resolved when |
|---|---|---|---|---|
| Machine down | critical | Status `offline` for 2 polls or 30 s, whichever is later (not `paused`) | `machine:<id>` | It answers again |
| Config error | critical | `config.error` | `config:error` | The error is gone |
| Journal unreadable | critical | A source has had `ok: false` for 30 s (one failing poll is a hiccup: the page counts it in `watch`) | `journal:<machine>` | It reads again |
| Job failed | error | `isFailure(e)` (not expected, not fixed since); a process row `failed` | `fail:<project>/<worktree>/<commandKey(e)>` | **Fixed since** (a later `ok` of the same key) |
| Gate failed | error | A group entry fails. Its failing jobs are **items of this alert**, not alerts of their own | `gate:<project>/<worktree>/<commandKey(gate)>` | The gate is fixed since |
| Hang or limit | error | An attempt has outcome `limit` or a reason that matches `hung` | as Job failed | as Job failed |
| Long wait | warning at ≥ 10 min (`WAIT_ALERT_MS`); **error** at ≥ the steering limit (`desktopWaitMs()`, 60 min by default, 60:00 itself included) | A live entry has waited that long | `wait:<machine of the first wait reason>:<reasonKind>`, or `wait:none` | No job in the group still waits that long |
| Idle while waiting | warning | `idleSignals(…, IDLE_ALERT_MS)` | `idle:<machine>` | The machine is busy, or nothing waits |
| Dispatcher gone | warning | A live entry has `dispatcherGone` and the page has seen the flag for 2 min, or for one more poll (3 s) when the entry was last written ≥ 2 min ago. The producer does not rewrite `updated` while a job runs, so `updated` alone says little: the page counts the flag itself (`watch`) | `gone:<origin machine>/<origin pid>` (all of its entries: one alert per dispatcher, never one per row) | The entries end or are marked stopped |
| Policy | warning | The job policy flags `warn` | `policy:<machine>` | No flagged job runs there |
| Fail-first run passed | warning | `isFailPassed(e)` | `failpass:<project>/<worktree>/<commandKey>` | Expires (24 h) |
| Desktop used on a short estimate | warning | `desktopUse` verdict `short` | `desk:<day>` | Expires (24 h) |
| Gate repeats | info | `gateRepeats` flags a branch-day | `repeat:<day>/<worktree>` | The day ends |
| Infra retry that passed | info | An `infra` attempt, then the job ended `ok` | `infra:<project>/<worktree>/<commandKey>` | Expires (24 h) |
| Config warnings | warning | `config.warnings.length` | `config:warnings` | They are gone |

These are all the kinds. A failure that "failed as expected" never raises an alert.

**Gaps in the data.** The journal is the newest 100 entries of a source, and a source can fail a poll. Neither ends an alert.
- A failure, a gate or a hang (`job-failed`, `gate-failed`, `job-hung`) that the data no longer shows stays open, from the page's memory, until it
  is fixed since or reaches its `expiresAt`. It then ends as `fixed` or `expired`, never as `resolved`.
- **Fixed since** is worked out from every passing run the data holds, not only from the failures still in it: the latest passing journal
  entry of the key, a gate whose failing jobs were fixed, and a process row that is `done` (its key is `fail:<project>/<worktree>/<label>`). A held
  failure ends as `fixed` when a pass ended after the failure's `lastAt`; a pass from before it fixes nothing.
- While a journal source cannot be read (`ok: false`), what only the journal says is held as it was: failures, long waits, idle capacity,
  dispatcher gone, notes and gate repeats. Machine, config and policy alerts do not depend on it.
  - An alert is held only while a source it came from is down. Each alert remembers its `origins`: the machines of the entries it is made of
    (`originMachine`, which is also the machine of the source that read them). A wait of a healthy source ends when it is over, whatever
    another source does. An alert with no origins on record is held by any source that is down.
  - A hold of an alert with no `expiresAt` (a wait, idle capacity, dispatcher gone, gate repeats) lasts at most 1 hour (`HOLD_MAX_MS`, counted from the first
    poll that held it, `heldAt` in the memory), then it ends as `resolved`. A note with an `expiresAt` is held until it expires.
- A held alert, and a key that returns unchanged (same `lastAt` within 5 s), is not news: no toast, not unread again.

**A long wait is as old as its oldest wait.** Its `firstAt` and `lastAt` are the oldest `since` of its jobs and never move later while the
alert is open. A third job that crosses 10 minutes, or the oldest waiter leaving, does not make a read alert unread or toast. Only a
higher severity (the wait crossing the steering limit) does.

**What the page remembers (`watch`).** `{ [key]: ms }` of what the data does not date: when a failing journal source and a gone dispatcher were first
seen (both wait before they are an alert), and when a process row's failure was first dated (a collector that runs less often than the poll
moves "finished N s ago" in steps; the row's time is fixed at first sight, so a read alert stays read). Only what is still true is kept.

**Grouping.**
- One alert per group key. `count` is the number of occurrences, for example "failed 3×" or "5 jobs".
- `items` lists the entries or rows. The alert's pane shows them, newest first.
- The panel and the Overview group alerts by branch (`project/worktree`). Fleet alerts (machines, config, journal, idle,
  policy and waits) go under one "Fleet" heading. A branch with several failing commands is one heading with one line
  per command, never one card per run.

**Episodes.**
- An alert's id is `<key>#<firstAt>`.
- When a resolved key comes back within 5 minutes, the old episode reopens (hysteresis: no flapping).
- When it comes back later, it starts a new episode with a new id.

### Read, unread and hidden

| State | Bell count | Overview "Needs you" | Panel Unread | Panel All | History |
|---|---|---|---|---|---|
| open, unread | yes (warning and above) | yes (top 3) | yes | yes | — |
| open, read | no | no | no | yes, muted | — |
| resolved (fixed since, back, started) | no | no | no | no | yes, with how it ended |
| expired (8 h after `lastAt` for a failure, a gate or a hang; 24 h for the notes marked "Expires (24 h)"; still open, never resolved) | no | no | no | no | yes, "expired" |

- **Read** means any one of these:
  - a click on the alert (it opens its target);
  - its "Read" button;
  - "Mark all read";
  - selecting the alert's target in the list or the palette.

  Seeing the panel is not reading.
- **Unread again:** a read alert becomes unread when its `lastAt` passes the `lastAt` it had when read by more than 5 s (a new
  occurrence; a machine's "finished N s ago" jitters by a second or two), or when its severity rises (a wait crosses 60 min).
- **Toast:** a new or re-opened `critical` or `error` alert shows a toast at the bottom right for 8 s. Several arriving
  together make one toast: "3 new alerts". It is announced through `announce.js`, as now, at most one message per 5 s.
  A toast never marks anything read. Reduced motion keeps the toast and drops its slide.
- **Colour:** severity is an icon plus a word (`✕ ERROR`, `▲ WARN`, `● DOWN`, `i INFO`), never colour alone. Red is
  used only for unread `critical` and `error`. Read alerts and History rows are grey.

### Where the read state lives

**Recommended: per browser, in `localStorage`.**

- The key is `mm.alerts.v1`, holding `{ v: 1, read: { [id]: { at, lastAt, sev } }, log: [...], open: { [key]: { id, firstAt, lastAt, sev, kind, title, sub, group, groupTitle, target, items, count, origins?, expiresAt?, heldAt? } }, watch: { [key]: ms } }`.
  - `open` is the memory of the episodes: their ids, the first time of what the data does not date, and what an alert needs to be shown again
    from memory when the data has a gap (`items` at most 50).
  - `watch` is described under [Rules](#rules); it is left out when empty.
  - `read` keeps at most 500 marks and none older than 7 days; a mark follows its alert down when the severity drops (a wait of 70 min that falls
    to 40 min stays read, and rising again is unread).
- `log` holds the History records:
  `{ id, key, sev, kind, title, firstAt, lastAt, endedAt, end: 'fixed' | 'resolved' | 'expired' | 'read', ref }`.
  It keeps at most 300 records, none older than 7 days, and under 100 KB.
- JSON that cannot be read, or a different `v`, resets the store. It never throws.
- Two tabs stay in step through the `storage` event. The rules that keep them from fighting over the value (`notify-session.js`, `notify-store.js`):
  - every draw starts from what the storage holds now (`store.memory()`), never from a copy the tab kept;
  - a draw that only answers another tab's event shows what is stored and writes nothing (`follow`);
  - `commit` merges and never replaces: the stored episode id and `firstAt` win, the History log is the union by id (the stored record wins),
    a read mark is the union by id (the later `at` wins);
  - a commit of the same memory as the last one, with nobody else having written, touches nothing;
  - the `storage` event merges as well: it takes the stored value into the tab's state (read marks and History by the same rules; the open episodes
    and `watch` are the stored ones) and writes the result back once, only when it differs from what is stored. A read mark made in the moment
    another tab commits is therefore never lost. The text written is the same for the same state (keys sorted, the History by `endedAt` then id), and
    the 500-mark cut goes by `at` then id, so tabs never keep re-adding the marks the other one pruned.

  Two tabs that draw the same data therefore settle in at most 2 writes, with the same ids, also for a record of something that ended.

Why per browser:

- The server is GET-only, and the README's security notes say so. On loopback it has no login, so a write endpoint
  would let any local account change state.
- Most alerts resolve from the server's own data (fixed since, back online, wait over), so two browsers mostly agree
  anyway. They differ only on what was read by hand.
- It needs no server change, no file and no migration.

The rejected option is on the server: `POST /api/alerts/read` with the token, an Origin check and an atomic file in the
config folder. It would make the read state shared by all clients, at the cost of the "GET only" and "the only writes are
to your own config" promises, a CSRF surface and a state file. Put the store behind `notify-store.js` (`isRead`,
`markRead`, `markAllRead`, `history`, `subscribe`) so that this can be swapped in later without touching the views.

### The bell panel

```
Alerts                                   [ Unread 3 ] [ All 5 ] [ History ]   Mark all read
─ docs ──────────────────────────────────────────────────────────────────────────────────────
 ✕ ERROR  queue.test.ps1 failed 2× on builder · 14:02, 14:20                   Open   Read
─ parser ────────────────────────────────────────────────────────────────────────────────────
 ✕ ERROR  gate failed at clippy · builder · 14:25 · 1 failing job              Open   Read
─ Fleet ─────────────────────────────────────────────────────────────────────────────────────
 ▲ WARN   mac-mini idle 12m while 3 win-build jobs wait                        Open   Read
 ▲ WARN   9 jobs waiting > 10m for builder (held for win-run) · longest 26m     Open   Read
 ▲ WARN   5 waiting jobs lost their dispatcher (main, pid 4242)                 Open   Read

History (7 days)
 14:31  ✓ fixed    docs · queue.test.ps1 · fixed by the 14:31 run
 13:10  ✓ back     builder answered again after 4m
 09:02  · expired  ui-pass · format.test failed (never fixed)
```

- On a wide screen it is a popover under the bell, 440 px wide, at most 70 % of the window high, and it scrolls inside.
  At 900 px or less it is a full sheet with a Back button.
- `#sel=alerts` opens it, and `#sel=alert:<id>` selects one alert.
- Keys: `n` opens it, `Esc` closes it, `r` marks the focused alert read and `Shift+R` marks all read. `r` and `Shift+R` act only while the panel is
  open (otherwise `r` is the first letter of a search), and `Shift+R` needs the Shift key (a Caps Lock "R" is not the chord). The palette action
  "Turn single-key shortcuts off" covers `n` and `r`. After Read, the focus goes to the next alert, else the one before, else the tab. `Esc` in
  the search field closes the open panel first.
- At 900 px or less the panel opens with `showModal()`, so the page behind it is inert and `Esc` closes it (the page follows the dialog's `close` event).
  A wide window uses `show()`.
- An alert's id may hold any character (a label with a quote or a backslash): the panel finds a row by comparing ids, never through a selector.

### The list sections that belong to alerts

- **Not counted:** what is listed but is not a job of its own, so that Running and Waiting have as many rows as their counters: a gate (a group
  entry), a process row that a counted entry already stands for (`inWorktreeOf`), and an entry of a machine that does not answer.
- **Dispatcher gone (will be closed):** live entries whose dispatcher process is gone (`dispatcherGone`, or `ownerAlive` false). They are never in
  Running or Waiting and in no counter (the header, the fleet tiles, the Overview, the project rows and the palette agree). The section is greyed
  and collapsed by default; Show or a search opens it. A link that selects one of its rows (an alert's "Open", an address) adds the section to the page's
  list of open sections once, so Hide closes it again and it stays closed. The project row says "dispatcher gone" (and "N gone") for such entries, never
  "not answering" or "not seen"; the palette lists them grey with "dispatcher gone"; the steering block's "Gates running" leaves them out. Idle capacity
  does count the running attempts of a gone entry as load on the machine they run on (deliberate: the process may still run there). One line per entry: its title and "written 4m ago"
  (`updated`, the producer's last write), the longest silent first. An entry leaves it when the producer's sweep marks it `stopped` (10 minutes);
  it is then in Recently finished as stopped. The bell has one alert per dispatcher (`gone:<machine>/<pid>`), not one per row.

