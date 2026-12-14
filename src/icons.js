// Small stroke icon set (24x24). Buttons opt in with data-icon="name".
const ICONS = {
  open: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  save: 'M5 3h11l3 3v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM7 3v5h8V3M7 21v-7h10v7',
  saveas: 'M5 3h11l3 3v6M5 3a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h7M7 3v5h8V3M18 15v6M15 18h6',
  print: 'M7 8V3h10v5M7 17H5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2M7 14h10v7H7z',
  sidebar: 'M4 4h16v16H4zM9 4v16',
  prev: 'M15 6l-6 6 6 6',
  next: 'M9 6l6 6-6 6',
  zoomout: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4M8 11h6',
  zoomin: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4M8 11h6M11 8v6',
  select: 'M5 3l14 8-6 2-2 6z',
  pan: 'M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3',
  highlight: 'M9 11l6-7 5 5-7 6zM9 11l-3 5 3 3 4-4M3 21h6',
  text: 'M5 6V4h14v2M12 4v16M9 20h6',
  ink: 'M4 20l1-5L16 4l4 4L9 19zM14 6l4 4',
  rect: 'M4 6h16v12H4z',
  ellipse: 'M12 5c5 0 9 3 9 7s-4 7-9 7-9-3-9-7 4-7 9-7z',
  line: 'M5 19L19 5',
  arrow: 'M5 19L19 5M10 5h9v9',
  note: 'M5 4h14v11l-5 5H5zM14 20v-5h5',
  check: 'M5 13l4 4L19 7',
  cross: 'M6 6l12 12M18 6L6 18',
  date: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  sign: 'M3 17c3-6 5-9 6-9s-1 9 1 9 3-5 4-5 1 3 2 3 2-1 4-1M3 21h18',
  undo: 'M4 9h10a5 5 0 0 1 0 10H8M4 9l4-4M4 9l4 4',
  redo: 'M20 9H10a5 5 0 0 0 0 10h6M20 9l-4-4M20 9l-4 4',
  delete: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  rotate: 'M20 12a8 8 0 1 1-3-6.2M20 4v5h-5',
  up: 'M12 19V5M6 11l6-6 6 6',
  down: 'M12 5v14M6 13l6 6 6-6',
  extract: 'M6 3h8l4 4v6M6 3v18h6M14 3v4h4M15 18h6M18 15l3 3-3 3',
  insert: 'M6 3h8l4 4v14H6zM14 3v4h4M12 11v6M9 14h6',
  close: 'M6 6l12 12M18 6L6 18',
};

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `icon${name === 'more' ? ' dots' : ''}`);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name] ?? '');
  svg.append(path);
  return svg;
}

/** Replaces the text of every [data-icon] button with its icon; the title becomes the accessible name. */
export function applyIcons(root = document) {
  for (const button of root.querySelectorAll('[data-icon]')) {
    button.setAttribute('aria-label', button.title || button.textContent.trim());
    button.replaceChildren(icon(button.dataset.icon));
    button.classList.add('iconButton');
  }
}
