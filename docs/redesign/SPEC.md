# Redesign spec: "Now" page

Target: `prototype.html` in this folder, with invented data and a 1 s simulated poll. Open it through any local
static server. Query flags: `?palette=<text>` opens the palette, `?open=<job id>` opens the drawer, `?bench` measures
the shader, and `?still` stops the simulation. This file says how to port the prototype into `public/`.

## Layout (one page, one focal point)

From the top:

1. **Nav pill** (sticky, glass). It holds the brand, section links (Now, Machines, Projects, Recent; scroll-spy sets
   `aria-current`), connection dot, clock and a white keycap **Search ⌘K / Ctrl K** button.
2. **Hero (Now).**
   - Gradient-bordered badge: "3 of 3 machines online | polled 2s ago". It turns red and names the machine when one
     is offline.
   - Two-line headline: "4 jobs running / across 3 machines." When nothing runs: "All quiet. / Nothing is running
     right now."
   - Lede: the kinds of work for the project, plus the latest result.
   - Worktree pills (`main analyzing · checking`). Click to focus a worktree; hover dims the other cards.
   - Four stat tickers: running, queued, failed in the last hour, machines online.
3. **Running job cards** (2 columns at ≥901 px, 1 column below), then an **Up next** strip (the queue). Each card shows:
   - kind badge · `App / wt` · machine dot and name
   - label (23 px) and summary
   - big % (46 px mono; `≈` when estimated) beside the progress text (`step 6 of ~28`, `412 of ≈664 units`,
     `phase 7 · …`)
   - 10 px gliding bar (hatched when estimated)
   - three facts: elapsed, cores, memory
4. **Machines.** Three glass tiles: icon, name, OS and cores and RAM, status pill, an alert line when offline or
   degraded, CPU/Memory/GPU as big numbers over 5 px meters (≥75 % amber, ≥90 % red), a GPU line
   (`name · °C · W / limit W`), then jobs and power.
5. **Worktrees | Recent results** (7fr / 5fr; stacked below 1100 px).
   - Projects: one lane per worktree with a sentence, the last result and a run-history strip of the last 7 results
     plus the running one. An accent bar marks lanes with running work. Click focuses the worktree.
   - Recent: a timeline of done/failed/offline/online events (`time · node · label + state`, `wt · machine · took`).
     Failures get a red tint, a glowing node and the first error line in mono.
6. **Footer** with key hints.

Overlays:

- **Drawer** for job detail. It is the right sheet at desktop width and a bottom sheet (88vh) at ≤640 px. Contents:
  badges, title, `App / wt · machine`, a progress block with a 52 px number and ETA, a 2-column facts grid with a
  wide Command row, sections, log tail, history.
- **Palette** (⌘K).

Readability rules applied:

- Body text is 15–16 px. Secondary text is ≥13 px at `--text-3 #9a94b5` on `#0c0a1a`, a contrast of 6.6:1.
- At most 3 metadata items per line, one accent family (violet) and state colours only for state.

## Tokens (`style.css :root`)

| Token | Value |
|---|---|
| bg / bg-2 | `#06050f` / `#0c0a1a` |
| surface | `rgba(16,13,31,.78)` + `backdrop-filter: blur(16px) saturate(140%)` |
| surface-2 / -3 | `rgba(255,255,255,.045)` / `.075` |
| line / line-2 | `rgba(255,255,255,.08)` / `.14` |
| text / -2 / -3 | `#f5f3ff` / `#c3bedb` / `#9a94b5` |
| violet / -2 / -3 | `#8b5cf6` / `#a78bfa` / `#c4b5fd`; magenta `#e879f9`; blue `#60a5fa` |
| ok / bad / warn / idle | `#34d399` / `#ff5c6c` / `#fbbf24` / `#8a84a3` |
| radii | 8 / 12 / 16 / 20 (cards) / 24 (drawer, palette) |
| card border | 1 px gradient `rgba(255,255,255,.15)→.04` (padding-box wrapper) |
| ease | out `cubic-bezier(.16,1,.3,1)`; in-out `(.65,0,.35,1)`; spring `(.34,1.4,.64,1)` |
| durations | fast 160 ms · base 260 · slow 520 · glide 900 |
| fonts | Inter/system stack; display = Inter Display fallback; mono = JetBrains Mono → ui-monospace → Cascadia → Consolas |

Type scale (px):

