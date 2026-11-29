import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { parse as parseYaml } from 'yaml';
import { ColumnLineage, columnContextFromManifest, isCompiledManifest } from './columnLineage';
import {
  buildFileIndex,
  FileIndex,
  findProjectForPath,
  LineageGraph,
  locateInProject,
  parseManifest,
  readProjectConfig,
} from './core';

export interface DbtProject {
  /** Absolute folder containing dbt_project.yml */
  root: string;
  name: string;
  targetPath: string;
  packagesInstallPath: string;
  workspaceFolder?: vscode.WorkspaceFolder;
}

export interface LoadedManifest {
  project: DbtProject;
  manifestPath: string;
  mtimeMs: number;
  graph: LineageGraph;
  index: FileIndex;
  /** Changes whenever the graph shown to the user must be re-laid out. */
  key: string;
  /** Written by dbt compile/run/build (models have compiled SQL), not just dbt parse. */
  compiled: boolean;
  /** Column lineage, created on first use. */
  columns?: ColumnLineage;
}

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

const DISCOVERY_EXCLUDE =
  '{**/node_modules/**,**/dbt_packages/**,**/dbt_modules/**,**/target/**,**/.venv/**,**/venv/**,**/site-packages/**,**/.git/**}';

export class ProjectRegistry implements vscode.Disposable {
  private projects: DbtProject[] = [];
  private manifests = new Map<string, LoadedManifest>();
  private packageDirNames = new Map<string, Map<string, string>>();
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private discovery: Promise<void> | undefined;

  constructor(private readonly log: vscode.OutputChannel) {}

  dispose(): void {
    this.emitter.dispose();
  }

  get all(): readonly DbtProject[] {
    return this.projects;
  }

  /** (Re)discover every dbt_project.yml in the workspace (all folders). */
  refresh(): Promise<void> {
    this.discovery = (async () => {
      const uris = await vscode.workspace.findFiles('**/dbt_project.yml', DISCOVERY_EXCLUDE);
      const found: DbtProject[] = [];
      for (const uri of uris) {
        if (uri.scheme !== 'file') {
          continue;
        }
        const project = this.readProject(uri.fsPath);
        if (project) {
          found.push(project);
        }
      }
      found.sort((a, b) => a.root.localeCompare(b.root));
      this.projects = found;
      this.packageDirNames.clear();
      // Drop manifests for projects that disappeared or whose config changed.
      for (const [root, m] of this.manifests) {
        const p = found.find((x) => x.root === root);
        if (!p || p.targetPath !== m.project.targetPath || p.name !== m.project.name) {
          this.manifests.delete(root);
        }
      }
      this.log.appendLine(
        `Discovered ${found.length} dbt project(s): ${found.map((p) => `${p.name} (${p.root})`).join(', ') || 'none'}`,
      );
      this.emitter.fire();
    })();
    return this.discovery;
  }

  async ready(): Promise<void> {
    await (this.discovery ?? this.refresh());
  }

