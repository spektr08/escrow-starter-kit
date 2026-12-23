const $ = selector => document.querySelector(selector);
const panel = $('#panel');
const detail = $('#detail');
const content = $('#content');
const url = new URL(location.href);
const historyPage = url.searchParams.has('orders');
const titles = {
  PENDING: 'Retry checkout', CREATED: 'Awaiting payment', FUNDED: 'Held in escrow',
  RELEASED: 'Seller paid', REFUNDED: 'Buyer refunded', CANCELLED: 'Cancelled',
  EXPIRED: 'Expired', DISPUTED: 'In dispute', RESOLVED: 'Dispute resolved',
};
let demo, prints, orders, selected, timer;
let busy = false;

const price = print => '<span class="price">' + (Number(print.amount) / 1e6).toFixed(2) + ' USDC</span>';
const thumb = print => '<img src="/' + print.id + '.svg" alt="' + print.color + ' art print">';
const summary = print => `<div class="summary">${thumb(print)}<div><strong>${print.title}</strong>
  <p>${print.artist}</p></div>${price(print)}</div>`;
const date = ms => new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

async function load() {
  const response = await fetch('/api/shop');
  if (!response.ok) throw new Error();
  const data = await response.json();
  demo = data.mode === 'demo';
  prints = data.prints;
  orders = data.orders;
}

function render() {
  $('#mode').disabled = false;
  $('#mode').textContent = demo ? 'Demo mode' : 'Base Sepolia';
  $(historyPage ? '#history' : '#shop').setAttribute('aria-current', 'page');
  $('#count').textContent = orders.length ? '(' + orders.length + ')' : '';
  if (historyPage) {
    content.innerHTML = `<div class="intro"><h1>My <em>orders</em></h1>
      <p>Recent orders from this browser. Open an order to check its escrow status.</p></div>` +
      (orders.length ? orders.map(order => `<button class="row" data-order="${order.id}">
        ${thumb(order.print)}<span><strong>${order.print.title}</strong><small>${date(order.created)}</small></span>
        ${price(order.print)}<span>${titles[order.status]} →</span></button>`).join('')
        : '<p>No orders yet.</p><a class="cta" href="/">Browse prints</a>');
    return;
  }
  content.innerHTML = `<div class="intro"><h1>Studio <em>prints</em></h1>
    <p>Explore the collection and try paying with escrow. ${demo ? 'Simulated payments, no wallet needed.' : 'Use test USDC on Base Sepolia.'}</p></div>
    <div class="gallery">${prints.map(print => `<article>
      <button class="art ${print.id}" data-buy="${print.id}" aria-label="Preview ${print.title}">${thumb(print)}</button>
      <div class="meta"><div><h2>${print.title}</h2><p>By ${print.artist}</p></div>${price(print)}</div>
      <button class="cta" data-buy="${print.id}" aria-label="Buy ${print.title} with escrow">Buy with escrow</button>
    </article>`).join('')}</div>`;
}

function show(title, html) {
  $('#error').textContent = '';
  detail.innerHTML = `<p class="eyebrow">${demo ? 'Simulation' : 'Base Sepolia · Test USDC'}</p>
    <h2 id="title">${title}</h2>${html}`;
  if (!panel.open) panel.showModal();
}

$('#mode').onclick = () => show('How it works', `<ol class="steps">
  <li>Choose a print and create an escrow order.</li>
  <li>${demo ? 'Simulate a payment without a wallet.' : 'Approve and fund with test USDC at hosted checkout.'}</li>
  <li>The shop checks the signed webhook before marking funds as held.</li>
  <li>Release the payment to the seller when you are happy with the print.</li></ol>
  <p class="sub">This is an example shop. No items ship and no real money changes hands.</p>
  <a class="action" href="https://github.com/spektr08/escrow-starter-kit">Get the starter kit ↗</a>`);

function review(print, id = crypto.randomUUID()) {
  show('Review order', `${summary(print)}
    <p>Payment stays in escrow until you release it or a refund or dispute settles the order.</p>
    <p class="sub">${demo ? 'Try the complete flow with simulated USDC. No wallet or physical delivery.' :
    'No items ship. Use a test wallet only. You have 7 days to fund and can request a buyer refund after 60 days.'}</p>
    <form>${demo ? '' : '<label>Shop access code<input type="password" autocomplete="off" required minlength="12"></label>'}
    <button class="action">${demo ? 'Create demo order' : 'Open hosted checkout ↗'}</button></form>`);
  detail.querySelector('form').onsubmit = e => {
    e.preventDefault();
    submit('/api/orders', { print: print.id, id, code: $('input')?.value });
  };
}

