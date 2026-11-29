import cytoscape, { Core, NodeSingular, ElementDefinition } from 'cytoscape';
import dagre from 'cytoscape-dagre';
import type { LineageNode } from '../src/types';
import type { FromWebview, ProjectInfo, ToWebview } from '../src/protocol';

cytoscape.use(dagre);

declare function acquireVsCodeApi(): {
  postMessage(msg: FromWebview): void;
  getState(): any;
  setState(state: any): void;
};

const vscode = acquireVsCodeApi();

/*
 * The webview receives the whole project graph but only ever renders the lineage
 * of ONE selected node: the node itself plus its upstream and downstream nodes.
 * Nothing is drawn until something is selected (via the search box, a click on a
 * node, or — when "follow" is on — the model open in the editor).
 */

interface UiState {
  direction: 'LR' | 'TB';
  depth: 'full' | 'direct';
  follow: boolean;
  /** true once the user changed a toolbar option; settings from VS Code no longer override. */
  userSet?: boolean;
  /** Last selection, per project root, restored when the webview is recreated. */
  selected?: Record<string, string>;
}

const ui: UiState = { direction: 'LR', depth: 'full', follow: true, ...(vscode.getState() as UiState | undefined) };

const TYPE_COLORS: Record<string, string> = {
  model: '#2f6fbf',
  source: '#2e8b57',
  seed: '#7d5bbe',
  snapshot: '#b8641e',
  exposure: '#b83b6e',
  metric: '#1f8a83',
  semantic_model: '#46708f',
  saved_query: '#3a7f6a',
  analysis: '#5d6b80',
  test: '#6e6e6e',
  unit_test: '#6e6e6e',
};
const TYPE_LABELS: Record<string, string> = {
  model: 'Model',
  source: 'Source',
  seed: 'Seed',
  snapshot: 'Snapshot',
  exposure: 'Exposure',
  metric: 'Metric',
  semantic_model: 'Semantic model',
  saved_query: 'Saved query',
  analysis: 'Analysis',
  test: 'Test',
  unit_test: 'Unit test',
};
const UPSTREAM = '#3d9df3';
const DOWNSTREAM = '#f0a030';

// Compact layout settings (pixels in graph space).
const NODE_HEIGHT = 24;
const FONT_SIZE = 11;
const MAX_FIT_ZOOM = 1.4;
const MIN_READABLE_ZOOM = 0.35;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const projectBtn = $<HTMLButtonElement>('project');
const searchInput = $<HTMLInputElement>('search');
const datalist = $<HTMLDataListElement>('node-names');
const depthSelect = $<HTMLSelectElement>('depth');
const followBtn = $<HTMLButtonElement>('follow');
const noticeEl = $('notice');
const detailsEl = $('details');
const legendEl = $('legend');
const overlay = $('overlay');
const hint = $('hint');

let currentProject: ProjectInfo | undefined;
let nodesById = new Map<string, LineageNode>();
let parentsOf = new Map<string, string[]>();
let childrenOf = new Map<string, string[]>();
let labelToId = new Map<string, string>();
/** Node the extension says is open in the editor. */
let editorFocusId: string | undefined;
/** Node whose lineage is shown. */
let selectedId: string | undefined;

const cy: Core = cytoscape({
  container: $('cy'),
  style: buildStyle(),
  minZoom: 0.05,
  maxZoom: 3,
  boxSelectionEnabled: false,
  autoungrabify: true,
  // Wheel zoom is handled below: Cytoscape's built-in wheel zoom is too sluggish.
  userZoomingEnabled: false,
});
wireEvents(cy);

/** ~22% per mouse-wheel notch; trackpad pinch (ctrl+wheel, small deltas) scales smoothly. */
const ZOOM_PER_PIXEL = 1.002;
$('cy').addEventListener(
  'wheel',
  (e: WheelEvent) => {
    e.preventDefault();
    const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
    const level = Math.min(cy.maxZoom(), Math.max(cy.minZoom(), cy.zoom() * Math.pow(ZOOM_PER_PIXEL, -delta)));
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    cy.stop();
    cy.zoom({ level, renderedPosition: { x: e.clientX - rect.left, y: e.clientY - rect.top } });
  },
  { passive: false },
);

