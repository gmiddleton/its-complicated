const vscode = require('vscode');
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const examples = path.resolve(__dirname, '..', '..', 'examples');
const ws = process.env.DBT_LINEAGE_TEST_WORKSPACE;
const single = !ws.endsWith('.code-workspace') && path.resolve(ws) !== examples;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, label, timeout = 15000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    last = await vscode.commands.executeCommand('dbtLineage._state');
    if (pred(last)) return last;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}; last state: ${JSON.stringify(last)}`);
}
async function open(rel, line) {
  const doc = await vscode.workspace.openTextDocument(path.join(examples, rel));
  const editor = await vscode.window.showTextDocument(doc);
  if (line !== undefined) {
    editor.selection = new vscode.Selection(line, 4, line, 4);
  }
  return editor;
}

async function run() {
  const results = [];
  const t = async (name, fn) => {
    try {
      await fn();
      results.push(`ok   - ${name}`);
    } catch (e) {
      results.push(`FAIL - ${name}: ${e.message}`);
    }
  };

  await vscode.commands.executeCommand('dbtLineage.show');
  await t('webview becomes ready', () =>
    waitFor((s) => s.hosts.length === 1 && s.hosts[0].ready, 'webview ready', 30000),
  );

  await t('focuses model of the active .sql file (shop)', async () => {
    await open('shop/models/marts/customers.sql');
    const s = await waitFor((s) => s.focusId === 'model.shop.customers', 'customers focus');
    assert.strictEqual(s.projectRoot, path.join(examples, 'shop'));
    assert.ok(s.hosts[0].graphKey.startsWith(path.join(examples, 'shop') + '@'));
  });

  await t('focuses python model', async () => {
    await open('shop/models/marts/order_items.py');
    await waitFor((s) => s.focusId === 'model.shop.order_items', 'order_items focus');
  });

  await t('YAML cursor picks source under crm', async () => {
    const text = fs.readFileSync(path.join(examples, 'shop/models/staging/sources.yml'), 'utf8').split('\n');
    const crm = text.findIndex((l) => /name: crm/.test(l));
    const line = text.findIndex((l, i) => i > crm && /- name: customers/.test(l));
    const editor = await open('shop/models/staging/sources.yml', line);
    await waitFor((s) => s.focusId === 'source.shop.crm.customers', 'crm.customers focus');
    editor.selection = new vscode.Selection(3, 4, 3, 4); // raw > customers
    await waitFor((s) => s.focusId === 'source.shop.raw.customers', 'raw.customers focus');
  });

  if (!single) {
    await t('switches to the other project and its manifest (target-path: build)', async () => {
      await open('finance/models/fct_ledger.sql');
      const s = await waitFor((s) => s.focusId === 'model.finance.fct_ledger', 'fct_ledger focus');
      assert.strictEqual(s.projectRoot, path.join(examples, 'finance'));
      assert.ok(s.hosts[0].graphKey.startsWith(path.join(examples, 'finance') + '@'));
      assert.strictEqual(s.lastMessage.nodes, 5);
    });

    await t('column lineage: not offered for a dbt parse manifest', async () => {
      await open('finance/models/fct_ledger.sql');
      const s = await waitFor((s) => s.focusId === 'model.finance.fct_ledger' && s.lastMessage.type === 'graph', 'finance');
      assert.strictEqual(s.lastMessage.columnsAvailable, false);
      assert.strictEqual(await vscode.commands.executeCommand('dbtLineage._columns', ['model.finance.fct_ledger']), undefined);
      const editor = vscode.window.activeTextEditor;
      editor.selection = new vscode.Selection(0, 9, 0, 9);
      await sleep(600);
      assert.strictEqual((await vscode.commands.executeCommand('dbtLineage._state')).focusColumn, undefined);
    });

    await t('missing manifest shows empty state, then reloads when it appears', async () => {
      const m = path.join(examples, 'finance/build/manifest.json');
      const backup = m + '.bak';
      fs.renameSync(m, backup);
      try {
        await vscode.commands.executeCommand('dbtLineage.refresh');
        await waitFor((s) => s.lastMessage && s.lastMessage.type === 'empty', 'empty state');
      } finally {
        fs.renameSync(backup, m);
      }
      await waitFor((s) => s.lastMessage.type === 'graph' && s.focusId === 'model.finance.fct_ledger', 'reload');
    });

    await t('non-dbt file keeps the last project', async () => {
      await open('examples.code-workspace');
      await sleep(500);
      const s = await vscode.commands.executeCommand('dbtLineage._state');
      assert.strictEqual(s.projectRoot, path.join(examples, 'finance'));
    });

    await t('back to shop', async () => {
      await open('shop/models/staging/stg_orders.sql');
      await waitFor(
        (s) => s.focusId === 'model.shop.stg_orders' && s.projectRoot === path.join(examples, 'shop'),
        'stg_orders',
      );
    });
  }

  await t('YAML cursor picks a metric, and a same-named measure picks its semantic model', async () => {
    const text = fs.readFileSync(path.join(examples, 'shop/models/marts/semantic.yml'), 'utf8').split('\n');
    const metrics = text.findIndex((l) => /^metrics:/.test(l));
    const sm = text.findIndex((l) => /^semantic_models:/.test(l));
    const metricLine = text.findIndex((l, i) => i > metrics && /- name: revenue/.test(l));
    const measureLine = text.findIndex((l, i) => i > sm && /- name: revenue/.test(l));
    const editor = await open('shop/models/marts/semantic.yml', metricLine);
    await waitFor((s) => s.focusId === 'metric.shop.revenue', 'metric focus');
    editor.selection = new vscode.Selection(measureLine, 4, measureLine, 4);
    await waitFor((s) => s.focusId === 'semantic_model.shop.orders_sm', 'semantic model focus');
  });

  await t('column lineage: available for a compiled manifest and traced through SQL', async () => {
    await open('shop/models/marts/customers.sql');
    const s = await waitFor((s) => s.focusId === 'model.shop.customers' && s.lastMessage.type === 'graph', 'customers');
    assert.strictEqual(s.lastMessage.columnsAvailable, true);
    const cols = await vscode.commands.executeCommand('dbtLineage._columns', ['model.shop.customers', 'seed.shop.raw_payments']);
    assert.strictEqual(cols['model.shop.customers'].status, 'parsed');
    const ltv = cols['model.shop.customers'].columns.find((c) => c.name === 'lifetime_value');
    assert.deepStrictEqual(ltv.deps, [{ node: 'model.shop.orders', column: 'amount' }]);
    assert.deepStrictEqual(cols['seed.shop.raw_payments'].columns.map((c) => c.name), ['id', 'order_id', 'payment_method', 'amount']);
  });

  await t('column lineage works without documented columns (inferred from downstream usage)', async () => {
    await open('shop/models/staging/stg_sessions.sql');
    await waitFor((s) => s.focusId === 'model.shop.stg_sessions', 'stg_sessions');
    const cols = await vscode.commands.executeCommand('dbtLineage._columns', ['source.shop.web.sessions', 'model.shop.stg_sessions', 'model.shop.customer_sessions']);
    assert.deepStrictEqual(cols['source.shop.web.sessions'].columns.map((c) => c.name).sort(), ['customer_id', 'is_bot', 'session_id', 'started_at']);
    const started = cols['model.shop.stg_sessions'].columns.find((c) => c.name === 'started_at');
    assert.ok(started.inferred);
    assert.deepStrictEqual(started.deps, [{ node: 'source.shop.web.sessions', column: 'started_at' }]);
    const last = cols['model.shop.customer_sessions'].columns.find((c) => c.name === 'last_seen_at');
    assert.deepStrictEqual(last.deps, [{ node: 'model.shop.stg_sessions', column: 'started_at' }]);
  });

  await t('cursor on a column line in SQL / YAML selects that column', async () => {
    const sql = fs.readFileSync(path.join(examples, 'shop/models/marts/customers.sql'), 'utf8').split('\n');
    const ltv = sql.findIndex((l) => /as lifetime_value,/.test(l));
    const fromLine = sql.findIndex((l) => /^from /.test(l));
    const editor = await open('shop/models/marts/customers.sql', ltv);
    await waitFor((s) => s.focusId === 'model.shop.customers' && s.focusColumn === 'lifetime_value', 'lifetime_value');
    editor.selection = new vscode.Selection(fromLine, 2, fromLine, 2);
    await waitFor((s) => s.focusId === 'model.shop.customers' && s.focusColumn === undefined, 'no column on from line');
    const yml = fs.readFileSync(path.join(examples, 'shop/models/staging/schema.yml'), 'utf8').split('\n');
    await open('shop/models/staging/schema.yml', yml.findIndex((l) => /First and last name/.test(l)));
    await waitFor((s) => s.focusId === 'model.shop.stg_customers' && s.focusColumn === 'full_name', 'yaml column');
  });

  await t('file not in manifest shows a notice', async () => {
    const p = path.join(examples, 'shop/models/marts/brand_new.sql');
    fs.writeFileSync(p, 'select 1');
    try {
      await open('shop/models/marts/brand_new.sql');
      await waitFor((s) => s.lastMessage.notice && s.lastMessage.notice.includes('brand_new.sql'), 'notice');
    } finally {
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      fs.unlinkSync(p);
    }
  });

  await t('editor tab panel also receives the graph', async () => {
    await vscode.commands.executeCommand('dbtLineage.openInEditor');
    await open('shop/models/marts/orders.sql');
    await waitFor((s) => s.hosts.length === 2 && s.hosts.every((h) => h.ready && h.graphKey), 'two hosts', 30000);
  });

  console.log('\n' + results.join('\n') + '\n');
  if (results.some((r) => r.startsWith('FAIL'))) {
    throw new Error('integration failures');
  }
}

module.exports = { run };
