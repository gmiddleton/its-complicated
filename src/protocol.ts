/** Messages exchanged between the extension host and the lineage webview. */
import type { LineageEdge, LineageNode } from './types';
import type { NodeColumns } from './types';

export interface ProjectInfo {
  name: string;
  root: string;
  manifestPath: string;
  dbtVersion?: string;
  generatedAt?: string;
  /** Number of dbt projects in the workspace (to decide whether to show the picker). */
  projectCount: number;
}

export type ToWebview =
  | {
      type: 'graph';
      key: string;
      project: ProjectInfo;
      nodes: LineageNode[];
      edges: LineageEdge[];
      focusId?: string;
      /** Column under the editor cursor (compiled manifests only). */
      focusColumn?: string;
      notice?: string;
      /** Column lineage is only offered for manifests written by dbt compile/run/build. */
      columnsAvailable: boolean;
    }
  | { type: 'columns'; key: string; columns: Record<string, NodeColumns> }
  | { type: 'focus'; focusId?: string; focusColumn?: string; notice?: string; reveal: boolean }
  | {
      type: 'empty';
      title: string;
      detail: string;
      project?: ProjectInfo;
      actions: Array<'parse' | 'selectProject' | 'refresh'>;
    }
  | { type: 'settings'; direction: 'LR' | 'TB'; highlightDepth: 'full' | 'direct'; followActiveEditor: boolean };

export type FromWebview =
  | { type: 'ready' }
  | { type: 'open'; id: string }
  | { type: 'getColumns'; key: string; ids: string[] }
  | { type: 'runParse' }
  | { type: 'selectProject' }
  | { type: 'refresh' };