/* ------------------------------------------------------------------ */
/* Theme                                                               */
/* ------------------------------------------------------------------ */

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function buildStyle(): cytoscape.StylesheetJson {
  const fg = cssVar('--vscode-editor-foreground', '#cccccc');
  const focus = cssVar('--vscode-focusBorder', '#007fd4');
  return [
    {
      selector: 'node',
      style: {
        shape: 'round-rectangle',
        width: 'data(w)',
        height: NODE_HEIGHT,
        'background-color': 'data(color)',
        label: 'data(label)',
        color: '#ffffff',
        'font-size': FONT_SIZE,
        'font-family': cssVar('--vscode-font-family', 'sans-serif'),
        'text-valign': 'center',
        'text-halign': 'center',
        'min-zoomed-font-size': 5,
        'border-width': 0,
      } as any,
    },
    { selector: 'node[resourceType = "source"]', style: { shape: 'cut-rectangle' } as any },
    { selector: 'node[resourceType = "semantic_model"]', style: { shape: 'hexagon' } as any },
    {
      selector: 'node[resourceType = "exposure"], node[resourceType = "metric"], node[resourceType = "saved_query"]',
      style: { shape: 'round-tag' } as any,
    },
    {
      selector: 'node[resourceType = "test"], node[resourceType = "unit_test"]',
      style: { shape: 'ellipse', 'font-size': 9 } as any,
    },
    {
      selector: 'edge',
      style: {
        width: 1.3,
        'curve-style': 'bezier',
        'line-color': fg,
        'line-opacity': 0.3,
        'target-arrow-shape': 'triangle',
        'target-arrow-color': fg,
        'arrow-scale': 0.7,
      } as any,
    },
    { selector: 'node.upstream', style: { 'border-width': 2, 'border-color': UPSTREAM } as any },
    { selector: 'node.downstream', style: { 'border-width': 2, 'border-color': DOWNSTREAM } as any },
    {
      selector: 'edge.up',
      style: { 'line-color': UPSTREAM, 'target-arrow-color': UPSTREAM, 'line-opacity': 0.85, width: 1.8 } as any,
    },
    {
      selector: 'edge.down',
      style: { 'line-color': DOWNSTREAM, 'target-arrow-color': DOWNSTREAM, 'line-opacity': 0.85, width: 1.8 } as any,
    },
    {
      selector: 'node.selected-node',
      style: {
        'border-width': 3,
        'border-color': focus,
        'underlay-color': focus,
        'underlay-opacity': 0.35,
        'underlay-padding': 5,
        'font-weight': 'bold',
        'z-index': 20,
      } as any,
    },
    {
      selector: 'node.hover',
      style: { 'underlay-color': fg, 'underlay-opacity': 0.2, 'underlay-padding': 4 } as any,
    },
  ];
}

new MutationObserver(() => cy.style(buildStyle())).observe(document.body, {
  attributes: true,
  attributeFilter: ['class'],
});

/* ------------------------------------------------------------------ */
/* Graph data                                                          */
/* ------------------------------------------------------------------ */

const measureCtx = document.createElement('canvas').getContext('2d')!;
function textWidth(s: string, bold = false): number {
  measureCtx.font = `${bold ? 'bold ' : ''}${FONT_SIZE}px ${cssVar('--vscode-font-family', 'sans-serif')}`;
  return measureCtx.measureText(s).width;
}

