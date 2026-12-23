import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { configuration } from '../escrow.mjs';
import { shop } from '../server.mjs';

const env = {
  SHOP_ORIGIN: 'https://folio.example.com', SHOP_ACCESS_CODE: randomUUID(),
  ESCROW_API_KEY: 'esc_test_' + randomUUID(), ESCROW_WEBHOOK_SECRET: randomUUID(),
  SELLER_WALLET: '0x' + 'ab'.repeat(20),
};
const sandbox = configuration(env);
const example = () => ({ id: randomUUID(), print: 'tide', code: sandbox.code });
const host = 'https://testnet.universal-escrow.xyz';
function checkout(body, overrides) {
  const id = 'esc_' + body.externalReference;
  const checkoutUrl = host + '/checkout/' + id;
  return Response.json({
    id, organizationId: 'org_shop', chainId: 84532, settlementMode: 'ESCROW',
    amountAtomic: body.amount, token: { symbol: 'USDC', decimals: 6 }, environment: 'test',
    parties: [{ type: 'SELLER', walletAddress: body.sellerWallet }], externalReference: body.externalReference,
    checkoutUrl, links: { release: checkoutUrl + '/release' }, ...overrides,
  });
}

async function start(t, config = sandbox, request = (_url, options) => checkout(JSON.parse(options.body)),
                     file = ':memory:', existing) {
  const server = shop(config, file, request).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const close = () => new Promise(resolve => server.close(resolve));
  t.after(() => server.listening && close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const first = await fetch(origin + '/api/shop');
  const cookie = existing ?? first.headers.get('set-cookie').split(';')[0];
  const get = () => fetch(origin + '/api/shop', { headers: { cookie } }).then(r => r.json());
  const post = (data, path = '/api/orders', headers = {}) => fetch(origin + path, {
    method: 'POST', body: JSON.stringify(data),
    headers: { cookie, 'content-type': 'application/json', origin: env.SHOP_ORIGIN, ...headers },
  });
  const sign = (raw, time = Math.floor(Date.now() / 1000)) =>
    't=' + time + ',v1=' + createHmac('sha256', sandbox.secret).update(time + '.' + raw).digest('hex');
  const webhook = (event, header = sign(JSON.stringify(event))) =>
    post(event, '/webhooks/escrow', { 'Escrow-Signature': header });
  return { origin, post, get, webhook, sign, close, cookie };
}

test('fails closed on live keys, incomplete configuration or unsafe merchant origins', () => {
  assert.equal(configuration({}).mode, 'demo');
  for (const changes of [{ ESCROW_API_KEY: 'esc_live_' + randomUUID() }, { SELLER_WALLET: '0x' + '0'.repeat(40) },
    { ESCROW_WEBHOOK_SECRET: '' }, { SHOP_ACCESS_CODE: '' }, { SHOP_ORIGIN: 'http://example.com' },
    { SHOP_ORIGIN: 'https://example.com/path' }]) assert.throws(() => configuration({ ...env, ...changes }));
  assert.equal(configuration({ ...env, SHOP_ORIGIN: '', RAILWAY_PUBLIC_DOMAIN: 'kit.up.railway.app' }).origin,
    'https://kit.up.railway.app');
});

test('demo runs without network access, persists both outcomes, isolates sessions and rejects replays', async t => {
  const app = await start(t, configuration({}), () => assert.fail('network'));
  for (const status of ['RELEASED', 'REFUNDED']) {
    const { id, print } = example();
    const simulate = status => app.post({ id, status }, '/api/simulate');
    const order = await (await app.post({ id, print })).json();
    assert.equal(order.status, 'CREATED');
    assert.equal((await simulate(status)).status, 409);
    assert.equal((await simulate('FUNDED')).status, 200);
    assert.equal((await simulate(status)).status, 200);
    assert.equal((await simulate('FUNDED')).status, 409);
    assert.equal((await (await app.post({ id, print })).json()).status, status);
    assert.equal((await app.post({ id, print: 'sol' })).status, 409);
    assert.equal((await app.post({ id, print }, '/api/orders', { cookie: 'folio=' + '0'.repeat(64) })).status, 404);
  }
  assert.equal((await app.get()).orders.length, 2);
  assert.deepEqual((await (await fetch(app.origin + '/api/shop')).json()).orders, []);
  assert.equal((await app.webhook({})).status, 404);
  assert.equal((await fetch(app.origin + '/.env')).status, 404);
  assert.equal((await fetch(app.origin + '/health')).status, 200);
});

test('testnet requires access, locks price and seller, retries an identical request across a restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'folio-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'orders.sqlite');
  const calls = [];
  const fake = async (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1) throw Error('Lost response ' + sandbox.key);
    return checkout(JSON.parse(options.body));
  };
  const app = await start(t, sandbox, fake, file);
  const input = { ...example(), amount: '1', sellerWallet: 'untrusted' };
  assert.equal((await app.post({ ...input, code: '' })).status, 403);
  assert.equal((await app.post(input, '/api/orders', { origin: 'https://other.example' })).status, 403);
  assert.equal((await app.post(input, '/api/simulate')).status, 404);
  const failure = await app.post(input);
  assert.equal(failure.status, 502);
  assert.ok(!(await failure.text()).includes(sandbox.key));
  await app.close();
  const retry = await start(t, sandbox, fake, file, app.cookie);
  const result = await (await retry.post(input)).json();
  assert.equal(result.checkoutUrl, host + '/checkout/' + result.escrowId);
  assert.equal(result.releaseUrl, result.checkoutUrl + '/release');
  assert.equal((await retry.post(input)).status, 200);
  assert.equal(calls.length, 2);
  const { url, options } = calls[1];
  assert.equal(url, host + '/v1/escrows');
  assert.equal(options.headers.Authorization, 'Bearer ' + sandbox.key);
  assert.equal(options.headers['Idempotency-Key'], input.id);
  assert.equal(options.redirect, 'error');
  assert.equal(options.body, calls[0].options.body);
  const body = JSON.parse(options.body);
  assert.equal(body.sellerWallet, sandbox.seller);
  assert.equal(body.amount, '1500000');
  assert.equal(body.successUrl, sandbox.origin + '/?order=' + input.id);
  for (const secret of [sandbox.secret, sandbox.code, sandbox.key])
    assert.ok(!JSON.stringify(await retry.get()).includes(secret));
});

