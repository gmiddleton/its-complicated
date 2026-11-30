import cytoscape, { Core, NodeSingular, ElementDefinition } from 'cytoscape';
import dagre from 'cytoscape-dagre';
import type { LineageNode } from '../src/types';
import type { FromWebview, ProjectInfo, ToWebview } from '../src/protocol';
import type { NodeColumns } from '../src/types';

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
  /** Show columns and column-level lineage. */
  columns?: boolean;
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
// Column cards: header with the node name, then one row per column.
const HEADER_H = 24;
const ROW_H = 18;
const ROW_FONT = 10;
const CARD_PAD = 5;
const colId = (node: string, column: string) => `col\u0001${node}\u0001${column}`;
const COLUMNS_NEED_COMPILE =
  'Column lineage needs a manifest from dbt compile, dbt run or dbt build. This manifest is from dbt parse, so only model lineage is shown.';
const FONT_SIZE = 11;
const MAX_FIT_ZOOM = 1.4;
const MIN_READABLE_ZOOM = 0.35;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const projectBtn = $<HTMLButtonElement>('project');
const searchInput = $<HTMLInputElement>('search');
const datalist = $<HTMLDataListElement>('node-names');
const depthSelect = $<HTMLSelectElement>('depth');
const followBtn = $<HTMLButtonElement>('follow');
const columnsBtn = $<HTMLButtonElement>('columns');
const columnsStatus = $('columns-status');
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
/** Key of the graph from the extension (changes when the manifest is reloaded). */
let graphKey: string | undefined;
/** Manifest was written by dbt compile/run/build, so column lineage can be computed. */
let columnsAvailable = false;
const columnsById = new Map<string, NodeColumns>();
const pendingColumns = new Set<string>();
/** Column whose lineage is highlighted (column mode). */
let selectedColumn: { node: string; column: string } | undefined;
/** Column from the editor cursor, applied once its card is drawn. */
let pendingColumn: { node: string; column: string } | undefined;
/** Last column reported by the editor (to clear it when the cursor moves off it). */
let editorColumn: string | undefined;
/** Column mode is actually drawn (requested, available and loaded). */
let columnView = false;
let editorNotice: string | undefined;

