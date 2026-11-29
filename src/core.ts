/**
 * Pure (vscode-free) logic: manifest parsing, file -> node resolution and
 * project lookup. Kept separate so it can be unit tested with plain Node.
 */
import * as path from 'path';

import type { LineageEdge, LineageGraph, LineageNode } from './types';
export type { LineageEdge, LineageGraph, LineageNode } from './types';

export interface ParseOptions {
  includeTests: boolean;
}

const TEST_TYPES = new Set(['test', 'unit_test']);
const NEVER_SHOWN = new Set(['operation', 'macro', 'doc', 'group', 'sql_operation', 'rpc']);

/** Sections of manifest.json that contain graph members. */
const NODE_SECTIONS = [
  'nodes',
  'sources',
  'exposures',
  'metrics',
  'semantic_models',
  'saved_queries',
  'unit_tests',
] as const;

function stripPatchPrefix(p: string | undefined | null): string | undefined {
  if (!p) {
    return undefined;
  }
  // "my_project://models/schema.yml" -> "models/schema.yml"
  const idx = p.indexOf('://');
  return normalizeRel(idx >= 0 ? p.slice(idx + 3) : p);
}

export function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function labelFor(raw: any, resourceType: string): string {
  if (resourceType === 'source' && raw.source_name) {
    return `${raw.source_name}.${raw.name}`;
  }
  if (raw.version !== undefined && raw.version !== null && resourceType === 'model') {
    return `${raw.name}.v${raw.version}`;
  }
  return String(raw.label && resourceType !== 'model' ? raw.label : raw.name);
}

export function parseManifest(manifest: any, opts: ParseOptions): LineageGraph {
  const nodes = new Map<string, LineageNode>();
  const rawById = new Map<string, any>();

  for (const section of NODE_SECTIONS) {
    const group = manifest?.[section];
    if (!group || typeof group !== 'object') {
      continue;
    }
    for (const [id, raw] of Object.entries<any>(group)) {
      const resourceType: string = raw?.resource_type ?? id.split('.')[0];
      if (NEVER_SHOWN.has(resourceType)) {
        continue;
      }
      if (!opts.includeTests && TEST_TYPES.has(resourceType)) {
        continue;
      }
      rawById.set(id, raw);
      nodes.set(id, {
        id,
        name: String(raw.name ?? id),
        label: labelFor(raw, resourceType),
        resourceType,
        packageName: String(raw.package_name ?? ''),
        originalFilePath: raw.original_file_path ? normalizeRel(raw.original_file_path) : undefined,
        patchPath: stripPatchPrefix(raw.patch_path),
        materialized: raw.config?.materialized,
        description: raw.description || undefined,
        tags: Array.isArray(raw.tags) ? raw.tags : [],
        database: raw.database ?? undefined,
        schema: raw.schema ?? undefined,
        relation: raw.relation_name ?? undefined,
      });
    }
  }

  const edgeKeys = new Set<string>();
  const edges: LineageEdge[] = [];
  const addEdge = (source: string, target: string) => {
    if (source === target || !nodes.has(source) || !nodes.has(target)) {
      return;
    }
    const key = `${source}\u0000${target}`;
    if (!edgeKeys.has(key)) {
      edgeKeys.add(key);
      edges.push({ source, target });
    }
  };

  // parent_map is the canonical lineage; depends_on covers older/partial manifests.
  const parentMap = manifest?.parent_map;
  if (parentMap && typeof parentMap === 'object') {
    for (const [child, parents] of Object.entries<any>(parentMap)) {
      if (Array.isArray(parents)) {
        for (const parent of parents) {
          addEdge(parent, child);
        }
      }
    }
  }
  for (const [id, raw] of rawById) {
    const deps: unknown = raw?.depends_on?.nodes;
    if (Array.isArray(deps)) {
      for (const parent of deps) {
        addEdge(String(parent), id);
      }
    }
    // Unit tests reference the model they test via "model".
    if (raw?.resource_type === 'unit_test' && typeof raw.model === 'string') {
      const modelId = [...nodes.values()].find(
        (n) => n.resourceType === 'model' && n.name === raw.model && n.packageName === raw.package_name,
      )?.id;
      if (modelId) {
        addEdge(modelId, id);
      }
    }
  }

  return {
    projectName: manifest?.metadata?.project_name,
    dbtVersion: manifest?.metadata?.dbt_version,
    generatedAt: manifest?.metadata?.generated_at,
    nodes: [...nodes.values()],
    edges,
  };
}

