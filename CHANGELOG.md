# Changelog

## 0.3.0
- Column-level lineage: the **Columns** toolbar button shows each node's columns; click a column to highlight its upstream and downstream columns. Derived from compiled SQL, so it needs a manifest from `dbt compile`, `dbt run` or `dbt build`; after `dbt parse` the Columns button is greyed out (its tooltip says why) and a message in the toolbar explains that dbt compile, run or build is needed.
- Nodes (and column cards) can be dragged around; slightly roomier default spacing.

## 0.2.0
- The graph now shows only the lineage (upstream and downstream) of the node selected in the search box; nothing is drawn until something is selected.
- Clicking a node selects it; the model open in the editor is selected automatically (toggle with the ⦿ toolbar button or `dbtLineage.followActiveEditor`).
- Tighter left-to-right layout fitted to the panel; faster mouse-wheel zoom.
- Node details and the legend moved to a bar below the graph so they never cover nodes.
- YAML files: the entry under the cursor is resolved per section, so metrics, semantic models, saved queries and exposures are selected correctly (a measure named like a metric no longer selects the metric).
- Metrics, exposures and semantic models are labelled with their dbt name.

## 0.1.0
- Initial release: full-project lineage graph focused on the active model, multi-root workspace and nested project support, YAML cursor-aware focus, live manifest reload.
