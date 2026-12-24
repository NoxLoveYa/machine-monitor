// SVG icons (24 px stroke paths). An icon is built with createElementNS and a path `d`: nothing here is HTML text.

const PATHS = {
  build: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z M12 12l8-4.5 M12 12v9 M12 12L4 7.5',
  test: 'M9 3h6 M10 3v6l-5 10a1.5 1.5 0 0 0 1.3 2h11.4a1.5 1.5 0 0 0 1.3-2L14 9V3 M7.2 15h9.6',
  analysis: 'M4 8V5a1 1 0 0 1 1-1h3 M16 4h3a1 1 0 0 1 1 1v3 M20 16v3a1 1 0 0 1-1 1h-3 M8 20H5a1 1 0 0 1-1-1v-3 M8 12h8', // a scan frame: the magnifier is the search glyph
  command: 'M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3',
  check: 'M4 6.5l1.6 1.6L8.5 5 M11.5 6.5H20 M4 12.5l1.6 1.6 2.9-3.1 M11.5 12.5H20 M4 18.5l1.6 1.6 2.9-3.1 M11.5 18.5H20',
  bench: 'M4 17a8 8 0 1 1 16 0 M12 17l4.5-5.5 M12 17h.01',
  job: 'M5 5h14v14H5z M9 10l2 2 4-4',
  desktop: 'M3 4.5h18v11.5H3z M8.5 20h7 M12 16v4',
  server: 'M4 5h16v5H4z M4 14h16v5H4z M8 7.5h.01 M8 16.5h.01',
  laptop: 'M5 5h14v10H5z M2.5 19h19',
  mac: 'M4 4.5h16v11.5H4z M9 20h6 M10.5 16l-.5 4 M13.5 16l.5 4',
  branch: 'M6 3.5v11 M18 9.5a2.5 2.5 0 1 0 0-5a2.5 2.5 0 0 0 0 5z M6 20.5a2.5 2.5 0 1 0 0-5a2.5 2.5 0 0 0 0 5z M18 9.5c0 5-6 4-11 7',
  search: 'M10.5 4a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13z M20 20l-4.8-4.8',
  x: 'M6 6l12 12 M18 6L6 18',
  ok: 'M5 12.5l4.5 4.5L19 7.5',
  warn: 'M12 4l9 15.5H3z M12 10v4 M12 17h.01',
  grid: 'M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z',
  pulse: 'M3 12h4l2.5-6 5 12 2.5-6H21',
  back: 'M15 5l-7 7 7 7',
  bell: 'M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z M10 21a2 2 0 0 0 4 0',
  queue: 'M4 6h16 M4 12h16 M4 18h10',
  cog: 'M12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6z M19 12l2-1.5-2-3.5-2.4.8-1.6-1L14.5 4h-4l-.5 2.8-1.6 1L6 7l-2 3.5L6 12v0l-2 1.5 2 3.5 2.4-.8 1.6 1 .5 2.8h4l.5-2.8 1.6-1 2.4.8 2-3.5z',
};

const SVGNS = 'http://www.w3.org/2000/svg';

// The icon names of a job kind; a kind the page does not know gets the generic job icon.
export const kindIcon = (kind) => (PATHS[kind] && ['build', 'test', 'analysis', 'check', 'bench'].includes(kind) ? kind : 'job');

// The icon name of a machine: a laptop on battery, else by operating system.
export const machineIcon = (m) => (m.health?.power?.source === 'battery' ? 'laptop' : m.os === 'macos' ? 'mac' : m.os === 'linux' ? 'server' : 'desktop');

export function icon(name, cls = 'i') {
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVGNS, 'path');
  path.setAttribute('d', PATHS[name] || PATHS.grid);
  svg.append(path);
  return svg;
}

// Changes the path of an icon made by icon(), only when it differs.
export function setIcon(svg, name) {
  const path = svg.firstChild;
  const d = PATHS[name] || PATHS.grid;
  if (path.getAttribute('d') !== d) path.setAttribute('d', d);
}
