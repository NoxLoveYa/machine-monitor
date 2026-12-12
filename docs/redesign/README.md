# Page redesign: three prototypes

`a.html`, `b.html` and `c.html` each stand alone and use invented data that changes every second. Add `?perf` for the shader cost meter, `?fps=60` for a higher frame cap and `?bg` for the background alone. `Ctrl K` or `/` opens the palette.

**Recommendation: C (mission control), with A's detail pane as a slide-over on click.** C is the only direction that answers every question on one 1440 × 900 screen without scrolling: what runs where, for which worktree, how far along, what failed and when, and which machine is in trouble. It also shows the last 30 minutes. A reads best for one job at a time. B looks best but needs scrolling to see the jobs. The accent is a single token, so C can use Raycast red or Reflect violet instead of teal.

## Why the current page is hard to read

- Body text is 13–14 px and captions 11.5–12.5 px, grey on near-black. Key numbers (CPU %) are 12 px next to 4 px bars.
- There is no hierarchy: tiles, tabs, filters, cards and the rail have the same weight, and only the clock is larger than 16 px.
- Projects often shows one "Quiet" line in an empty screen. Machines is two-column card soup, and the 340 px rail competes with it.
- Almost nothing moves, and the static gradient reads as flat.

## A · Command window (Raycast)

**Pitch.** One floating window: a search bar with four large counters under it, a list on the left and a detail pane on the right. The list sections are Needs attention, Running, Machines, Projects and Recently finished. Arrow keys move the selection, typing filters and `Ctrl K` jumps anywhere. It is dense, quiet and the most readable for one job at a time.

- **Layout:** the window is 1240 px wide, with a command bar, a glance strip, a 430 px list, the detail pane and a footer with keycaps. A job detail shows a 68 px %, a bar, four metric tiles, the log and facts. A machine detail shows four large meters (CPU, memory, GPU, VRAM), disks and its jobs. At ≤ 900 px only the list shows, and the detail slides over it.
- **Motion:** the window enters with scale and rise, and its gradient border rotates. The selection highlight slides between rows. Digits roll, bars glide and running bars carry a sheen. Rows and log lines enter with a stagger, and states flash on change. Panels have a cursor spotlight and a lit border.
- **Shader:** diagonal crimson light ribbons with blue edges that dissolve into dither grain, plus thin streaks, stars and a cursor light. `mood` brightens the ribbons on a failure or an offline machine; `energy` (running jobs) sets the drift speed.

## B · Now running (Reflect)

**Pitch.** A landing page about your fleet. The headline is "4 jobs running", with one sentence under it ("Desktop is building… checks.sh failed on Mac 3m ago. Laptop is degraded."). The machines orbit a glowing core beside it. Large live job cards follow, then Needs attention, Projects and a timeline. It is the most emotional direction and suits a wall screen.

- **Layout:** a sticky pill nav with a sliding indicator, then a hero with a 76 px headline, a 19 px sentence, three 34 px facts and the orbit. Job cards show a 48 px %, the ETA, the current step, elapsed time, cores, memory and the last log line. At ≤ 640 px everything stacks.
- **Motion:** the orbit rings rotate, nodes bob, data flows along the links and the core pings. Running cards have a rotating violet border. Digits roll, bars glide with a sheen and events slide into the timeline. The sentence rewrites itself on change, sections enter with a stagger and the nav blurs once the page scrolls.
- **Shader:** violet and indigo aurora curtains (two warped fBm layers), a glowing planet rim below the hero that sinks as the page scrolls, stars, grain and a cursor glow. `mood` warms the palette.

## C · Mission control (recommended)

**Pitch.** One swimlane per machine. Job bars cover the last 15, 30 or 60 minutes, with a glowing "now" line at the right edge. Running bars grow into it live, filled to their progress. Above the lanes are four 46 px counters; below them are the live jobs (large %) and the events. Load, activity, failures and trouble all show on one screen.

- **Layout:** a top bar with a range toggle and a 26 px clock, then four KPI tiles: Running, Queued, Failed (1 h), Machines healthy. Each lane header shows the name, status, CPU / MEM / GPU at 16 px and the reason when degraded or offline. Bars are coloured by kind; done bars are muted and failed bars red. A narrow running bar puts its label to its left, and a tooltip shows the full job. At ≤ 760 px headers stack above their tracks, the range becomes 15 m and the KPIs form a 2 × 2 grid.
- **Motion:** the axis and every bar slide left with one linear 1 s transform per poll, so the chart flows continuously. Bar width is a `scaleX` on an inner layer, so labels are not stretched. The bar head pulses at the "now" line, which has a scan glow. Numbers roll, bars flash on change, list rows enter and leave, and the range pill slides.
- **Shader:** a teal nebula (two warped fBm layers) over a perspective grid floor that scrolls toward the viewer. A horizon glow, a slow scanline, stars, grain and a cursor light complete it.

## Shared rules

- **Text and colour:** body ≥ 15 px, and numbers 24–76 px mono with tabular figures. Text is `#f4f4f6`, `#b7b7c2` or `#8f8f9c` on surfaces of `#0c0d10` or darker, which gives about 5.9:1 or better (WCAG AA). Each direction has one accent family. Status colours are fixed: green done/online, red failed, amber degraded, grey offline/queued.
- **Shader harness:**
  - Device pixel ratio capped at 1.5 and the render target at 0.5 × CSS pixels.
  - Frame rate capped at 30 fps.
  - The loop stops on `document.hidden`, and `html.paused` pauses every CSS animation.
  - Under reduced motion, the page draws one still frame.
  - Without WebGL, or after a lost context, the page keeps the CSS gradient.
- **Motion:** only `transform`, `opacity` and uniforms animate. The exception is the spotlight, which moves a gradient through `--mx` and `--my` and repaints only the hovered element. Reduced motion stops rotation, sheens, pings and rolls.

### Measured shader cost

Measured in the OpenChamber in-app Chromium, an integrated preview. Each frame was followed by a 1-pixel `readPixels` to force the GPU to finish, and the result is the average over up to 60 frames.

| | 797 × 636 (shipped) | 1593 × 1272 (full) | CPU per frame |
|---|---|---|---|
| A beams | 0.39–0.60 ms | 0.40–0.64 ms | 0.01–0.03 ms |
| B aurora | 0.38 ms | 0.49 ms | 0.005 ms |
| C nebula | 0.45 ms | 0.46 ms | 0.002 ms |

- Full resolution costs about the same as half resolution, so the GPU sync dominates. The shading itself costs under 0.5 ms a frame, which is at most 1–2 % of GPU time at 30 fps.
- No long tasks were recorded.
- rAF smoothness could not be measured, because the panel throttles background tabs.
- For the app, I suggest 15 fps while nothing runs, plus a setting to turn the shader off.

## Mapping to the real app (CSP `script-src 'self'; style-src 'self'`)

- Shared and direction CSS go into `public/style.css`. The `style="--c:…"` attributes become classes; dynamic values go through `el.style.setProperty` only.
- `startShader` goes into a new `public/shader.js`, and each fragment shader into `public/bg-<name>.js`, exported as a JS string. Neither is inline, and WebGL needs no CSP change.
- `ticker`, `flash`, `syncList` and the spotlight extend `motion.js` and `dom.js`.
- The palette restyles `palette.js`.
- `derive` and `sentence` already exist in `model.js` (`fleetOf`, `groupJobs`, `groupSentence`).
- The simulated fleet becomes `serve --demo` data.
- No `innerHTML`. Every new module needs an entry in `FILES` in `src/server.mjs`.