function loadGraph(msg: Extract<ToWebview, { type: 'graph' }>): void {
  const sameProject = currentProject?.root === msg.project.root;
  currentProject = msg.project;
  nodesById = new Map(msg.nodes.map((n) => [n.id, n]));
  parentsOf = new Map();
  childrenOf = new Map();
  for (const e of msg.edges) {
    push(parentsOf, e.target, e.source);
    push(childrenOf, e.source, e.target);
  }
  labelToId = new Map();
  for (const n of msg.nodes) {
    labelToId.set(n.label, n.id);
  }
  editorFocusId = msg.focusId;
  updateProjectButton();
  populateSearch(msg.nodes);
  hideOverlay();
  setNotice(msg.notice);

  // Keep the current selection across manifest reloads; otherwise restore the
  // last selection for this project, or follow the editor.
  const remembered = ui.selected?.[msg.project.root];
  const candidate =
    (ui.follow && msg.focusId) ||
    (sameProject && selectedId) ||
    remembered ||
    undefined;
  select(candidate && nodesById.has(candidate) ? candidate : undefined, { fromSearch: false });
}

function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
}

/** Walk the graph from `start` in one direction. depth = Infinity for full lineage. */
function walk(start: string, next: Map<string, string[]>, depth: number): Set<string> {
  const seen = new Set<string>();
  let frontier = [start];
  for (let d = 0; d < depth && frontier.length > 0; d++) {
    const nextFrontier: string[] = [];
    for (const id of frontier) {
      for (const n of next.get(id) ?? []) {
        if (!seen.has(n) && n !== start) {
          seen.add(n);
          nextFrontier.push(n);
        }
      }
    }
    frontier = nextFrontier;
  }
  return seen;
}

/* ------------------------------------------------------------------ */
/* Selection & rendering                                               */
/* ------------------------------------------------------------------ */

function select(id: string | undefined, opts: { fromSearch: boolean }): void {
  selectedId = id && nodesById.has(id) ? id : undefined;
  if (currentProject) {
    ui.selected = { ...(ui.selected ?? {}), [currentProject.root]: selectedId ?? '' };
    saveState();
  }
  if (!opts.fromSearch) {
    searchInput.value = selectedId ? nodesById.get(selectedId)!.label : '';
  }
  render();
}

function render(): void {
  cy.stop();
  cy.elements().remove();
  if (!selectedId) {
    showHint();
    detailsEl.hidden = true;
    legendEl.hidden = true;
    return;
  }
  hint.hidden = true;

  const depth = ui.depth === 'full' ? Infinity : 1;
  const up = walk(selectedId, parentsOf, depth);
  const down = walk(selectedId, childrenOf, depth);
  const shown = new Set<string>([selectedId, ...up, ...down]);

  const elements: ElementDefinition[] = [];
  for (const id of shown) {
    const n = nodesById.get(id)!;
    const isSelected = id === selectedId;
    elements.push({
      group: 'nodes',
      data: {
        id,
        label: n.label,
        resourceType: n.resourceType,
        color: TYPE_COLORS[n.resourceType] ?? '#5d6b80',
        w: Math.ceil(textWidth(n.label, isSelected)) + 18,
      },
      classes: isSelected ? 'selected-node' : up.has(id) ? 'upstream' : 'downstream',
    });
  }
  // Every dependency between the nodes shown (the induced subgraph), so that the
  // picture is accurate; edges along the selected node's lineage are coloured.
  let i = 0;
  for (const source of shown) {
    for (const target of childrenOf.get(source) ?? []) {
      if (!shown.has(target)) {
        continue;
      }
      const isUp = (up.has(source) || source === selectedId) && (up.has(target) || target === selectedId);
      const isDown = (down.has(source) || source === selectedId) && (down.has(target) || target === selectedId);
      elements.push({
        group: 'edges',
        data: { id: `e${i++}`, source, target },
        classes: isUp ? 'up' : isDown ? 'down' : '',
      });
    }
  }
  cy.add(elements);
  populateLegend();
  layout();
  showDetails(selectedId);
}

function layout(): void {
  const count = cy.nodes().length;
  const lr = ui.direction === 'LR';
  cy.layout({
    name: 'dagre',
    rankDir: ui.direction,
    // Tight spacing: nodes sit close together so less panning is needed.
    nodeSep: lr ? 6 : 14,
    rankSep: lr ? 36 : 34,
    edgeSep: 4,
    ranker: count > 1500 ? 'longest-path' : 'network-simplex',
    animate: false,
    fit: false,
  } as any).run();
  fitLineage(false);
}

