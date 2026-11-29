/** Messages exchanged between the extension host and the lineage webview. */
import type { LineageEdge, LineageNode } from './types';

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
      notice?: string;
    }
  | { type: 'focus'; focusId?: string; notice?: string; reveal: boolean }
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
  | { type: 'runParse' }
  | { type: 'selectProject' }
  | { type: 'refresh' };