const cy: Core = cytoscape({
  container: $('cy'),
  style: buildStyle(),
  minZoom: 0.05,
  maxZoom: 3,
  boxSelectionEnabled: false,
  autoungrabify: false, // nodes can be dragged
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
  const widgetBg = cssVar('--vscode-editorWidget-background', '#252526');
  const muted = cssVar('--vscode-descriptionForeground', '#9d9d9d');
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
    // ----- column mode -----
    {
      selector: 'node.card',
      style: {
        height: 'data(h)',
        'text-valign': 'top',
        'text-margin-y': HEADER_H / 2 + FONT_SIZE / 2 + 1,
        'font-weight': 'bold',
        'z-index': 1,
      } as any,
    },
    {
      selector: 'node.col',
      style: {
        shape: 'rectangle',
        width: 'data(w)',
        height: ROW_H - 2,
        'background-color': widgetBg,
        label: 'data(label)',
        color: fg,
        'font-size': ROW_FONT,
        'font-weight': 'normal',
        'text-valign': 'center',
        'text-halign': 'center',
        'text-margin-x': 'data(mx)',
        'border-width': 0,
        'underlay-opacity': 0,
        events: 'no', // clicks and drags go to the card underneath
        'z-index': 50,
      } as any,
    },
    { selector: 'node.col.note', style: { 'font-style': 'italic', color: muted } as any },
    // Columns inferred from downstream usage (not documented anywhere).
    { selector: 'node.col.inferred', style: { 'font-style': 'italic' } as any },
    { selector: 'node.col.row-hover', style: { 'background-color': focus, 'background-opacity': 0.25 } as any },
    { selector: 'node.col.col-dim', style: { 'text-opacity': 0.4 } as any },
    { selector: 'node.col.col-up', style: { 'background-color': UPSTREAM, 'background-opacity': 0.6 } as any },
    { selector: 'node.col.col-down', style: { 'background-color': DOWNSTREAM, 'background-opacity': 0.6 } as any },
    {
      selector: 'node.col.col-sel',
      style: { 'background-color': focus, 'background-opacity': 1, color: '#ffffff', 'font-weight': 'bold' } as any,
    },
    { selector: 'edge.faint', style: { 'line-opacity': 0.15, 'target-arrow-shape': 'none' } as any },
    {
      selector: 'edge.col-edge',
      style: {
        display: 'none',
        'curve-style': 'bezier',
        'source-endpoint': '90deg',
        'target-endpoint': '270deg',
        width: 1.6,
        'line-opacity': 0.95,
        'target-arrow-shape': 'triangle',
        'arrow-scale': 0.6,
        'z-index': 60,
      } as any,
    },
    { selector: 'edge.col-edge.on', style: { display: 'element' } as any },
    { selector: 'edge.col-edge.up', style: { 'line-color': UPSTREAM, 'target-arrow-color': UPSTREAM } as any },
    { selector: 'edge.col-edge.down', style: { 'line-color': DOWNSTREAM, 'target-arrow-color': DOWNSTREAM } as any },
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
function textWidth(s: string, bold = false, size = FONT_SIZE): number {
  measureCtx.font = `${bold ? 'bold ' : ''}${size}px ${cssVar('--vscode-font-family', 'sans-serif')}`;
  return measureCtx.measureText(s).width;
}

function loadGraph(msg: Extract<ToWebview, { type: 'graph' }>): void {
  const sameProject = currentProject?.root === msg.project.root;
  currentProject = msg.project;
  if (graphKey !== msg.key) {
    columnsById.clear();
    pendingColumns.clear();
    selectedColumn = undefined;
  }
  graphKey = msg.key;
  columnsAvailable = msg.columnsAvailable;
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
  editorNotice = msg.notice;
  refreshNotice();
  syncToolbar();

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
  selectedColumn = undefined;
  pendingColumn = undefined;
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
  columnView = false;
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

  // Column mode needs the columns of every node shown; ask the extension for any
  // that are missing and draw the model-level graph until they arrive.
  if (ui.columns && columnsAvailable && graphKey) {
    const missing = [...shown].filter((id) => !columnsById.has(id) && !pendingColumns.has(id));
    if (missing.length) {
      missing.forEach((id) => pendingColumns.add(id));
      vscode.postMessage({ type: 'getColumns', key: graphKey, ids: missing });
    }
    columnView = [...shown].every((id) => columnsById.has(id));
  }

  const elements: ElementDefinition[] = [];
  for (const id of shown) {
    const n = nodesById.get(id)!;
    const isSelected = id === selectedId;
    const role = isSelected ? 'selected-node' : up.has(id) ? 'upstream' : 'downstream';
    const data: Record<string, unknown> = {
      id,
      label: n.label,
      resourceType: n.resourceType,
      color: TYPE_COLORS[n.resourceType] ?? '#5d6b80',
      w: Math.ceil(textWidth(n.label, isSelected)) + 18,
    };
    if (columnView) {
      const rows = rowsFor(id);
      const rowWidth = Math.max(0, ...rows.map((r) => textWidth(r.label, false, ROW_FONT)));
      data.w = Math.ceil(Math.max(textWidth(n.label, true) + 24, rowWidth + 22, 110));
      data.h = HEADER_H + rows.length * ROW_H + (rows.length ? CARD_PAD : 0);
    }
    elements.push({ group: 'nodes', data, classes: `${role}${columnView ? ' card' : ''}` });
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
        classes: `model-edge ${isUp ? 'up' : isDown ? 'down' : ''}`,
      });
    }
  }
  cy.add(elements);
  if (columnView) {
    addColumnRows(shown);
    if (pendingColumn && cy.getElementById(colId(pendingColumn.node, pendingColumn.column)).nonempty()) {
      selectedColumn = pendingColumn;
      pendingColumn = undefined;
    }
  }
  populateLegend();
  layout();
  applyColumnHighlight();
  if (selectedColumn) {
    showColumnDetails(selectedColumn.node, selectedColumn.column);
  } else {
    showDetails(selectedId);
  }
  refreshNotice();
}

/**
 * The editor cursor is on a column of `node` (or on no column). Select the model,
 * switch the Columns view on if needed, and highlight the column.
 */
