import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
  buildFileIndex,
  findProjectForPath,
  locateInProject,
  parseManifest,
  readProjectConfig,
  resolveNodeForFile,
} from '../src/core';

const examples = path.resolve(__dirname, '..', '..', 'examples');
const shopManifest = JSON.parse(fs.readFileSync(path.join(examples, 'shop/target/manifest.json'), 'utf8'));
const financeManifest = JSON.parse(fs.readFileSync(path.join(examples, 'finance/build/manifest.json'), 'utf8'));

const ids = (g: ReturnType<typeof parseManifest>) => new Set(g.nodes.map((n) => n.id));
const hasEdge = (g: ReturnType<typeof parseManifest>, s: string, t: string) =>
  g.edges.some((e) => e.source === s && e.target === t);

test('parses all resource types except tests by default', () => {
  const g = parseManifest(shopManifest, { includeTests: false });
  const set = ids(g);
  for (const id of [
    'model.shop.customers',
    'model.shop.orders',
    'model.shop.order_items',
    'model.shop.stg_customers',
    'seed.shop.raw_payments',
    'snapshot.shop.customers_snapshot',
    'source.shop.raw.customers',
    'source.shop.crm.customers',
    'exposure.shop.weekly_dashboard',
  ]) {
    assert.ok(set.has(id), `missing ${id}`);
  }
  assert.ok(!g.nodes.some((n) => n.resourceType === 'test'));
  assert.equal(g.projectName, 'shop');
});

test('builds edges from sources through models to exposures', () => {
  const g = parseManifest(shopManifest, { includeTests: false });
  assert.ok(hasEdge(g, 'source.shop.raw.customers', 'model.shop.stg_customers'));
  assert.ok(hasEdge(g, 'model.shop.stg_customers', 'model.shop.customers'));
  assert.ok(hasEdge(g, 'seed.shop.raw_payments', 'model.shop.stg_payments'));
  assert.ok(hasEdge(g, 'model.shop.orders', 'exposure.shop.weekly_dashboard'));
  assert.ok(hasEdge(g, 'model.shop.stg_customers', 'snapshot.shop.customers_snapshot'));
  // No dangling edges
  const set = ids(g);
  assert.ok(g.edges.every((e) => set.has(e.source) && set.has(e.target)));
});

test('includeTests adds test nodes', () => {
  const g = parseManifest(shopManifest, { includeTests: true });
  assert.ok(g.nodes.some((n) => n.resourceType === 'test'));
});

test('labels sources with their source name', () => {
  const g = parseManifest(shopManifest, { includeTests: false });
  assert.equal(g.nodes.find((n) => n.id === 'source.shop.crm.customers')?.label, 'crm.customers');
  assert.equal(g.nodes.find((n) => n.id === 'model.shop.customers')?.materialized, 'table');
});

test('resolves model files to nodes', () => {
  const g = parseManifest(shopManifest, { includeTests: false });
  const idx = buildFileIndex(g);
  assert.equal(resolveNodeForFile(g, idx, 'shop', 'models/marts/customers.sql'), 'model.shop.customers');
  assert.equal(resolveNodeForFile(g, idx, 'shop', 'models/marts/order_items.py'), 'model.shop.order_items');
  assert.equal(resolveNodeForFile(g, idx, 'shop', 'seeds/raw_payments.csv'), 'seed.shop.raw_payments');
  assert.equal(
    resolveNodeForFile(g, idx, 'shop', 'snapshots/customers_snapshot.sql'),
    'snapshot.shop.customers_snapshot',
  );
  assert.equal(resolveNodeForFile(g, idx, 'shop', 'models/marts/nope.sql'), undefined);
  assert.equal(resolveNodeForFile(g, idx, 'other_pkg', 'models/marts/customers.sql'), undefined);
});

