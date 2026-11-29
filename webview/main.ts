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

interface UiState {
  direction: 'LR' | 'TB';
  depth: 'full' | 'direct';
  userSet?: boolean;
}

const saved = (vscode.getState() as UiState | undefined) ?? undefined;
const ui: UiState = saved ?? { direction: 'LR', depth: 'full' };

const TYPE_COLORS: Record<string, string> = {
  model: '#2f6fbf',
  source: '#2e8b57',
  seed: '#7d5bbe',
  snapshot: '#b8641e',
  exposure: '#b83b6e',
  metric: '#1f8a83',
  semantic_model: '#1f7a8a',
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

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const projectBtn = $<HTMLButtonElement>('project');
const searchInput = $<HTMLInputElement>('search');
const datalist = $<HTMLDataListElement>('node-names');
const depthSelect = $<HTMLSelectElement>('depth');
const noticeEl = $('notice');
const detailsEl = $('details');
const legendEl = $('legend');
const overlay = $('overlay');

let cy: Core | undefined;
let currentKey: string | undefined;
let currentProject: ProjectInfo | undefined;
/** Node the extension says is "current" (from the active editor). */
let editorFocusId: string | undefined;
/** Node highlighted in the graph (editor focus, or something the user clicked). */
let highlightId: string | undefined;
let nodesById = new Map<string, LineageNode>();
let layoutRunning = false;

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
  const bg = cssVar('--vscode-editor-background', '#1e1e1e');
  return [
    {
      selector: 'node',
      style: {
        shape: 'round-rectangle',
        width: 'data(w)',
        height: 30,
        'background-color': 'data(color)',
        label: 'data(label)',
        color: '#ffffff',
        'font-size': 12,
        'font-family': cssVar('--vscode-font-family', 'sans-serif'),
        'text-valign': 'center',
        'text-halign': 'center',
        'min-zoomed-font-size': 6,
        'border-width': 0,
        'transition-property': 'opacity',
        'transition-duration': 150,
      } as any,
    },
    {
      selector: 'node[resourceType = "source"]',
      style: { shape: 'cut-rectangle' } as any,
    },
    {
      selector: 'node[resourceType = "exposure"], node[resourceType = "metric"], node[resourceType = "saved_query"]',
      style: { shape: 'round-tag' } as any,
    },
    {
      selector: 'node[resourceType = "test"], node[resourceType = "unit_test"]',
      style: { shape: 'ellipse', 'font-size': 10 } as any,
    },
    {
      selector: 'edge',
      style: {
        width: 1.4,
        'curve-style': 'bezier',
        'line-color': fg,
        'line-opacity': 0.35,
        'target-arrow-shape': 'triangle',
        'target-arrow-color': fg,
        'arrow-scale': 0.8,
        opacity: 1,
      } as any,
    },
    { selector: '.dimmed', style: { opacity: 0.18 } as any },
    { selector: 'edge.dimmed', style: { opacity: 0.08 } as any },
    {
      selector: 'node.upstream',
      style: { 'border-width': 2, 'border-color': UPSTREAM } as any,
    },
    {
      selector: 'node.downstream',
      style: { 'border-width': 2, 'border-color': DOWNSTREAM } as any,
    },
    {
      selector: 'edge.hl-up',
      style: {
        'line-color': UPSTREAM,
        'target-arrow-color': UPSTREAM,
        'line-opacity': 0.95,
        width: 2.4,
        'z-index': 10,
      } as any,
    },
    {
      selector: 'edge.hl-down',
      style: {
        'line-color': DOWNSTREAM,
        'target-arrow-color': DOWNSTREAM,
        'line-opacity': 0.95,
        width: 2.4,
        'z-index': 10,
      } as any,
    },
    {
      // The model open in the editor, when the user has clicked elsewhere in the graph.
      selector: 'node.editor-focus',
      style: { 'border-width': 3, 'border-color': focus, 'border-style': 'double' } as any,
    },
    {
      selector: 'node.focused',
      style: {
        'border-width': 4,
        'border-color': focus,
        'underlay-color': focus,
        'underlay-opacity': 0.35,
        'underlay-padding': 6,
        'font-weight': 'bold',
        'z-index': 20,
      } as any,
    },
    {
      selector: 'node.hover',
      style: { 'underlay-color': fg, 'underlay-opacity': 0.2, 'underlay-padding': 4 } as any,
    },
    {
      selector: 'node.search-hit',
      style: { 'border-width': 3, 'border-color': fg, 'border-style': 'dashed' } as any,
    },
    { selector: 'core', style: { 'active-bg-color': bg } as any },
  ];
}