function followEditorColumn(node: string | undefined, column: string | undefined): void {
  const previous = editorColumn;
  editorColumn = column;
  if (!ui.follow || !columnsAvailable || !node || !nodesById.has(node)) {
    return;
  }
  if (!column) {
    // Cursor moved off the column: drop the highlight it caused.
    if (previous && selectedColumn?.node === node && selectedColumn.column === previous) {
      selectedColumn = undefined;
      applyColumnHighlight();
      showDetails(selectedId);
    }
    return;
  }
  if (selectedColumn?.node === node && selectedColumn.column === column && columnView) {
    return;
  }
  if (!ui.columns) {
    ui.columns = true; // switch the Columns view on automatically
    saveState();
    syncToolbar();
  }
  if (node !== selectedId) {
    select(node, { fromSearch: false });
  }
  pendingColumn = { node, column };
  if (columnView && cy.getElementById(colId(node, column)).nonempty()) {
    selectedColumn = pendingColumn;
    pendingColumn = undefined;
    applyColumnHighlight();
    showColumnDetails(node, column);
  } else {
    render(); // draws the cards (or requests their columns) and applies pendingColumn
  }
}

interface Row {
  label: string;
  column?: string;
  inferred?: boolean;
}

/** Rows of a column card: its columns, or a note when nothing is known. */
function rowsFor(id: string): Row[] {
  const info = columnsById.get(id);
  if (!info) {
    return [];
  }
  if (info.columns.length) {
    return info.columns.map((c) => ({ label: c.name, column: c.name, inferred: c.inferred }));
  }
  const type = nodesById.get(id)?.resourceType;
  return ['model', 'seed', 'snapshot', 'source', 'analysis'].includes(type ?? '') ? [{ label: 'no column information' }] : [];
}

function addColumnRows(shown: Set<string>): void {
  const elements: ElementDefinition[] = [];
  for (const id of shown) {
    const card = cy.getElementById(id);
    const w = card.data('w') as number;
    rowsFor(id).forEach((row, idx) => {
      const tw = textWidth(row.label, false, ROW_FONT);
      elements.push({
        group: 'nodes',
        data: {
          id: row.column ? colId(id, row.column) : `note\u0001${id}`,
          label: row.label,
          card: id,
          column: row.column,
          idx,
          w: w - 8,
          mx: -(w - 8) / 2 + 6 + tw / 2, // left-align the label
        },
        classes: row.column ? `col${row.inferred ? ' inferred' : ''}` : 'col note',
        grabbable: false,
        selectable: false,
      });
    });
  }
  // Column-to-column edges (hidden until a column is selected).
  let i = 0;
  for (const id of shown) {
    for (const c of columnsById.get(id)?.columns ?? []) {
      for (const d of c.deps) {
        if (shown.has(d.node) && columnsById.get(d.node)?.columns.some((x) => x.name === d.column)) {
          elements.push({
            group: 'edges',
            data: { id: `c${i++}`, source: colId(d.node, d.column), target: colId(id, c.name) },
            classes: 'col-edge',
          });
        }
      }
    }
  }
  cy.add(elements);
  cy.edges('.model-edge').addClass('faint');
}

/** Put each card's rows under its header (after layout or while dragging). */
function positionRows(cards = cy.nodes('.card')): void {
  cy.batch(() => {
    cards.forEach((card) => {
      const p = card.position();
      const top = p.y - (card.data('h') as number) / 2 + HEADER_H;
      cy.nodes('.col')
        .filter((r) => r.data('card') === card.id())
        .forEach((r) => {
          r.position({ x: p.x, y: top + (r.data('idx') as number) * ROW_H + ROW_H / 2 });
        });
    });
  });
}

function layout(): void {
  const lr = ui.direction === 'LR';
  const eles = cy.elements().not('.col, .col-edge');
  eles.layout({
    name: 'dagre',
    rankDir: ui.direction,
    nodeSep: columnView ? 22 : lr ? 12 : 24,
    rankSep: columnView ? 80 : lr ? 60 : 50,
    edgeSep: 6,
    ranker: eles.nodes().length > 1500 ? 'longest-path' : 'network-simplex',
    animate: false,
    fit: false,
  } as any).run();
  if (columnView) {
    positionRows();
  }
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

/** Row of a card under a graph position, if any. */
function rowAt(card: NodeSingular, y: number | undefined): NodeSingular | undefined {
  if (!columnView || !card.hasClass('card') || y === undefined) {
    return undefined;
  }
  const rel = y - (card.position().y - (card.data('h') as number) / 2) - HEADER_H;
  if (rel < 0) {
    return undefined;
  }
  const idx = Math.floor(rel / ROW_H);
  const row = cy.nodes('.col').filter((r) => r.data('card') === card.id() && r.data('idx') === idx);
  return row.nonempty() ? (row[0] as NodeSingular) : undefined;
}

/** Upstream/downstream columns of a column, across the nodes whose columns are loaded. */
function columnLineage(node: string, column: string): { up: Set<string>; down: Set<string> } {
  const key = (n: string, c: string) => `${n}\u0001${c}`;
  const depsOf = new Map<string, string[]>();
  const usedBy = new Map<string, string[]>();
  for (const [id, info] of columnsById) {
    for (const c of info.columns) {
      const k = key(id, c.name);
      const ds = c.deps.map((d) => key(d.node, d.column));
      depsOf.set(k, ds);
      ds.forEach((d) => push(usedBy, d, k));
    }
  }
  const walkCols = (start: string, next: Map<string, string[]>) => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length) {
      for (const n of next.get(stack.pop()!) ?? []) {
        if (!seen.has(n)) {
          seen.add(n);
          stack.push(n);
        }
      }
    }
    return seen;
  };
  const start = key(node, column);
  return { up: walkCols(start, depsOf), down: walkCols(start, usedBy) };
}

