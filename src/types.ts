/** Graph types shared by the extension host and the webview. */

export interface LineageNode {
  id: string;
  name: string;
  label: string;
  resourceType: string;
  packageName: string;
  originalFilePath?: string;
  patchPath?: string;
  materialized?: string;
  description?: string;
  tags: string[];
  database?: string;
  schema?: string;
  relation?: string;
}

export interface LineageEdge {
  source: string;
  target: string;
}

export interface LineageGraph {
  projectName?: string;
  dbtVersion?: string;
  generatedAt?: string;
  nodes: LineageNode[];
  edges: LineageEdge[];
}

/* Column lineage (see columnLineage.ts) */

export interface ColumnDep {
  node: string;
  column: string;
}

export interface NodeColumn {
  name: string;
  /** Upstream columns this column is computed from (empty for literals / unknown). */
  deps: ColumnDep[];
  /** Not declared anywhere: inferred from how downstream models use it. */
  inferred?: boolean;
}

export interface NodeColumns {
  /**
   * parsed: from the SQL, with lineage; listed: names only (documented columns,
   * catalog.json or a seed's CSV header); unknown: no column information.
   */
  status: 'parsed' | 'listed' | 'unknown';
  columns: NodeColumn[];
  message?: string;
}
