import * as vscode from 'vscode';
import * as path from 'path';
import { columnAtCursor, resolveNodeForFile, yamlColumnAt } from './core';
import { LineageHost, LineagePanel, LineageViewProvider } from './lineageWebview';
import { DbtProject, LoadedManifest, ProjectRegistry, CASE_INSENSITIVE } from './projects';
import { FromWebview, ProjectInfo, ToWebview } from './protocol';
import type { NodeColumns } from './types';

const MODEL_FILE_RE = /\.(sql|py|csv)$/i;

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel("It's Complicated");
  const registry = new ProjectRegistry(log);
  const controller = new LineageController(context, registry, log);
  context.subscriptions.push(log, registry, controller);

  const provider = new LineageViewProvider(
    context.extensionUri,
    (host, msg) => controller.onMessage(host, msg),
    (host) => controller.onHostVisible(host),
  );
  controller.viewProvider = provider;
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(LineageViewProvider.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('dbtLineage.show', async () => {
      await vscode.commands.executeCommand(`${LineageViewProvider.viewId}.focus`);
      controller.schedule({ reveal: true });
    }),
    vscode.commands.registerCommand('dbtLineage.openInEditor', () => {
      LineagePanel.show(
        context.extensionUri,
        (host, msg) => controller.onMessage(host, msg),
        (host) => controller.onHostVisible(host),
      );
    }),
    vscode.commands.registerCommand('dbtLineage.selectProject', () => controller.selectProject()),
    vscode.commands.registerCommand('dbtLineage.refresh', () => controller.refresh()),
    vscode.commands.registerCommand('dbtLineage.focusCurrent', () => controller.schedule({ reveal: true })),
    vscode.commands.registerCommand('dbtLineage.runParse', () => controller.runParse()),
    // Internal: used by the integration tests.
    vscode.commands.registerCommand('dbtLineage._state', () => controller.debugState()),
    vscode.commands.registerCommand('dbtLineage._columns', (ids: string[]) => controller.debugColumns(ids)),
  );

  void registry.refresh().then(() => controller.schedule({ reveal: true }));
}

export function deactivate(): void {
  // nothing to clean up beyond disposables
}

interface UpdateOptions {
  /** Re-center the graph on the focused node even if it did not change. */
  reveal: boolean;
}