function applyColumnHighlight(): void {
  cy.batch(() => {
    cy.nodes('.col').removeClass('col-sel col-up col-down col-dim');
    cy.edges('.col-edge').removeClass('on up down');
    if (!columnView || !selectedColumn || cy.getElementById(colId(selectedColumn.node, selectedColumn.column)).empty()) {
      return;
    }
    const { up, down } = columnLineage(selectedColumn.node, selectedColumn.column);
    const sel = `${selectedColumn.node}\u0001${selectedColumn.column}`;
    const keyOf = (r: NodeSingular) => `${r.data('card')}\u0001${r.data('column')}`;
    cy.nodes('.col').forEach((r) => {
      const k = keyOf(r as NodeSingular);
      r.addClass(k === sel ? 'col-sel' : up.has(k) ? 'col-up' : down.has(k) ? 'col-down' : 'col-dim');
    });
    cy.edges('.col-edge').forEach((e) => {
      const s = keyOf(e.source() as NodeSingular);
      const t = keyOf(e.target() as NodeSingular);
      if ((up.has(s) || s === sel) && (up.has(t) || t === sel)) {
        e.addClass('on up');
      } else if ((down.has(s) || s === sel) && (down.has(t) || t === sel)) {
        e.addClass('on down');
      }
    });
  });
}

let hoverRow: NodeSingular | undefined;
function setHoverRow(row: NodeSingular | undefined): void {
  if (hoverRow === row) {
    return;
  }
  hoverRow?.removeClass('row-hover');
  hoverRow = row;
  row?.addClass('row-hover');
}