test('resolves YAML entries using the cursor position', () => {
  const g = parseManifest(shopManifest, { includeTests: false });
  const idx = buildFileIndex(g);
  const sources = fs.readFileSync(path.join(examples, 'shop/models/staging/sources.yml'), 'utf8').split('\n');
  const lineOf = (re: RegExp, from = 0) => sources.findIndex((l, i) => i >= from && re.test(l));
  const crm = lineOf(/name: crm/);
  const at = (line: number) =>
    resolveNodeForFile(g, idx, 'shop', 'models/staging/sources.yml', { lines: sources, cursorLine: line });
  assert.equal(at(lineOf(/- name: customers/)), 'source.shop.raw.customers');
  assert.equal(at(lineOf(/- name: customers/, crm)), 'source.shop.crm.customers');
  assert.equal(at(lineOf(/- name: accounts/)), 'source.shop.crm.accounts');
  // Cursor on a column under raw.orders / raw.customers
  assert.equal(at(lineOf(/- name: id/, lineOf(/- name: orders/))), 'source.shop.raw.orders');
  assert.equal(at(lineOf(/- name: email/)), 'source.shop.raw.customers');

  const schema = fs.readFileSync(path.join(examples, 'shop/models/staging/schema.yml'), 'utf8').split('\n');
  const atSchema = (line: number) =>
    resolveNodeForFile(g, idx, 'shop', 'models/staging/schema.yml', { lines: schema, cursorLine: line });
  assert.equal(atSchema(schema.findIndex((l) => /stg_orders/.test(l))), 'model.shop.stg_orders');
  assert.equal(atSchema(schema.findIndex((l) => /- name: customer_id/.test(l))), 'model.shop.stg_customers');
  // Cursor on the "models:" header -> first model below
  assert.equal(atSchema(schema.findIndex((l) => /^models:/.test(l))), 'model.shop.stg_customers');
});

test('second project uses custom target-path and has analyses', () => {
  const g = parseManifest(financeManifest, { includeTests: false });
  assert.ok(hasEdge(g, 'model.finance.fct_ledger', 'analysis.finance.revenue'));
  assert.ok(hasEdge(g, 'model.finance.fct_invoices', 'model.finance.fct_ledger'));
  assert.deepEqual(readProjectConfig({ name: 'finance', 'target-path': 'build' }), {
    name: 'finance',
    targetPath: 'build',
    packagesInstallPath: undefined,
  });
  assert.equal(readProjectConfig({ 'target-path': "{{ env_var('X') }}" }).targetPath, undefined);
});

test('picks the deepest project that contains a file', () => {
  const projects = [{ root: '/ws/shop' }, { root: '/ws/shop2' }, { root: '/ws' }, { root: '/ws/mono/a' }];
  assert.equal(findProjectForPath(projects, '/ws/shop/models/a.sql', false)?.root, '/ws/shop');
  assert.equal(findProjectForPath(projects, '/ws/shop2/models/a.sql', false)?.root, '/ws/shop2');
  assert.equal(findProjectForPath(projects, '/ws/mono/a/models/x.sql', false)?.root, '/ws/mono/a');
  assert.equal(findProjectForPath(projects, '/ws/README.md', false)?.root, '/ws');
  assert.equal(findProjectForPath(projects, '/elsewhere/x.sql', false), undefined);
  assert.equal(findProjectForPath([{ root: '/WS/Shop' }], '/ws/shop/x.sql', true)?.root, '/WS/Shop');
});

test('locates files inside installed packages', () => {
  const names = new Map([['dbt_utils_dir', 'dbt_utils']]);
  assert.deepEqual(
    locateInProject('/p', 'shop', 'dbt_packages', '/p/dbt_packages/dbt_utils_dir/models/x.sql', (d) => names.get(d)),
    { packageName: 'dbt_utils', relPath: 'models/x.sql' },
  );
  assert.deepEqual(locateInProject('/p', 'shop', 'dbt_packages', '/p/models/x.sql', () => undefined), {
    packageName: 'shop',
    relPath: 'models/x.sql',
  });
  assert.equal(locateInProject('/p', 'shop', 'dbt_packages', '/q/models/x.sql', () => undefined), undefined);
});

