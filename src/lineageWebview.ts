import * as vscode from 'vscode';
import { FromWebview, ToWebview } from './protocol';

/** A webview (sidebar/panel view or editor tab) showing the lineage graph. */
export interface LineageHost {
  readonly webview: vscode.Webview;
  readonly visible: boolean;
  /** Key of the graph currently rendered in this webview. */
  graphKey?: string;
  ready: boolean;
  post(msg: ToWebview): void;
}

export function renderHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = makeNonce();
  const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'webview.css'));
  const csp = [
    `default-src 'none'`,
    `img-src ${webview.cspSource} data:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    `font-src ${webview.cspSource}`,
  ].join('; ');
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${style}" />
  <title>It's Complicated</title>
</head>
<body>
  <div id="toolbar">
    <button id="project" class="project" title="Switch dbt project"></button>
    <div class="search">
      <input id="search" type="search" placeholder="Find node…" list="node-names" spellcheck="false" />
      <datalist id="node-names"></datalist>
    </div>
    <div class="spacer"></div>
    <select id="depth" title="Highlight">
      <option value="full">Full lineage</option>
      <option value="direct">Direct parents/children</option>
    </select>
    <button id="direction" class="icon" title="Toggle layout direction">⇄</button>
    <button id="focus" class="icon" title="Center on selected model">◎</button>
    <button id="fit" class="icon" title="Fit entire graph">⤢</button>
    <button id="refresh" class="icon" title="Reload manifest">↻</button>
  </div>
  <div id="cy"></div>
  <div id="notice" hidden></div>
  <div id="details" hidden></div>
  <div id="legend"></div>
  <div id="overlay" hidden>
    <div class="overlay-box">
      <h2 id="overlay-title"></h2>
      <p id="overlay-detail"></p>
      <div id="overlay-actions"></div>
    </div>
  </div>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}

export function webviewOptions(extensionUri: vscode.Uri): vscode.WebviewOptions {
  return {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist'), vscode.Uri.joinPath(extensionUri, 'media')],
  };
}

function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

export type MessageHandler = (host: LineageHost, msg: FromWebview) => void;

/** Sidebar / bottom-panel view. */
export class LineageViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'dbtLineage.graph';
  host: (LineageHost & { view: vscode.WebviewView }) | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onMessage: MessageHandler,
    private readonly onVisible: (host: LineageHost) => void,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = webviewOptions(this.extensionUri);
    view.webview.html = renderHtml(view.webview, this.extensionUri);
    const host: LineageHost & { view: vscode.WebviewView } = {
      view,
      webview: view.webview,
      get visible() {
        return view.visible;
      },
      ready: false,
      post: (msg) => void view.webview.postMessage(msg),
    };
    this.host = host;
    view.webview.onDidReceiveMessage((msg: FromWebview) => this.onMessage(host, msg));
    view.onDidChangeVisibility(() => view.visible && this.onVisible(host));
    view.onDidDispose(() => {
      if (this.host === host) {
        this.host = undefined;
      }
    });
  }
}

/** Editor-tab version of the graph (more room for big projects). */
export class LineagePanel {
  static current: LineagePanel | undefined;
  readonly host: LineageHost;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    onMessage: MessageHandler,
    onVisible: (host: LineageHost) => void,
  ) {
    panel.webview.html = renderHtml(panel.webview, extensionUri);
    const host: LineageHost = {
      webview: panel.webview,
      get visible() {
        return panel.visible;
      },
      ready: false,
      post: (msg) => void panel.webview.postMessage(msg),
    };
    this.host = host;
    panel.webview.onDidReceiveMessage((msg: FromWebview) => onMessage(host, msg));
    panel.onDidChangeViewState(() => panel.visible && onVisible(host));
    panel.onDidDispose(() => {
      if (LineagePanel.current === this) {
        LineagePanel.current = undefined;
      }
    });
  }

  static show(extensionUri: vscode.Uri, onMessage: MessageHandler, onVisible: (h: LineageHost) => void): LineagePanel {
    if (LineagePanel.current) {
      LineagePanel.current.panel.reveal(undefined, true);
      return LineagePanel.current;
    }
    const panel = vscode.window.createWebviewPanel(
      'dbtLineage.panel',
      "It's Complicated",
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { ...webviewOptions(extensionUri), retainContextWhenHidden: true },
    );
    panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'lineage.svg');
    LineagePanel.current = new LineagePanel(panel, extensionUri, onMessage, onVisible);
    return LineagePanel.current;
  }

  setTitle(title: string): void {
    this.panel.title = title;
  }
}
