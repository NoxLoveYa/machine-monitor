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
| Journal unreadable | critical | A source has `ok: false` | `journal:<machine>` | It reads again |
| Job failed | error | `isFailure(e)` (not expected, not fixed since); a process row `failed` | `fail:<project>/<worktree>/<commandKey(e)>` | **Fixed since** (a later `ok` of the same key) |
| Gate failed | error | A group entry fails. Its failing jobs are **items of this alert**, not alerts of their own | `gate:<project>/<worktree>/<commandKey(gate)>` | The gate is fixed since |
| Hang or limit | error | An attempt has outcome `limit` or a reason that matches `hung` | as Job failed | as Job failed |
| Long wait | warning at ≥ 10 min (`WAIT_ALERT_MS`); **error** at ≥ the steering limit (`desktopWaitMs()`, 60 min by default, 60:00 itself included) | A live entry has waited that long | `wait:<machine of the first wait reason>:<reasonKind>`, or `wait:none` | No job in the group still waits that long |
| Idle while waiting | warning | `idleSignals(…, IDLE_ALERT_MS)` | `idle:<machine>` | The machine is busy, or nothing waits |
| Dispatcher gone | warning | A live entry has `dispatcherGone` and was last written ≥ 2 min ago (`updated`: a dispatcher that is alive keeps writing it) | `gone:<origin machine>/<origin pid>` (all of its entries) | The entries end or are marked stopped |
| Policy | warning | The job policy flags `warn` | `policy:<machine>` | No flagged job runs there |
| Fail-first run passed | warning | `isFailPassed(e)` | `failpass:<project>/<worktree>/<commandKey>` | Expires (24 h) |
| Desktop used on a short estimate | warning | `desktopUse` verdict `short` | `desk:<day>` | Expires (24 h) |
| Gate repeats | info | `gateRepeats` flags a branch-day | `repeat:<day>/<worktree>` | The day ends |
| Infra retry that passed | info | An `infra` attempt, then the job ended `ok` | `infra:<project>/<worktree>/<commandKey>` | Expires (24 h) |
| Config warnings | warning | `config.warnings.length` | `config:warnings` | They are gone |

These are all the kinds. A failure that "failed as expected" never raises an alert.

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

- The key is `mm.alerts.v1`, holding `{ v: 1, read: { [id]: { at, lastAt, sev } }, log: [...], open: { [key]: { id, firstAt, lastAt, sev, kind, title } } }`. `open` is the memory of the episodes (ids, and the first time of what the data does not date).
- `log` holds the History records:
  `{ id, key, sev, kind, title, firstAt, lastAt, endedAt, end: 'fixed' | 'resolved' | 'expired' | 'read', ref }`.
  It keeps at most 300 records, none older than 7 days, and under 100 KB.
- JSON that cannot be read, or a different `v`, resets the store. It never throws.
- Two tabs stay in step through the `storage` event.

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
- Keys: `n` opens it, `Esc` closes it, `r` marks the focused alert read and `Shift+R` marks all read. The palette action
  "Turn single-key shortcuts off" covers `n` and `r`.