| Element | Size and weight |
|---|---|
| Headline | `clamp(40, 5vw, 72)`, 700, tracking −.04em; line 2 uses gradient text |
| Section h2 | 32 / 650 |
| Card label | 23 / 600 |
| Big % | 46 mono / 600 |
| Stat | 40 mono |
| Meter value | 26 mono |
| Lede | 19 |
| Body | 15–16 |
| Meta | 14 |
| Eyebrow | 13 mono, uppercase, tracking .14em |

Spacing: 120 px between sections (88 px at ≤640), 20 px grid gaps, 22–24 px card padding.

## Shader (`public/sky.js`)

Setup:

- WebGL1, one full-screen triangle on a canvas inside `.sky`. `.sky` is absolute, sits behind the hero and cards,
  and is masked to transparent at the bottom.
- Render target is the CSS size × min(DPR, **1.5**) × **0.5**.
- Frame rate is capped at **30 fps**.
- The loop stops on `document.hidden`, when an IntersectionObserver reports `.sky` off-screen, and on
  `webglcontextlost`.
- Under `prefers-reduced-motion` it draws one static frame (t = 4 s) and redraws only on resize or state change.
- Without WebGL, `html.no-gl` shows the CSS fallback: a repeating-linear-gradient streak band and radial ring glows.

Uniforms:

| Uniform | Meaning |
|---|---|
| `uRes` | drawing-buffer size |
| `uCss` | canvas CSS size |
| `uTime` | seconds |
| `uHero` | streak centre (headline centre, CSS px) |
| `uRing`, `uRingR` | ring centre and radius: top edge of the job grid, radius `clamp(60, gap·.95, 130)` |
| `uWarm` | 0..1, eased in JS. 0.62 while a job failed in the last 15 min (`mood() === 'bad'`) |
| `uEnergy` | 0..1, `min(1, running/5)`: brighter and faster |

Placement: `placeSky()` sets `uHero`, `uRing` and `uRingR` from `getBoundingClientRect` on load and from a
ResizeObserver. It never runs per frame.

```glsl
precision highp float;
uniform vec2 uRes, uCss, uHero, uRing; uniform float uTime, uRingR, uWarm, uEnergy;
float hash(vec2 p){ vec3 p3=fract(vec3(p.xyx)*.1031); p3+=dot(p3,p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
float vnoise(vec2 p){ vec2 i=floor(p),f=fract(p); f=f*f*(3.-2.*f);
  return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y); }
float band(float x){ float f=fract(x); return smoothstep(0.,.045,f)*(1.-smoothstep(.045,.5,f)); }
void main(){
  vec2 px=vec2(gl_FragCoord.x,uRes.y-gl_FragCoord.y)*(uCss/uRes);
  float k=clamp(uCss.x,390.,1440.), t=uTime*(.55+.7*uEnergy);
  vec2 q=(px-uHero)/k; float s=dot(q,vec2(.7071,-.7071)), a=dot(q,vec2(.7071,.7071));
  float warp=vnoise(vec2(a*2.4,t*.09))*.6+vnoise(vec2(a*9.+3.1,t*.2))*.1;
  float x=s*9.5+warp+t*.05, b=band(x), bb=band(x+.07);
  float env=exp(-s*s*30.)*exp(-a*a*9.), tail=exp(-s*s*5.)*exp(-a*a*2.2);
  float lines=smoothstep(.965,1.,fract(s*19.+warp*.5+t*.03))*tail;
  vec3 core=mix(vec3(.56,.33,1.),vec3(1.,.27,.38),uWarm), hot=mix(vec3(.93,.8,1.),vec3(1.,.78,.74),uWarm), fringe=vec3(.2,.38,1.);
  float I=b*env, calm=.62+.38*uWarm;
  vec3 col=(core*I*1.25+hot*pow(I,3.)*.55+fringe*max(bb-b,0.)*env*1.2+mix(core,fringe,.5)*lines*.2)*calm;
  vec2 r=px-uRing; float d=length(r), R=uRingR, y=(d-R)/R, up=smoothstep(.35,-.6,r.y/max(d,1.));
  vec3 ringCol=mix(vec3(.62,.42,1.),vec3(1.,.42,.55),uWarm*.7);
  float ring=exp(-y*y*260.), halo=exp(-abs(y)*4.2)*.55+exp(-abs(y)*1.3)*.14, pulse=.9+.1*sin(t*.8);
  col+=ringCol*(ring*1.5+halo)*pulse*mix(.35,1.,up)+vec3(1.)*ring*.55*up;
  col*=mix(1.,smoothstep(R*.35,R*.98,d),.85*step(d,R));
  for(int i=1;i<=3;i++){ float fi=float(i), Ri=R*(1.+.72*fi);
    float ang=mod(t*.05*(1.+fi*.35)+fi*1.9,3.14159); vec2 dp=uRing+Ri*vec2(cos(ang),-sin(ang));
    col+=vec3(.75,.68,1.)*(exp(-pow((d-Ri)/1.1,2.))*.16/fi*up+exp(-dot(px-dp,px-dp)/9.)*.9); }
  col+=ringCol*exp(-pow((px.y-uRing.y)/70.,2.))*exp(-pow((px.x-uRing.x)/(k*.32),2.))*.22;
  float g=hash(floor(gl_FragCoord.xy)), lum=max(col.r,max(col.g,col.b));
  col*=mix(1.,smoothstep(g-.18,g+.18,lum*1.5+.04),.8);              // static stipple grain
  vec3 bg=vec3(.024,.02,.059)+vec3(.05,.025,.11)*exp(-px.y/420.);
  col=bg+col*(.78+.4*uEnergy)+(hash(gl_FragCoord.xy+17.)-.5)/255.;
  gl_FragColor=vec4(col,1.);
}
```