/** Fit the whole lineage in view; if that makes it unreadably small, center on the selected node. */
function fitLineage(animate: boolean): void {
  if (cy.elements().empty()) {
    return;
  }
  const pad = 20;
  const bb = cy.elements().boundingBox({});
  const w = cy.width();
  const h = cy.height();
  let zoom = Math.min((w - 2 * pad) / Math.max(bb.w, 1), (h - 2 * pad) / Math.max(bb.h, 1), MAX_FIT_ZOOM);
  let center = { x: bb.x1 + bb.w / 2, y: bb.y1 + bb.h / 2 };
  if (zoom < MIN_READABLE_ZOOM && selectedId) {
    zoom = 0.7;
    center = (cy.getElementById(selectedId) as NodeSingular).position();
  }
  const viewport = { zoom, pan: { x: w / 2 - center.x * zoom, y: h / 2 - center.y * zoom } };
  if (animate) {
    cy.animate(viewport, { duration: 180, easing: 'ease-out-cubic' });
  } else {
    cy.viewport(viewport);
  }
}

function wireEvents(c: Core): void {
  c.on('tap', 'node', (evt) => {
    const id = (evt.target as NodeSingular).id();
    const oe = evt.originalEvent as MouseEvent | undefined;
    if (oe && (oe.ctrlKey || oe.metaKey)) {
      vscode.postMessage({ type: 'open', id });
      return;
    }
    if (id !== selectedId) {
      select(id, { fromSearch: false });
    }
  });
  c.on('dbltap', 'node', (evt) => vscode.postMessage({ type: 'open', id: (evt.target as NodeSingular).id() }));
  c.on('mouseover', 'node', (evt) => {
    const n = evt.target as NodeSingular;
    n.addClass('hover');
    showDetails(n.id());
    document.body.style.cursor = 'pointer';
  });
  c.on('mouseout', 'node', (evt) => {
    (evt.target as NodeSingular).removeClass('hover');
    showDetails(selectedId);
    document.body.style.cursor = '';
  });
}

/* ------------------------------------------------------------------ */
/* Side UI                                                             */
/* ------------------------------------------------------------------ */

function showHint(): void {
  hint.hidden = !currentProject || !overlay.hidden;
  $('hint-follow').hidden = !ui.follow;
  const counts = new Map<string, number>();
  for (const n of nodesById.values()) {
    counts.set(n.resourceType, (counts.get(n.resourceType) ?? 0) + 1);
  }
  const parts = ['model', 'source', 'seed', 'snapshot', 'exposure']
    .filter((t) => counts.get(t))
    .map((t) => `${counts.get(t)} ${(TYPE_LABELS[t] ?? t).toLowerCase()}${counts.get(t) === 1 ? '' : 's'}`);
  $('hint-count').textContent = currentProject && parts.length ? `${currentProject.name}: ${parts.join(', ')}` : '';
}

function updateProjectButton(): void {
  if (!currentProject) {
    projectBtn.textContent = 'dbt';
    return;
  }
  projectBtn.textContent = currentProject.projectCount > 1 ? `${currentProject.name} ▾` : currentProject.name;
  projectBtn.title =
    `${currentProject.root}\nManifest: ${currentProject.manifestPath}` +
    (currentProject.dbtVersion ? `\ndbt ${currentProject.dbtVersion}` : '') +
    (currentProject.generatedAt ? `\nGenerated ${new Date(currentProject.generatedAt).toLocaleString()}` : '') +
    (currentProject.projectCount > 1 ? '\n\nClick to switch project' : '');
}

function populateSearch(nodes: LineageNode[]): void {
  datalist.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const n of [...nodes].sort((a, b) => a.label.localeCompare(b.label))) {
    const opt = document.createElement('option');
    opt.value = n.label;
    opt.label = TYPE_LABELS[n.resourceType] ?? n.resourceType;
    frag.appendChild(opt);
  }
  datalist.appendChild(frag);
}