class LineageController implements vscode.Disposable {
  viewProvider: LineageViewProvider | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private currentRoot: string | undefined;
  /** Set when the user picked a project explicitly; cleared on the next editor switch. */
  private pinnedRoot: string | undefined;
  private focusId: string | undefined;
  /** Column under the cursor in the active SQL/YAML file (compiled manifests only). */
  private focusColumn: string | undefined;
  private focusRoot: string | undefined;
  private loaded: LoadedManifest | undefined;
  private timer: NodeJS.Timeout | undefined;
  private pendingReveal = false;
  private seq = 0;
  private lastMessage:
    | {
        type: string;
        title?: string;
        nodes?: number;
        focusId?: string;
        focusColumn?: string;
        notice?: string;
        columnsAvailable?: boolean;
      }
    | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly registry: ProjectRegistry,
    private readonly log: vscode.OutputChannel,
  ) {
    this.currentRoot = context.workspaceState.get<string>('dbtLineage.lastProject');

    const manifestWatcher = vscode.workspace.createFileSystemWatcher('**/manifest.json');
    const onManifest = (uri: vscode.Uri) => {
      registry.invalidate(uri.fsPath);
      this.schedule({ reveal: false }, 400);
    };
    manifestWatcher.onDidChange(onManifest);
    manifestWatcher.onDidCreate(onManifest);
    manifestWatcher.onDidDelete(onManifest);

    const projectWatcher = vscode.workspace.createFileSystemWatcher('**/dbt_project.yml');
    const onProject = () => void registry.refresh().then(() => this.schedule({ reveal: false }));
    projectWatcher.onDidChange(onProject);
    projectWatcher.onDidCreate(onProject);
    projectWatcher.onDidDelete(onProject);

    this.disposables.push(
      manifestWatcher,
      projectWatcher,
      registry.onDidChange(() =>
        vscode.commands.executeCommand('setContext', 'dbtLineage.hasProjects', registry.all.length > 0),
      ),
      vscode.workspace.onDidChangeWorkspaceFolders(onProject),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor && editor.document.uri.scheme === 'file') {
          this.pinnedRoot = undefined;
        }
        this.schedule({ reveal: true }, 50);
      }),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        // In YAML files the focused resource, and in SQL/YAML files the focused
        // column, depend on the cursor position.
        if (e.textEditor === vscode.window.activeTextEditor && /\.(ya?ml|sql)$/i.test(e.textEditor.document.fileName)) {
          this.schedule({ reveal: false }, 250);
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('dbtLineage')) {
          registry.invalidate();
          this.broadcastSettings();
          this.schedule({ reveal: false });
        }
      }),
    );
  }

  debugState() {
    return {
      projectRoot: this.currentRoot,
      focusId: this.focusId,
      focusColumn: this.focusColumn,
      lastMessage: this.lastMessage,
      hosts: this.hosts.map((h) => ({ ready: h.ready, graphKey: h.graphKey })),
    };
  }

  async debugColumns(ids: string[]): Promise<Record<string, NodeColumns> | undefined> {
    const lineage = this.loaded && (await this.registry.columnLineage(this.loaded));
    return lineage ? Object.fromEntries(ids.map((id) => [id, lineage.get(id)])) : undefined;
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.disposables.forEach((d) => d.dispose());
  }

  private get hosts(): LineageHost[] {
    const list: LineageHost[] = [];
    if (this.viewProvider?.host) {
      list.push(this.viewProvider.host);
    }
    if (LineagePanel.current) {
      list.push(LineagePanel.current.host);
    }
    return list;
  }

  schedule(opts: UpdateOptions, delay = 0): void {
    this.pendingReveal = this.pendingReveal || opts.reveal;
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const reveal = this.pendingReveal;
      this.pendingReveal = false;
      this.update({ reveal }).catch((err) => this.log.appendLine(`Update failed: ${err?.stack ?? err}`));
    }, delay);
  }

  onHostVisible(host: LineageHost): void {
    if (host.ready) {
      this.schedule({ reveal: true });
    }
  }

  onMessage(host: LineageHost, msg: FromWebview): void {
    switch (msg.type) {
      case 'ready':
        host.ready = true;
        host.graphKey = undefined;
        host.post(this.settingsMessage());
        this.schedule({ reveal: true });
        break;
      case 'open':
        void this.openNode(msg.id);
        break;
      case 'runParse':
        this.runParse();
        break;
      case 'selectProject':
        void this.selectProject();
        break;
      case 'refresh':
        void this.refresh();
        break;
      case 'getColumns':
        void this.sendColumns(host, msg.key, msg.ids);
        break;
    }
  }

  private settingsMessage(): ToWebview {
    const cfg = vscode.workspace.getConfiguration('dbtLineage');
    return {
      type: 'settings',
      direction: cfg.get<'LR' | 'TB'>('layoutDirection', 'LR'),
      highlightDepth: cfg.get<'full' | 'direct'>('highlight', 'full'),
      followActiveEditor: cfg.get<boolean>('followActiveEditor', true),
    };
  }

  private broadcastSettings(): void {
    const msg = this.settingsMessage();
    this.hosts.filter((h) => h.ready).forEach((h) => h.post(msg));
  }

  async refresh(): Promise<void> {
    this.registry.invalidate();
    await this.registry.refresh();
    this.hosts.forEach((h) => (h.graphKey = undefined));
    this.schedule({ reveal: true });
  }

  /** Which project should be shown right now? */
  private chooseProject(editor: vscode.TextEditor | undefined): DbtProject | undefined {
    const projects = this.registry.all;
    if (projects.length === 0) {
      return undefined;
    }
    if (this.pinnedRoot) {
      const pinned = this.registry.byRoot(this.pinnedRoot);
      if (pinned) {
        return pinned;
      }
    }
    if (editor && editor.document.uri.scheme === 'file') {
      const fromEditor = this.registry.projectForFile(editor.document.uri.fsPath);
      if (fromEditor) {
        return fromEditor;
      }
      // File outside any dbt project: prefer a project in the same workspace folder.
      const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
      const sameFolder = folder && projects.filter((p) => p.workspaceFolder?.uri.toString() === folder.uri.toString());
      if (sameFolder && sameFolder.length > 0 && !this.currentRoot) {
        return sameFolder[0];
      }
    }
    return (this.currentRoot && this.registry.byRoot(this.currentRoot)) || projects[0];
  }

  private projectInfo(project: DbtProject, manifestPath: string, m?: LoadedManifest): ProjectInfo {
    return {
      name: project.name,
      root: project.root,
      manifestPath,
      dbtVersion: m?.graph.dbtVersion,
      generatedAt: m?.graph.generatedAt,
      projectCount: this.registry.all.length,
    };
  }

  private async update(opts: UpdateOptions): Promise<void> {
    const seq = ++this.seq;
    await this.registry.ready();
    const hosts = this.hosts.filter((h) => h.ready);
    if (hosts.length === 0) {
      return;
    }
    const editor = vscode.window.activeTextEditor;
    const project = this.chooseProject(editor);

    if (!project) {
      this.loaded = undefined;
      this.setDescription(undefined);
      this.broadcast(hosts, {
        type: 'empty',
        title: 'No dbt project found',
        detail: 'Open a folder or workspace that contains a dbt_project.yml file.',
        actions: ['refresh'],
      });
      return;
    }

    if (project.root !== this.currentRoot) {
      this.currentRoot = project.root;
      void this.context.workspaceState.update('dbtLineage.lastProject', project.root);
    }
    this.setDescription(project.name);

    const result = await this.registry.loadManifest(project);
    if (seq !== this.seq) {
      return; // a newer update superseded this one
    }
    if ('error' in result) {
      this.loaded = undefined;
      const rel = path.relative(project.root, result.manifestPath) || result.manifestPath;
      this.broadcast(hosts, {
        type: 'empty',
        title: result.error === 'missing' ? `No manifest for “${project.name}”` : 'Unable to read manifest',
        detail:
          result.error === 'missing'
            ? `Expected ${rel}. Run “dbt parse” (or any dbt command) in ${project.root} to generate it.`
            : result.error,
        project: this.projectInfo(project, result.manifestPath),
        actions: this.registry.all.length > 1 ? ['parse', 'selectProject', 'refresh'] : ['parse', 'refresh'],
      });
      return;
    }
    this.loaded = result;

    if (this.focusRoot !== project.root) {
      this.focusId = undefined;
      this.focusRoot = project.root;
    }

    // Resolve the node behind the active editor.
    let notice: string | undefined;
    const previousFocus = this.focusId;
    const previousColumn = this.focusColumn;
    if (editor && editor.document.uri.scheme === 'file') {
      const fsPath = editor.document.uri.fsPath;
      if (this.registry.projectForFile(fsPath) === project) {
        const loc = this.registry.locate(project, fsPath);
        if (loc) {
          const isYaml = /\.ya?ml$/i.test(loc.relPath);
          const id = resolveNodeForFile(
            result.graph,
            result.index,
            loc.packageName,
            loc.relPath,
            isYaml
              ? { lines: editor.document.getText().split(/\r?\n/), cursorLine: editor.selection.active.line }
              : undefined,
            CASE_INSENSITIVE,
          );
          const column = id ? await this.columnUnderCursor(result, id, loc.relPath, editor) : undefined;
          if (seq !== this.seq) {
            return;
          }
          // Only change the focus once nothing is left to wait for, so that it never gets ahead of
          // the graph, and a superseded update doesn't leave a focus that was never shown.
          this.focusColumn = column;
          if (id) {
            this.focusId = id;
          } else if (MODEL_FILE_RE.test(loc.relPath) && !loc.relPath.startsWith(project.targetPath + '/')) {
            notice = `“${path.basename(loc.relPath)}” is not in the manifest yet — run “dbt parse” to refresh it.`;
          }
        }
      }
    }

    if (previousFocus !== this.focusId && previousColumn === this.focusColumn) {
      this.focusColumn = undefined; // a different node was focused by other means
    }
    const focusChanged = previousFocus !== this.focusId || previousColumn !== this.focusColumn;
    this.lastMessage = {
      type: 'graph',
      nodes: result.graph.nodes.length,
      focusId: this.focusId,
      focusColumn: this.focusColumn,
      notice,
      columnsAvailable: result.compiled,
    };
    for (const host of hosts) {
      if (host.graphKey !== result.key) {
        host.graphKey = result.key;
        host.post({
          type: 'graph',
          key: result.key,
          project: this.projectInfo(project, result.manifestPath, result),
          nodes: result.graph.nodes,
          columnsAvailable: result.compiled,
          edges: result.graph.edges,
          focusId: this.focusId,
          focusColumn: this.focusColumn,
          notice,
        });
      } else {
        host.post({
          type: 'focus',
          focusId: this.focusId,
          focusColumn: this.focusColumn,
          notice,
          reveal: opts.reveal || focusChanged,
        });
      }
    }
  }

  /** Output column of `id` under the editor cursor, for compiled manifests. */
  private async columnUnderCursor(
    loaded: LoadedManifest,
    id: string,
    relPath: string,
    editor: vscode.TextEditor,
  ): Promise<string | undefined> {
    const isSql = /\.sql$/i.test(relPath);
    const isYaml = /\.ya?ml$/i.test(relPath);
    if (!loaded.compiled || (!isSql && !isYaml)) {
      return undefined;
    }
    try {
      const lineage = await this.registry.columnLineage(loaded);
      const columns = lineage?.get(id).columns.map((c) => c.name) ?? [];
      const lines = editor.document.getText().split(/\r?\n/);
      const line = editor.selection.active.line;
      if (isSql) {
        return columnAtCursor(lines, line, columns);
      }
      const name = yamlColumnAt(lines, line);
      return name && columns.find((c) => c.toLowerCase() === name.toLowerCase());
    } catch (err) {
      this.log.appendLine(`Could not work out the column under the cursor: ${err}`);
      return undefined;
    }
  }

  private async sendColumns(host: LineageHost, key: string, ids: string[]): Promise<void> {
    const loaded = this.loaded;
    if (!loaded || loaded.key !== key) {
      return; // the graph changed meanwhile; the webview will ask again
    }
    try {
      const lineage = await this.registry.columnLineage(loaded);
      if (!lineage) {
        return;
      }
      const started = Date.now();
      const columns: Record<string, NodeColumns> = {};
      for (const id of ids) {
        columns[id] = lineage.get(id);
      }
      this.log.appendLine(`Column lineage for ${ids.length} node(s) in ${Date.now() - started} ms`);
      host.post({ type: 'columns', key, columns });
    } catch (err) {
      this.log.appendLine(`Column lineage failed: ${err instanceof Error ? err.stack : err}`);
    }
  }

  private broadcast(hosts: LineageHost[], msg: ToWebview): void {
    this.lastMessage = { type: msg.type, title: 'title' in msg ? msg.title : undefined };
    for (const h of hosts) {
      h.graphKey = undefined;
      h.post(msg);
    }
  }

  private setDescription(name: string | undefined): void {
    const view = this.viewProvider?.host?.view;
    if (view) {
      view.description = name;
    }
    LineagePanel.current?.setTitle(name ? `It's Complicated: ${name}` : "It's Complicated");
  }

  async selectProject(): Promise<void> {
    await this.registry.ready();
    const projects = this.registry.all;
    if (projects.length === 0) {
      void vscode.window.showInformationMessage('No dbt projects (dbt_project.yml) found in this workspace.');
      return;
    }
    const pick = await vscode.window.showQuickPick(
      projects.map((p) => ({
        label: p.name,
        description: p.workspaceFolder ? vscode.workspace.asRelativePath(p.root, true) : p.root,
        detail: p.root === this.currentRoot ? 'Currently shown' : undefined,
        project: p,
      })),
      { placeHolder: 'Select the dbt project whose lineage to show' },
    );
    if (pick) {
      this.pinnedRoot = pick.project.root;
      this.currentRoot = pick.project.root;
      this.schedule({ reveal: true });
    }
  }

  runParse(): void {
    const project = (this.currentRoot && this.registry.byRoot(this.currentRoot)) || this.registry.all[0];
    if (!project) {
      return;
    }
    const cmd = vscode.workspace
      .getConfiguration('dbtLineage', project.workspaceFolder?.uri)
      .get<string>('parseCommand', 'dbt parse');
    const terminal = vscode.window.createTerminal({ name: `dbt: ${project.name}`, cwd: project.root });
    terminal.show();
    terminal.sendText(cmd);
  }

  private async openNode(id: string): Promise<void> {
    const loaded = this.loaded;
    const node = loaded?.graph.nodes.find((n) => n.id === id);
    if (!loaded || !node) {
      return;
    }
    const rel = node.originalFilePath ?? node.patchPath;
    const file = rel && this.registry.fileForNode(loaded.project, node.packageName, rel);
    if (!file) {
      void vscode.window.showInformationMessage(`No source file known for ${node.label}.`);
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      let selection: vscode.Range | undefined;
      if (/\.ya?ml$/i.test(file)) {
        const lines = doc.getText().split(/\r?\n/);
        const re = new RegExp(`^\\s*(?:-\\s*)?name\\s*:\\s*["']?${escapeRe(node.name)}["']?\\s*(#.*)?$`);
        const sourceName = node.resourceType === 'source' ? node.label.slice(0, -node.name.length - 1) : undefined;
        let start = 0;
        if (sourceName) {
          const srcRe = new RegExp(`^\\s*(?:-\\s*)?name\\s*:\\s*["']?${escapeRe(sourceName)}["']?\\s*(#.*)?$`);
          start = Math.max(0, lines.findIndex((l) => srcRe.test(l)));
        }
        const idx = lines.findIndex((l, i) => i >= start && re.test(l));
        if (idx >= 0) {
          selection = new vscode.Range(idx, 0, idx, 0);
        }
      }
      const column =
        vscode.window.activeTextEditor?.viewColumn ??
        vscode.window.visibleTextEditors[0]?.viewColumn ??
        vscode.ViewColumn.One;
      await vscode.window.showTextDocument(doc, { viewColumn: column, preview: true, selection });
    } catch (err) {
      void vscode.window.showWarningMessage(`Could not open ${file}: ${err}`);
    }
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