function wireEvents(c: Core): void {
  c.on('tap', 'node', (evt) => {
    const card = evt.target as NodeSingular;
    const id = card.id();
    const oe = evt.originalEvent as MouseEvent | undefined;
    if (oe && (oe.ctrlKey || oe.metaKey)) {
      vscode.postMessage({ type: 'open', id });
      return;
    }
    const row = rowAt(card, evt.position?.y);
    if (row) {
      const column = row.data('column') as string | undefined;
      if (column) {
        const same = selectedColumn?.node === id && selectedColumn.column === column;
        selectedColumn = same ? undefined : { node: id, column };
        applyColumnHighlight();
        showColumnDetails(id, column);
      }
      return;
    }
    if (id !== selectedId) {
      select(id, { fromSearch: false });
    }
  });
  c.on('tap', (evt) => {
    if (evt.target === c && selectedColumn) {
      selectedColumn = undefined;
      applyColumnHighlight();
      showDetails(selectedId);
    }
  });
  c.on('dbltap', 'node', (evt) => vscode.postMessage({ type: 'open', id: (evt.target as NodeSingular).id() }));
  c.on('drag', 'node.card', (evt) => positionRows(evt.target));
  c.on('mouseover', 'node', (evt) => {
    const n = evt.target as NodeSingular;
    n.addClass('hover');
    showDetails(n.id());
    document.body.style.cursor = 'pointer';
  });
  c.on('mousemove', 'node.card', (evt) => {
    const card = evt.target as NodeSingular;
    const row = rowAt(card, evt.position?.y);
    setHoverRow(row);
    const column = row?.data('column') as string | undefined;
    if (column) {
      showColumnDetails(card.id(), column);
    } else {
      showDetails(card.id());
    }
  });
  c.on('mouseout', 'node', (evt) => {
    (evt.target as NodeSingular).removeClass('hover');
    setHoverRow(undefined);
    if (selectedColumn) {
      showColumnDetails(selectedColumn.node, selectedColumn.column);
    } else {
      showDetails(selectedId);
    }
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
  const columnNote = columnView ? columnsById.get(n.id)?.message : undefined;
  if (columnNote) {
    const warn = document.createElement('span');
    warn.className = 'd-item d-warn';
    warn.textContent = `⚠ ${columnNote}`;
    warn.title = 'Column lineage';
    detailsEl.appendChild(warn);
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

/** Notices: the editor's (file not in manifest) and the column-lineage warning. */
function refreshNotice(): void {
  // (The column-lineage warning lives in the toolbar; see syncToolbar.)
  setNotice(editorNotice);
}

function showColumnDetails(node: string, column: string): void {
  const n = nodesById.get(node);
  const info = columnsById.get(node);
  const col = info?.columns.find((c) => c.name === column);
  if (!n || !col) {
    showDetails(node);
    return;
  }
  const { down } = columnLineage(node, column);
  detailsEl.innerHTML = '';
  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.style.background = '#5d6b80';
  badge.textContent = 'Column';
  const name = document.createElement('strong');
  name.textContent = `${n.label}.${column}`;
  detailsEl.append(badge, name);
  const from = col.deps.map((d) => `${nodesById.get(d.node)?.label ?? d.node}.${d.column}`);
  const item = (text: string, title: string) => {
    const span = document.createElement('span');
    span.className = 'd-item';
    span.textContent = text;
    span.title = title;
    detailsEl.appendChild(span);
  };
  if (col.inferred) {
    item('inferred from downstream usage', 'Not documented: this column was found because downstream models use it');
  }
  if (info?.status === 'parsed') {
    item(from.length ? `← ${from.join(', ')}` : '← no upstream columns (computed or constant)', 'Computed from');
  } else if (!col.inferred) {
    item('lineage unknown', info?.message ?? 'Column names only');
  }
  item(`→ used by ${down.size} column${down.size === 1 ? '' : 's'} downstream`, 'Downstream columns');
  detailsEl.title = from.length ? `${n.label}.${column}\n← ${from.join('\n← ')}` : `${n.label}.${column}`;
  detailsEl.hidden = false;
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

/** A manifest is loaded but was written by dbt parse, so column lineage cannot be offered. */
function columnsUnavailable(): boolean {
  return !columnsAvailable && nodesById.size > 0;
}

function syncToolbar(): void {
  const unavailable = columnsUnavailable();
  // Greyed out (not `disabled`, so the tooltip still shows on hover).
  columnsBtn.setAttribute('aria-disabled', String(unavailable));
  columnsBtn.classList.toggle('disabled', unavailable);
  columnsBtn.setAttribute('aria-pressed', String(!!ui.columns && !unavailable));
  columnsBtn.title = unavailable
    ? `Column lineage unavailable.\n${COLUMNS_NEED_COMPILE}`
    : ui.columns
      ? 'Showing columns: click a column to see its lineage (click to hide columns)'
      : 'Show columns and column-level lineage';
  columnsStatus.hidden = !unavailable;
  columnsStatus.textContent = '⚠ Column lineage unavailable: run dbt compile, run or build (manifest is from dbt parse)';
  columnsStatus.title = COLUMNS_NEED_COMPILE;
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
columnsBtn.onclick = () => {
  if (columnsUnavailable()) {
    return;
  }
  ui.columns = !ui.columns;
  saveState();
  syncToolbar();
  render();
  refreshNotice();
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
      followEditorColumn(msg.focusId, msg.focusColumn);
      break;
    case 'columns':
      if (msg.key !== graphKey) {
        break;
      }
      for (const [id, info] of Object.entries(msg.columns)) {
        columnsById.set(id, info);
        pendingColumns.delete(id);
      }
      if (ui.columns && selectedId && !columnView) {
        render();
      }
      break;
    case 'focus': {
      editorNotice = msg.notice;
      refreshNotice();
      const changed = msg.focusId !== editorFocusId;
      editorFocusId = msg.focusId;
      if (ui.follow && msg.focusId && (changed || msg.reveal) && msg.focusId !== selectedId && !msg.focusColumn) {
        select(msg.focusId, { fromSearch: false });
      }
      followEditorColumn(msg.focusId, msg.focusColumn);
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
      editorNotice = undefined;
      columnsAvailable = false;
      columnsById.clear();
      graphKey = undefined;
      syncToolbar();
      setNotice(undefined);
      detailsEl.hidden = true;
      legendEl.hidden = true;
      showOverlay(msg.title, msg.detail, msg.actions);
      break;
  }
});

vscode.postMessage({ type: 'ready' });