**Measured cost.** Integrated test GPU in the OpenChamber panel at 1440×900 (canvas 1425×1100 CSS → **713×550**
target). Each of 300 frames was a draw plus a 1-px `readPixels` sync:

| Run | GPU-synced avg | p50 | p95 | CPU submit avg |
|---|---|---|---|---|
| 1 | 0.22 ms | 0.20 ms | 0.50 ms | 0.002 ms |
| 2 | 0.32 ms | 0.20 ms | 0.70 ms | 0.006 ms |

At 30 fps this is under 1 % of a frame budget. The page itself idles otherwise: rAF runs only for the shader, for
tickers while they move and for the spotlight on pointermove.

## Motion (transform / opacity / uniforms only)

| What | How |
|---|---|
| Entrance | Hero items, cards and tiles rise 18 px and scale from .985, 720 ms ease-out, stagger 70 ms (WAAPI). |
| Running card border | A conic gradient (`::before`) rotated by `transform` (5 s linear), masked to the 1 px edge with `mask-composite: exclude`. On running cards only; it fades out when the job stops. |
| Shimmer | `.sheen` inside the bar fill, translateX, 2.4 s loop. Running cards only. |
| Bars | `transform: translateX(p−100%)` with 900 ms ease-out (glide). The drawer bar fills from 0 on open. |
| Tickers | `tick(el, to)`: a rAF tween of 700 ms ease-out-quart on text. Instant when reduced or hidden. |
| Spotlight | One delegated `pointermove` handler, throttled by rAF, moves `.spot` (560 px radial) inside the hovered `.card` with `transform`. Shown on hover. |
| Flash | Done: green; failed or offline: red. A `.flash` layer runs opacity 0 → 1 → 0 over 1.6 s, then the card exits (scale .96 and fade, 340 ms) and the grid FLIPs (560 ms). |
| Timeline | A new event enters and flashes; existing rows FLIP. |
| Palette | Scrim fades over 260 ms; the panel goes from translateY(−10 px) scale(.965) to none with the spring ease (260 ms). |
| Drawer | translateX(100%) → 0 over 520 ms ease-out; on mobile translateY. |
| Shader | `uWarm` and `uEnergy` ease 4 % per frame toward their targets. |

Continuous motion is limited to the shader, the rotating border and the sheen, and only for running cards.
`prefers-reduced-motion` stops all of it. `prefers-reduced-transparency` drops the blur. Forced colours hides the
sky and uses Highlight for the bars.

## Responsive

| Width | Layout |
|---|---|
| ≤1100 | Nav links hidden; split stacks. |
| ≤900 | Job cards in 1 column; machines become a horizontal scroll-snap rail (cards 84 % wide). |
| ≤640 | Nav shows the logo, Live dot and a ⌘K icon button. Headline 40 px; stats in a 2×2 grid. Card padding 18 px; big % 40 px. Up next stacks. Lanes go to 2 rows; the timeline time column is 48 px. The drawer is a bottom sheet and facts take 1 column. |

## Behaviour

