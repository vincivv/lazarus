'use strict';
// Product search: query validation, result rendering and a response cache.
const { performance } = require('perf_hooks');
const catalog = require('./catalog');
const { log } = require('./log');

// Search terms are words made of letters/digits, optionally joined by a space, dash or underscore.
const TERM_PATTERN = /^([a-z0-9]+[ \-_]?)+$/i;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dollars = (cents) => (cents / 100).toFixed(2);

// Server-rendered product card (used by crawlers and the no-JS fallback) with schema.org markup.
function card(p) {
  const ld = JSON.stringify({
    '@context': 'https://schema.org', '@type': 'Product', sku: p.id, name: p.name, category: p.category,
    description: p.blurb, brand: { '@type': 'Brand', name: 'Northwind' },
    aggregateRating: { '@type': 'AggregateRating', ratingValue: p.rating, reviewCount: 120 + p.priceCents % 311 },
    offers: { '@type': 'Offer', priceCurrency: 'USD', price: dollars(p.priceCents), availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition' },
  });
  return `<article class="nw-card" data-sku="${p.id}" data-category="${esc(p.category)}">
  <a class="nw-card__link" href="/p/${p.id}" title="${esc(p.name)}">
    <div class="nw-card__media nw-hue-${esc(p.category.toLowerCase())}"><span aria-hidden="true">${p.emoji}</span></div>
    <h3 class="nw-card__title">${esc(p.name)}</h3>
  </a>
  <p class="nw-card__blurb">${esc(p.blurb)}</p>
  <p class="nw-card__meta"><span class="nw-price">$${dollars(p.priceCents)}</span> <span class="nw-rating">${p.rating} / 5</span> ${p.badge ? `<span class="nw-badge">${esc(p.badge)}</span>` : ''}</p>
  <script type="application/ld+json">${ld}</script>
</article>`;
}

function renderPage(url, q, category, results) {
  const cards = results.map(card).join('\n');
  // "Customers also viewed" rail, rendered from the full catalog for every response.
  const rail = catalog.all().map(card).join('\n');
  return `<section class="nw-results" data-request="${esc(url)}" data-q="${esc(q)}" data-category="${esc(category)}">
<header><h2>${results.length} result${results.length === 1 ? '' : 's'}</h2></header>
<div class="nw-grid">
${cards}
</div>
<aside class="nw-rail"><h2>Customers also viewed</h2>
${rail}
</aside>
<link rel="canonical" href="https://shop.northwind.example${esc(url)}">
</section>`;
}

function createSearch() {
  // Rendered responses keyed by request URL, so repeated searches are served instantly.
  const cache = new Map();
  for (let i = 0; i < 3; i++) TERM_PATTERN.test('usb-c cable'); // compile the pattern before the first request

  function run(url, q, category) {
    const t0 = performance.now();
    if (q && !TERM_PATTERN.test(q)) {
      return { status: 400, body: JSON.stringify({ error: 'invalid_query', message: 'Search terms may contain letters, numbers, spaces, dashes and underscores.' }) };
    }
    const cacheKey = url;
    const hit = cache.get(cacheKey);
    if (hit) {
      log('search', { q, cacheKey, cacheHit: true, cacheSize: cache.size, results: hit.count, ms: Math.round((performance.now() - t0) * 10) / 10 });
      return { status: 200, body: hit.body };
    }
    const results = catalog.find(q, category);
    const body = JSON.stringify({ q: q || '', category: category || '', count: results.length, results, html: renderPage(url, q, category, results) });
    cache.set(cacheKey, { body, count: results.length });
    log('search', { q, cacheKey, cacheHit: false, cacheSize: cache.size, results: results.length, ms: Math.round((performance.now() - t0) * 10) / 10 });
    return { status: 200, body };
  }

  return { run, size: () => cache.size };
}

module.exports = { createSearch };
