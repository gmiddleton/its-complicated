/**
 * Column-level lineage, derived from each model's SQL (dbt's manifest only has
 * model-level lineage). Pure logic: no `vscode` imports, so it is unit tested.
 *
 * For every output column of a model we work out which upstream columns it is
 * computed from, following CTEs, sub-queries, joins, aliases, expressions,
 * `select *` and set operations (UNION etc.).
 */
import type { Parser as SqlParser } from 'node-sql-parser';

import type { ColumnDep, NodeColumn, NodeColumns } from './types';
export type { ColumnDep, NodeColumn, NodeColumns } from './types';

/** The parts of a manifest node needed for column lineage. */
export interface ColumnNodeInfo {
  id: string;
  resourceType: string;
  name: string;
  packageName: string;
  language?: string;
  compiledCode?: string;
  originalFilePath?: string;
  documentedColumns: string[];
  /** Name of the table/view in the warehouse (alias for models, identifier for sources). */
  identifier: string;
  schema?: string;
  database?: string;
  sourceName?: string;
  dependsOn: string[];
}

export interface ColumnContext {
  /** dbt adapter type from the manifest metadata (postgres, snowflake, bigquery…). */
  adapterType?: string;
  nodes: Map<string, ColumnNodeInfo>;
  /** Column names per node id from catalog.json (dbt docs generate), if available. */
  catalog?: Map<string, string[]>;
  /** Read a seed's CSV file. */
  readSeed?(node: ColumnNodeInfo): string | undefined;
}

/** Build the column context from a parsed manifest.json (and optional catalog.json). */
export function columnContextFromManifest(manifest: any, catalog?: any): Omit<ColumnContext, 'readSeed'> {
  const nodes = new Map<string, ColumnNodeInfo>();
  for (const section of ['nodes', 'sources']) {
    for (const [id, raw] of Object.entries<any>(manifest?.[section] ?? {})) {
      const resourceType = raw?.resource_type ?? id.split('.')[0];
      if (resourceType === 'test' || resourceType === 'unit_test' || resourceType === 'operation') {
        continue;
      }
      nodes.set(id, {
        id,
        resourceType,
        name: String(raw.name ?? id),
        packageName: String(raw.package_name ?? ''),
        language: raw.language,
        compiledCode: raw.compiled_code ?? raw.compiled_sql,
        originalFilePath: raw.original_file_path,
        documentedColumns: Object.values<any>(raw.columns ?? {})
          .map((c) => c?.name)
          .filter((n): n is string => typeof n === 'string'),
        identifier: String(raw.identifier ?? raw.alias ?? raw.name ?? ''),
        schema: raw.schema ?? undefined,
        database: raw.database ?? undefined,
        sourceName: raw.source_name ?? undefined,
        dependsOn: Array.isArray(raw.depends_on?.nodes) ? raw.depends_on.nodes : [],
      });
    }
  }
  let catalogColumns: Map<string, string[]> | undefined;
  if (catalog) {
    catalogColumns = new Map();
    for (const section of ['nodes', 'sources']) {
      for (const [id, entry] of Object.entries<any>(catalog?.[section] ?? {})) {
        const cols = Object.values<any>(entry?.columns ?? {})
          .sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0))
          .map((c) => c?.name)
          .filter((n): n is string => typeof n === 'string');
        if (cols.length) {
          catalogColumns.set(id, cols);
        }
      }
    }
  }
  return { adapterType: manifest?.metadata?.adapter_type, nodes, catalog: catalogColumns };
}

/**
 * True when the manifest was written by a command that compiles SQL (dbt compile,
 * run, build, test…). After `dbt parse` no model has compiled SQL, and column
 * lineage is not offered: lineage from uncompiled Jinja would be unreliable.
 */
export function isCompiledManifest(manifest: any): boolean {
  return Object.values<any>(manifest?.nodes ?? {}).some(
    (n) => n?.resource_type === 'model' && n?.language !== 'python' && typeof (n.compiled_code ?? n.compiled_sql) === 'string',
  );
}

