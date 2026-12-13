import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/server.mjs';
import { demoState } from '../src/demo.mjs';
import { hashWith, readHash } from '../public/url.js';
import { h } from '../public/dom.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const files = readdirSync(PUBLIC);
const modules = files.filter((f) => f.endsWith('.js'));
const read = (f) => readFileSync(path.join(PUBLIC, f), 'utf8');

function listen() {
  const server = createServer({ getState: () => demoState(Date.now() - 5000) });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

test('every public module is served, and every module a module imports is a public module', async () => {
  const { server, base } = await listen();
  try {
    for (const f of modules) {
      const res = await fetch(`${base}/${f}`);
      assert.equal(res.status, 200, `/${f} is missing from FILES in src/server.mjs`);
      assert.match(res.headers.get('content-type'), /^text\/javascript/);
    }
    for (const f of modules) {
      // static imports and re-exports, both quote styles, bare `import './x.js'`, and `import('./x.js')`
      for (const m of read(f).matchAll(/(?:import|export)\s*(?:[^'"]*?from\s*)?['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
        const spec = m[1] ?? m[2];
        assert.match(spec, /^\.\/[\w-]+\.js$/, `${f}: import "${spec}" is not a plain sibling module`);
        assert.ok(modules.includes(spec.slice(2)), `${f} imports ${spec}, which is not in public/`);
      }
    }
    assert.equal((await fetch(`${base}/nope.js`)).status, 404);
  } finally {
    server.close();
  }
});

test('every .woff2 in public/fonts carries a version and is served with a font type and a long cache; the license .txt is not long-cached; every font url in style.css is one of them', async () => {
  const fonts = readdirSync(path.join(PUBLIC, 'fonts'));
  const { server, base } = await listen();
  try {
    for (const f of fonts) {
      const res = await fetch(`${base}/fonts/${f}`);
      assert.equal(res.status, 200, `/fonts/${f} is missing from FILES in src/server.mjs`);
      if (/\.woff2$/.test(f)) {
        assert.match(f, /\d+\.\d+/, `${f} is cached for a year, so its name carries a version`);
        assert.equal(res.headers.get('content-type'), 'font/woff2');
        assert.match(res.headers.get('cache-control'), /max-age=31536000/);
        assert.equal(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString('latin1'), 'wOF2', `${f} is a woff2`);
      } else {
        assert.match(res.headers.get('content-type'), /^text\/plain/);
        assert.equal(res.headers.get('cache-control'), 'no-store', `${f} is not long-cached`);
      }
    }
  } finally {
    server.close();
  }
  assert.deepEqual(fonts.filter((f) => !/\.woff2$/.test(f)), ['LICENSE-JetBrainsMono.txt']);
  const css = read('style.css');
  const urls = [...css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)].map((m) => m[1]).filter((u) => !u.startsWith('data:'));
  assert.ok(urls.length >= 1, 'the page names its bundled font');
  for (const u of urls) assert.ok(u.startsWith('/fonts/') && fonts.includes(u.slice(7)), `${u} is a bundled font`);
  assert.match(css, /--font:\s*"JetBrainsMono Nerd Font",\s*"JetBrainsMono NF"/, 'the page asks for an installed Nerd Font first');
  assert.doesNotMatch(css, /Symbols Nerd Font/, 'no bundled symbols font: the installed Nerd Font or JetBrains Mono draws the glyphs');
});

test('index.html preloads the font the stylesheet declares, anonymously (a font request is CORS)', () => {
  const link = /<link\b[^>]*rel="preload"[^>]*as="font"[^>]*>/.exec(read('index.html'))?.[0];
  assert.ok(link, 'a font preload');
  assert.match(link, /\bcrossorigin\b/, 'without crossorigin the preload is fetched twice');
  assert.match(link, /type="font\/woff2"/);
  const urls = [...read('style.css').matchAll(/@font-face[^}]*url\(\s*['"]?([^'")]+)['"]?\s*\)/g)].map((m) => m[1]);
  assert.ok(urls.includes(/href="([^"]+)"/.exec(link)[1]), 'the preload href is a font-face url of style.css');
});

test('no HTML is built from strings, and no inline style is written, in public/', () => {
  const banned = [
    /\binnerHTML\b/, /\bouterHTML\b/, /\binsertAdjacentHTML\b/, /\bdocument\.write/, /\bsetHTMLUnsafe\b/, /\bcreateContextualFragment\b/, /\bDOMParser\b/,
    /\bsrcdoc\b/, /\.cssText\b/, /\beval\(/, /\bnew\s+Function\b/, /setAttribute\(\s*['"]style['"]/,
  ];
  for (const f of files.filter((x) => /\.(js|html|css)$/.test(x))) {
    const src = read(f);
    for (const re of banned) assert.doesNotMatch(src, re, `${f} uses ${re}`);
  }
});

test('index.html: no inline script but the boot placeholder, no style attributes; style.css: reduced motion, no remote urls', () => {
  const html = read('index.html');
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /<style\b/i);
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
  assert.ok(scripts.length > 0);
  for (const attrs of scripts) assert.match(attrs, /\bsrc="\/[\w-]+\.js"/, 'only external module scripts; the boot data comes from <!--boot-->');
  assert.match(html, /<!--boot-->/);
  assert.match(read('style.css'), /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.doesNotMatch(read('style.css'), /url\(\s*['"]?https?:/i);
});

// WCAG contrast of a text token on the card surfaces (the gradient runs from --s2 to --s1).
function contrast(a, b) {
  const lum = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('style.css: secondary and tertiary text reach 4.5:1 on the card surfaces', () => {
  const css = read('style.css');
  const token = (name) => new RegExp(`--${name}:\\s*(#[0-9a-f]{6})\\b`, 'i').exec(css)?.[1];
  for (const text of ['text', 'text-2', 'text-3']) {
    for (const surface of ['s1', 's2']) {
      assert.ok(contrast(token(text), token(surface)) >= 4.5, `--${text} on --${surface}`);
    }
  }
  assert.ok(contrast(token('gray'), token('s2')) >= 3, 'grey fills of a dimmed row are visible');
});

// The window is glass over the beams. The beams are brightest where coverage `g` and `core` reach 1 (both are capped at 1 by the
// shader: g = 1 - exp(-x), core = smoothstep): the colour is the shader's `hot` at (.35 + .5) strength plus its base (about
// (0.88, 0.34, 0.40)). The colours come from the shader source, so a brighter beam fails this test. Text must hold 4.5:1
// there, on the glass (both stops of its gradient) and on a tile (a white film over the glass), and so must the search placeholder.
test('style.css: text on the window glass and on a tile reaches 4.5:1 even over the hottest beam, placeholder included', () => {
  const css = read('style.css');
  const beams = read('bg-beams.js');
  assert.match(beams, /float g=1\.-exp\(-acc\*[\d.]+\);/, 'the coverage is capped at 1');
  assert.match(beams, /float core=smoothstep\(/, 'and so is the core');
  assert.match(beams, /col\+=mix\(crimson,hot,core\*core\)\*g\*\(\.35\+\.5\*core\);/, 'the beam colour this test assumes');
  assert.match(beams, /col\+=\(hash\(fc\)-\.5\)\*\(([\d.]+)\/255\.\);/, 'a static dither of a few 1/255');
  assert.ok(Number(/col\+=\(hash\(fc\)-\.5\)\*\(([\d.]+)\/255\./.exec(beams)[1]) <= 3, 'a dither that is not visible as noise');
  assert.equal(beams.match(/hash\(/g).length, 1, 'hash() is used once, for the static dither: no per-frame noise and no twinkling stars');
  assert.doesNotMatch(beams, /hash\([^)]*\bt\b/, 'and it never sees the clock');
  const vec = (src) => src.split(',').map(Number);
  const base = vec(/vec3 col=vec3\(([^)]*)\)/.exec(beams)[1]);
  const hotColour = vec(/hot=vec3\(([^)]*)\)/.exec(beams)[1]);
  // The brightest pixel: core = 1 (hot at .35 + .5 strength) plus the pointer light at its centre (ml = 1) and the dither at its top.
  // These are all the lines that add to `col`: a new one fails here until it is counted above.
  assert.deepEqual(
    beams.match(/col\+=[^;]+;/g),
    [
      'col+=mix(crimson,hot,core*core)*g*(.35+.5*core);',
      'col+=blue*g*(1.-core)*(1.-core)*.16*(1.-.4*mood);',
      'col+=blue*halo*(1.-g)*(1.-g)*.02;',
      'col+=vec3(1.,.5,.55)*ml*.045;',
      'col+=(hash(fc)-.5)*(3./255.);',
    ],
    'the colour sources this test accounts for',
  );
  const pointerLight = vec(/col\+=vec3\(([^)]*)\)\*ml\*([\d.]+);/.exec(beams)[1]);
  const pointerGain = Number(/col\+=vec3\([^)]*\)\*ml\*([\d.]+);/.exec(beams)[1]);
  const ditherTop = Number(/col\+=\(hash\(fc\)-\.5\)\*\(([\d.]+)\/255\.\);/.exec(beams)[1]) / 2 / 255;
  const hot = base.map((v, i) => Math.min(1, v + hotColour[i] * 0.85 + pointerLight[i] * pointerGain + ditherTop));
  const glass = /\.win\s*\{[^}]*linear-gradient\(180deg,\s*rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\),\s*rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)\)/.exec(css);
  assert.ok(glass, 'the .win gradient is two rgb(r g b / alpha) stops');
  const stops = [glass.slice(1, 5), glass.slice(5, 9)].map(([r, g, b, a]) => ({ rgb: [r, g, b].map(Number), alpha: Number(a) }));
  const tileFilm = /\.tile\s*\{[^}]*linear-gradient\(180deg,\s*rgba\(255,\s*255,\s*255,\s*([\d.]+)\),\s*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)\)/.exec(css);
  assert.ok(tileFilm, 'a tile is a white film (two stops) over the glass');
  const film = [null, Math.max(Number(tileFilm[1]), Number(tileFilm[2]))];
  // A machine card, at rest and hovered: a white film over the glass, from its top stop (the brighter one) to its bottom stop.
  const cardFilm = (selector) => {
    const m = new RegExp(`${selector}\\s*\\{[^}]*linear-gradient\\(180deg,\\s*rgba\\(255,\\s*255,\\s*255,\\s*([\\d.]+)\\),\\s*rgba\\(255,\\s*255,\\s*255,\\s*([\\d.]+)\\)\\)`).exec(css);
    assert.ok(m, `${selector} is two white film stops`);
    return Math.max(Number(m[1]), Number(m[2]));
  };
  // the job journal's surfaces (a machine's split card, a row of the by-class table) are the tile's film: not lighter than it
  const journalFilm = cardFilm('\\.jm, \\.jt \\.jrow:not\\(\\.jhead\\)');
  assert.ok(journalFilm <= film[1], 'the split card and the table row are no lighter than a tile');
  const cardAlpha = { 'a machine card': cardFilm('\\.mcard'), 'a hovered machine card': cardFilm('\\.mcard:hover'), 'a job card': cardFilm('\\.jcard'), 'a hovered job card': cardFilm('\\.jcard:hover'), 'a split card of the Jobs pane': journalFilm };
  const hex = (rgb) => `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  const token = (name) => new RegExp(`--${name}:\\s*(#[0-9a-f]{6})\\b`, 'i').exec(css)?.[1];
  for (const { rgb, alpha } of stops) {
    const over = rgb.map((v, i) => Math.round(alpha * v + (1 - alpha) * hot[i] * 255));
    const film255 = (a) => over.map((v) => Math.round(v * (1 - a) + 255 * a));
    const tile = film255(Number(film[1]));
    for (const text of ['text', 'text-2', 'text-3']) {
      assert.ok(contrast(token(text), hex(over)) >= 4.5, `--${text} on the glass ${hex(over)}`);
      assert.ok(contrast(token(text), hex(tile)) >= 4.5, `--${text} on a tile ${hex(tile)}`);
      for (const [what, a] of Object.entries(cardAlpha)) assert.ok(contrast(token(text), hex(film255(a))) >= 4.5, `--${text} on ${what} ${hex(film255(a))}`);
    }
    // the underline of the job button in the quiet line (white at an alpha over the bare glass) is a non-text mark: 3:1 on the glass
    for (const [rule, what] of [['', 'at rest'], [':hover', 'hovered']]) {
      const alpha = Number(new RegExp(`\\.quiet \\.link${rule} \\{[^}]*text-decoration-color: rgb\\(255 255 255 / ([\\d.]+)\\)`).exec(css)?.[1]);
      assert.ok(alpha > 0, `.quiet .link${rule} has a white underline with an alpha`);
      assert.ok(contrast(hex(film255(alpha)), hex(over)) >= 3, `the underline ${what} (white at ${alpha}) on the glass ${hex(over)}`);
    }
  }
  assert.match(css, /\.cmd input::placeholder\s*\{\s*color:\s*var\(--text-3\);?\s*\}/, 'the placeholder is --text-3, which is checked above');
  assert.match(css, /\.pal-input::placeholder\s*\{\s*color:\s*var\(--text-3\);?\s*\}/);

  // The light that falls on the window from above (.win::after: a radial spill, --spill) and the palette's own: the colour of each mood
  // is lightened where it is brightest, at the top centre. The command bar sits there, so its text is checked on the glass plus the
  // strongest spill; the counters are further down (the spill and the hover film are worked out per point from the geometry below) and also carry the hover film.
  const spills = [...css.matchAll(/--spill:\s*rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/g)].map((m) => ({ rgb: [m[1], m[2], m[3]].map(Number), alpha: Number(m[4]) }));
  assert.equal(spills.length, 3, 'a spill for the default mood, warn and bad');
  assert.match(css, /\.win::after\s*\{[^}]*radial-gradient\(50% 100% at 50% 0%,\s*var\(--spill\),\s*transparent 72%\)/, 'the window spill is the --spill radial of 230px');
  assert.match(css, /\.win::after\s*\{[^}]*height:\s*230px/);
  assert.match(css, /\.pal::after\s*\{[^}]*radial-gradient\(50% 100% at 50% 0%,\s*var\(--spill\),\s*transparent 72%\)/, 'the palette spill is the same --spill');
  const palHeight = Number(/\.pal::after\s*\{[^}]*height:\s*(\d+)px/.exec(css)[1]);
  assert.ok(palHeight * 0.72 < 70, 'the palette spill has faded out before the first option (the search row is about 62px)');
  // How much of the spill reaches a point of the window: the radial gradient is an ellipse (half the window wide, `spill height` tall)
  // that fades to nothing at 72%, so the alpha there is the spill's times (1 - distance / .72). `dx`: the distance from the centre line.
  const px = (re, what) => {
    const m = re.exec(css);
    assert.ok(m, what);
    return Number(m[1]);
  };
  const winWidth = px(/\.win\s*\{[^}]*width:\s*min\((\d+)px/, 'the window width');
  const spillHeight = px(/\.win::after\s*\{[^}]*height:\s*(\d+)px/, 'the spill height');
  const cmdHeight = px(/\.cmd\s*\{[^}]*height:\s*(\d+)px/, 'the command bar height');
  const glanceHeight = px(/\.glance\s*\{[^}]*height:\s*(\d+)px/, 'the counters height');
  const chipTop = px(/\.chip\s*\{[^}]*padding:\s*(\d+)px/, 'the counter padding');
  const listWidth = px(/grid-template-columns:\s*minmax\(\d+px,\s*(\d+)px\)\s*minmax\(0,\s*1fr\)/, 'the list column');
  const listTop = px(/\.list\s*\{[^}]*padding:\s*(\d+)px/, 'the list padding');
  const spillAt = (dx, y) => Math.max(0, 1 - Math.hypot(dx / (winWidth / 2), y / spillHeight) / 0.72);
  // The counters: the text is in the content box of a chip (a quarter of the window wide; the number is 24px tall, the label inside
  // that). The hover film is a radial from the chip's top centre. Every point of that box is a worst case of its own: the spill is
  // strongest near the centre line of the window, the hover film near the centre of the chip, so both are evaluated per point.
  const chipPadX = px(/\.chip\s*\{[^}]*padding:\s*\d+px (\d+)px/, 'the counter side padding');
  const hoverRadial = /\.chip:hover\s*\{[^}]*radial-gradient\((\d+)% (\d+)% at 50% 0%,\s*rgb\(255 255 255 \/ ([\d.]+)\),\s*transparent (\d+)%\)/.exec(css);
  assert.ok(hoverRadial, 'a counter lights up on hover with a white radial film from its top centre');
  const [hoverRx, hoverRy, hoverAlpha, hoverEnd] = hoverRadial.slice(1).map(Number);
  const chipWidth = winWidth / 4;
  const counterPoints = [];
  for (let chip = 0; chip < 4; chip++) {
    for (let x = chipPadX; x <= chipWidth - chipPadX; x += 6) {
      for (let y = chipTop; y <= chipTop + 24; y += 4) {
        const hover = hoverAlpha * Math.max(0, 1 - Math.hypot((x - chipWidth / 2) / ((hoverRx / 100) * chipWidth), y / ((hoverRy / 100) * glanceHeight)) / (hoverEnd / 100));
        counterPoints.push({ spill: spillAt(Math.abs(chip * chipWidth + x - winWidth / 2), cmdHeight + y), hover });
      }
    }
  }
  // the rows of the list: the first row's text, at the list's edge nearest the centre line
  // the first row of the list at the window of every size: the large-screen window (min-width 1800px) is wider and has a wider list (the
  // 2200px one is the same window drawn at zoom 1.15: the geometry is the same, only larger)
  const large = /@media \(min-width: 1800px\) and \(min-height: 1000px\) \{([^@]*)\}\n/.exec(css)?.[1] ?? '';
  const largeWidth = Number(/--ww:\s*min\((\d+)px/.exec(large)?.[1]);
  const largeList = Number(/minmax\(\d+px,\s*(\d+)px\)\s*minmax\(0,\s*1fr\)/.exec(large)?.[1]);
  assert.ok(largeWidth > winWidth && largeList >= listWidth, 'the large-screen window is wider, with a list at least as wide');
  const rowSpills = [spillAt(winWidth / 2 - listWidth, cmdHeight + glanceHeight + listTop), Math.max(0, 1 - Math.hypot((largeWidth / 2 - largeList) / (largeWidth / 2), (cmdHeight + glanceHeight + listTop) / spillHeight) / 0.72)];
  const rowSpill = Math.max(...rowSpills);
  assert.ok(Math.max(...counterPoints.map((p) => p.spill)) > 0.3 && rowSpill < 0.3, 'the geometry reads sensibly: the counters are well inside the spill, the list is at its edge');
  const optFilm = /\.opt\[aria-selected="true"\]\s*\{[^}]*linear-gradient\(90deg,\s*rgb\(255 255 255 \/ ([\d.]+)\),\s*rgb\(255 255 255 \/ [\d.]+\)\)/.exec(css);
  assert.ok(optFilm, 'the selected palette option is a white film');
  const palette = /\.pal\s*\{[^}]*background:\s*rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)/.exec(css);
  assert.ok(palette, 'the palette is one rgb(r g b / alpha) surface over a blur');
  const palRgb = palette.slice(1, 4).map(Number);
  const palAlpha = Number(palette[4]);
  const over = (under, top, alpha) => top.map((v, i) => Math.round(alpha * v + (1 - alpha) * under[i]));
  const beam = hot.map((v) => v * 255); // the hottest beam, which is also what the blur behind the palette can show at most
  const check = (what, surface) => {
    for (const text of ['text', 'text-2', 'text-3']) assert.ok(contrast(token(text), hex(surface)) >= 4.5, `--${text} on ${what} ${hex(surface)}`);
  };
  for (const { rgb, alpha } of stops) {
    const glass = over(beam, rgb, alpha);
    for (const s of spills) {
      check(`the command bar glass under the spill ${s.rgb}/${s.alpha}`, over(glass, s.rgb, s.alpha));
      for (const p of counterPoints) check(`a hovered counter under the spill ${s.rgb}/${s.alpha}`, over(over(glass, s.rgb, s.alpha * p.spill), [255, 255, 255], p.hover));
    }
  }
  const palette0 = over(beam, palRgb, palAlpha);
  check('the palette', palette0);
  check('the selected palette option', over(palette0, [255, 255, 255], Number(optFilm[1])));
  const optHover = Number(/\.opt:hover\s*\{\s*background:\s*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)/.exec(css)?.[1]);
  assert.ok(optHover > 0, 'a hovered palette option is a white film');
  check('a hovered palette option', over(palette0, [255, 255, 255], optHover));
  for (const s of spills) check(`the palette search row under the spill ${s.rgb}/${s.alpha}`, over(palette0, s.rgb, s.alpha));

  // The surfaces a pointer or the selection lights: each is a white film over the glass (and over the film below it), with the spill that
  // reaches it. Every text colour holds 4.5:1 on each, the hottest beam behind.
  const white = [255, 255, 255];
  const films = (re, what) => {
    const m = re.exec(css);
    assert.ok(m, what);
    return Math.max(...m.slice(1).map(Number));
  };
  const selection = films(/\.hl\s*\{[^}]*linear-gradient\(90deg,\s*rgb\(255 255 255 \/ ([\d.]+)\),\s*rgb\(255 255 255 \/ ([\d.]+)\)\)/, 'the selection strip is a white film');
  const rowHover = films(/\.row:hover\s*\{\s*background:\s*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)/, 'a hovered row is a white film');
  const rowActive = films(/\.row:active\s*\{\s*background:\s*rgb\(255 255 255 \/ ([\d.]+)\)/, 'a pressed row is a white film');
  assert.match(css, /--spot-rgb:\s*255 255 255;/, 'the spotlight is white');
  const spotAlpha = (selector) => films(new RegExp(`${selector}::after\\s*\\{[^}]*rgb\\(var\\(--spot-rgb\\) / ([\\d.]+)\\)`), `${selector}'s spotlight`);
  const spot = spotAlpha('(?:^|\\n)\\.spot'); // one spotlight for every .spot (a tile, a machine card)
  const kbdTop = films(/(?:^|\n)kbd, \.kbd\s*\{[^}]*linear-gradient\(180deg,\s*rgb\(255 255 255 \/ ([\d.]+)\),\s*rgb\(255 255 255 \/ ([\d.]+)\)\)/, 'a key cap is a white film');
  assert.match(css, /(?:^|\n)kbd, \.kbd\s*\{[^}]*;\s*color:\s*var\(--text\);/, 'a key cap glyph is --text (the brightest), as the film under it is the lightest surface of the page');
  const kbtnHover = films(/\.kbtn:hover\s*\{\s*background:\s*rgb\(255 255 255 \/ ([\d.]+)\)/, 'a hovered key button is a white film');
  const footFilm = films(/(?:^|\n)\.foot\s*\{[^}]*background:\s*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)/, 'the footer is a white film');
  const footButton = films(/\.foot \.r button:hover\s*\{\s*background:\s*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)/, 'a hovered footer button is a white film');
  const palFilm = films(/\.pal \.foot\s*\{[^}]*background:\s*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)/, 'the palette footer is a white film');
  // Every rule that lights a surface (hover, press, keyboard focus, selection) and sets a background must be a film this test works out
  // above (its alpha is the one modelled) or `none`; a new or raised one fails here by its selector. The selected row takes no second film.
  const modelled = new Map([
    ['.kbtn:hover', kbtnHover],
    ['.chip:hover', hoverAlpha],
    ['.row:hover', rowHover],
    ['.row:active', rowActive],
    ['.row[aria-selected="true"]:hover, .row[aria-selected="true"]:active', 0],
    ['.mcard:hover', cardAlpha['a hovered machine card']],
    ['.jcard:hover', cardAlpha['a hovered job card']],
    ['.foot .r button:hover', footButton],
    ['.opt:hover', optHover],
    ['.opt[aria-selected="true"]', Number(optFilm[1])],
  ]);
  const lit = [];
  for (const [, selector, body] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = selector.replace(/\s+/g, ' ').trim();
    if (!/:hover|:active|:focus-visible|\[aria-selected/.test(sel) || /::-webkit-scrollbar/.test(sel)) continue;
    const backgrounds = [...body.matchAll(/(?:^|;|\s)background(?:-[a-z]+)?:\s*([^;]+)/g)].map((m) => m[1]);
    if (!backgrounds.length) continue;
    const alphas = backgrounds.flatMap((b) => [...b.matchAll(/rgba?\([^)]*?(?:\/\s*|,\s*)([\d.]+)\s*\)/g)].map((m) => Number(m[1])));
    const nothing = backgrounds.every((b) => /^(?:none|transparent)$/.test(b.trim()));
    lit.push(sel);
    assert.ok(modelled.has(sel), `${sel} sets a background that the contrast model does not know: add its film to this test, or use \`none\``);
    const known = modelled.get(sel);
    assert.ok(known === 0 ? nothing : !nothing && Math.max(...alphas) <= known + 1e-9, `${sel}: background ${backgrounds.join(' ')} is lighter than the film the model checked (${known})`);
  }
  assert.deepEqual([...modelled.keys()].filter((s) => !lit.includes(s)), [], 'every modelled film is still a rule of the stylesheet');
  const glyph = (what, surface) => assert.ok(contrast(token('text'), hex(surface)) >= 4.5, `a key cap glyph (--text) on ${what} ${hex(surface)}`);
  for (const { rgb, alpha } of stops) {
    const g = over(beam, rgb, alpha);
    for (const s of spills) {
      const rowGlass = over(g, s.rgb, s.alpha * rowSpill);
      check('a selected row', over(rowGlass, white, selection));
      check('a hovered row', over(rowGlass, white, rowHover));
      check('a pressed row', over(rowGlass, white, rowActive));
      const bar = over(g, s.rgb, s.alpha); // the command bar: under the whole spill
      glyph('a key cap on a hovered key button', over(over(bar, white, kbtnHover), white, kbdTop));
      glyph('a key cap on the command bar', over(bar, white, kbdTop));
    }
    check('a tile under the spotlight', over(over(g, white, films(/\.tile\s*\{[^}]*linear-gradient\(180deg,\s*rgba\(255,\s*255,\s*255,\s*([\d.]+)\),\s*rgba\(255,\s*255,\s*255,\s*([\d.]+)\)\)/, 'the tile film')), white, spot));
    for (const [what, a] of Object.entries(cardAlpha)) check(`${what} under the spotlight`, over(over(g, white, a), white, spot));
    // the words the journal colours (a failure, an infra drop, a weak "ran there"): red and amber hold 4.5:1 on its card and on the bare glass
    for (const name of ['red', 'amber']) {
      assert.ok(contrast(token(name), hex(over(g, white, journalFilm))) >= 4.5, `--${name} on a split card ${hex(over(g, white, journalFilm))}`);
      assert.ok(contrast(token(name), hex(g)) >= 4.5, `--${name} on the glass (a badge, a word on the right of a row) ${hex(g)}`);
    }
    // the bar's six layer colours, and the legend's dots of the same colours, are marks next to words that say the same: 3:1 on a split card
    for (const name of ['blue', 'green', 'violet', 'cyan', 'amber', 'gray']) assert.ok(contrast(token(name), hex(over(g, white, journalFilm))) >= 3, `--${name} (a bar layer, a legend dot) on a split card ${hex(over(g, white, journalFilm))}`);
    glyph('the footer', over(over(g, white, footFilm), white, kbdTop));
    assert.ok(contrast(token('amber'), hex(over(g, white, footFilm))) >= 4.5, `--amber (the footer while the server does not answer) on the footer ${hex(over(g, white, footFilm))}`);
    assert.ok(contrast(token('text-3'), hex(over(g, white, footFilm))) >= 4.5, '--text-3 (the footer\'s fleet line) on the footer');
    glyph('a hovered footer button', over(over(over(g, white, footFilm), white, footButton), white, kbdTop));
  }
  glyph('the palette footer', over(over(palette0, white, palFilm), white, kbdTop));
  glyph('the palette help', over(palette0, white, kbdTop));

  // ---- the surfaces of round 2 ----
  // The Overview's lede and its eyebrow sit on the bare glass of the detail pane, under at most the whole of the window spill: the quiet
  // line and the eyebrow are --text-3, the bright line is a gradient of which the darkest stop is checked, and the red of the failed count.
  assert.match(css, /\.lede \.lo \{[^}]*color:\s*var\(--text-3\)/, 'the second line of the lede is --text-3');
  assert.match(css, /\.d-head h2\.eb \{[^}]*color:\s*var\(--text-3\)/, 'the Overview eyebrow is --text-3');
  const ledeHi = /\.lede \.hi \{[^}]*linear-gradient\(180deg,\s*#fff 35%,\s*(#[0-9a-f]{6})\)/.exec(css);
  assert.ok(ledeHi, 'the bright line is the metallic gradient');
  const metal = /\.metal\[data-tone\] \.s > span/.test(css) && /\.big \.s > span, \.metal \.s > span \{[^}]*linear-gradient\(180deg,\s*#fff 35%,\s*(#[0-9a-f]{6})\)/.exec(css);
  assert.ok(metal, 'the CPU of a card is the same metal as the big number');
  const tint = (name) => token(name);
  for (const { rgb, alpha } of stops) {
    const g = over(beam, rgb, alpha);
    for (const s of spills) {
      const pane = over(g, s.rgb, s.alpha); // the whole spill: the worst case for the lede, which is further down
      check('the lede and eyebrow (--text-3) on the glass under the spill', pane);
      assert.ok(contrast(ledeHi[1], hex(pane)) >= 4.5, `the darkest stop of the lede ${ledeHi[1]} on ${hex(pane)}`);
      assert.ok(contrast(metal[1], hex(pane)) >= 4.5, `the darkest stop of the metal digits ${metal[1]} on ${hex(pane)}`);
      for (const name of ['red', 'amber', 'blue']) assert.ok(contrast(tint(name), hex(pane)) >= 4.5, `--${name} (the failed count, a card's trouble line, the load tones) on ${hex(pane)}`);
      // a card (machine or job) at rest, hovered and under the spotlight: its text, the trouble line in amber, the red of a failure
      for (const [what, a] of Object.entries(cardAlpha)) {
        const card = over(over(g, white, a), white, spot);
        assert.ok(contrast(tint('amber'), hex(card)) >= 4.5, `--amber (the trouble line of a card) on ${what} ${hex(card)}`);
        // the CPU number of a card is 34px and bold: large text, 3:1; its darkest stop is the tone itself
        for (const name of ['red', 'amber', 'blue']) assert.ok(contrast(tint(name), hex(card)) >= 3, `--${name} (a tinted CPU number) on ${what} ${hex(card)}`);
      }
    }
    // the brand pill above the window: a near-opaque ground so that --text-3 and --text hold over the hottest beam
    const eyebrow = /\.eyebrow \{[^}]*background:\s*rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)/.exec(css);
    assert.ok(eyebrow, 'the brand pill is one rgb(r g b / alpha) surface');
    const pill = over(beam, eyebrow.slice(1, 4).map(Number), Number(eyebrow[4]));
    check('the brand pill over the brightest beam', pill);
  }
  // the horizon, the guides and the pill: only on tall screens, never in the way of text and never in forced colors
  const tall = /@media \(min-width: 1280px\) and \(min-height: 1000px\) \{([\s\S]*?)\n\}\n/.exec(css)?.[1] ?? '';
  assert.match(tall, /\.eyebrow \{[^}]*position: absolute;[^}]*bottom: calc\(100% \+ 28px\)/, 'the pill stands 28px above the window, above the horizon');
  assert.match(tall, /\.stage::before \{[^}]*height: 1px;[^}]*rgb\(255 170 182 \/ \.35\)/, 'the horizon is a 1px line');
  assert.match(tall, /\.stage::before, \.stage::after \{[^}]*pointer-events: none;[^}]*z-index: 0;/, 'horizon and guides take no pointer and lie behind the window (z-index 1)');
  assert.match(tall, /\.stage \{[^}]*overflow: clip;/, 'the guides run 160px past the window: the stage clips them, so that the page itself never scrolls (geo.mjs: scrollHeight === innerHeight)');
  assert.match(css, /\.win \{ position: relative; z-index: 1;/);
  assert.match(tall, /\.foot \.l \.logo, \.foot \.l b, \.foot \.l \.sep \{ display: none; \}/, 'the footer gives up the brand the pill carries');
  assert.doesNotMatch(css.slice(0, css.indexOf('@media (min-width: 1280px)')), /\.eyebrow \{[^}]*display:\s*flex/, 'the pill is off by default (shown by the tall-screen query only)');
  // the quiet line is two hairlines on the bare glass: no film of its own, so its text is on the glass checked above
  assert.doesNotMatch(css, /\.quiet[^{]*\{[^}]*background/, 'the quiet line has no film: its text is on the glass checked above');
  assert.doesNotMatch(css, /\.empty-box/, 'the old empty box is gone');
  assert.match(css, /\.quiet \.say \{[^}]*color:\s*var\(--text-2\)/);
  assert.match(css, /\.quiet \.last \{[^}]*color:\s*var\(--text-3\)/);
  assert.match(css, /\.quiet \.link \{[^}]*color:\s*var\(--text-2\)/, 'the job in "Last: …" is a link in --text-2, on the glass');
  assert.match(css, /\.quiet \{[^}]*min-height:\s*44px/, 'one quiet line of 44px');
  // ---- the surfaces of round 3: each new colour is on a surface the model above already checks ----
  // a zero counter is --text-3 on the chip (glass, spill and hover film: every point checked above for all three text tokens); the
  // machines' ratio is never a "zero"; an old failure in a row is --text-3 on a row (selected, hovered and pressed are checked above)
  assert.match(css, /\.chip\[data-zero\] b \{ color: var\(--text-3\); \}/);
  assert.match(css, /\.row \.tx\[data-tone="muted"\] \{ color: var\(--text-3\); \}/);
  assert.match(read('view-glance.js'), /setData\(chips\.running\.el, 'zero', running === 0/);
  assert.match(read('view-glance.js'), /setData\(chips\.alerts\.el, 'zero', alerts\.count === 0/);
  assert.doesNotMatch(read('view-glance.js'), /chips\.fleet\.el, 'zero'/, 'the machines ratio (3/3) is a fact, not a zero');
  // the footer is amber only while the server does not answer: --amber on the footer film over the glass (no spill reaches that far down)
  assert.match(css, /html\[data-stale\] \.foot \.l #fstat \{ color: var\(--amber\); \}/);
  assert.match(css, /\.foot \.l #fstat \{ color: var\(--text-3\); \}/);
  // the facts and the log: the value is --text-2 (--text for a number), the time and level --text-3, WARN amber, on the log's dark film over the glass
  assert.match(css, /\.kv dd \{[^}]*color:\s*var\(--text-2\)/);
  assert.match(css, /\.log \.ts, \.log \.lv \{ color: var\(--text-3\); \}/);
  assert.match(css, /\.log \.lv\[data-level="warn"\] \{ color: var\(--amber\); \}/);
  assert.match(css, /\.log \{[^}]*background: rgba\(0, 0, 0, \.4\)/, 'the log is a dark film: the glass under it is the lightest ground its colours can have');
  // a sparkline is a block of its own in the card, never positioned over text
  const spark = /(?:^|\n)\.spark \{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(spark, /display:\s*block/);
  assert.doesNotMatch(spark, /position:\s*(?:absolute|fixed)/, 'a sparkline never sits under text');
  assert.doesNotMatch(css, /\.(?:ln|ar|spark)[^{]*\{[^}]*(?:position:\s*absolute|z-index)/, 'nor does any part of it');
});

test('style.css: round 2 in forced colors, reduced motion and the stage: the sparkline is a CanvasText line, the lede loses its gradient, the frame goes, the pane only fades', () => {
  const css = read('style.css');
  const forced = /@media \(forced-colors: active\)\s*\{([\s\S]*)$/.exec(css)[1];
  assert.match(forced, /\.spark \.ar \{ display: none; \}/);
  assert.match(forced, /\.spark \.ln \{ stroke: CanvasText; \}/);
  assert.match(forced, /\.lede \.hi \{[^}]*background: none;[^}]*color: CanvasText/, 'the lede is plain text, like .big');
  assert.match(forced, /\.metal \.s > span/, 'and so are the digits of a card');
  assert.match(forced, /\.eyebrow, \.stage::before, \.stage::after/, 'the pill, the horizon and the guides are hidden');
  assert.match(forced, /\.ico\[data-st\]::after \{[^}]*forced-color-adjust: none/, 'the state dot keeps its colour');
  assert.match(forced, /\.tile, \.mcard, \.jcard, \.log, \.code, \.cmdline, \.messages li, \.banner \{ border: 1px solid CanvasText; \}/, 'the cards are boxes with a border');
  assert.match(forced, /\.quiet \{ border-top: 1px solid CanvasText; border-bottom: 1px solid CanvasText; \} \.quiet\[data-long\] \{ border: 1px solid CanvasText; \}/, 'the quiet line is two borders, a sentence in a box');
  assert.match(forced, /\.log \.ts, \.log \.lv \{ color: GrayText; \}/, 'the time and level of a log line are GrayText');
  const reduced = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/.exec(css)[1];
  assert.match(reduced, /\.dv > \*, html\[data-boot\] \.glance, html\[data-boot\] \.row\[data-bi\] \{ animation-name: fade; \}/, 'a pane (and the first load) only fades with reduced motion');
  assert.match(reduced, /html:has\(\.palette\[open\]\) \.cmd > \* \{ transition-duration: 1ms; \}/, 'the command bar hides at once for the palette');
  assert.match(reduced, /html:has\(\.palette\[open\]\) \.stage \{ transform: none; \}/, 'the page does not step back behind the palette');
  assert.match(css, /html:has\(\.palette\[open\]\) \.stage \{ transform: scale\(\.985\); transition: transform \.26s var\(--ease-out\); \}/);
  assert.match(css, /\.stage \{[^}]*transition: transform \.1s ease-in;/, 'quick out');
  assert.match(css, /\.detail\[data-dir="up"\] \.dv > \* \{ --ry: -4px; \}/);
  assert.match(css, /@keyframes rise \{ from \{ opacity: 0; transform: translateY\(var\(--ry\)\); \} \}/);
  assert.match(css, /\.win\[data-detail\] \.glance \{ display: none; \}/, 'the counters give their 64px to an open detail on a phone');
  assert.match(css, /@media \(pointer: coarse\) and \(hover: none\) \{[\s\S]*?\.kbtn > span, \.kbtn \.kbd \{ display: none; \}/, 'no key caps on a touch-only screen');
  assert.match(css, /@media \(pointer: coarse\) and \(hover: none\) \{\s*\.kbtn \{[^}]*min-width: 44px;[^}]*min-height: 44px;/, 'a touch target of 44px');
  // a pressed card is a hovered one: the :active rule must come after the :hover rules, or the hover transform wins (same specificity)
  const press = css.indexOf('.mcard:active, .jcard:active { transform: scale(.98); }');
  assert.ok(press > css.lastIndexOf('.mcard:hover {') && press > css.lastIndexOf('.jcard:hover {'), 'a pressed machine card and a pressed job card shrink a little');
  assert.match(css, /\.kbtn > \.i \{ display: none; \}/, 'and the icon only there');
  assert.match(css, /\.ico\[data-st\]::after \{[^}]*width: 9px;[^}]*height: 9px;[^}]*box-shadow: 0 0 0 2px #131317, 0 0 8px var\(--st\)/);
  // the palette grows out of the command bar, and says the same in the large-screen queries
  const margins = [...css.matchAll(/\.palette \{[^}]*margin(?:-top)?: max\(12px, calc\(([^;]*)\)\)[ ;]/g)].map((m) => m[1]);
  assert.equal(margins.length, 4, 'the base, the tall, the large and the huge palette each place themselves from the window height');
  assert.match(css, /\.palette \{[^}]*width: min\(760px, calc\(100vw - 24px\)\)/);
  // the large screens: 65% of 2560 is 1656 = 1440 x 1.15, drawn with zoom (crisp glyphs), never a transform
  assert.match(css, /@media \(min-width: 2200px\) and \(min-height: 1300px\) \{[^@]*\.win \{ zoom: 1\.15; \}/);
  assert.doesNotMatch(css, /\.win \{[^}]*transform: scale\(1\.15\)/);
});

test('style.css: round 3 audit: reduced motion also drops transition delays, the digits take --a, the job button is a 44px target with a visible underline, the log keeps hidden text clipped, one FAILED_FRESH_SEC', () => {
  const css = read('style.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}\n/.exec(css)?.[1] ?? '';
  assert.match(reduced, /\*, \*::before, \*::after \{[^}]*transition-duration: 1ms !important;[^}]*transition-delay: 0ms !important;/, 'the digits\' own delay (up to 80ms) is gone with the durations: no glyph blinks');
  assert.match(css, /\.tk \.s > span \{[^}]*opacity: var\(--a\);/, 'the opacity is the --a of the line above, not a copy of its formula');
  assert.match(css, /@media \(pointer: coarse\) \{\s*\.quiet \.link \{ min-height: 44px; display: inline-flex; align-items: center; \}/, 'a finger gets a 44px job button');
  assert.match(css, /\.quiet \.link:focus-visible \{[^}]*text-decoration-color: #fff;[^}]*text-decoration-thickness: 2px;/, 'the focused job button has the strongest underline');
  assert.match(css, /\.log \{[^}]*position: relative;/, 'the hidden spans of a log line (sr-only: absolute) stay inside the log');
  assert.match(css, /\.sr-only \{[^}]*position: absolute;[^}]*clip-path: inset\(50%\);/, 'hidden text is clipped, with no width: the 9ch hanging indent stays');
  const defs = files.filter((f) => /\.js$/.test(f)).filter((f) => /\bconst FAILED_FRESH_SEC\b/.test(read(f)));
  assert.deepEqual(defs, ['model.js'], 'the freshness of a failure is defined once, in model.js, and imported');
});

test('style.css: round 3 motion: the strip and the pane arrive together, the palette replaces the bar, the first load staggers once, the chart fades at its left edge', () => {
  const css = read('style.css');
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
  // the selection: the strip travels in 180ms and the pane rises in 180ms; the bar of the strip changes colour on the way, not at once
  assert.match(bare, /\.hl \{[^}]*transition: transform \.18s cubic-bezier\(\.2, \.9, \.25, 1\), opacity \.2s;/);
  assert.match(bare, /\.hl::before \{[^}]*transition: background-color \.18s linear/);
  assert.match(bare, /\.dv > \* \{ --ry: 4px; animation: rise \.18s var\(--ease-out\) both; \}/);
  assert.match(bare, /\.dv > :nth-child\(2\) \{ animation-delay: 20ms; \} \.dv > :nth-child\(n\+3\) \{ animation-delay: 40ms; \}/);
  // the palette: the bar's own contents are not drawn while it is open
  assert.match(bare, /html:has\(\.palette\[open\]\) \.cmd > \* \{ opacity: 0; transition: opacity \.12s; \}/);
  // the first load: once per page load, html[data-boot] (set in the page, removed by app.js after 1.2s)
  assert.match(read('index.html'), /<html lang="en" data-boot>/);
  assert.match(bare, /html\[data-boot\] \.glance \{[^}]*animation: rise \.4s var\(--ease-out\) 80ms both;/);
  assert.match(bare, /html\[data-boot\] \.row\[data-bi="0"\] \{ animation-delay: 120ms; \}/);
  assert.match(bare, /html\[data-boot\] \.row\[data-bi="7"\] \{ animation-delay: 260ms; \}/);
  assert.doesNotMatch(bare, /html\[data-boot\] \.row\[data-bi="8"\]/, 'the first eight rows');
  assert.match(bare, /html\[data-boot\] \.dv > \* \{[^}]*animation-delay: 200ms;/);
  // the chart: the left edge fades, and a quiet Overview gives the charts 84px
  assert.match(bare, /\.spark \{[^}]*mask-image: linear-gradient\(90deg, transparent, #000 18%\)/);
  assert.match(bare, /\.dv\[data-quiet\] \.mcard \.spark \{ height: 84px; \}/);
  // one label system: a block's heading is the list's section style; capitals are for tile labels and the eyebrow, at .06em
  assert.match(bare, /--ls-label: \.06em;/);
  assert.match(bare, /\.dsec h3 \{[^}]*font: var\(--w-med\) var\(--fs-1\)\/var\(--lh-1\) var\(--font\);/);
  assert.doesNotMatch(/\.dsec h3 \{[^}]*\}/.exec(bare)[0], /uppercase|letter-spacing/);
  // a tile's subtitle is one line
  assert.match(bare, /\.tile \.ts \{[^}]*-webkit-line-clamp: 1; line-clamp: 1;/);
  // very wide screens (3440 x 1440): a faint glow on each side of the window, outside it
  assert.match(bare, /@media \(min-aspect-ratio: 2\/1\) and \(min-width: 2200px\) \{\s*\.stage \{ background: radial-gradient\(26% 55% at 10% 65%, rgb\(255 60 90 \/ \.05\), transparent 70%\), radial-gradient\(26% 55% at 90% 65%, rgb\(255 60 90 \/ \.05\), transparent 70%\); \}/);
  // touch: no key cap on the footer's "Show details"
  assert.match(bare, /@media \(pointer: coarse\) \{\s*\.foot #openBtn kbd \{ display: none; \}/);
  // one icon set: the crumb's branch is the SVG, not a font glyph
  assert.doesNotMatch(read('detail-parts.js') + read('view-job.js'), /|BRANCH/);
});

test('public/: round 2 stays inside the CSP: the tone goes through data-tone, the gradient ids are unique, the path is written with setAttr', () => {
  const spark = read('sparkline.js');
  assert.match(spark, /setAttr\(line, 'd', l\)/);
  assert.match(spark, /setAttr\(area, 'd', a\)/);
  assert.match(spark, /setData\(el, 'tone', tone\)/);
  assert.match(spark, /`spark-\$\{\+\+seq\}`/, 'spark-<n>, one per chart');
  assert.doesNotMatch(spark, /\.style\b|cssText|setAttribute\(\s*'style'/, 'no inline style at all');
  assert.doesNotMatch(read('view-overview.js'), /\.style\b/);
  assert.match(read('style.css'), /\.spark stop \{ stop-color: var\(--c\); \}/, 'the stops take their colour from the stylesheet');
  const index = read('index.html');
  assert.match(index, /<div class="eyebrow" aria-hidden="true">/, 'the pill is decoration');
  assert.match(index, /id="estat"/);
  assert.ok(index.indexOf('class="eyebrow"') < index.indexOf('class="gb"'), 'the pill comes before the rest of the window');
});

test('style.css: nothing the oldest supported Chromium drops: no abs() (a declaration the browser does not know is ignored, here the digit fade)', () => {
  const css = read('style.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /\babs\(/);
  assert.match(css, /\.tk \.s > span \{[^}]*opacity:\s*var\(--a\);/, 'the fade is --a, whose distance of a glyph to the shown digit is max(k, -k) (below)');
  // the glyph that leaves is gone before the one that arrives shows: --a is 1 for the shown glyph only; it fades in 320ms from 80ms, the
  // others out in 120ms with no delay (a transition runs with the timing of the style it goes to), so the two are never both half visible
  assert.match(css, /\.tk \.s > span \{[^}]*--a:\s*clamp\(0, 1 - max\(var\(--k\), var\(--k\) \* -1\), 1\);/, '--a: 1 on the shown glyph, 0 elsewhere');
  assert.match(css, /\.tk \.s > span \{[^}]*transition:\s*opacity calc\(\.12s \+ var\(--a\) \* \.2s\) var\(--ease-out\) calc\(var\(--a\) \* 80ms\), transform \.35s var\(--ease-out\);/);
  assert.match(css, /\.tk > \.u \{[^}]*color:\s*var\(--text-3\)/, 'only the unit after the last digit is quiet');
});

test('index.html: the search field is the combobox of the list (its active row is announced while the focus stays in the field)', () => {
  const field = /<input\b[^>]*\bid="q"[^>]*>/.exec(read('index.html'))?.[0] || '';
  assert.match(field, /role="combobox"/);
  assert.match(field, /aria-expanded="true"/);
  assert.match(field, /aria-controls="list"/);
  assert.match(read('index.html'), /id="list" role="listbox"/);
});

test('style.css: rows and tiles that are not live are dimmed by colour, never by opacity', () => {
  const css = read('style.css');
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/data-dim/.test(selector)) {
      assert.doesNotMatch(body, /opacity/, `${selector.trim()} must not use opacity`);
    }
  }
  assert.match(css, /\.row\[data-dim\] \.t\s*\{[^}]*var\(--text-2\)/);
  assert.match(css, /@media \(forced-colors: active\)[^@]*forced-color-adjust:\s*none/, 'meters keep their colours in forced-colors mode');
});

test('style.css: the only endless animation is the sheen of a running big bar; the window ring is static; forced colors and reduced motion end the effects', () => {
  const css = read('style.css');
  const endless = [...css.matchAll(/([^{}]+)\{([^{}]*(?:animation:[^{}]*\binfinite\b|animation-iteration-count:\s*infinite\b)[^{}]*)\}/g)].map((m) => m[1].trim());
  assert.deepEqual(endless, ['.bar.xl[data-running] > i::after'], 'motion means an event: nothing else loops forever');
  assert.doesNotMatch(css, /@keyframes spin|\.gb::before/, 'the window ring does not turn');
  assert.match(css, /\.conn\[data-state="live"\] \.dot::after\s*\{[^}]*animation: ping 2s var\(--ease-out\) 3;/, 'the live ping beats three times');
  const forced = /@media \(forced-colors: active\)\s*\{([\s\S]*)$/.exec(css)[1];
  assert.match(forced, /\.big \.s > span[^{]*\{[^}]*background: none;[^}]*background-clip: border-box;[^}]*color: CanvasText/, 'the metallic digits are plain text in forced colors');
  assert.match(forced, /\.win::before, \.win::after, \.pal::before, \.pal::after \{ display: none; \}|\.win::before, \.win::after, \.pal::before, \.pal::after/, 'the light lines are off in forced colors');
  // the hairlines are inset box-shadows, which forced colors removes: every divider is back as a border
  for (const re of [
    /\.cmd, \.glance, \.strip, \.pal \.in, \.back \{ border-bottom: 1px solid CanvasText; \}/,
    /\.list \{ border-right: 1px solid CanvasText; \}/,
    /\.foot, \.pal \.foot \{ border-top: 1px solid CanvasText; \}/,
    /\.kv \{ border-top: 1px solid GrayText; border-bottom: 1px solid GrayText; \}/,
    /\.items \.item, \.ev \{ border-bottom: 1px solid GrayText; \}/,
    /\.tile, \.mcard, \.jcard, \.log, \.code, \.cmdline, \.messages li, \.banner \{ border: 1px solid CanvasText; \}/,
  ]) assert.match(forced, re);
  const reduced = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/.exec(css)[1];
  assert.match(reduced, /\.bar\[data-running\] > i::after/, 'reduced motion ends the sheen');
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    // an animation or transition may only move what the compositor moves; a static filter and a mask are not animated
    if (/transition:/.test(body) && /(?:^|[\s;])(?:width|height|left|top|margin|padding)\b[^;]*\d/.test(body.match(/transition:[^;]*/)[0])) assert.fail(`${selector.trim()} transitions a layout property`);
  }
});

test('every view module is a mount() and no module touches the page at import time', () => {
  for (const f of modules.filter((x) => x.startsWith('view-'))) assert.match(read(f), /export function mount\w*\(/, `${f} exports mount`);
  for (const f of modules.filter((x) => x !== 'app.js')) assert.doesNotMatch(read(f), /^(?:document|window|location|history)\b/m, `${f} runs against the page at import time`);
});

test('h() never writes an on… or style attribute', () => {
  globalThis.document = { createElement: (tag) => ({ tag, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, append() {} }) };
  try {
    assert.equal(h('div', { 'aria-label': 'x', class: 'y', 'data-onclick': 'z' }, 'kid').attrs['aria-label'], 'x');
    for (const attrs of [{ onclick: 'x()' }, { onError: 'x()' }, { ONLOAD: 'x' }, { style: 'color:red' }]) assert.throws(() => h('img', attrs), /not allowed/, JSON.stringify(attrs));
  } finally {
    delete globalThis.document;
  }
});

test('hashWith: sets page settings, keeps the rest, an empty value removes, every repeat of a setting goes', () => {
  assert.equal(hashWith('#open=a%2F1&view=compact', { f: 'running' }), '#open=a%2F1&view=compact&f=running');
  assert.equal(hashWith('#open=a%2F1&view=compact', { view: '' }), '#open=a%2F1');
  assert.equal(hashWith('#view=machines&f=running', { view: 'projects' }), '#view=projects&f=running');
  assert.equal(hashWith('', { m: 'desktop' }), '#m=desktop');
  assert.equal(hashWith('#m=desktop', { m: '' }), '');
  assert.equal(hashWith('#view=projects', {}), '#view=projects');
  assert.equal(hashWith('#open=x&view=compact', { f: 'running' }), '#open=x&view=compact&f=running', 'an old #open= link is left alone unless it is named');
  assert.equal(hashWith('#open=a%2F1&sel=job%3Aa%2F1&view=compact', { f: 'running', open: '' }), '#sel=job%3Aa%2F1&view=compact&f=running', 'the page drops it on its first write');
  assert.equal(hashWith('#open=x', { open: 'y' }), '', 'it is never written back, only removed');
  assert.equal(hashWith('#f=attention&x=1&f=running', { f: 'all' }), '#f=all&x=1', 'one place: the first');
  assert.equal(hashWith('#f=attention&x=1&f=running', { f: '' }), '#x=1');
  assert.equal(hashWith('#f&f=a', { f: 'running' }), '#f=running', 'a bare name is an occurrence too');
});

test('readHash: the first occurrence counts, unknown values and bad machine ids are ignored', () => {
  assert.deepEqual(readHash(''), { view: '', f: '', m: '', sel: '' });
  assert.deepEqual(readHash('#open=x&view=machines&f=running&m=desk-top_1'), { view: 'machines', f: 'running', m: 'desk-top_1', sel: '' });
  assert.deepEqual(readHash('#view=activity&f=attention'), { view: 'activity', f: 'attention', m: '', sel: '' });
  assert.deepEqual(readHash('#view=nope&f=all&m=%3Cimg%20src%3Dx%3E'), { view: '', f: '', m: '', sel: '' });
  assert.deepEqual(readHash('#m=Desk%20Top&view=%E0%A4%A'), { view: '', f: '', m: '', sel: '' }, 'a bad id, a malformed value');
  assert.deepEqual(readHash('#m=a&m=b&f=running&f=attention'), { view: '', f: 'running', m: 'a', sel: '' }, 'the first one, like hashWith');
  assert.equal(readHash('#m=' + 'a'.repeat(33)).m, '', 'longer than a machine id can be');
  assert.deepEqual(readHash('#f=bad&f=running'), { view: '', f: '', m: '', sel: '' }, 'an invalid first value is not replaced by a later one');
  const written = hashWith('#f=attention&f=running', { f: 'running' });
  assert.equal(readHash(written).f, 'running', 'what hashWith writes, readHash reads');
});

test('style.css and the journal modules: no loop; the bars glide once and end at once with reduced motion; no hovered surface the contrast model does not know; text, never HTML', () => {
  const css = read('style.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /\.jbar > i \{[^}]*transition: transform \.6s var\(--ease-out\);/, 'a bar glides once when its length changes (a transform, as every bar)');
  const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}\n/.exec(css)?.[1] ?? '';
  assert.match(reduced, /\*, \*::before, \*::after \{[^}]*transition-duration: 1ms !important;/, 'the one rule that ends every transition covers the bars');
  const journal = css.slice(css.indexOf('.row .tt {'), css.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.ok(journal.length > 1000, 'the journal block is found');
  assert.doesNotMatch(journal, /animation\s*:|infinite/, 'no animation at all in the journal block');
  assert.doesNotMatch(journal, /:hover\s*\{[^}]*background/, 'no hovered surface that the contrast model would have to know');
  for (const f of ['journal-model.js', 'view-jobs.js', 'view-run.js', 'list-model.js']) assert.doesNotMatch(read(f), /innerHTML|insertAdjacentHTML|outerHTML|\.style\.|setAttribute\('style'/, `${f} sets text, never HTML or an inline style`);
  // a new background is a film the model knows: the split card and the by-class row (a tile's film), the filter fields (a darkening)
  const bgs = [...journal.matchAll(/([^{}]+)\{([^{}]*\bbackground:[^{}]*)\}/g)].map((m) => m[1].replace(/\s+/g, ' ').trim());
  assert.deepEqual(bgs, ['.jsel, .jq', '.jsel option', '.jm, .jt .jrow:not(.jhead)', '.jbar', '.jbar > i', '.jdot'], 'every background of the journal block is one the contrast test above knows or a darkening');
});

test('style.css: `.sb` is the subtitle of a job card and only ever styled as `.jcard .sb`; the Jobs pane chips are `.jchip` (a bare `.sb` rule turned every card subtitle into a pill)', () => {
  const css = read('style.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = css.split('{').map((chunk) => chunk.split('}').pop()).flatMap((list) => list.split(','));
  const sb = selectors.map((s) => s.trim()).filter((s) => /\.sb(?![\w-])/.test(s));
  assert.deepEqual(sb, ['.jcard .sb'], 'no selector but `.jcard .sb` names .sb');
  assert.doesNotMatch(read('view-jobs.js'), /class: 'sb'/, 'the chips are not .sb');
  assert.match(read('view-jobs.js'), /class: 'jchip'/);
  assert.match(css, /(?:^|[\s,])\.jchip \{/, 'the chips are styled');
});