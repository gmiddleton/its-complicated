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