/** node-sql-parser dialects to try, best match for the adapter first. */
function dialectsFor(adapter: string | undefined): string[] {
  const map: Record<string, string> = {
    postgres: 'postgresql',
    duckdb: 'postgresql',
    redshift: 'redshift',
    snowflake: 'snowflake',
    bigquery: 'bigquery',
    trino: 'trino',
    athena: 'athena',
    starburst: 'trino',
    databricks: 'hive',
    spark: 'hive',
    sqlserver: 'transactsql',
    fabric: 'transactsql',
    synapse: 'transactsql',
    mysql: 'mysql',
    mariadb: 'mariadb',
    sqlite: 'sqlite',
  };
  const first = (adapter && map[adapter.toLowerCase()]) || 'postgresql';
  return [...new Set([first, 'postgresql', 'bigquery', 'snowflake', 'mysql', 'trino'])];
}

const depKey = (node: string, column: string) => `${node}\u0000${column}`;

interface OutCol {
  name: string;
  deps: Set<string>;
  /** Placeholder for `select *` from this node, whose columns are not known. */
  star?: string;
}

const INFERRED_COLUMNS =
  'Columns inferred from how downstream models use them (none documented). Document them in YAML or run dbt docs generate for the full list.';
const INFERRED_STAR =
  'Some columns inferred from downstream usage: this model selects * from an upstream whose columns are not documented.';

type Source =
  | { kind: 'node'; id: string }
  | { kind: 'derived'; cols: OutCol[] }
  | { kind: 'unknown' };

export class ColumnLineage {
  private readonly memo = new Map<string, NodeColumns>();
  private readonly visiting = new Set<string>();
  /** Nodes whose `select *` hit an upstream with unknown columns. */
  private readonly stars = new Map<string, Set<string>>();
  /** Upstream columns a node uses outside its select list (joins, where, group by…). */
  private readonly mentions = new Map<string, Set<string>>();
  private analyzed = false;
  private parserInstance: SqlParser | undefined;