test('rejects a different checkout host, amount, network or seller', async t => {
  for (const overrides of [{ checkoutUrl: 'https://other.example' }, { amountAtomic: '9' },
    { chainId: 8453 }, { parties: [] }]) {
    const app = await start(t, sandbox, (_url, options) => checkout(JSON.parse(options.body), overrides));
    assert.equal((await app.post(example())).status, 502);
    assert.equal((await app.get()).orders[0].status, 'PENDING');
  }
});

test('checks raw bytes and timestamp, matches order and amount, ignores tests, duplicates and stale states', async t => {
  const app = await start(t);
  const order = await (await app.post(example())).json();
  const event = status => ({
    id: randomUUID(), organizationId: 'org_shop', type: 'escrow.' + status.toLowerCase(),
    data: { organizationId: 'org_shop', chainId: 84532, externalReference: order.id,
      escrowId: order.escrowId, amountAtomic: order.print.amount, status },
  });
  const funded = event('FUNDED');
  const raw = JSON.stringify(funded);
  for (const invalid of ['invalid', app.sign(raw + ' '), app.sign(raw, 0), app.sign(raw, 9999999999)]) {
    assert.equal((await app.webhook(funded, invalid)).status, 401);
  }
  assert.equal((await app.webhook({ type: 'webhook.test', data: { test: true } })).status, 200);
  for (const change of [{ amountAtomic: '1' }, { organizationId: 'other' }, { externalReference: randomUUID() },
    { chainId: 8453 }, { test: true }, { escrowId: 'esc_other' }, { status: 'RELEASED' }]) {
    await app.webhook({ ...funded, data: { ...funded.data, ...change } });
  }
  await fetch(app.origin + '/?order=' + order.id + '&status=FUNDED', { headers: { cookie: app.cookie } });
  assert.equal((await app.get()).orders[0].status, 'CREATED');
  await app.webhook(funded);
  await app.webhook(funded);
  await app.webhook({ ...event('RELEASED'), id: funded.id });
  assert.equal((await app.get()).orders[0].status, 'FUNDED');
  await app.webhook(event('REFUNDED'));
  await app.webhook(event('FUNDED'));
  const final = (await app.get()).orders[0];
  assert.equal(final.status, 'REFUNDED');
  assert.deepEqual(final.events.map(e => e.type), ['escrow.funded', 'escrow.refunded']);
});