new MutationObserver(() => cy?.style(buildStyle())).observe(document.body, {
  attributes: true,
  attributeFilter: ['class'],
});

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

const measureCtx = document.createElement('canvas').getContext('2d')!;
function textWidth(s: string): number {
  measureCtx.font = `12px ${cssVar('--vscode-font-family', 'sans-serif')}`;
  return measureCtx.measureText(s).width;
}

function renderGraph(msg: Extract<ToWebview, { type: 'graph' }>): void {
  const sameProject = currentProject?.root === msg.project.root;
  currentKey = msg.key;
  currentProject = msg.project;
  editorFocusId = msg.focusId;
  highlightId = msg.focusId;
  nodesById = new Map(msg.nodes.map((n) => [n.id, n]));
  updateProjectButton();
  hideOverlay();
  setNotice(msg.notice);

  const elements: ElementDefinition[] = [];
  for (const n of msg.nodes) {
    elements.push({
      group: 'nodes',
      data: {
        id: n.id,
        label: n.label,
        resourceType: n.resourceType,
        color: TYPE_COLORS[n.resourceType] ?? '#5d6b80',
        w: Math.max(60, Math.ceil(textWidth(n.label)) + 26),
      },
    });
  }
  msg.edges.forEach((e, i) => elements.push({ group: 'edges', data: { id: `e${i}`, source: e.source, target: e.target } }));

  const big = msg.nodes.length > 1200;
  const previousViewport = sameProject && cy ? { zoom: cy.zoom(), pan: cy.pan() } : undefined;
  cy?.destroy();
  cy = cytoscape({
    container: $('cy'),
    elements,
    style: buildStyle(),
    wheelSensitivity: 0.25,
    minZoom: 0.02,
    maxZoom: 3,
    boxSelectionEnabled: false,
    autoungrabify: true,
    textureOnViewport: big,
    hideEdgesOnViewport: msg.nodes.length > 2500,
    pixelRatio: big ? 1 : 'auto',
  });
  wireEvents(cy);
  populateSearch(msg.nodes);
  populateLegend(msg.nodes);

  runLayout(() => {
    applyHighlight();
    if (highlightId && cy?.getElementById(highlightId).nonempty()) {
      reveal(highlightId, false);
    } else if (previousViewport) {
      cy?.viewport(previousViewport);
    } else {
      cy?.fit(undefined, 30);
    }
    showDetails(highlightId);
  });
}

function runLayout(done: () => void): void {
  if (!cy) {
    return;
  }
  const count = cy.nodes().length;
  layoutRunning = true;
  if (count > 600) {
    showOverlay(`Laying out ${count.toLocaleString()} nodes…`, '', []);
  }
  // Give the browser a frame to paint the overlay before blocking on layout.
  setTimeout(() => {
    if (!cy) {
      return;
    }
    cy.layout({
      name: 'dagre',
      rankDir: ui.direction,
      nodeSep: ui.direction === 'LR' ? 14 : 30,
      rankSep: ui.direction === 'LR' ? 90 : 60,
      edgeSep: 8,
      ranker: count > 800 ? 'longest-path' : 'network-simplex',
      animate: false,
      fit: false,
    } as any).run();
    layoutRunning = false;
    if (count > 600) {
      hideOverlay();
    }
    done();
  }, 16);
}

function wireEvents(c: Core): void {
  c.on('tap', 'node', (evt) => {
    const id = (evt.target as NodeSingular).id();
    const oe = evt.originalEvent as MouseEvent | undefined;
    if (oe && (oe.ctrlKey || oe.metaKey)) {
      vscode.postMessage({ type: 'open', id });
      return;
    }
    highlightId = id;
    applyHighlight();
    showDetails(id);
  });
  c.on('dbltap', 'node', (evt) => vscode.postMessage({ type: 'open', id: (evt.target as NodeSingular).id() }));
  c.on('tap', (evt) => {
    if (evt.target === c) {
      highlightId = undefined;
      applyHighlight();
      showDetails(undefined);
    }
  });
  c.on('mouseover', 'node', (evt) => {
    const n = evt.target as NodeSingular;
    n.addClass('hover');
    if (!highlightId) {
      showDetails(n.id());
    }
    document.body.style.cursor = 'pointer';
  });
  c.on('mouseout', 'node', (evt) => {
    (evt.target as NodeSingular).removeClass('hover');
    if (!highlightId) {
      showDetails(undefined);
    }
    document.body.style.cursor = '';
  });
}

function lineage(node: NodeSingular) {
  const full = ui.depth === 'full';
  const up = full ? node.predecessors() : node.incomers();
  const down = full ? node.successors() : node.outgoers();
  return { up, down };
}

