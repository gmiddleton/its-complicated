import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { ColumnContext, ColumnLineage, ColumnNodeInfo, columnContextFromManifest, isCompiledManifest } from '../src/columnLineage';

const examples = path.resolve(__dirname, '..', '..', 'examples');
const load = (p: string) => JSON.parse(fs.readFileSync(path.join(examples, p), 'utf8'));
const shop = load('shop/target/manifest.json');

function shopLineage() {
  return new ColumnLineage({
    ...columnContextFromManifest(shop),
    readSeed: (n) => fs.readFileSync(path.join(examples, 'shop', n.originalFilePath!), 'utf8'),
  });
}
const deps = (cl: ColumnLineage, id: string) =>
  Object.fromEntries(cl.get(id).columns.map((c) => [c.name, c.deps.map((d) => `${d.node}.${d.column}`).sort()]));

test('detects compiled vs parse-only manifests', () => {
  assert.equal(isCompiledManifest(shop), true);
  assert.equal(isCompiledManifest(load('finance/build/manifest.json')), false);
});

test('traces columns through CTEs, aggregates and joins', () => {
  const cl = shopLineage();
  assert.equal(cl.get('model.shop.customers').status, 'parsed');
  assert.deepEqual(deps(cl, 'model.shop.customers'), {
    customer_id: ['model.shop.stg_customers.customer_id'],
    full_name: ['model.shop.stg_customers.full_name'],
    email: ['model.shop.stg_customers.email'],
    segment: ['model.shop.stg_crm_customers.segment'],
    region: ['model.shop.stg_crm_customers.region'],
    order_count: ['model.shop.orders.order_id'],
    lifetime_value: ['model.shop.orders.amount'],
    first_order_date: ['model.shop.orders.order_date'],
  });
  assert.deepEqual(deps(cl, 'model.shop.orders').amount, ['model.shop.stg_payments.amount_usd']);
  assert.deepEqual(deps(cl, 'model.shop.stg_crm_customers').customer_id, ['source.shop.crm.customers.id']);
  assert.deepEqual(deps(cl, 'model.shop.stg_customers').full_name, [
    'source.shop.raw.customers.first_name',
    'source.shop.raw.customers.last_name',
  ]);
});

test('expands select * from upstream columns', () => {
  const cl = shopLineage();
  const snap = cl.get('snapshot.shop.customers_snapshot');
  assert.equal(snap.status, 'parsed');
  assert.deepEqual(
    snap.columns.map((c) => c.name),
    ['customer_id', 'first_name', 'last_name', 'full_name', 'email'],
  );
});

test('lists seed, source and python model columns without lineage', () => {
  const cl = shopLineage();
  assert.equal(cl.get('seed.shop.raw_payments').status, 'listed');
  assert.deepEqual(cl.get('seed.shop.raw_payments').columns.map((c) => c.name), ['id', 'order_id', 'payment_method', 'amount']);
  assert.deepEqual(cl.get('source.shop.crm.accounts').columns.map((c) => c.name), ['id', 'account_manager', 'region']);
  assert.match(cl.get('model.shop.order_items').message ?? '', /Python/);
});

function synthetic(sql: Record<string, string>, upstream: Record<string, string[]>): ColumnLineage {
  const nodes = new Map<string, ColumnNodeInfo>();
  for (const [name, cols] of Object.entries(upstream)) {
    nodes.set(`source.p.s.${name}`, {
      id: `source.p.s.${name}`, resourceType: 'source', name, packageName: 'p', documentedColumns: cols,
      identifier: name, schema: 'raw', sourceName: 's', dependsOn: [],
    });
  }
  for (const [name, code] of Object.entries(sql)) {
    nodes.set(`model.p.${name}`, {
      id: `model.p.${name}`, resourceType: 'model', name, packageName: 'p', language: 'sql', compiledCode: code,
      documentedColumns: [], identifier: name, schema: 'analytics', dependsOn: [...nodes.keys()],
    });
  }
  const ctx: ColumnContext = { adapterType: 'postgres', nodes };
  return new ColumnLineage(ctx);
}

test('handles UNION, sub-queries, qualified stars and unqualified columns in joins', () => {
  const cl = synthetic(
    {
      u: `select id, amount from raw.a union all select id, total as amount from raw.b`,
      sub: `select x.id, x.doubled from (select id, amount * 2 as doubled from raw.a) x`,
      star: `select a.*, b.total from raw.a a join raw.b b on a.id = b.id`,
      unq: `select amount, total, a.id from raw.a a join raw.b b on a.id = b.id`,
      lit: `select 1 as one, current_date as today, count(*) as n from raw.a`,
    },
    { a: ['id', 'amount'], b: ['id', 'total'] },
  );
  assert.deepEqual(deps(cl, 'model.p.u'), {
    id: ['source.p.s.a.id', 'source.p.s.b.id'],
    amount: ['source.p.s.a.amount', 'source.p.s.b.total'],
  });
  assert.deepEqual(deps(cl, 'model.p.sub'), { id: ['source.p.s.a.id'], doubled: ['source.p.s.a.amount'] });
  assert.deepEqual(deps(cl, 'model.p.star'), {
    id: ['source.p.s.a.id'],
    amount: ['source.p.s.a.amount'],
    total: ['source.p.s.b.total'],
  });
  assert.deepEqual(deps(cl, 'model.p.unq'), {
    amount: ['source.p.s.a.amount'],
    total: ['source.p.s.b.total'],
    id: ['source.p.s.a.id'],
  });
  assert.deepEqual(deps(cl, 'model.p.lit'), { one: [], today: [], n: [] });
});