- Up next is the queue, flattened across `queues`. A queued job also shows there.
- A stale card (running on an offline machine) gets hatching, 55 % opacity and grey, plus a "Laptop is offline ·
  last update" note.
- Focusing a worktree dims the other cards to .32. Esc clears it.
- Palette:
  - Groups: Needs attention (fresh failures, offline machines), Running, Queued, Machines, Worktrees, Actions.
  - Prefixes: `> @ # !`.
  - Keys: ↑ ↓ ↵ Esc. The selected row shows a violet bar and the ↵ keycap; other rows show their type.
  - Fuzzy matches are highlighted with `<mark>`.
- Keys: `/` and ⌘K open the palette, `j`/`k` move between cards and events, `1`–`4` jump to sections, Esc closes
  the topmost layer.
- The drawer traps Tab, returns focus to its opener and keeps `#open=<machine>/<job>` through `url.js`.

## Porting under the CSP (`script-src 'self'; style-src 'self'`)

The prototype is one file only for review. When porting:

- Move all CSS into `style.css`.
- Move all JS into ES modules.
- Do not use inline `style=` attributes. The prototype has none; `element.style` set from JS is allowed.
- Icons: build the SVG `<path>` elements with `createElementNS`. Replace the prototype's `innerHTML` on SVG.

| Module | Fate |
|---|---|
| `index.html` | **Rewrite**: nav, `.sky` (canvas and fallback divs), hero, `#now-grid`, `#upnext`, `#machines`, split (`#projects`, `#recent`), drawer `<aside>`, palette `<dialog>`, live region. |
| `style.css` | **Replace** with the tokens and components above. |
| `sky.js` | **New**: `mountSky()` and the shader string from the prototype; exports `set({warm, energy, hero, ring, ringR})` and `bench()`. |
| `motion.js` | **Rewrite**: `enter`, `exit`, `flash`, `tick`, `flip`, `ring`, delegated spotlight. |
| `view-now.js` | **New**: hero, cards and up next. Replaces `view-fleet.js` and the running half of `view-projects.js`. |
| `view-machines.js` | **Rewrite** to tiles. |
| `view-projects.js` | **Rewrite** to lanes; keeps `groupJobs` and `groupSentence` from `model.js`. |
| `view-activity.js` | **Rewrite** to the timeline; keep `eventText` and `matchesEventFilter`. |
| `view-detail.js` | **New**: the drawer. Replaces the in-place expansion in `rows.js`. |
| `rows.js`, `beams.js`, `view-fleet.js` | **Delete** once the steps below land. `pickBeams` moves to the running-card border cap. |
| `palette-ui.js` | **Rewrite** markup and animation. |
| `palette.js` | **Keep** the index, fuzzy matching, prefixes and `pieces`. |
| `view-banner.js`, `view-empty.js` | Keep the logic; restyle only. |
| `model.js`, `url.js`, `keys.js` (adds `1`–`4`), `announce.js`, `dom.js`, `format.js` | **Keep.** `mood()` drives `uWarm`; `fleetOf()` feeds the tiles. |
| `app.js` | Wire the new views. Poll and render as now. |

## Build plan (each step is one brief)

1. Tokens, `index.html` skeleton and the new `style.css` base (nav, sections, card, seg). Check: the page renders
   with real data and passes the CSP check.
2. `sky.js` and placement. Check: bench at 1440 under 1 ms; pauses when hidden; one frame under reduced motion;
   fallback with WebGL disabled.
3. `motion.js` rewrite. Check: unit tests for `tick` and `flip` (fake rAF); no animation loop when idle.
4. `view-now.js` (hero, cards, up next). Check: running, stale, estimate and no-progress fixtures.
5. Machines tiles and Worktree lanes. Check: offline, degraded and GPU fixtures.
6. Timeline and drawer, including `#open`. Check: focus return and Tab trap, Esc order, deep link.
7. Palette restyle. Check: existing palette tests still pass.
8. Delete the dead modules; update README "The page" and the screenshot. Check: `node --test` and `leakcheck`.

## Risks

- `backdrop-filter` on many cards may cost on weak GPUs. Fall back to a solid surface under
  `prefers-reduced-transparency`, or when a card count above 12 is measured as slow.
- With more than 8 running jobs the hero grid gets long. Cap it at 8 cards and add "+N more", which opens the
  palette with `!`.
- Glyphs differ by platform when Inter is missing. Contrast was checked with Segoe UI and Consolas.
