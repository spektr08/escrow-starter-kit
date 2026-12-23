import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const gateway = 'https://testnet.universal-escrow.xyz';
export const prints = [
  { id: 'sol', title: 'Solstice', artist: 'Alma Costa', amount: '1000000', color: 'Terracotta' },
  { id: 'tide', title: 'High Tide', artist: 'Kai Mori', amount: '1500000', color: 'Cobalt' },
  { id: 'grove', title: 'Grove', artist: 'Nora Ellis', amount: '2000000', color: 'Olive' },
];

export function configuration(env) {
  const { ESCROW_API_KEY: key, ESCROW_WEBHOOK_SECRET: secret, SELLER_WALLET: seller,
    SHOP_ACCESS_CODE: code, SHOP_ORIGIN, RAILWAY_PUBLIC_DOMAIN } = env;
  if (!key && !secret && !seller && !code) {
    return { mode: 'demo', secret: randomBytes(32).toString('hex') };
  }
  if (!/^esc_test_[A-Za-z0-9_-]+$/.test(key ?? '') || !secret?.trim() || !(code?.trim().length >= 12)
      || !/^0x[0-9a-f]{40}$/i.test(seller ?? '') || /^0x0{40}$/i.test(seller)) {
    throw new Error('Set a test key, endpoint secret, seller address and 12+ character shop access code together.');
  }
  const origin = SHOP_ORIGIN || (RAILWAY_PUBLIC_DOMAIN && 'https://' + RAILWAY_PUBLIC_DOMAIN);
  if (!origin || !URL.canParse(origin) || new URL(origin).protocol !== 'https:' || new URL(origin).origin !== origin) {
    throw new Error('Generate a Railway domain or set SHOP_ORIGIN to the HTTPS origin of this store.');
  }
  return { mode: 'testnet', key, secret, seller, code, origin };
}

// Save once before the network call. Retries reuse the dates, reference, price and key.
export function createBody(order, config) {
  const afterDays = days => new Date(order.created + days * 86_400_000).toISOString();
  return {
    externalReference: order.id, description: order.print.title + ' • Art print',
    amount: order.print.amount, currency: 'USDC', sellerWallet: config.seller,
    settlementMode: 'ESCROW', fundingDeadline: afterDays(7), expiresAt: afterDays(60),
    successUrl: config.origin + '/?order=' + order.id,
    cancelUrl: config.origin + '/?order=' + order.id,
  };
}

export async function createCheckout(order, config, request) {
  if (config.mode === 'demo') {
    return { escrowId: 'demo_' + order.id, org: 'demo', status: 'CREATED' };
  }
  const response = await request(gateway + '/v1/escrows', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.key,
      'Idempotency-Key': order.id },
    body: JSON.stringify(order.body),
  });
  if (!response.ok) throw new Error('Escrow creation failed');
  const e = await response.json();
  if (!/^esc_[A-Za-z0-9_-]+$/.test(e.id) || !e.organizationId || e.environment !== 'test'
      || e.chainId !== 84532 || e.settlementMode !== 'ESCROW' || e.token?.symbol !== 'USDC'
      || e.token.decimals !== 6 || e.amountAtomic !== order.body.amount || e.externalReference !== order.id
      || !e.parties?.some(p => p.type === 'SELLER' && p.walletAddress.toLowerCase() === order.body.sellerWallet.toLowerCase())
      || e.checkoutUrl !== gateway + '/checkout/' + e.id) {
    throw new Error('Invalid checkout response');
  }
  return { escrowId: e.id, org: e.organizationId, status: 'CREATED', checkoutUrl: e.checkoutUrl,
    releaseUrl: e.links?.release === e.checkoutUrl + '/release' ? e.links.release : undefined };
}

export function signature(secret, timestamp, raw) {
  return createHmac('sha256', secret).update(timestamp + '.').update(raw).digest();
}

export function verified(secret, header, raw) {
  const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(header ?? '');
  if (!match || Math.abs(Date.now() / 1000 - Number(match[1])) > 300) return false;
  return timingSafeEqual(signature(secret, match[1], raw), Buffer.from(match[2], 'hex'));
}

// A terminal delivery can arrive before the funded notification. Never move backwards.
const allowed = {
  CREATED: ['FUNDED', 'CANCELLED', 'EXPIRED', 'DISPUTED', 'RELEASED', 'REFUNDED', 'RESOLVED'],
  FUNDED: ['RELEASED', 'REFUNDED', 'DISPUTED', 'RESOLVED'],
  DISPUTED: ['RESOLVED', 'RELEASED', 'REFUNDED'],
};

export function applyEvent(order, event) {
  const d = event.data;
  if (typeof event.id !== 'string' || !event.id || event.organizationId !== order.org
      || d.organizationId !== order.org || d.escrowId !== order.escrowId || d.externalReference !== order.id
      || d.amountAtomic !== order.print.amount || d.chainId !== 84532 || d.test
      || (d.settlementMode && d.settlementMode !== 'ESCROW')) return false;
  if (!allowed[order.status]?.includes(d.status) || event.type !== 'escrow.' + d.status.toLowerCase()
      || order.events.some(previous => previous.id === event.id)) return false;
  order.status = d.status;
  order.events.push({ id: event.id, type: event.type, at: Date.now() });
  return true;
}
