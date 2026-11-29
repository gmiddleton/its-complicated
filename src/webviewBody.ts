/** Body markup of the lineage webview (kept free of `vscode` so tests can render it in a browser). */
export const WEBVIEW_BODY = /* html */ `
  <div id="toolbar">
    <button id="project" class="project" title="Switch dbt project"></button>
    <div class="search">
      <input id="search" type="search" placeholder="Search models, sources, seeds…" list="node-names" spellcheck="false" autocomplete="off" />
      <datalist id="node-names"></datalist>
    </div>
    <div class="spacer"><span id="columns-status" hidden></span></div>
    <select id="depth" title="How much lineage to show">
      <option value="full">Full lineage</option>
      <option value="direct">Direct parents/children</option>
    </select>
    <button id="columns" class="toggle text" aria-pressed="false">Columns</button>
    <button id="follow" class="icon toggle" title="Follow the file open in the editor" aria-pressed="true">⦿</button>
    <button id="direction" class="icon" title="Toggle layout direction">⇄</button>
    <button id="fit" class="icon" title="Fit lineage to view">⤢</button>
    <button id="refresh" class="icon" title="Reload manifest">↻</button>
  </div>
  <div id="cy"></div>
  <div id="hint" hidden>
    <div class="hint-box">
      <h2>Pick something to see its lineage</h2>
      <p>Search for a model, source, seed or snapshot above<span id="hint-follow">, or open a model in the editor</span>.</p>
      <p class="hint-count" id="hint-count"></p>
    </div>
  </div>
  <div id="notice" hidden></div>
  <div id="infobar">
    <div id="details" hidden></div>
    <div id="legend" hidden></div>
  </div>
  <div id="overlay" hidden>
    <div class="overlay-box">
      <h2 id="overlay-title"></h2>
      <p id="overlay-detail"></p>
      <div id="overlay-actions"></div>
    </div>
  </div>
`;