test('YAML cursor picks metrics and semantic models (not same-named measures)', () => {
  const m = JSON.parse(fs.readFileSync(path.join(examples, 'shop/target/manifest.json'), 'utf8'));
  const g = parseManifest(m, { includeTests: false });
  const idx = buildFileIndex(g);
  const file = 'models/marts/semantic.yml';
  const lines = fs.readFileSync(path.join(examples, 'shop', file), 'utf8').split('\n');
  const at = (line: number) => resolveNodeForFile(g, idx, 'shop', file, { lines, cursorLine: line });
  const find = (re: RegExp, after = 0) => {
    const i = lines.findIndex((l, n) => n >= after && re.test(l));
    assert.ok(i >= 0, `line ${re} not found`);
    return i;
  };
  const metricsLine = find(/^metrics:/);
  const smLine = find(/^semantic_models:/);

  assert.equal(at(find(/- name: revenue/, metricsLine)), 'metric.shop.revenue');
  assert.equal(at(find(/numerator: revenue/)), 'metric.shop.average_order_value');
  assert.equal(at(find(/label: Order count/)), 'metric.shop.order_count');
  // A measure called "revenue" inside the semantic model belongs to the semantic model.
  assert.equal(at(find(/- name: revenue/, smLine)), 'semantic_model.shop.orders_sm');
  assert.equal(at(find(/agg_time_dimension/)), 'semantic_model.shop.orders_sm');
  assert.equal(at(find(/standard_granularity_column/)), 'model.shop.metricflow_time_spine');
  assert.equal(at(0), 'model.shop.metricflow_time_spine'); // "version: 2" -> first entry

  // Lineage: metrics hang off the semantic model, which hangs off the model.
  assert.ok(hasEdge(g, 'model.shop.orders', 'semantic_model.shop.orders_sm'));
  assert.ok(hasEdge(g, 'semantic_model.shop.orders_sm', 'metric.shop.revenue'));
  assert.ok(hasEdge(g, 'metric.shop.revenue', 'metric.shop.average_order_value'));
  // Shown by their dbt name, like models.
  assert.equal(g.nodes.find((n) => n.id === 'metric.shop.average_order_value')?.label, 'average_order_value');
});

test('columnAtCursor finds the output column on a SQL line', async () => {
  const { columnAtCursor } = await import('../src/core');
  const sql = fs.readFileSync(path.join(examples, 'shop/models/marts/customers.sql'), 'utf8').split('\n');
  const outputs = ['customer_id', 'full_name', 'email', 'segment', 'region', 'order_count', 'lifetime_value', 'first_order_date'];
  const at = (re: RegExp) => columnAtCursor(sql, sql.findIndex((l) => re.test(l)), outputs);
  assert.equal(at(/c\.customer_id,/), 'customer_id');
  assert.equal(at(/crm\.segment/), 'segment');
  assert.equal(at(/as lifetime_value,/), 'lifetime_value');
  assert.equal(at(/co\.first_order_date/), 'first_order_date');
  assert.equal(at(/^from /), undefined);
  assert.equal(at(/^left join/), undefined);
  assert.equal(at(/^select/), undefined);
  assert.equal(at(/config\(/), undefined);
  // Same name inside the CTE maps to the output column of that name.
  assert.equal(at(/sum\(amount\) as lifetime_value/), 'lifetime_value');
  // Not an output column.
  assert.equal(at(/^\s+customer_id,$/), 'customer_id');

  const multi = [
    'select',
    '    id,',
    '    case',
    "        when status = 'x' then 1",
    '        else 0',
    '    end as is_x,',
    '    amount * 2 doubled, -- implicit alias is not supported',
    '    "Quoted" as "quoted_name"',
    'from t',
  ];
  const outs = ['id', 'is_x', 'doubled', 'quoted_name'];
  assert.equal(columnAtCursor(multi, 1, outs), 'id');
  assert.equal(columnAtCursor(multi, 3, outs), 'is_x');
  assert.equal(columnAtCursor(multi, 2, outs), 'is_x');
  assert.equal(columnAtCursor(multi, 5, outs), 'is_x');
  assert.equal(columnAtCursor(multi, 7, outs), 'quoted_name');
  assert.equal(columnAtCursor(multi, 8, outs), undefined);
  assert.equal(columnAtCursor(multi, 1, ['other']), undefined);
});

test('yamlColumnAt finds the column entry under the cursor', async () => {
  const { yamlColumnAt } = await import('../src/core');
  const yml = fs.readFileSync(path.join(examples, 'shop/models/staging/schema.yml'), 'utf8').split('\n');
  const at = (re: RegExp, after = 0) => yamlColumnAt(yml, yml.findIndex((l, i) => i >= after && re.test(l)));
  assert.equal(at(/- name: customer_id/), 'customer_id');
  assert.equal(at(/description: Primary key/), 'customer_id');
  assert.equal(at(/tests: \[unique\]$/), 'customer_id');
  assert.equal(at(/description: First and last name/), 'full_name');
  assert.equal(at(/- name: status/), 'status');
  assert.equal(at(/- name: stg_customers/), undefined);
  assert.equal(at(/description: Cleaned orders/), undefined);
  assert.equal(at(/- name: stg_payments/), undefined);
  assert.equal(at(/^\s+columns:/), undefined);
});