function populateLegend(): void {
  const present = new Set(cy.nodes().map((n) => n.data('resourceType') as string));
  legendEl.innerHTML = '';
  for (const type of Object.keys(TYPE_COLORS)) {
    if (!present.has(type) || type === 'unit_test') {
      continue;
    }
    legendEl.appendChild(legendItem(TYPE_LABELS[type] ?? type, TYPE_COLORS[type], false));
  }
  legendEl.appendChild(legendItem('Upstream', UPSTREAM, true));
  legendEl.appendChild(legendItem('Downstream', DOWNSTREAM, true));
  legendEl.hidden = false;
}

function legendItem(label: string, color: string, line: boolean): HTMLElement {
  const item = document.createElement('span');
  item.className = 'legend-item';
  const sw = document.createElement('i');
  if (line) {
    sw.className = 'line';
  }
  sw.style.background = color;
  item.append(sw, label);
  return item;
}

function showDetails(id: string | undefined): void {
  const n = id ? nodesById.get(id) : undefined;
  if (!n) {
    detailsEl.hidden = true;
    return;
  }
  const full = { up: walk(n.id, parentsOf, Infinity).size, down: walk(n.id, childrenOf, Infinity).size };
  const direct = { up: parentsOf.get(n.id)?.length ?? 0, down: childrenOf.get(n.id)?.length ?? 0 };
  detailsEl.innerHTML = '';
  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.style.background = TYPE_COLORS[n.resourceType] ?? '#5d6b80';
  badge.textContent = TYPE_LABELS[n.resourceType] ?? n.resourceType;
  const name = document.createElement('strong');
  name.textContent = n.label;
  detailsEl.append(badge, name);
  const items: Array<[string, string | undefined]> = [
    ['Materialization', n.materialized],
    ['Package', n.packageName !== currentProject?.name ? n.packageName : undefined],
    ['Upstream: direct / total', `↑ ${direct.up} / ${full.up}`],
    ['Downstream: direct / total', `↓ ${direct.down} / ${full.down}`],
    ['File', n.originalFilePath],
  ];
  for (const [label, value] of items) {
    if (value) {
      const span = document.createElement('span');
      span.className = label === 'File' ? 'd-item d-file' : 'd-item';
      span.textContent = value;
      span.title = label;
      detailsEl.appendChild(span);
    }
  }
  if (n.originalFilePath) {
    const open = document.createElement('button');
    open.className = 'link';
    open.textContent = 'Open file';
    open.onclick = () => vscode.postMessage({ type: 'open', id: n.id });
    detailsEl.appendChild(open);
  }
  // Full details in the tooltip, so the bar stays one line.
  detailsEl.title = [
    `${TYPE_LABELS[n.resourceType] ?? n.resourceType}: ${n.label}`,
    n.relation && `Relation: ${n.relation}`,
    n.tags.length ? `Tags: ${n.tags.join(', ')}` : undefined,
    n.description,
  ]
    .filter(Boolean)
    .join('\n');
  detailsEl.hidden = false;
}

function setNotice(text: string | undefined): void {
  noticeEl.hidden = !text;
  noticeEl.textContent = text ?? '';
}

function showOverlay(title: string, detail: string, actions: Array<'parse' | 'selectProject' | 'refresh'>): void {
  $('overlay-title').textContent = title;
  $('overlay-detail').textContent = detail;
  const box = $('overlay-actions');
  box.innerHTML = '';
  const labels = { parse: 'Run dbt parse', selectProject: 'Select project…', refresh: 'Reload' };
  for (const a of actions) {
    const b = document.createElement('button');
    b.textContent = labels[a];
    b.onclick = () =>
      vscode.postMessage(
        a === 'parse' ? { type: 'runParse' } : a === 'selectProject' ? { type: 'selectProject' } : { type: 'refresh' },
      );
    box.appendChild(b);
  }
  overlay.hidden = false;
  hint.hidden = true;
}

function hideOverlay(): void {
  overlay.hidden = true;
}

