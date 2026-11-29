# It's Complicated for dbt

*Relationship status of every model in your dbt project: it's complicated.*

A VS Code extension that shows the **lineage of whatever you pick** in a dbt project: the selected model, source, seed, snapshot, exposure,
metric or semantic model plus everything upstream (blue) and downstream (orange), laid out compactly from left to
right and fitted to the panel.

![screenshot](media/screenshot.png)

## Features

- **Search to show**: nothing is drawn until you pick something in the search box. Choose a suggestion (or type part
  of a name and press Enter) to see its lineage; clear the box to clear the graph.
- **Follows the editor** (toggle with the ⦿ button or `dbtLineage.followActiveEditor`): opening a `.sql`, `.py`, `.csv`
  or snapshot file selects it. In YAML files (`sources.yml`, `schema.yml`, metrics, semantic models, exposures…) the
  entry under the **cursor** is selected.
- **Explore**: click a node to show *its* lineage; double-click (or Ctrl/Cmd+click) to open its file. Switch between
  full lineage and direct parents/children only.
- **Workspaces & single projects**: every `dbt_project.yml` in every workspace folder is discovered (nested/monorepo
  projects included). The project that contains the active file is used, with **that project's manifest**. Click the
  project name in the toolbar (or run *It's Complicated: Select Project…*) to switch manually.
- **Respects `target-path`** from `dbt_project.yml` and the `DBT_TARGET_PATH` environment variable; can be overridden
  with `dbtLineage.manifestPath`.
- **Live reload**: the graph refreshes when `manifest.json` changes (after `dbt parse`, `dbt run`, …).
- Installed packages (`dbt_packages/`) are supported for both selecting and opening files.
- Shown in the bottom panel (*It's Complicated*) by default; drag it anywhere, or use *Open Lineage in Editor Tab* for a
  full-size view.

## Install

Search for **It's Complicated for dbt** in the VS Code Extensions view, or run:

```bash
code --install-extension gmiddleton.its-complicated-dbt
```

## Usage

1. Make sure the project has a manifest: run `dbt parse` (or any dbt command). If it is missing, the view offers a
   **Run dbt parse** button.
2. Open a model and run **It's Complicated: Show Lineage** (`Ctrl+Alt+L` / `Cmd+Alt+L`) or click the lineage icon in the
   editor title bar.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `dbtLineage.showTests` | `false` | Include data tests / unit tests as nodes. |
| `dbtLineage.layoutDirection` | `LR` | `LR` (left→right) or `TB` (top→bottom). |
| `dbtLineage.highlight` | `full` | Show all upstream/downstream nodes, or only direct parents/children. |
| `dbtLineage.followActiveEditor` | `true` | Select the model open in the editor automatically. |
| `dbtLineage.manifestPath` | `""` | Manifest location relative to each project root (or absolute). `${projectName}` is substituted. |
| `dbtLineage.parseCommand` | `dbt parse` | Command used by *Run dbt parse*. |

## Development

```bash
npm install
npm run build        # bundles dist/extension.js and dist/webview.js
npm test             # unit tests against the example manifests
npm run test:integration  # launches a real VS Code (needs a display, e.g. xvfb-run) against examples/
npm run package      # produces its-complicated-dbt-<version>.vsix
```

Press **F5** in VS Code to launch an Extension Development Host with the bundled `examples/` workspace
(two projects: `shop` with the default `target/`, `finance` with `target-path: build`).

Install a packaged build with `code --install-extension its-complicated-dbt-0.1.0.vsix`.

### Releasing

Publishing is automated by `.github/workflows/publish.yml` using Marketplace Trusted Publishing (no tokens stored):

1. Bump `version` in `package.json` (and `package-lock.json` via `npm version <x.y.z> --no-git-tag-version`) and update `CHANGELOG.md`; merge to `main`.
2. On GitHub, create a release with tag `v<x.y.z>` (must match `package.json`) and publish it.
3. The workflow typechecks, tests, packages, publishes to the Marketplace and attaches the `.vsix` to the release.

### Layout

| Path | Purpose |
| --- | --- |
| `src/core.ts` | Pure logic: manifest → graph, file → node resolution, project lookup (unit tested). |
| `src/projects.ts` | Project discovery, manifest loading/caching, package folder mapping. |
| `src/extension.ts` | Activation, commands, editor tracking, webview messaging. |
| `src/lineageWebview.ts` | Panel view + editor-tab hosts, HTML/CSP. |
| `webview/main.ts` | Graph UI (Cytoscape.js + dagre layout). |