  /** Loaded on first use so the (large) SQL parser does not slow down extension start-up. */
  private get parser(): SqlParser {
    if (!this.parserInstance) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { Parser } = require('node-sql-parser') as typeof import('node-sql-parser');
      this.parserInstance = new Parser();
    }
    return this.parserInstance;
  }

  constructor(private readonly ctx: ColumnContext) {}

  /** Columns and column lineage of a node. The first call analyses the whole project. */
  get(id: string): NodeColumns {
    this.ensureAnalyzed();
    return this.memo.get(id) ?? { status: 'unknown', columns: [] };
  }

  /**
   * Two passes over the whole project, so results do not depend on which node is
   * asked for first:
   *  1. upstream first: columns from SQL (or docs / catalog / CSV header);
   *  2. downstream first: a node with unknown columns gets the columns its
   *     children reference; a model selecting * from such a node gets the columns
   *     used downstream of it, traced back to that node.
   */
  private ensureAnalyzed(): void {
    if (this.analyzed) {
      return;
    }
    this.analyzed = true;
    const order: string[] = [];
    const seen = new Set<string>();
    const visit = (id: string) => {
      if (seen.has(id)) {
        return;
      }
      seen.add(id);
      for (const d of this.ctx.nodes.get(id)?.dependsOn ?? []) {
        if (this.ctx.nodes.has(d)) {
          visit(d);
        }
      }
      order.push(id);
    };
    [...this.ctx.nodes.keys()].sort().forEach(visit);
    order.forEach((id) => this.base(id));

    const children = new Map<string, string[]>();
    for (const n of this.ctx.nodes.values()) {
      for (const d of n.dependsOn) {
        const list = children.get(d);
        if (list) {
          list.push(n.id);
        } else {
          children.set(d, [n.id]);
        }
      }
    }
    for (const id of [...order].reverse()) {
      const result = this.memo.get(id);
      if (!result) {
        continue;
      }
      // Column names children use on this node, in a stable order.
      const used: string[] = [];
      const usedLower = new Set<string>();
      const use = (column: string) => {
        if (!usedLower.has(column.toLowerCase())) {
          usedLower.add(column.toLowerCase());
          used.push(column);
        }
      };
      for (const child of (children.get(id) ?? []).sort()) {
        for (const c of this.memo.get(child)?.columns ?? []) {
          c.deps.filter((d) => d.node === id).forEach((d) => use(d.column));
        }
        for (const key of this.mentions.get(child) ?? []) {
          const [n, column] = key.split('\u0000');
          if (n === id) {
            use(column);
          }
        }
      }
      if (!used.length) {
        continue;
      }
      const starSources = this.stars.get(id);
      if (result.columns.length === 0) {
        this.memo.set(id, {
          status: result.status === 'parsed' ? 'parsed' : 'listed',
          columns: used.map((name) => ({
            name,
            deps: [...(starSources ?? [])].map((node) => ({ node, column: name })),
            inferred: true,
          })),
          message: starSources?.size ? INFERRED_STAR : [result.message, INFERRED_COLUMNS].filter(Boolean).join(' '),
        });
      } else if (starSources?.size) {
        const have = new Set(result.columns.map((c) => c.name.toLowerCase()));
        const extra = used
          .filter((name) => !have.has(name.toLowerCase()))
          .map((name) => ({ name, deps: [...starSources].map((node) => ({ node, column: name })), inferred: true }));
        if (extra.length) {
          this.memo.set(id, { ...result, columns: [...result.columns, ...extra], message: INFERRED_STAR });
        }
      }
    }
  }

  /** Pass 1 for one node (memoised; recurses upstream only). */
  private base(id: string): NodeColumns {
    const cached = this.memo.get(id);
    if (cached) {
      return cached;
    }
    if (this.visiting.has(id)) {
      return { status: 'unknown', columns: [], message: 'Circular reference' };
    }
    this.visiting.add(id);
    try {
      const result = this.compute(id);
      this.memo.set(id, result);
      return result;
    } finally {
      this.visiting.delete(id);
    }
  }

  /** Column names known for a node without parsing (catalog, docs, CSV header). */
  private listed(node: ColumnNodeInfo): string[] {
    const fromCatalog = this.ctx.catalog?.get(node.id);
    if (fromCatalog?.length) {
      return fromCatalog;
    }
    if (node.documentedColumns.length) {
      return node.documentedColumns;
    }
    if (node.resourceType === 'seed') {
      const csv = this.ctx.readSeed?.(node);
      const header = csv?.split(/\r?\n/, 1)[0];
      if (header) {
        return header.split(',').map((c) => c.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
      }
    }
    return [];
  }

  private compute(id: string): NodeColumns {
    const node = this.ctx.nodes.get(id);
    if (!node) {
      return { status: 'unknown', columns: [] };
    }
    const listedOnly = (message?: string): NodeColumns => {
      const names = this.listed(node);
      return names.length
        ? { status: 'listed', columns: names.map((name) => ({ name, deps: [] })), message }
        : { status: 'unknown', columns: [], message };
    };
    const hasSql = ['model', 'snapshot', 'analysis'].includes(node.resourceType) && node.language !== 'python';
    if (!hasSql) {
      return listedOnly(node.language === 'python' ? 'Python model: column lineage is not available' : undefined);
    }

    const sql = node.compiledCode;
    if (!sql) {
      // e.g. `dbt build --select other_model` leaves this model uncompiled.
      return listedOnly('Not compiled in this manifest — run dbt compile');
    }

    let ast: any;
    let lastError: unknown;
    for (const database of dialectsFor(this.ctx.adapterType)) {
      try {
        ast = this.parser.astify(sql, { database });
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!ast) {
      const msg = lastError instanceof Error ? lastError.message.split('\n')[0] : String(lastError);
      return listedOnly(`Could not parse SQL: ${msg}`);
    }
    const statements = Array.isArray(ast) ? ast : [ast];
    const select = [...statements].reverse().find((s) => s?.type === 'select');
    if (!select) {
      return listedOnly('No SELECT statement found');
    }
    try {
      const all = this.resolveSelect(select, new Map(), node);
      const starSources = new Set(all.filter((c) => c.star).map((c) => c.star!));
      if (starSources.size) {
        this.stars.set(id, starSources);
      }
      const out = all.filter((c) => !c.star);
      return {
        status: 'parsed',
        columns: out.map((c) => ({
          name: c.name,
          deps: [...c.deps].map((k) => {
            const [n, column] = k.split('\u0000');
            return { node: n, column };
          }),
        })),
      };
    } catch (err) {
      return listedOnly(`Could not trace columns: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Output column names of an upstream node, for `select *` and unqualified references. */
  private columnsOf(id: string): string[] {
    return this.base(id).columns.map((c) => c.name);
  }

  private resolveRelation(from: any, node: ColumnNodeInfo): string | undefined {
    const t = String(from.table ?? '').toLowerCase();
    const schema = String(from.schema ?? from.db ?? '').toLowerCase();
    const deps = node.dependsOn.map((d) => this.ctx.nodes.get(d)).filter((n): n is ColumnNodeInfo => !!n);
    const byName = deps.filter((d) => d.identifier.toLowerCase() === t);
    if (byName.length <= 1) {
      return byName[0]?.id;
    }
    return (byName.find((d) => (d.schema ?? '').toLowerCase() === schema) ?? byName[0]).id;
  }

  private resolveSelect(ast: any, ctes: Map<string, OutCol[]>, node: ColumnNodeInfo): OutCol[] {
    const scopeCtes = new Map(ctes);
    for (const w of ast.with ?? []) {
      const name = nameOf(w.name)?.toLowerCase();
      const stmt = w.stmt?.ast ?? w.stmt;
      if (name && stmt) {
        scopeCtes.set(name, this.resolveSelect(stmt, scopeCtes, node));
      }
    }

    // FROM / JOIN sources by alias.
    const scope = new Map<string, Source>();
    const order: Source[] = [];
    for (const f of ast.from ?? []) {
      let src: Source;
      let alias: string | undefined;
      const sub = f.expr?.ast ?? (f.expr?.type === 'select' ? f.expr : undefined);
      if (sub) {
        src = { kind: 'derived', cols: this.resolveSelect(sub, scopeCtes, node) };
        alias = nameOf(f.as);
      } else if (f.table) {
        const t = String(f.table).toLowerCase();
        if (!f.db && !f.schema && scopeCtes.has(t)) {
          src = { kind: 'derived', cols: scopeCtes.get(t)! };
        } else {
          const id = this.resolveRelation(f, node);
          src = id ? { kind: 'node', id } : { kind: 'unknown' };
        }
        alias = nameOf(f.as) ?? String(f.table);
      } else {
        continue;
      }
      if (alias) {
        scope.set(alias.toLowerCase(), src);
      }
      order.push(src);
    }

    // Columns used outside the select list still tell us which columns upstreams have.
    const mentioned = this.mentions.get(node.id) ?? new Set<string>();
    this.mentions.set(node.id, mentioned);
    const clauses = [ast.where, ast.having, ast.groupby, ast.orderby, ...(ast.from ?? []).map((f: any) => f.on)];
    for (const ref of collectRefs(clauses)) {
      this.resolveRef(ref, scope, order).forEach((d) => mentioned.add(d));
    }

    const out: OutCol[] = [];
    const columns = ast.columns === '*' ? [{ expr: { type: 'column_ref', table: null, column: '*' } }] : ast.columns ?? [];
    for (const item of columns) {
      const expr = item.expr ?? item;
      if (expr?.type === 'column_ref' && columnName(expr) === '*') {
        const qualifier = tableName(expr);
        const sources = qualifier ? [scope.get(qualifier.toLowerCase())].filter((s): s is Source => !!s) : order;
        for (const s of sources) {
          for (const c of this.expand(s)) {
            out.push(c);
          }
        }
        continue;
      }
      const deps = new Set<string>();
      for (const ref of collectRefs(expr)) {
        for (const d of this.resolveRef(ref, scope, order)) {
          deps.add(d);
        }
      }
      const name = nameOf(item.as) ?? (expr?.type === 'column_ref' ? columnName(expr) : undefined) ?? exprLabel(expr, out.length);
      out.push({ name, deps });
    }

    // UNION / INTERSECT / EXCEPT: positional merge with the following selects.
    if (ast._next) {
      const rest = this.resolveSelect(ast._next, scopeCtes, node);
      out.forEach((c, i) => rest[i]?.deps.forEach((d) => c.deps.add(d)));
    }
    return out;
  }

  private expand(src: Source): OutCol[] {
    if (src.kind === 'derived') {
      return src.cols.map((c) => ({ name: c.name, deps: new Set(c.deps), star: c.star }));
    }
    if (src.kind === 'node') {
      const names = this.columnsOf(src.id);
      return names.length
        ? names.map((name) => ({ name, deps: new Set([depKey(src.id, name)]) }))
        : [{ name: '*', deps: new Set<string>(), star: src.id }];
    }
    return [];
  }

  private resolveRef(ref: { table?: string; column: string }, scope: Map<string, Source>, order: Source[]): string[] {
    let src: Source | undefined;
    if (ref.table) {
      src = scope.get(ref.table.toLowerCase());
    } else if (order.length === 1) {
      src = order[0];
    } else {
      const col = ref.column.toLowerCase();
      src =
        order.find((s) => s.kind === 'derived' && s.cols.some((c) => c.name.toLowerCase() === col)) ??
        order.find((s) => s.kind === 'node' && this.columnsOf(s.id).some((c) => c.toLowerCase() === col));
      if (!src) {
        // Not found among known columns: if exactly one source's columns are unknown
        // (undocumented, or itself select *), the column must come from there.
        const unknown = order.filter(
          (s) =>
            (s.kind === 'node' && this.columnsOf(s.id).length === 0) ||
            (s.kind === 'derived' && s.cols.some((c) => c.star)),
        );
        src = unknown.length === 1 ? unknown[0] : undefined;
      }
    }
    if (!src) {
      return [];
    }
    const col = ref.column.toLowerCase();
    if (src.kind === 'derived') {
      const found = src.cols.find((c) => !c.star && c.name.toLowerCase() === col);
      if (found) {
        return [...found.deps];
      }
      // CTE / sub-query that is `select *` from a node with unknown columns.
      return src.cols.filter((c) => c.star).map((c) => depKey(c.star!, ref.column));
    }
    if (src.kind === 'node') {
      const actual = this.columnsOf(src.id).find((c) => c.toLowerCase() === col) ?? ref.column;
      return [depKey(src.id, actual)];
    }
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* AST helpers                                                         */
/* ------------------------------------------------------------------ */

function nameOf(v: any): string | undefined {
  if (v === null || v === undefined) {
    return undefined;
  }
  if (typeof v === 'string') {
    return v;
  }
  if (typeof v.value === 'string') {
    return v.value;
  }
  if (v.expr) {
    return nameOf(v.expr);
  }
  return undefined;
}

function columnName(ref: any): string {
  const c = ref.column;
  return typeof c === 'string' ? c : nameOf(c) ?? '';
}

function tableName(ref: any): string | undefined {
  return ref.table ? nameOf(ref.table) : undefined;
}

/** Every column reference inside an expression (not descending into sub-queries). */
function collectRefs(expr: any, acc: Array<{ table?: string; column: string }> = []): Array<{ table?: string; column: string }> {
  if (!expr || typeof expr !== 'object') {
    return acc;
  }
  if (Array.isArray(expr)) {
    expr.forEach((e) => collectRefs(e, acc));
    return acc;
  }
  if (expr.type === 'column_ref') {
    const column = columnName(expr);
    if (column && column !== '*') {
      acc.push({ table: tableName(expr), column });
    }
    return acc;
  }
  if (expr.type === 'select' || expr.ast) {
    return acc; // scalar sub-query: separate scope
  }
  for (const [k, v] of Object.entries(expr)) {
    if (k !== 'type' && v && typeof v === 'object') {
      collectRefs(v, acc);
    }
  }
  return acc;
}

function exprLabel(expr: any, index: number): string {
  const fn = expr?.name?.name?.[0]?.value ?? (typeof expr?.name === 'string' ? expr.name : undefined);
  return fn ? `${String(fn).toLowerCase()}_${index + 1}` : `column_${index + 1}`;
}