/* ------------------------------------------------------------------ */
/* File -> node index                                                  */
/* ------------------------------------------------------------------ */

export interface FileIndex {
  /** key: `${packageName}::${relativePath}` (relative to that package's root) */
  byFile: Map<string, string[]>;
}

export function fileKey(packageName: string, relPath: string, caseInsensitive = false): string {
  const key = `${packageName}::${normalizeRel(relPath)}`;
  return caseInsensitive ? key.toLowerCase() : key;
}

export function buildFileIndex(graph: LineageGraph, caseInsensitive = false): FileIndex {
  const byFile = new Map<string, string[]>();
  const add = (pkg: string, rel: string | undefined, id: string) => {
    if (!rel) {
      return;
    }
    const k = fileKey(pkg, rel, caseInsensitive);
    const list = byFile.get(k);
    if (list) {
      if (!list.includes(id)) {
        list.push(id);
      }
    } else {
      byFile.set(k, [id]);
    }
  };
  for (const n of graph.nodes) {
    add(n.packageName, n.originalFilePath, n.id);
    add(n.packageName, n.patchPath, n.id);
  }
  return { byFile };
}

const RESOURCE_PRIORITY: Record<string, number> = {
  model: 0,
  snapshot: 1,
  seed: 2,
  source: 3,
  exposure: 4,
  semantic_model: 5,
  metric: 6,
  saved_query: 7,
  analysis: 8,
  test: 20,
  unit_test: 21,
};

/**
 * Pick the node that belongs to a file.
 *
 * For .sql/.py/.csv files there is normally exactly one node. YAML files can
 * declare many resources (sources, model properties, exposures...), so we use
 * the cursor position to pick the closest `- name: xyz` entry.
 */
export function resolveNodeForFile(
  graph: LineageGraph,
  index: FileIndex,
  packageName: string,
  relPath: string,
  yamlContext?: { lines: string[]; cursorLine: number },
  caseInsensitive = false,
): string | undefined {
  const ids = index.byFile.get(fileKey(packageName, relPath, caseInsensitive));
  if (!ids || ids.length === 0) {
    return undefined;
  }
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const candidates = ids
    .map((id) => byId.get(id)!)
    .filter(Boolean)
    .sort((a, b) => (RESOURCE_PRIORITY[a.resourceType] ?? 10) - (RESOURCE_PRIORITY[b.resourceType] ?? 10));

  const isYaml = /\.ya?ml$/i.test(relPath);
  if (candidates.length === 1 || !isYaml || !yamlContext) {
    // Prefer the node whose *own* file this is (e.g. model .sql) over test nodes etc.
    const own = candidates.find((c) => c.originalFilePath && sameRel(c.originalFilePath, relPath, caseInsensitive));
    return (own ?? candidates[0]).id;
  }

  const picked = pickByYamlCursor(candidates, yamlContext.lines, yamlContext.cursorLine);
  return (picked ?? candidates[0]).id;
}

function sameRel(a: string, b: string, ci: boolean): boolean {
  const x = normalizeRel(a);
  const y = normalizeRel(b);
  return ci ? x.toLowerCase() === y.toLowerCase() : x === y;
}

const NAME_RE = /^(\s*)(?:-\s*)?name\s*:\s*["']?([^"'#\s]+)["']?/;