/** Exact label/name match first, then the shortest label containing the query. */
function findNode(query: string): string | undefined {
  const q = query.trim().toLowerCase();
  if (!q) {
    return undefined;
  }
  let best: LineageNode | undefined;
  for (const n of nodesById.values()) {
    const l = n.label.toLowerCase();
    if (l === q || n.name.toLowerCase() === q) {
      return n.id;
    }
    if (l.includes(q) && (!best || n.label.length < best.label.length)) {
      best = n;
    }
  }
  return best?.id;
}

/* ------------------------------------------------------------------ */
/* Toolbar                                                             */
/* ------------------------------------------------------------------ */

function syncToolbar(): void {
  depthSelect.value = ui.depth;
  followBtn.setAttribute('aria-pressed', String(ui.follow));
  followBtn.title = ui.follow
    ? 'Following the file open in the editor (click to stop)'
    : 'Not following the editor (click to follow the open file)';
}
syncToolbar();

projectBtn.onclick = () => vscode.postMessage({ type: 'selectProject' });
$('refresh').onclick = () => vscode.postMessage({ type: 'refresh' });
$('fit').onclick = () => fitLineage(true);
$('direction').onclick = () => {
  ui.direction = ui.direction === 'LR' ? 'TB' : 'LR';
  ui.userSet = true;
  saveState();
  if (selectedId) {
    layout();
  }
};
depthSelect.onchange = () => {
  ui.depth = depthSelect.value as UiState['depth'];
  ui.userSet = true;
  saveState();
  render();
};
followBtn.onclick = () => {
  ui.follow = !ui.follow;
  ui.userSet = true;
  saveState();
  syncToolbar();
  if (ui.follow && editorFocusId && editorFocusId !== selectedId) {
    select(editorFocusId, { fromSearch: false });
  } else if (!selectedId) {
    showHint();
  }
};

// Choosing an entry from the suggestion list (or typing an exact name) selects it;
// Enter selects the best partial match; clearing the box clears the graph.
searchInput.addEventListener('input', () => {
  const value = searchInput.value;
  if (!value.trim()) {
    select(undefined, { fromSearch: true });
    return;
  }
  const exact = labelToId.get(value);
  if (exact && exact !== selectedId) {
    select(exact, { fromSearch: true });
  }
});
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const id = findNode(searchInput.value);
    if (id) {
      select(id, { fromSearch: false });
    }
  } else if (e.key === 'Escape') {
    searchInput.value = '';
    select(undefined, { fromSearch: true });
  }
});

function saveState(): void {
  vscode.setState(ui);
}

let resizeTimer: number | undefined;
window.addEventListener('resize', () => {
  cy.resize();
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => fitLineage(false), 100);
});

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

window.addEventListener('message', (event: MessageEvent<ToWebview>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'settings':
      if (!ui.userSet) {
        const changed = ui.direction !== msg.direction || ui.depth !== msg.highlightDepth;
        ui.direction = msg.direction;
        ui.depth = msg.highlightDepth;
        ui.follow = msg.followActiveEditor;
        syncToolbar();
        if (changed) {
          render();
        }
      }
      break;
    case 'graph':
      loadGraph(msg);
      break;
    case 'focus': {
      setNotice(msg.notice);
      const changed = msg.focusId !== editorFocusId;
      editorFocusId = msg.focusId;
      if (ui.follow && msg.focusId && (changed || msg.reveal) && msg.focusId !== selectedId) {
        select(msg.focusId, { fromSearch: false });
      }
      break;
    }
    case 'empty':
      cy.elements().remove();
      currentProject = msg.project;
      editorFocusId = selectedId = undefined;
      nodesById.clear();
      parentsOf.clear();
      childrenOf.clear();
      labelToId.clear();
      searchInput.value = '';
      updateProjectButton();
      setNotice(undefined);
      detailsEl.hidden = true;
      legendEl.hidden = true;
      showOverlay(msg.title, msg.detail, msg.actions);
      break;
  }
});

vscode.postMessage({ type: 'ready' });