test('reports models that are not compiled or cannot be parsed', () => {
  const cl = synthetic({ bad: 'select from where' }, { a: ['id'] });
  const r = cl.get('model.p.bad');
  assert.notEqual(r.status, 'parsed');
  assert.match(r.message ?? '', /Could not parse SQL/);
  const ctx = columnContextFromManifest(shop);
  ctx.nodes.get('model.shop.orders')!.compiledCode = undefined;
  assert.match(new ColumnLineage(ctx).get('model.shop.orders').message ?? '', /Not compiled/);
});

function undocumented(): ColumnLineage {
  const nodes = new Map<string, ColumnNodeInfo>();
  const add = (id: string, extra: Partial<ColumnNodeInfo>) => {
    const name = id.split('.').pop()!;
    nodes.set(id, {
      id, name, packageName: 'p', documentedColumns: [], identifier: name, dependsOn: [], resourceType: 'model', ...extra,
    } as ColumnNodeInfo);
  };
  add('source.p.raw.orders', { resourceType: 'source', schema: 'raw', sourceName: 'raw' });
  add('source.p.raw.customers', { resourceType: 'source', schema: 'raw', sourceName: 'raw' });
  add('model.p.stg_orders', { language: 'sql', compiledCode: 'select * from raw.orders', dependsOn: ['source.p.raw.orders'] });
  add('model.p.stg_cte', {
    language: 'sql',
    compiledCode: 'with src as (select * from raw.orders) select id as order_id, status from src',
    dependsOn: ['source.p.raw.orders'],
  });
  add('model.p.fct', {
    language: 'sql',
    compiledCode: 'select o.id as order_id, o.amount * 2 as doubled, o.status from stg_orders o',
    dependsOn: ['model.p.stg_orders'],
  });
  add('model.p.joined', {
    language: 'sql',
    compiledCode: 'select order_id, doubled, region from fct join raw.customers c on c.id = fct.order_id',
    dependsOn: ['model.p.fct', 'source.p.raw.customers'],
  });
  add('model.p.broken', {
    language: 'sql',
    compiledCode: 'select from where',
    dependsOn: ['source.p.raw.orders'],
  });
  add('model.p.after_broken', {
    language: 'sql',
    compiledCode: 'select b.total from broken b',
    dependsOn: ['model.p.broken'],
  });
  return new ColumnLineage({ adapterType: 'postgres', nodes });
}

test('infers columns of undocumented sources and select * models from downstream usage', () => {
  const cl = undocumented();
  const src = cl.get('source.p.raw.orders');
  assert.equal(src.status, 'listed');
  assert.deepEqual(src.columns.map((c) => c.name).sort(), ['amount', 'id', 'status']);
  assert.ok(src.columns.every((c) => c.inferred));
  assert.match(src.message ?? '', /inferred/i);

  // select * from the undocumented source: columns used downstream, traced to the source.
  assert.deepEqual(deps(cl, 'model.p.stg_orders'), {
    id: ['source.p.raw.orders.id'],
    amount: ['source.p.raw.orders.amount'],
    status: ['source.p.raw.orders.status'],
  });
  assert.ok(cl.get('model.p.stg_orders').columns.every((c) => c.inferred));
  // CTE that is select * from the source.
  assert.deepEqual(deps(cl, 'model.p.stg_cte'), { order_id: ['source.p.raw.orders.id'], status: ['source.p.raw.orders.status'] });
  // End-to-end chain: fct.doubled <- stg_orders.amount <- raw.orders.amount.
  assert.deepEqual(deps(cl, 'model.p.fct').doubled, ['model.p.stg_orders.amount']);
});

test('unqualified column in a join with one undocumented source is attributed to it', () => {
  const cl = undocumented();
  assert.deepEqual(deps(cl, 'model.p.joined'), {
    order_id: ['model.p.fct.order_id'],
    doubled: ['model.p.fct.doubled'],
    region: ['source.p.raw.customers.region'],
  });
  assert.deepEqual(cl.get('source.p.raw.customers').columns.map((c) => c.name).sort(), ['id', 'region']);
});

test('a model whose SQL cannot be parsed gets column names from downstream usage', () => {
  const r = undocumented().get('model.p.broken');
  assert.deepEqual(r.columns.map((c) => c.name), ['total']);
  assert.match(r.message ?? '', /Could not parse SQL/);
});

test('results do not depend on which node is asked for first', () => {
  const snapshot = (cl: ColumnLineage) =>
    JSON.stringify(['source.p.raw.orders', 'model.p.stg_orders', 'model.p.fct', 'model.p.joined'].map((id) => cl.get(id)));
  const a = undocumented();
  a.get('model.p.joined');
  const b = undocumented();
  b.get('source.p.raw.orders');
  assert.equal(snapshot(a), snapshot(b));
});