function applyHighlight(): void {
  if (!cy) {
    return;
  }
  const c = cy;
  c.batch(() => {
    c.elements().removeClass('dimmed upstream downstream hl-up hl-down focused editor-focus');
    if (editorFocusId) {
      c.getElementById(editorFocusId).addClass('editor-focus');
    }
    if (!highlightId) {
      return;
    }
    const node = c.getElementById(highlightId);
    if (node.empty()) {
      return;
    }
    const { up, down } = lineage(node as NodeSingular);
    c.elements().addClass('dimmed');
    node.removeClass('dimmed').addClass('focused');
    up.removeClass('dimmed');
    down.removeClass('dimmed');
    up.nodes().addClass('upstream');
    up.edges().addClass('hl-up');
    down.nodes().addClass('downstream');
    down.edges().addClass('hl-down');
  });
}

/** Move the viewport so the node (and ideally its whole lineage) is visible. */
function reveal(id: string, animate = true): void {
  if (!cy || layoutRunning) {
    return;
  }
  const node = cy.getElementById(id) as NodeSingular;
  if (node.empty()) {
    return;
  }
  const { up, down } = lineage(node);
  const group = node.union(up).union(down);
  const bb = group.boundingBox({});
  const w = cy.width();
  const h = cy.height();
  const pad = 50;
  const fitZoom = Math.min((w - 2 * pad) / Math.max(bb.w, 1), (h - 2 * pad) / Math.max(bb.h, 1));
  const MIN_READABLE = 0.55;
  let zoom: number;
  let center: { x: number; y: number };
  if (fitZoom >= MIN_READABLE) {
    zoom = Math.min(fitZoom, 1.25);
    center = { x: bb.x1 + bb.w / 2, y: bb.y1 + bb.h / 2 };
  } else {
    // Lineage too big to read at once: center on the node itself.
    zoom = 0.9;
    center = node.position();
  }
  const pan = { x: w / 2 - center.x * zoom, y: h / 2 - center.y * zoom };
  cy.stop();
  if (animate) {
    cy.animate({ zoom, pan }, { duration: 300, easing: 'ease-in-out-cubic' });
  } else {
    cy.viewport({ zoom, pan });
  }
}

/* ------------------------------------------------------------------ */
/* Side UI                                                             */
/* ------------------------------------------------------------------ */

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

function populateLegend(nodes: LineageNode[]): void {
  const present = new Set(nodes.map((n) => n.resourceType));
  legendEl.innerHTML = '';
  for (const type of Object.keys(TYPE_COLORS)) {
    if (!present.has(type) || type === 'unit_test') {
      continue;
    }
    const item = document.createElement('span');
    item.className = 'legend-item';
    const sw = document.createElement('i');
    sw.style.background = TYPE_COLORS[type];
    item.append(sw, TYPE_LABELS[type] ?? type);
    legendEl.appendChild(item);
  }
  for (const [label, color] of [
    ['Upstream', UPSTREAM],
    ['Downstream', DOWNSTREAM],
  ]) {
    const item = document.createElement('span');
    item.className = 'legend-item';
    const sw = document.createElement('i');
    sw.className = 'line';
    sw.style.background = color;
    item.append(sw, label);
    legendEl.appendChild(item);
  }
}

function showDetails(id: string | undefined): void {
  const n = id ? nodesById.get(id) : undefined;
  if (!n || !cy) {
    detailsEl.hidden = true;
    return;
  }
  const el = cy.getElementById(n.id) as NodeSingular;
  const full = { up: el.predecessors().nodes().length, down: el.successors().nodes().length };
  const direct = { up: el.incomers().nodes().length, down: el.outgoers().nodes().length };
  detailsEl.innerHTML = '';
  const title = document.createElement('div');
  title.className = 'd-title';
  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.style.background = TYPE_COLORS[n.resourceType] ?? '#5d6b80';
  badge.textContent = TYPE_LABELS[n.resourceType] ?? n.resourceType;
  const name = document.createElement('strong');
  name.textContent = n.label;
  title.append(badge, name);
  detailsEl.appendChild(title);

  const rows: Array<[string, string | undefined]> = [
    ['Materialized', n.materialized],
    ['Package', n.packageName !== currentProject?.name ? n.packageName : undefined],
    ['File', n.originalFilePath],
    ['Relation', n.relation],
    ['Tags', n.tags.length ? n.tags.join(', ') : undefined],
    ['Upstream', `${direct.up} direct · ${full.up} total`],
    ['Downstream', `${direct.down} direct · ${full.down} total`],
  ];
  const dl = document.createElement('dl');
  for (const [k, v] of rows) {
    if (!v) {
      continue;
    }
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.append(dt, dd);
  }
  detailsEl.appendChild(dl);
  if (n.description) {
    const p = document.createElement('p');
    p.className = 'd-desc';
    p.textContent = n.description.length > 400 ? n.description.slice(0, 400) + '…' : n.description;
    detailsEl.appendChild(p);
  }
  if (n.originalFilePath) {
    const open = document.createElement('button');
    open.textContent = 'Open file';
    open.onclick = () => vscode.postMessage({ type: 'open', id: n.id });
    detailsEl.appendChild(open);
  }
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
      vscode.postMessage(a === 'parse' ? { type: 'runParse' } : a === 'selectProject' ? { type: 'selectProject' } : { type: 'refresh' });
    box.appendChild(b);
  }
  overlay.hidden = false;
}

