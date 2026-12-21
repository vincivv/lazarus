'use strict';
// Northwind storefront. Plain browser JS, no dependencies.
(function () {
  const $ = (id) => document.getElementById(id);
  const money = (cents) => '$' + (cents / 100).toFixed(2);
  // Shows an amount exactly as the API returned it (dollars).
  const showTotal = (v) => '$' + (typeof v === 'number' ? v : NaN).toFixed(2);
  const FREE_SHIP = 7500;

  const state = { products: [], byId: new Map(), category: '', q: '', cart: new Map(), view: 'cart', order: null };
  try { for (const [id, qty] of JSON.parse(localStorage.getItem('nw.cart') || '[]')) state.cart.set(id, qty); } catch (_) { /* ignore */ }

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') el.className = v; else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (v !== false && v != null) el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
    return el;
  }

  /* ---------- search & catalog ---------- */
  let seq = 0, ctrl = null, debounce = 0, slowTimer = 0;

  function setStatus(text, cls) { const s = $('status'); s.textContent = text || ''; s.className = 'status' + (cls ? ' ' + cls : ''); }

  async function load() {
    const my = ++seq;
    if (ctrl) ctrl.abort();
    ctrl = new AbortController();
    const params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.category) params.set('category', state.category);
    $('spinner').hidden = false; $('searchHint').hidden = true; $('grid').classList.add('loading');
    clearTimeout(slowTimer);
    slowTimer = setTimeout(() => { if (my === seq) setStatus('Still searching…', 'warn'); }, 2500);
    const hardStop = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch('/api/products' + (params.toString() ? '?' + params : ''), { signal: ctrl.signal });
      const data = await res.json().catch(() => ({}));
      if (my !== seq) return;
      if (res.status === 400) { setStatus(data.message || 'That search is not valid.', 'err'); renderGrid([]); return; }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (!state.q && !state.category) { state.products = data.results; state.byId = new Map(data.results.map((p) => [p.id, p])); }
      for (const p of data.results) state.byId.set(p.id, p);
      renderGrid(data.results);
      setStatus(state.q ? `${data.count} result${data.count === 1 ? '' : 's'} for "${state.q}"` : `${data.count} products`);
    } catch (err) {
      if (my !== seq) return;
      setStatus(err.name === 'AbortError' ? 'Search timed out. Please try again.' : 'Search is unavailable right now.', 'err');
    } finally {
      clearTimeout(hardStop); clearTimeout(slowTimer);
      if (my === seq) { $('spinner').hidden = true; $('searchHint').hidden = false; $('grid').classList.remove('loading'); }
    }
  }

  function renderGrid(items) {
    const grid = $('grid');
    grid.replaceChildren(...items.map((p, i) => card(p, i)));
    $('empty').hidden = items.length > 0;
  }

  function card(p, i) {
    const btn = h('button', { class: 'add', onclick: () => { addToCart(p.id); btn.textContent = 'Added ✓'; btn.classList.add('done'); setTimeout(() => { btn.textContent = 'Add to cart'; btn.classList.remove('done'); }, 1100); } }, 'Add to cart');
    return h('article', { class: 'card', style: `animation-delay:${Math.min(i, 12) * 28}ms` },
      h('div', { class: `card__media hue-${p.category.toLowerCase()}` },
        p.badge && h('span', { class: 'badge' + (p.badge === 'New' ? ' badge--new' : '') }, p.badge),
        h('span', { class: 'card__emoji', 'aria-hidden': 'true' }, p.emoji)),
      h('div', { class: 'card__body' },
        h('span', { class: 'card__cat' }, p.category),
        h('h3', { class: 'card__title' }, p.name),
        h('p', { class: 'card__blurb' }, p.blurb),
        h('div', { class: 'card__foot' }, h('div', {}, h('span', { class: 'price' }, money(p.priceCents)), h('span', { class: 'rating' }, '★ ' + p.rating)), btn)));
  }

  function renderChips() {
    const cats = ['All', 'Audio', 'Charging', 'Footwear', 'Office', 'Outdoor', 'Kitchen'];
    $('chips').replaceChildren(...cats.map((c) => h('button', { class: 'chip' + ((c === 'All' ? '' : c) === state.category ? ' on' : ''), onclick: () => { state.category = c === 'All' ? '' : c; renderChips(); load(); } }, c)));
  }

  $('q').addEventListener('input', (e) => { clearTimeout(debounce); debounce = setTimeout(() => { state.q = e.target.value.trim(); load(); }, 140); });
  $('searchForm').addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(debounce); state.q = $('q').value.trim(); load(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); $('q').focus(); }
    if (e.key === 'Escape') { closeDrawer(); closeModal(); }
  });

  /* ---------- cart ---------- */
  function persist() { localStorage.setItem('nw.cart', JSON.stringify([...state.cart])); }
  function cartTotals() {
    let sub = 0;
    for (const [id, qty] of state.cart) { const p = state.byId.get(id); if (p) sub += p.priceCents * qty; }
    const ship = sub === 0 || sub >= FREE_SHIP ? 0 : 699;
    const tax = Math.round(sub * 0.085);
    return { sub, ship, tax, total: sub + ship + tax };
  }
  function addToCart(id) {
    state.cart.set(id, Math.min(20, (state.cart.get(id) || 0) + 1));
    persist(); updateBadge(); $('cartBtn').classList.remove('bump'); void $('cartBtn').offsetWidth; $('cartBtn').classList.add('bump');
    if (isOpen()) renderDrawer();
  }
  function setQty(id, qty) { if (qty <= 0) state.cart.delete(id); else state.cart.set(id, Math.min(20, qty)); persist(); updateBadge(); renderDrawer(); }
  function updateBadge() { let n = 0; for (const q of state.cart.values()) n += q; $('cartCount').textContent = n; }

  const isOpen = () => $('drawer').classList.contains('open');
  function openDrawer(view) { state.view = view || 'cart'; renderDrawer(); $('scrim').hidden = false; $('drawer').classList.add('open'); $('drawer').setAttribute('aria-hidden', 'false'); }
  function closeDrawer() { $('drawer').classList.remove('open'); $('drawer').setAttribute('aria-hidden', 'true'); $('scrim').hidden = true; }
  $('cartBtn').addEventListener('click', () => openDrawer('cart'));
  $('closeDrawer').addEventListener('click', closeDrawer);
  $('scrim').addEventListener('click', closeDrawer);

  function renderDrawer() {
    const body = $('drawerBody');
    if (state.view === 'done') { $('drawerTitle').textContent = 'Order placed'; return renderDone(body); }
    if (state.view === 'checkout') { $('drawerTitle').textContent = 'Checkout'; return renderCheckout(body); }
    $('drawerTitle').textContent = 'Your cart';
    if (!state.cart.size) { body.replaceChildren(h('div', { class: 'cart-empty' }, h('div', {}, '🛒'), h('p', {}, 'Your cart is empty.'))); return; }
    const t = cartTotals();
    const left = Math.max(0, FREE_SHIP - t.sub);
    body.replaceChildren(
      ...[...state.cart].map(([id, qty]) => {
        const p = state.byId.get(id); if (!p) return null;
        return h('div', { class: 'line' },
          h('div', { class: `line__img hue-${p.category.toLowerCase()}` }, p.emoji),
          h('div', {}, h('div', { class: 'line__name' }, p.name), h('div', { class: 'line__unit' }, money(p.priceCents)),
            h('div', { class: 'qty' }, h('button', { onclick: () => setQty(id, qty - 1), 'aria-label': 'Decrease' }, '−'), h('span', {}, qty), h('button', { onclick: () => setQty(id, qty + 1), 'aria-label': 'Increase' }, '+'))),
          h('div', { class: 'line__sum' }, money(p.priceCents * qty)));
      }),
      h('div', { class: 'freebar' }, h('i', { style: `width:${Math.min(100, (t.sub / FREE_SHIP) * 100)}%` })),
      h('div', { class: 'freebar__txt' }, left ? `${money(left)} away from free shipping` : 'You unlocked free shipping 🎉'),
      totalsBox(t),
      h('button', { class: 'btn btn--primary btn--block', onclick: () => openDrawer('checkout') }, 'Checkout · ' + money(t.total)));
  }

  function totalsBox(t) {
    return h('div', { class: 'totals' },
      h('div', {}, h('span', {}, 'Subtotal'), h('span', {}, money(t.sub))),
      h('div', {}, h('span', {}, 'Shipping'), h('span', {}, t.ship ? money(t.ship) : 'Free')),
      h('div', {}, h('span', {}, 'Tax'), h('span', {}, money(t.tax))),
      h('div', { class: 'grand' }, h('span', {}, 'Total'), h('span', {}, money(t.total))));
  }

  /* ---------- checkout ---------- */
  function renderCheckout(body) {
    const t = cartTotals();
    const err = h('div', { class: 'errbox', hidden: true });
    const f = {
      email: h('input', { type: 'email', placeholder: 'you@example.com', autocomplete: 'email', required: true }),
      name: h('input', { placeholder: 'Name on card', autocomplete: 'cc-name', required: true }),
      num: h('input', { placeholder: '4242 4242 4242 4242', inputmode: 'numeric', autocomplete: 'cc-number', maxlength: '19', required: true }),
      exp: h('input', { placeholder: 'MM / YY', autocomplete: 'cc-exp', maxlength: '7', required: true }),
      cvc: h('input', { placeholder: 'CVC', inputmode: 'numeric', autocomplete: 'cc-csc', maxlength: '4', required: true }),
    };
    f.num.addEventListener('input', () => { f.num.value = f.num.value.replace(/\D/g, '').slice(0, 16).replace(/(.{4})/g, '$1 ').trim(); });
    f.exp.addEventListener('input', () => { const d = f.exp.value.replace(/\D/g, '').slice(0, 4); f.exp.value = d.length > 2 ? d.slice(0, 2) + ' / ' + d.slice(2) : d; });
    const field = (label, input) => h('label', { class: 'field' }, label, input);
    const submit = h('button', { class: 'btn btn--primary btn--block', type: 'submit' }, 'Pay ' + money(t.total));
    const form = h('form', { class: 'form', novalidate: true, onsubmit: async (e) => {
      e.preventDefault();
      const digits = f.num.value.replace(/\D/g, '');
      if (!/^\S+@\S+\.\S+$/.test(f.email.value)) return fail('Enter a valid email address.');
      if (digits.length < 13 || !f.name.value.trim() || f.cvc.value.length < 3 || f.exp.value.length < 7) return fail('Check your card details.');
      err.hidden = true; submit.disabled = true; submit.textContent = 'Processing…';
      try {
        const res = await fetch('/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
          email: f.email.value.trim(), items: [...state.cart].map(([id, qty]) => ({ id, qty })),
          card: { last4: digits.slice(-4), token: 'tok_' + Math.random().toString(36).slice(2, 12) } }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error === 'card_declined' ? 'Your card was declined.' : data.error === 'payment_unavailable' ? 'Payments are temporarily unavailable. You were not charged.' : 'We could not place your order. Please try again.');
        state.order = { ...data, email: f.email.value.trim(), lines: [...state.cart].map(([id, qty]) => ({ p: state.byId.get(id), qty })), last4: digits.slice(-4) };
        state.cart.clear(); persist(); updateBadge(); state.view = 'done'; renderDrawer();
      } catch (e2) { fail(e2.message); }
      function fail(msg) { err.textContent = msg; err.hidden = false; submit.disabled = false; submit.textContent = 'Pay ' + money(t.total); }
    } },
      err, field('Email', f.email), field('Name on card', f.name), field('Card number', f.num),
      h('div', { class: 'row' }, field('Expiry', f.exp), field('CVC', f.cvc)), totalsBox(t), submit,
      h('p', { class: 'fine' }, '🔒 Encrypted and processed by PayGate. Use any test card, e.g. 4242 4242 4242 4242.'));
    body.replaceChildren(h('button', { class: 'back', onclick: () => openDrawer('cart') }, '← Back to cart'), form);
    f.email.focus();
  }

  function renderDone(body) {
    const o = state.order;
    body.replaceChildren(h('div', { class: 'sx' },
      h('div', { class: 'sx__check' }, svgCheck()),
      h('h3', {}, 'Thank you!'),
      h('p', { class: 'fine' }, `Confirmation sent to ${o.email}`),
      h('dl', { class: 'ticket' },
        h('div', {}, h('dt', {}, 'Order'), h('dd', {}, o.orderId)),
        h('div', {}, h('dt', {}, 'Status'), h('dd', {}, String(o.status))),
        h('div', {}, h('dt', {}, 'Items'), h('dd', {}, o.lines.reduce((n, l) => n + l.qty, 0))),
        h('div', {}, h('dt', {}, 'Card'), h('dd', {}, '•••• ' + o.last4)),
        h('div', { class: 'big' }, h('dt', {}, 'Total charged'), h('dd', { id: 'orderTotal' }, showTotal(o.total)))),
      h('button', { class: 'btn btn--primary btn--block', onclick: closeDrawer }, 'Continue shopping')));
  }
  function svgCheck() {
    const ns = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(ns, 'svg'); s.setAttribute('viewBox', '0 0 24 24');
    const p = document.createElementNS(ns, 'path'); p.setAttribute('d', 'M5 12.5l4.5 4.5L19 7.5'); s.append(p); return s;
  }

  /* ---------- receipt lookup ---------- */
  const closeModal = () => { $('modal').hidden = true; };
  $('receiptLink').addEventListener('click', () => { $('modal').hidden = false; $('receiptFile').focus(); });
  $('closeModal').addEventListener('click', closeModal);
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) closeModal(); });
  $('receiptForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = $('receiptText'); out.textContent = 'Looking up…';
    try {
      const res = await fetch('/api/receipt?file=' + encodeURIComponent($('receiptFile').value.trim()));
      out.textContent = res.ok ? await res.text() : res.status === 404 ? 'No receipt found with that name.' : 'Could not load that receipt.';
    } catch (_) { out.textContent = 'Receipt lookup is unavailable right now.'; }
  });

  renderChips(); updateBadge(); load().then(() => { if (state.cart.size) renderDrawer(); });
})();