/** Walk up from the cursor (then down) looking for `name: X` matching a candidate. */
function pickByYamlCursor(candidates: LineageNode[], lines: string[], cursorLine: number): LineageNode | undefined {
  const line = Math.max(0, Math.min(cursorLine, lines.length - 1));

  // Find the source block (for disambiguating identically named tables in different sources).
  const sourceNameAt = (from: number): string | undefined => {
    let tablesIndent: number | undefined;
    for (let i = from; i >= 0; i--) {
      const m = /^(\s*)tables\s*:/.exec(lines[i]);
      if (m && tablesIndent === undefined) {
        tablesIndent = m[1].length;
        continue;
      }
      if (tablesIndent !== undefined) {
        const nm = NAME_RE.exec(lines[i]);
        if (nm && nm[1].length <= tablesIndent) {
          return nm[2];
        }
      }
    }
    return undefined;
  };

  const match = (i: number): LineageNode | undefined => {
    const m = NAME_RE.exec(lines[i]);
    if (!m) {
      return undefined;
    }
    const name = m[2];
    const hits = candidates.filter((c) => c.name === name);
    if (hits.length <= 1) {
      return hits[0];
    }
    const src = sourceNameAt(i);
    return hits.find((h) => h.resourceType === 'source' && h.label === `${src}.${name}`) ?? hits[0];
  };

  for (let i = line; i >= 0; i--) {
    const hit = match(i);
    if (hit) {
      return hit;
    }
  }
  for (let i = line + 1; i < lines.length; i++) {
    const hit = match(i);
    if (hit) {
      return hit;
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Project lookup                                                      */
/* ------------------------------------------------------------------ */

export interface ProjectLike {
  root: string;
}

/** Return the project with the deepest root containing `filePath`. */
export function findProjectForPath<T extends ProjectLike>(
  projects: readonly T[],
  filePath: string,
  caseInsensitive = process.platform === 'win32',
): T | undefined {
  const norm = (p: string) => {
    const r = path.resolve(p);
    return caseInsensitive ? r.toLowerCase() : r;
  };
  const target = norm(filePath);
  let best: T | undefined;
  let bestLen = -1;
  for (const p of projects) {
    const root = norm(p.root);
    if (target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) {
      if (root.length > bestLen) {
        best = p;
        bestLen = root.length;
      }
    }
  }
  return best;
}

/**
 * Given a file inside a project root, work out which dbt package owns it and
 * the path relative to that package's root.
 */
export function locateInProject(
  projectRoot: string,
  projectName: string,
  packagesInstallPath: string,
  filePath: string,
  packageDirToName: (dir: string) => string | undefined,
): { packageName: string; relPath: string } | undefined {
  const rel = normalizeRel(path.relative(projectRoot, filePath));
  if (rel.startsWith('../') || path.isAbsolute(rel)) {
    return undefined;
  }
  const pkgPrefix = normalizeRel(packagesInstallPath).replace(/\/$/, '') + '/';
  if (rel.startsWith(pkgPrefix)) {
    const rest = rel.slice(pkgPrefix.length);
    const slash = rest.indexOf('/');
    if (slash > 0) {
      const dir = rest.slice(0, slash);
      return { packageName: packageDirToName(dir) ?? dir, relPath: rest.slice(slash + 1) };
    }
    return undefined;
  }
  return { packageName: projectName, relPath: rel };
}

/** Minimal extraction of the keys we need from dbt_project.yml. */
export function readProjectConfig(parsedYaml: any): { name?: string; targetPath?: string; packagesInstallPath?: string } {
  if (!parsedYaml || typeof parsedYaml !== 'object') {
    return {};
  }
  const str = (v: unknown) => (typeof v === 'string' && v.trim() && !v.includes('{{') ? v.trim() : undefined);
  return {
    name: str(parsedYaml.name),
    targetPath: str(parsedYaml['target-path']),
    packagesInstallPath: str(parsedYaml['packages-install-path']),
  };
}