  private readProject(projectFile: string): DbtProject | undefined {
    try {
      const cfg = readProjectConfig(parseYaml(fs.readFileSync(projectFile, 'utf8')));
      const root = path.dirname(projectFile);
      return {
        root,
        name: cfg.name ?? path.basename(root),
        targetPath: cfg.targetPath ?? 'target',
        packagesInstallPath: cfg.packagesInstallPath ?? 'dbt_packages',
        workspaceFolder: vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root)),
      };
    } catch (err) {
      this.log.appendLine(`Could not read ${projectFile}: ${err}`);
      return undefined;
    }
  }

  projectForFile(fsPath: string): DbtProject | undefined {
    return findProjectForPath(this.projects, fsPath, CASE_INSENSITIVE);
  }

  byRoot(root: string): DbtProject | undefined {
    return this.projects.find((p) => p.root === root);
  }

  manifestPathFor(project: DbtProject): string {
    const override = vscode.workspace
      .getConfiguration('dbtLineage', project.workspaceFolder?.uri)
      .get<string>('manifestPath', '')
      .trim();
    if (override) {
      const resolved = override.replace(/\$\{projectName\}/g, project.name);
      return path.isAbsolute(resolved) ? resolved : path.join(project.root, resolved);
    }
    const envTarget = process.env.DBT_TARGET_PATH;
    const target = envTarget && envTarget.trim() ? envTarget.trim() : project.targetPath;
    return path.join(path.isAbsolute(target) ? target : path.join(project.root, target), 'manifest.json');
  }

  /**
   * Load (or return cached) manifest for a project. Re-reads the file whenever
   * its mtime changes, so `dbt parse`/`dbt run` results show up automatically.
   */
  async loadManifest(project: DbtProject): Promise<LoadedManifest | { error: string; manifestPath: string }> {
    const manifestPath = this.manifestPathFor(project);
    const includeTests = vscode.workspace
      .getConfiguration('dbtLineage', project.workspaceFolder?.uri)
      .get<boolean>('showTests', false);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(manifestPath);
    } catch {
      this.manifests.delete(project.root);
      return { error: 'missing', manifestPath };
    }
    const cached = this.manifests.get(project.root);
    const optsKey = includeTests ? 't' : 'n';
    if (
      cached &&
      cached.manifestPath === manifestPath &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.key.endsWith(`#${optsKey}`)
    ) {
      return cached;
    }
    try {
      const started = Date.now();
      const raw = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
      const graph = parseManifest(raw, { includeTests });
      const loaded: LoadedManifest = {
        compiled: isCompiledManifest(raw),
        project,
        manifestPath,
        mtimeMs: stat.mtimeMs,
        graph,
        index: buildFileIndex(graph, CASE_INSENSITIVE),
        key: `${project.root}@${stat.mtimeMs}#${optsKey}`,
      };
      this.manifests.set(project.root, loaded);
      this.log.appendLine(
        `Loaded ${manifestPath}: ${graph.nodes.length} nodes, ${graph.edges.length} edges (${Date.now() - started} ms)`,
      );
      return loaded;
    } catch (err) {
      this.log.appendLine(`Failed to read ${manifestPath}: ${err}`);
      return { error: `Could not parse manifest: ${err instanceof Error ? err.message : err}`, manifestPath };
    }
  }

  /**
   * Column lineage for a compiled manifest. Re-reads manifest.json (and catalog.json
   * next to it, if present) on first use so the full SQL is not kept in memory
   * until column lineage is actually requested.
   */
  async columnLineage(loaded: LoadedManifest): Promise<ColumnLineage | undefined> {
    if (!loaded.compiled) {
      return undefined;
    }
    if (!loaded.columns) {
      const raw = JSON.parse(await fs.promises.readFile(loaded.manifestPath, 'utf8'));
      let catalog: unknown;
      try {
        catalog = JSON.parse(await fs.promises.readFile(path.join(path.dirname(loaded.manifestPath), 'catalog.json'), 'utf8'));
      } catch {
        // no catalog.json (dbt docs generate not run)
      }
      const project = loaded.project;
      loaded.columns = new ColumnLineage({
        ...columnContextFromManifest(raw, catalog),
        readSeed: (node) => {
          const file = node.originalFilePath && this.fileForNode(project, node.packageName, node.originalFilePath);
          try {
            return file ? fs.readFileSync(file, 'utf8').slice(0, 64 * 1024) : undefined;
          } catch {
            return undefined;
          }
        },
      });
    }
    return loaded.columns;
  }

  invalidate(manifestFsPath?: string): void {
    if (!manifestFsPath) {
      this.manifests.clear();
      return;
    }
    for (const [root, m] of this.manifests) {
      if (samePath(m.manifestPath, manifestFsPath)) {
        this.manifests.delete(root);
      }
    }
  }

  /** Locate a file inside a project: which package owns it, relative path. */
  locate(project: DbtProject, fsPath: string): { packageName: string; relPath: string } | undefined {
    return locateInProject(project.root, project.name, project.packagesInstallPath, fsPath, (dir) =>
      this.packageNameForDir(project, dir),
    );
  }

  /** Absolute path of the file that defines a node. */
  fileForNode(project: DbtProject, pkg: string, rel: string): string | undefined {
    if (pkg === project.name) {
      return path.join(project.root, rel);
    }
    const pkgRoot = path.join(project.root, project.packagesInstallPath);
    const dirs = this.packageDirs(project);
    for (const [dir, name] of dirs) {
      if (name === pkg) {
        return path.join(pkgRoot, dir, rel);
      }
    }
    const guess = path.join(pkgRoot, pkg, rel);
    return fs.existsSync(guess) ? guess : undefined;
  }

  private packageNameForDir(project: DbtProject, dir: string): string | undefined {
    return this.packageDirs(project).get(dir);
  }

  private packageDirs(project: DbtProject): Map<string, string> {
    let map = this.packageDirNames.get(project.root);
    if (map) {
      return map;
    }
    map = new Map();
    const pkgRoot = path.join(project.root, project.packagesInstallPath);
    try {
      for (const entry of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        try {
          const cfg = readProjectConfig(
            parseYaml(fs.readFileSync(path.join(pkgRoot, entry.name, 'dbt_project.yml'), 'utf8')),
          );
          map.set(entry.name, cfg.name ?? entry.name);
        } catch {
          map.set(entry.name, entry.name);
        }
      }
    } catch {
      // no packages installed
    }
    this.packageDirNames.set(project.root, map);
    return map;
  }
}

export function samePath(a: string, b: string): boolean {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return CASE_INSENSITIVE ? x.toLowerCase() === y.toLowerCase() : x === y;
}

export { CASE_INSENSITIVE };
