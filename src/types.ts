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
