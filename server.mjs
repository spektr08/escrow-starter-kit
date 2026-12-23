import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chownSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { applyEvent, configuration, createBody, createCheckout, prints, signature, verified } from './escrow.mjs';

const files = new Map([
  ['/', 'text/html'], ['/style.css', 'text/css'], ['/shop.js', 'text/javascript'],
  ...prints.map(p => ['/' + p.id + '.svg', 'image/svg+xml']),
].map(([path, mime]) => [path, {
  mime, bytes: readFileSync(new URL('./public' + (path === '/' ? '/index.html' : path), import.meta.url)),
}]));

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
function visible({ id, print, created, status, escrowId, events, checkoutUrl, releaseUrl }) {
  return { id, print, created, status, escrowId, events, checkoutUrl, releaseUrl };
}

export function shop(config, filename, request = fetch) {
  const db = new DatabaseSync(filename);
  db.exec(`CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, created INTEGER NOT NULL, details TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS by_owner ON orders(owner, created);`);
  const lookup = db.prepare('SELECT * FROM orders WHERE id=?');
  const save = order => db.prepare('UPDATE orders SET details=? WHERE id=?').run(JSON.stringify(order), order.id);
  const pending = new Set();

  function receive(raw, header) {
    if (!verified(config.secret, header, raw)) return 401;
    const event = JSON.parse(raw);
    const id = event?.data?.externalReference;
    if (event?.type === 'webhook.test' || event?.data?.test || typeof id !== 'string' || !uuid.test(id)) return 200;
    const row = lookup.get(id);
    if (!row) return 200; // unrelated order from the same merchant
    const order = JSON.parse(row.details);
    if (!order.escrowId) return 503; // ask for redelivery if checkout creation is still in flight
    if (applyEvent(order, event)) save(order);
    return 200;
  }

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    try {
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && path === '/health') return send(200, { ok: true });
      const file = files.get(path);
      if (req.method === 'GET' && file) {
        res.writeHead(200, { 'Content-Type': file.mime + '; charset=utf-8' });
        return res.end(file.bytes);
      }

      if (req.method === 'POST' && path === '/webhooks/escrow') {
        if (config.mode !== 'testnet') return send(404);
        const status = receive(await readBody(req), req.headers['escrow-signature']);
        return send(status, { received: status === 200 });
      }
      const session = /(?:^|; *)folio=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
      if (req.method === 'GET' && path === '/api/shop') {
        const token = session || randomBytes(32).toString('hex');
        if (!session) {
          const secure = config.origin || process.env.RAILWAY_PUBLIC_DOMAIN ? '; Secure' : '';
          res.setHeader('Set-Cookie', 'folio=' + token + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800' + secure);
        }
        const rows = db.prepare('SELECT details FROM orders WHERE owner=? ORDER BY created DESC LIMIT 50').all(hash(token));
        return send(200, { mode: config.mode, prints, orders: rows.map(row => visible(JSON.parse(row.details))) });
      }
      if (req.method !== 'POST' || !['/api/orders', '/api/simulate'].includes(path)) return send(404);
      // JSON-only, no CORS. Cross-origin forms must never create an order.
      if (!session || req.headers['content-type'] !== 'application/json'
          || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')
          || (config.origin && req.headers.origin !== config.origin)) return send(403);
      const input = JSON.parse(await readBody(req));
      if (typeof input?.id !== 'string' || !uuid.test(input.id)) return send(400);
      const owner = hash(session);
      const row = lookup.get(input.id);
      if (row && row.owner !== owner) return send(404);
      let order = row && JSON.parse(row.details);

      if (path === '/api/simulate') {
        if (config.mode !== 'demo' || !order) return send(404);
        if (!((order.status === 'CREATED' && input.status === 'FUNDED')
           || (order.status === 'FUNDED' && ['RELEASED', 'REFUNDED'].includes(input.status)))) return send(409);
        const raw = Buffer.from(JSON.stringify({
          id: randomUUID(), type: 'escrow.' + input.status.toLowerCase(), organizationId: order.org,
          data: { status: input.status, organizationId: order.org, escrowId: order.escrowId,
            externalReference: order.id, chainId: 84532, amountAtomic: order.print.amount },
        }));
        const time = Math.floor(Date.now() / 1000);
        receive(raw, 't=' + time + ',v1=' + signature(config.secret, time, raw).toString('hex'));
        return send(200, visible(JSON.parse(lookup.get(order.id).details)));
      }

      if (config.mode === 'testnet' && input.code !== config.code) return send(403);
      const print = prints.find(p => p.id === input.print);
      if (!print) return send(400);
      if (order && order.print.id !== print.id) return send(409);
      if (order?.escrowId) return send(200, visible(order));
      if (pending.has(input.id)) return send(409);
      if (!order) {
        if (config.mode === 'demo') {
          db.prepare('DELETE FROM orders WHERE created < ?').run(Date.now() - 86_400_000);
        }
        const recent = db.prepare('SELECT count(*) AS n FROM orders WHERE created > ?').get(Date.now() - 60_000);
        if (recent.n >= 60) return send(429);
        order = { id: input.id, created: Date.now(), print, status: 'PENDING', events: [] };
        if (config.mode === 'testnet') order.body = createBody(order, config);
        db.prepare('INSERT INTO orders VALUES (?, ?, ?, ?)').run(order.id, owner, order.created, JSON.stringify(order));
      }
      pending.add(order.id);
      try {
        Object.assign(order, await createCheckout(order, config, request));
        save(order);
        return send(201, visible(order));
      } catch {
        // Never return upstream error bodies, headers or credentials to the browser.
        return send(502);
      } finally {
        pending.delete(order.id);
      }
    } catch (error) {
      return send(error instanceof SyntaxError ? 400 : error instanceof RangeError ? 413 : 500);
    }
  });
  server.on('close', () => db.close());
  return server;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65_536) throw new RangeError('Request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = configuration(process.env);
  const dir = process.env.RAILWAY_VOLUME_MOUNT_PATH || 'data';
  mkdirSync(dir, { recursive: true });
  // Mounted volumes can be owned by root. Only initialize the dedicated Docker mount.
  if (process.getuid?.() === 0 && dir === '/app/data') {
    chownSync(dir, 1000, 1000);
    process.setgroups([]);
    process.setgid(1000);
    process.setuid(1000);
  }
  const port = Number(process.env.PORT || 3030);
  shop(config, join(dir, config.mode + '.sqlite')).listen(port, '0.0.0.0', () => {
    console.log('Folio (' + config.mode + ') listening on port ' + port);
  });
}