function hideOverlay(): void {
  overlay.hidden = true;
}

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
    if (!best && l.includes(q)) {
      best = n;
    }
  }
  return best?.id;
}

/* ------------------------------------------------------------------ */
/* Toolbar                                                             */
/* ------------------------------------------------------------------ */

projectBtn.onclick = () => vscode.postMessage({ type: 'selectProject' });
$('refresh').onclick = () => vscode.postMessage({ type: 'refresh' });
$('fit').onclick = () => cy?.animate({ fit: { eles: cy.elements(), padding: 30 } } as any, { duration: 300 });
$('focus').onclick = () => {
  highlightId = editorFocusId ?? highlightId;
  applyHighlight();
  showDetails(highlightId);
  if (highlightId) {
    reveal(highlightId);
  }
};
$('direction').onclick = () => {
  ui.direction = ui.direction === 'LR' ? 'TB' : 'LR';
  ui.userSet = true;
  saveState();
  runLayout(() => (highlightId ? reveal(highlightId, false) : cy?.fit(undefined, 30)));
};
depthSelect.value = ui.depth;
depthSelect.onchange = () => {
  ui.depth = depthSelect.value as UiState['depth'];
  ui.userSet = true;
  saveState();
  applyHighlight();
};

let searchTimer: number | undefined;
function doSearch(commit: boolean): void {
  cy?.nodes('.search-hit').removeClass('search-hit');
  const id = findNode(searchInput.value);
  if (!id || !cy) {
    return;
  }
  if (commit) {
    highlightId = id;
    applyHighlight();
    showDetails(id);
    reveal(id);
  } else {
    cy.getElementById(id).addClass('search-hit');
  }
}
searchInput.addEventListener('input', () => {
  window.clearTimeout(searchTimer);
  // Selecting an entry from the datalist fires 'input' with the exact label.
  const exact = [...nodesById.values()].some((n) => n.label === searchInput.value);
  searchTimer = window.setTimeout(() => doSearch(exact), exact ? 0 : 200);
});
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    doSearch(true);
  } else if (e.key === 'Escape') {
    searchInput.value = '';
    cy?.nodes('.search-hit').removeClass('search-hit');
  }
});

function saveState(): void {
  vscode.setState(ui);
}

window.addEventListener('resize', () => cy?.resize());

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

window.addEventListener('message', (event: MessageEvent<ToWebview>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'settings':
      if (!ui.userSet) {
        const changed = ui.direction !== msg.direction;
        ui.direction = msg.direction;
        ui.depth = msg.highlightDepth;
        depthSelect.value = ui.depth;
        if (changed && cy) {
          runLayout(() => (highlightId ? reveal(highlightId, false) : cy?.fit(undefined, 30)));
        } else {
          applyHighlight();
        }
      }
      break;
    case 'graph':
      renderGraph(msg);
      break;
    case 'focus': {
      setNotice(msg.notice);
      const changed = msg.focusId !== editorFocusId;
      editorFocusId = msg.focusId;
      if (changed || msg.reveal) {
        highlightId = msg.focusId ?? highlightId;
        applyHighlight();
        showDetails(highlightId);
        if (msg.focusId && msg.reveal) {
          reveal(msg.focusId);
        }
      }
      break;
    }
    case 'empty':
      cy?.destroy();
      cy = undefined;
      currentKey = undefined;
      currentProject = msg.project;
      editorFocusId = highlightId = undefined;
      nodesById.clear();
      updateProjectButton();
      setNotice(undefined);
      detailsEl.hidden = true;
      legendEl.innerHTML = '';
      showOverlay(msg.title, msg.detail, msg.actions);
      break;
  }
});

vscode.postMessage({ type: 'ready' });