async function submit(path, input) {
  if (busy) return;
  busy = true;
  const button = detail.querySelector('.action');
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Working…';
  try {
    const res = await fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    if (!res.ok) {
      $('#error').textContent = ({
        403: 'Check your shop access code and allow cookies.',
        409: 'This order is already changing. Check My orders.',
        429: 'Please wait a minute before creating another order.',
      })[res.status] || 'Checkout unavailable. Retry this order or check the store configuration.';
      return;
    }
    const order = await res.json();
    orders = [order, ...orders.filter(o => o.id !== order.id)];
    render();
    if (path === '/api/orders' && order.checkoutUrl) location.assign(order.checkoutUrl);
    else showOrder(order);
  } catch {
    $('#error').textContent = 'Connection lost. Retry here to reuse the same order.';
  } finally {
    busy = false;
    button.textContent = label;
    button.disabled = false;
  }
}

function showOrder(order) {
  if (order.status === 'PENDING') return review(order.print, order.id);
  selected = order.id;
  clearTimeout(timer);
  const waiting = order.status === 'CREATED';
  const held = order.status === 'FUNDED';
  const steps = order.events.map(event => `<div class="line"><code>${event.type}</code><span>${date(event.at)}</span></div>`).join('');
  let actions = '';
  if (demo && waiting) actions = '<button class="action" data-next="FUNDED">Simulate payment</button>';
  if (demo && held) actions = '<button class="action" data-next="RELEASED">Simulate release</button><button class="cta" data-next="REFUNDED">Simulate refund</button>';
  show(titles[order.status], `${summary(order.print)}
    <div class="line">Order <code>#${order.id.slice(0, 8)}</code></div>
    <div class="line">Escrow <code>${order.escrowId.slice(0, 14)}…</code></div>
    <p class="sub">${demo ? 'Signed demo events' : 'Verified webhook events'}</p>
    ${steps || '<p class="sub">Waiting for a signed payment notification.</p>'}
    ${held ? '<p>The seller receives payment when you release it.</p>' : ''}
    ${actions || (demo ? '<a class="action" href="/?orders">View my orders</a>' : '')}`);
  if (demo) return;
  const link = waiting ? order.checkoutUrl : held ? order.releaseUrl : null;
  if (link) {
    const a = document.createElement('a');
    a.className = 'action';
    a.textContent = waiting ? 'Continue to checkout ↗' : 'Review release ↗';
    a.href = link;
    detail.append(a);
  }
  if (waiting || held || order.status === 'DISPUTED') {
    const note = document.createElement('p');
    note.className = 'sub';
    note.role = 'status';
    detail.append(note);
    async function poll() {
      if (!panel.open || selected !== order.id) return;
      try {
        await load();
        if (!panel.open || selected !== order.id) return;
        const latest = orders.find(o => o.id === selected);
        if (!latest) { note.textContent = 'Order unavailable. Check your browser session.'; return; }
        if (latest.status !== order.status) {
          render();
          return showOrder(latest);
        }
        note.textContent = 'Checking for updates automatically.';
      } catch { note.textContent = 'Connection lost. Retrying…'; }
      timer = setTimeout(poll, 5000);
    }
    timer = setTimeout(poll, 3000);
  }
}

content.onclick = e => {
  const data = e.target.closest('button')?.dataset;
  if (data?.buy) review(prints.find(p => p.id === data.buy));
  if (data?.order) showOrder(orders.find(o => o.id === data.order));
};
detail.onclick = e => {
  if (e.target.dataset.next) submit('/api/simulate', { id: selected, status: e.target.dataset.next });
};
$('.close').onclick = () => { if (!busy) panel.close(); };
panel.oncancel = e => { if (busy) e.preventDefault(); };
panel.onclose = () => {
  clearTimeout(timer);
  selected = null;
  detail.replaceChildren();
  history.replaceState(null, '', historyPage ? '/?orders' : '/');
};

load().then(() => {
  render();
  // A return link selects an existing order only. Never derive its status from the URL.
  const id = url.searchParams.get('order');
  const order = orders.find(o => o.id === id);
  if (order) showOrder(order);
  else if (id) show('Order unavailable', '<p>Open My orders in the browser you used for checkout.</p>');
}).catch(() => {
  content.innerHTML = '<p>Could not open the shop.</p><a class="cta" href="/">Try again</a>';
});
