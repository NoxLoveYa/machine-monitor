# Design: page UX v2 (fleet, projects, activity, palette, motion)

Status: implemented. What it describes is in the README: [The page](../README.md#the-page) (tabs, address, palette, keys, motion) and [Job rows](../README.md#job-rows). This document keeps the reasoning, the exact rules and the build plan.

Scope: `public/`, the file allowlist in `src/server.mjs`, tests, README "Job rows". Data: `/api/state`
as in [design-config-v2.md, section 6](design-config-v2.md#6-apistate-additions); v1 data keeps working. Mockup of the
default view: [mockup-ux-v2.html](mockup-ux-v2.html) (invented data). **Its `<style>` is the reference for exact CSS**
(tokens, card border mask, star field, beam); this doc gives the rules.

## Recommendation

- **One screen, three layers:** top bar â†’ **fleet strip** (a tile per machine, always visible) â†’ tabs
  **Projects | Machines | Activity**; at â‰¥ 1280 px an **activity rail** sits right of Projects and Machines.
- **Default tab:** Projects when `projects.length > 0`, else Machines (v1). `#view=` overrides.
- **Motion is one-shot.** Continuous only: a **beam** on running rows (â‰¤ 12, on screen, data live) and a loader line
  while connecting. Nothing runs: nothing moves. Tab hidden or reduced motion: nothing moves.
- **Static CSS background** (violet radial gradients, masked star field, a "mood" tint that cross-fades once when fleet
  health changes). **No WebGL**: an always-on shader or a rotating full-viewport layer keeps the GPU awake all day for
  decoration.
- **Look:** Reflect's `#030014` and violet accents, Raycast's greys, masked gradient borders and status colours. No
  `backdrop-filter` on cards (top bar and palette only).
- **âŒ˜K / Ctrl+K or `/`:** Raycast-style palette in a native `<dialog>`; fuzzy jump to machine, project group or job.
- **Keyed reconciliation grows:** exit animations, focus kept, open body rebuilt only on new data, hidden tab and hidden
  views untouched. `app.js` splits into ES modules and re-exports the test API.

## Constraints

- Zero dependencies, no build, no remote fonts. CSP `script-src 'self'; style-src 'self'`: no inline `<style>`,
  `<script>` or `style=` markup, no `setAttribute('style', â€¦)`; `el.style.setProperty()` is fine.
- Machine data only as text/attributes; no `innerHTML`, `outerHTML`, `insertAdjacentHTML`.
- The server serves an explicit allowlist (`FILES`): every new module needs an entry.
- All day: idle = no running animation, no rAF loop, â‰¤ 1 text pass per second.
- v1 state (`{ generatedAt, machines }`) and the current job schema render; rows stay `<button aria-expanded>`;
  `#open=` links unchanged; usable at 360 px.

## 1. Information architecture

### 1.1 Layout

```
â”Œ Machine Monitor  [âŒ• Search machines, projects, jobs  Ctrl K]   [1 warning] [â— Live] 10:47:53 â”
â”œ banner (only when config.error)                                                             â”¤
â”œ fleet: [Desktop] [Laptop] [Mac] â€¦                        grid auto-fill minmax(220px, 1fr)  â”¤
â”œ [Projects 1 | Machines 2 | Activity 3]     [All | Running | Attention]                      â”¤
â”œ main view                                                  â”‚ activity rail 340px (â‰¥1280)    â”¤
<1280: no rail. â‰¤640: bar wraps, search full width, fleet scrolls sideways (snap, 208px tiles).
```

### 1.2 Fleet strip

Tile = `<button>`: click â†’ Machines tab, `#m=<id>`, scroll to the column, ring it once. Name for assistive tech:
"Desktop, online, CPU 62 percent, memory 41 percent, 2 running, 1 failed".

- Line 1: status dot, **name**, OS word right. Line 2: CPU and memory mini bars (4 px) with percent (tone orange â‰¥ 70,
  red â‰¥ 90 as today). Line 3: `2 running` (running + degraded), `1 failed` (failed, `finishedAgoSec` < 900) in red,
  queue summary (`queue 1 running Â· 2 waiting`) if it has queues, power right (`AC`, `Battery 54%`, red < 20 %).
- **degraded:** yellow dot, reason on line 3 (full text in `title`). **offline:** grey dot, last bars at 45 %,
  `Offline Â· 4m Â· <ssh message>`. **paused:** pause glyph, `Paused`, no bars. **connecting:** blue dot, loader line.

### 1.3 Projects view (default with v2 data)

One **group card** per `(projectId, worktree)` (`groupJobs`, 6.1):

```
App / wt-x                                       2 running Â· 1 failed
building on Desktop Â· testing on Laptop Â· failed on Mac 3m ago
 [build ] cargo build   âŸ¨DesktopâŸ©      4m 35s  6.3 cores Â· 2.6 GB
          â–°â–°â–°â–°â–°â–°â–±â–±â–±â–± â‰ˆ57%  121 of ~212 units Â· ~2m left
 [failed] checks.sh     âŸ¨MacâŸ©          failed 3m ago Â· after 4m 10s
```

- Header: project `name` / worktree in mono (`main` when `main` or absent), counts right.
- **Sentence** (`groupSentence`): running jobs by verb (`build` building, `test` testing, `analysis` analysing, other
  `running <kind>`) and machines; then queued, degraded, `failed on â€¦ <ago>` (< 1 h). â‰¤ 3 clauses, then `+N more`.
- Rows: the existing job row plus a **machine chip** after the label. Order: running, degraded, queued, failed, done;
  then machine order, then collector order. Rows of an offline machine: dimmed, no beam, `last seen 4m ago`.
- **Active** section (a running, queued or degraded job) then **Quiet** (only done/failed): a quiet group is one
  line, `App / wt-docs Â· last: done 2h ago on Desktop`, a button that expands it (memory only). Projects with no job:
  `Idle: App / main (Desktop, Mac, Laptop)` from `projects[].machines`.
- No `projectId`: grouped by `project` text (italic header, "by label"), then **Unassigned**. Gives v1 a usable tab;
  v1 still defaults to Machines.
- Grid `repeat(auto-fill, minmax(min(100%, 440px), 1fr))`. Stable order: `projects[]` order, `main` first, then
  alphabetical; label groups alphabetical; Unassigned last.

### 1.4 Machines view

Today's columns, restyled: card (name, OS Â· local/remote, status, age line, CPU/memory/disk meters, power pills,
notes), **Jobs** (no chip), then this machine's **queues** (moved into its column). Offline/paused body at 45 %
opacity (no `filter`).

### 1.5 Activity (rail and tab)

Derived client-side by `diffSnapshots` (6.1), newest first, â‰¤ 200 in memory, not persisted.

| Event | When |
|---|---|
| `started` / `queued` | new key running / queued; queued â†’ running |
| `done` / `failed` | becomes done / failed, or a new key appears finished; once per key per session |
| `degraded` | becomes degraded |
| `ended` | a running/degraded key disappears from a machine live in both snapshots with fresh data (neutral: the process left; duration â‰ˆ last `elapsedSec` + poll gap) |
| `machine-added` / `-removed`, `offline` / `online`, `paused` / `resumed` | id appears/disappears (hot reload); crossing live (online, degraded) â†” offline; `paused` flips |
| `config` | `generation` rises, `error` set or cleared |

- Item: `HH:MM`, tone dot, text (`cargo test done on Laptop Â· took 4m 12s`, label and machine in `<b>`), sub line
  `App / wt-x`. Items with a job key are buttons that open the row (as the palette does).
- **Seeding:** the first snapshot gives `started` items for running jobs (`generatedAt âˆ’ elapsedSec`) and `done`/`failed`
  for finished ones (`generatedAt âˆ’ finishedAgoSec`), `seeded: true`: time shown as `â‰ˆ10:35`, no animation, a separator
  `page opened 10:41` above them.
- Activity tab: full width, filter `All Â· Jobs Â· Failures Â· Machines`, day headers.
- A hidden `aria-live="polite"` region announces `failed` and `done` only, â‰¤ 1 message per 5 s (joined).

### 1.6 Filters and URL

`#view=projects|machines|activity&f=running|attention&m=<id>&open=â€¦`. `hashFor` already keeps other parts; a new pure
`hashWith(current, { view, f, m })` sets them (empty removes). **Running** = running, degraded, queued. **Attention** =
failed < 1 h, degraded, and rows/tiles of offline or degraded machines. Filters apply to Projects and Machines, never
to the fleet strip. Nothing left: `Nothing matches "Running"` + `Show all`.

## 2. Command palette and keys

`<dialog id="palette">` via `showModal()` (focus trap, `Esc`, inert page); focus returns to the opener. Width
`min(640px, 100vw âˆ’ 24px)`, top `12vh`; â‰¤ 640 px: full width at the top.

- Input `role="combobox"` with `aria-controls` and `aria-activedescendant`; list `role="listbox"`, rows `role="option"`
  `aria-selected`. Arrow keys select; hover only highlights.
- Row: CSS glyph per type, title with matched ranges in `<mark>` (built from text pieces), muted subtitle, type word or
  keycaps. Footer: `â†‘â†“ move Â· â†µ open Â· esc close`. Selected: `#ffffff1a` + inner glow.
- â‰¤ 50 results by score, then type (actions, views, machines, groups, jobs), then index order. Empty query: attention
  items (failed < 1 h, offline/degraded machines), views, filters. Prefixes: `>` actions, `@` machines, `#` groups,
  `!` jobs. Index rebuilt on each poll while open; selection kept by item id.

| Item | Title / subtitle | Enter |
|---|---|---|
| View | `Projects` / `view Â· 1` | switch tab |
| Filter | `Show running only`, `Show attention`, `Show all` | set `f` |
| Machine | `Desktop` / `online Â· 2 running Â· CPU 62%` | Machines, `#m=`, scroll, ring |
| Group | `App / wt-x` / its sentence | Projects, scroll, ring |
| Job | `cargo test` / `Laptop Â· App / wt-x Â· running 1m 34s` | tab that holds it (from Activity: Projects), open if closed (`toggleJob`), `scrollIntoView({block:'center'})`, focus its button |
| Action | `Close all open rows`, `Turn single-key shortcuts off/on`, `Keyboard shortcuts` | as named |

**`fuzzy(query, text)`** (pure): case- and accent-insensitive; query split on spaces, each token a subsequence of
`title subtitle keywords`. +1 per char, +8 at a word start (index 0 or after space, `/ - _ Â· .`), +5 at index 0, +4 per
char continuing a run, âˆ’1 per skipped char between matches (â‰¤ âˆ’20 per token); greedy pass plus one pass from each
word start, best kept. Returns `{ score, ranges }` (half-open) or `null`.

| Key | Action |
|---|---|
| `âŒ˜K` / `Ctrl+K` | toggle palette (also in inputs) |
| `/`, `?` | palette; `?` lists shortcuts |
| `1` `2` `3` | tabs |
| `j` / `k` | focus next / previous job row in the view |
| `Enter` / `Space` | toggle focused row (native) |
| `Esc` | close palette, else clear filter |
| `â†` `â†’` `Home` `End` | tab list (`role="tablist"`, roving `tabindex`) |

Single keys never fire in inputs or with Alt/Ctrl/Meta, and can be turned off (`localStorage mm.keys=off`, WCAG 2.1.4).

## 3. Motion

### 3.1 Tokens

```css
--dur-press: 120ms; --dur-ui: 160ms; --dur-move: 450ms; --dur-bar: 700ms; --dur-settle: 1000ms;
--ease-out: cubic-bezier(.16, 1, .3, 1);   /* overlays, enters, tab indicator */
--ease-soft: cubic-bezier(.6, .6, 0, 1);   /* fades, mood */
--ease-bar: cubic-bezier(.2, .8, .2, 1);   /* bars, as today */
--ease-io: cubic-bezier(.45, 0, .55, 1);   /* beam */
```

Animate `transform` and `opacity` only (plus colours of small elements). Never `filter`, `backdrop-filter`, `width`,
`height`, or `box-shadow` itself: pulses fade a pseudo-element that holds the shadow.

### 3.2 Triggers

| Trigger | Motion |
|---|---|
| Number change (tiles, group counts) | tween 400 ms `--ease-out`; one shared rAF loop, stopped when idle |
| Bar value | full-width fill moved by `translateX(calc((var(--p) - 1) * 100%))` in an `overflow:hidden` track, `--dur-bar` (hatching keeps its shape) |
| Row / tile / card enters (not first render) | opacity 0â†’1, `translateY(8px)â†’0`, `--dur-move --ease-out`; a job the event feed saw start (a poll, not a redraw) also gets one blue sheen sweep (900 ms). A change the user made (filter, tab, a group expanded, Esc) and the first render after a hidden tab redraw silently: no enter, no sheen |
| â†’ done | badge colour 300 ms; green inner glow fades in and out (1200 ms); bar to 100 % |
| â†’ failed | red ring + inner glow, once, 900 ms; then a static 2 px red left edge |
| Any state change | the machine's tile glows the same, smaller (900 ms) |
| Removed | `data-exit`: opacity 0, `scale(.98)`, 250 ms, removed on `animationend` (400 ms fallback) |
| Machine offline | body opacity â†’ .45, `--dur-settle --ease-soft`; its beams stop |
| Tab switch | incoming fades in 160 ms; indicator slides 250 ms |
| Palette | opacity, `scale(.98)â†’1`, `translateY(-4px)â†’0`, 150 ms `--ease-out`; close 100 ms |
| Activity item | `translateY(-6px)â†’0` + fade, 300 ms |
| Jump (`#m=`, palette) | ring `inset 0 0 0 2px #fffc` fades out over 1200 ms |
| Mood | three fixed tint layers cross-fade, `--dur-settle` |
| **Running row (continuous)** | **beam**, 2.4 s `--ease-io` infinite, `translateX(-100%)â†’(340%)`: a 30 % white sweep inside the bar's fill, or a 1 px `--blue` sweep on the bottom edge of a row without a bar |
| **Connecting (continuous, short)** | loader line: 200 px, 1 px, `linear-gradient(90deg,#0000,#fff,#0000)`, 2 s |

The v1 pulsing run dot becomes a static dot in the state colour.

### 3.3 Budget

- **â‰¤ 12 beams.** Candidates: running rows in the visible view, `data-vis` (one `IntersectionObserver`), machine live
  and fresh, page connection live. `pickBeams` keeps the first 12 in DOM order; others show a static line at 35 %.
- **No entrance storm:** first render, the render after the tab returns, and seeded events never animate.
- **Tab hidden:** `html[data-hidden]` pauses all animations; polling and diffing go on; **the DOM is not touched**;
  one render without one-shots on return.
- **Reduced motion:** no transforms, no beams (static line), no sweeps or pulses (end state drawn at once), tweens jump,
  palette appears at once; opacity/colour transitions â‰¤ 150 ms stay.
- **Check:** demo idle â†’ `document.getAnimations().filter(a => a.playState === 'running').length === 0`; 20 running
  rows â†’ â‰¤ 12 plus loaders; no rAF scheduled without a tween.

## 4. Visual system

### 4.1 Tokens (exact values in the mockup's `:root`)

- Page `--bg #030014`. Surfaces `--s0 #07080a`, `--s1 #0c0d0f`, `--s2 #111214`, `--s3 #1b1c1e`; card fill
  `linear-gradient(137deg, #111214 4.87%, #0c0d0f 75.88%)`.
- Borders: card `linear-gradient(135deg, #ffffff1a, #ffffff0f 38% 62%, #ffffff1a)`; active group
  `linear-gradient(180deg, #cfb8ff3d, #cfb8ff00)`; accent pill `linear-gradient(90deg, #e59cff3d, #ba9cff3d, #9cb2ff3d)`.
  Selected/ringed glow `inset 0 0 12px #bf97ff3d, inset 0 -7px 11px #a48fff1f`.
- Text `#e6e6e6`, `--text-2 #a09fab`, `--text-3 #7d7c89` (â‰¥ 4.5:1 on `--s1`; check in build step 3). Lines `#ffffff14`,
  fills `#ffffff0a` / `#ffffff14`, selection `#ffffff1a`.
- Status: green `#59d499`, red `#ff6161`, blue `#57c1ff`, orange **`#ffc533`** (Raycast yellow), gray `#8b8a97`;
  accents violet `#ba9cff`, periwinkle `#9cb2ff`. **Tone names stay** (`blue green orange red gray`, plus `violet` for
  `analysis`), so JS and tests keep their strings. Machine: online green, degraded orange, offline/paused gray,
  connecting blue. Running kinds: build blue, test green, analysis violet, other gray.
- Radii: card 16, row 12, pill 999, keycap 6.

### 4.2 Type

`--font: "Inter", "Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", system-ui,
sans-serif` (Inter only if installed), `--mono: ui-monospace, "SF Mono", "Cascadia Mono", "JetBrains Mono", Consolas,
monospace`. Body 400 14/1.45, `letter-spacing: -0.12px`, `font-feature-settings: "ss01","cv10"`, `tabular-nums`.
Scale 11.5 (caps labels) Â· 12.5 (sub lines) Â· 14 Â· 16/600 (titles) Â· 22/600 (clock); headings `-0.02em`. Mono for
worktrees, commands, logs, keycaps.

### 4.3 Surfaces

- **Card:** gradient fill, radius 16; border = `::before` with 1 px padding, gradient background, masked with
  `mask-composite: exclude` (`-webkit-mask-composite: xor`). `@supports not (mask-composite: exclude)`: plain
  `1px solid var(--line)`.
- **Active group:** accent border + a faint violet top light. **Row:** no border; hover/open `--fill`; separators
  `0 -1px 0 var(--line)`.
- **Top bar pills:** `#ffffff05`, `1px solid #ffffff14`, radius 999, `backdrop-filter: blur(12px)` (small, static).
- **âŒ˜K button:** Raycast edge `inset 0 -1px .4px #0003, inset 0 1px .4px #fff3, 0 0 0 2px #00000080`; hover halo
  `conic-gradient(from 137deg, #0294fe, #ff2136, #9b4dff, #0294fe)` in `::after`, static `blur(24px)`, opacity 0â†’.35
  in 300 ms.
- `prefers-reduced-transparency`: solid `--s2`, no blur. `forced-colors: active`: `border: 1px solid CanvasText`,
  no beams or glows.

### 4.4 Background

`body::before` (fixed): two radial gradients, periwinkle `#9cb2ff24` top left, violet `#ba9cff1c` top right, over
`--bg`. `body::after` (fixed, top 70vh): ~20 one-pixel `radial-gradient` stars in a 640 Ã— 420 px tile, masked by
`radial-gradient(50% 50% at 50% 0%, #fff 60%, transparent 100%)`, opacity .45, fades in once. `.sky` holds three tint
layers (ok violet, warn yellow, bad red); `html[data-mood]` shows one. `mood()`: `bad` = a failed job < 15 min or a
machine that went offline this session; `warn` = degraded machine/job or `config.error`; else `ok`.

## 5. Empty, error and degraded states

- **No machines** (data arrived, `machines` empty): card "No machines yet. Add one; a running monitor picks it up within
  2 seconds." with `machine-monitor add laptop --ssh alice@laptop --name Laptop` and `machine-monitor add desktop`,
  each with Copy (hidden without `navigator.clipboard`, e.g. `--lan` over HTTP).
- **Before first data:** three skeleton tiles with loader lines, pill "Connecting".
- **`config.error`:** banner under the bar, red-tinted card, `role="alert"` on first appearance: "Config not applied:
  the monitor keeps the last valid config. Since 10:42." First 3 messages, `Show all (N)`. Not dismissible; fades out
  on the next valid save. **`config.warnings`:** yellow pill `1 warning` with a `<details>` list.
- **Offline machine:** grey tile, column at 45 %, "Offline Â· last data 4m ago Â· <ssh message>"; its rows keep the last
  values, counters stop, `last seen`, no `ended` events.
- **Host key not trusted** (`m.error` matches `/host key/i`): hint card: "This machine's ssh host key is not in your
  known_hosts. Run `ssh` to it once by hand (same user, key and port as the config), check the fingerprint and accept
  it. The monitor never adds host keys. `machine-monitor list` shows the host." The page never receives host or user.
- **Paused:** "Paused in the config", no meters. **Collector errors:** `no data: health, top` (orange) as today.
- **Server lost** (no poll for 6 s): pill "Reconnecting Â· 14s" red; `html[data-stale]`: beams stop, page at 85 %, no
  events until data returns.

## 6. Files and DOM strategy

| File | Holds |
|---|---|
| `index.html` | skeleton: bar, `#banner`, `#fleet`, tab list, `#view-projects`, `#view-machines`, `#view-activity`, `#rail`, `#live`, `<dialog id="palette">`, `.sky`, `<!--boot-->` |
| `style.css` | tokens, base, surfaces, components, motion, media queries (one file, sectioned) |
| `app.js` | boot, poll (2 s), tick (1 s), visibility, tab/filter state; **re-exports** what `test/app.test.mjs` imports |
| `format.js` | `duration`, `bytes`, `formatStat`, `formatCores`, `clockTime`, `ago`, `VERB` |
| `url.js` | `openJobs`, `fullValues`, `jobKey`, `fullKey`, `hashFor`, `hashWith`, `readHash`, `toggleJob`, `settleOpen`, `openFromHash` |
| `model.js` (pure) | `normalizeState` (v1 â†’ `config {version:1}`, `projects []`, `paused` from status), `fleetOf`, `groupJobs`, `groupSentence`, `diffSnapshots`, `seedEvents`, `mood`, `pickBeams`, `matchesFilter` |
| `dom.js` | `h`, `setText`, `setAttr`, `syncList`, `keepFocus` |
| `motion.js` | `reduced()`, `hiddenNow()`, `flash(el, kind)`, `tween(el, from, to, fmt)`, `enter`, `exit` |
| `rows.js` | `createJob`, `updateJob` (moved; chip; body rebuilt on change), `meter`, `setMeter` |
| `view-fleet.js`, `view-projects.js`, `view-machines.js`, `view-activity.js`, `view-banner.js` | `mount(root) â†’ { update(model, ctx), tick(ctx) }` |
| `palette.js` | `fuzzy`, `buildIndex` (pure), dialog UI |
| `keys.js` | key map, `j`/`k`, shortcuts on/off |

`src/server.mjs` `FILES` gains one `text/javascript` entry per file; keep the allowlist (no directory serving).

### 6.1 Shapes

```js
groupJobs(model) -> [{ key: 'app\0wt-x', type: 'project'|'label'|'unassigned', projectId: 'app', name: 'App',
  worktree: 'wt-x', active: true, counts: { running, queued, degraded, failed, done }, lastAt,
  rows: [{ key: 'desktop/proc-4120', machineId, machineName, live, job }] }]
groupSentence(group, now) -> [{ verb: 'building', machines: ['Desktop'], tone: 'blue' },
  { verb: 'failed', machines: ['Mac'], tone: 'red', agoSec: 180 }, ...]
diffSnapshots(prev, next) -> [{ id, at, type, machineId, machineName, jobKey?, label?, group?, durationSec?, seeded }]
```

`diffSnapshots(null, next)` is `[]`; jobs are compared only on machines live in both with a changed `updatedAt`; `at`
is `next.generatedAt` unless derived from `elapsedSec` / `finishedAgoSec`.

### 6.2 Loop

- **Poll:** fetch â†’ `normalizeState` â†’ `diffSnapshots` â†’ ring â†’ `model { state, fleet, groups, events, mood }` â†’ if
  visible: banner, fleet, **visible view only**, rail â†’ `settleOpen` â†’ mood â†’ announce. A view is updated when shown.
- **Tick:** `tick(ctx)` of fleet and visible view: only time text (elapsed, ago, ages, clock) via refs on elements.
- **First paint:** boot JSON â†’ render with `ctx.animate = false` â†’ `seedEvents`.

### 6.3 Reconciliation rules

1. Every list keyed: machines by id, groups by key, rows by `machineId/jobId` (the `#open=` key), events by id, disks
   by name, notes by id, queues by `machineId-index`.
2. A row key exists once per view; open state lives in `openJobs`, so views agree.
3. Write text/attributes only when they differ.
4. `updateJob` rebuilds the open body only when the job object changed, the row just opened, or a `fullValues`
   toggle ran; Elapsed/Finished facts update in `tick`. Text selection in an open row survives the tick.
5. Move elements only when order changed; `keepFocus` refocuses (`preventScroll`) an element a move blurred.
6. Removed elements: `exit()`, out of the key map at once; immediate removal under reduced motion, hidden tab, first
   render.
7. Views detect transitions (`dataset.state` before/after `updateJob`) and call `flash()`. `updateJob` stays motion-free
   and uses only what the test fake has: `createElement`, `createTextNode`, `append`, `replaceChildren`, attributes,
   `dataset`, `classList.toggle`, `style.setProperty`, `textContent`, `hidden`, `title`, `addEventListener`, `closest`.
8. No module touches `document`/`window` at import time.

## 7. Tests

**`test/app.test.mjs`:** imports unchanged (re-exports). Change only the two bar assertions
(`style.width === '20%'` / `'27.5%'` â†’ `--p === '0.2'` / `'0.275'`; the fake `style.setProperty` records into a map).
Everything else should pass as is: button, `aria-expanded`, `aria-controls`, `inert`, empty closed body, badge texts
and tones, `â‰ˆ20%`, caption, `1m 30s|0.4 cores Â· 150 MB`, facts order, Show more/less, re-created row open, state badges,
`failed 30s ago|after 1m 40s`, hash and `settleOpen`. The chip goes inside `.job-label` so `head.children` (0 badge,
2 stats, 4 progress) do not move. New case: same job object with larger `live` keeps the same `pre` node, and `tick`
updates the Elapsed `dd`.

**`test/ui-model.test.mjs`:** `normalizeState` on v1; `groupJobs` (`app`/`wt-x` on Desktop and Laptop in one group,
`main` apart, label group, Unassigned, order as 1.3, idle line, offline `live: false`); `groupSentence` (`building on
Desktop Â· testing on Laptop`, two machines in one clause, failed 2 h ago left out, 5 clauses â†’ 3 + `+2 more`);
`diffSnapshots` (new running â†’ `started`; running â†’ done once with `durationSec`, not again next poll; key gone on live
machine â†’ `ended`; offline â†’ `offline` and no job events; stale `updatedAt` â†’ none; id gone â†’ `machine-removed`;
generation 4 â†’ 5 â†’ `config`; `prev` null â†’ `[]`); `seedEvents` (`elapsedSec: 60` at `T` â†’ `started` at `T âˆ’ 60000`,
seeded); `mood`, `matchesFilter`, `pickBeams` (13 â†’ first 12).

**`test/ui-palette.test.mjs`:** `fuzzy('dsk', 'Desktop')` ranges `[[0,1],[2,4]]`; `'wtx'` matches `App / wt-x`;
`'xyz'` â†’ `null`; `'cb'`: `cargo build` above `scab`; `'des'`: `Desktop` above `daemons`; `'app lap'` needs both
tokens; `'resume'` matches `RÃ©sumÃ©`. `buildIndex`: one item per machine, group, job; ids stable across polls; prefixes.

**`test/ui-static.test.mjs`:** every `./x.js` import in `public/*.js` is in `FILES` and served 200 (`createServer`,
port 0); no `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `setAttribute('style'` in `public/`;
`index.html` has no inline script but the boot placeholder and no `style=`; `style.css` has a reduced-motion block and
no `url(http`; `hashWith('#open=a%2F1&view=compact', { f: 'running' })` â†’ `#open=a%2F1&view=compact&f=running`,
`{ view: '' }` removes `view`. Leak scan stays green (Desktop, Mac, Laptop, `app`, `wt-x`, `host.example`).

## 8. Build plan (one brief each; `node --test` green after each)

1. **Split, no visual change:** `format.js`, `url.js`, `dom.js`, `rows.js`, re-exports, `FILES`, `ui-static` test.
   Check: tests green, `serve --demo` looks the same.
2. **Model:** `model.js` + `ui-model.test.mjs`.
3. **Visual system:** tokens, type, surfaces, background, restyled rows/meters, bars via `--p` (edit the two asserts).
   Check: demo matches the mockup's look; `--text-3` contrast; forced colors and reduced transparency by hand.
4. **Layout and views:** bar, fleet, tabs + `hashWith`, Projects, Machines (queues in column), Activity, section 5.
   Check: v2 demo and a v1 config; 360 px; a machine added/removed in the config appears/disappears within 2 s; old
   `#open=` links open rows.
5. **Motion:** `motion.js`, enter/exit, flashes, beams + observer + budget, tweens, hidden/reduced. Check: 3.3 numbers;
   60 s DevTools trace of the idle demo has no frames between ticks; tab hidden 1 min then back plays nothing.
6. **Palette and keys:** `palette.js`, `keys.js`, `ui-palette.test.mjs`. Check: each key by hand; NVDA or VoiceOver
   reads options and selection; focus returns after `Esc`.
7. **Docs:** README "Job rows" (tabs, palette, `#view`/`f`/`m`), new screenshot from `serve --demo` (look at it first),
   `leakcheck`.

## 9. Risks and open questions

- **Background-tab timer throttling** can miss short jobs in the feed. Accepted; the feed says `page opened`, and
  finished Ghidra/step-log rows are still caught.
- **A row in two views** doubles DOM; bounded by 100 jobs per machine and by updating only the visible view.
- **Inter missing:** system fonts; nothing downloaded. **Old `mask-composite`:** `@supports` fallback border.
- **Demo data** gets its project in config v2 step 5; before that the Projects tab shows label groups.
- Open: none blocking. Decided: activity not persisted (seeded instead); filters live in the URL only.
