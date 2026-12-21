'use strict';
// Product catalog and cart pricing.

const PRODUCTS = [
  { id: 'p-100', name: 'Aurora Wireless Headphones', category: 'Audio', priceCents: 12900, emoji: '🎧', badge: 'Best seller', rating: 4.8, tags: 'bluetooth over-ear noise cancelling', blurb: '40-hour battery, adaptive noise cancelling, multipoint pairing.' },
  { id: 'p-101', name: 'Pocket Bluetooth Speaker', category: 'Audio', priceCents: 5900, emoji: '🔊', badge: '', rating: 4.5, tags: 'portable speaker waterproof', blurb: 'IP67 body, 360° sound that fits in a jacket pocket.' },
  { id: 'p-102', name: 'Studio Earbuds Pro', category: 'Audio', priceCents: 8900, emoji: '🎵', badge: 'New', rating: 4.6, tags: 'earbuds wireless anc', blurb: 'Low-latency earbuds with a wireless charging case.' },
  { id: 'p-103', name: 'Desk Podcast Microphone', category: 'Audio', priceCents: 7400, emoji: '🎙️', badge: '', rating: 4.4, tags: 'microphone usb streaming', blurb: 'Cardioid USB mic with mute tap and zero-latency monitoring.' },
  { id: 'p-110', name: 'USB-C Cable 2m', category: 'Charging', priceCents: 1400, emoji: '🔌', badge: '', rating: 4.7, tags: 'usb-c cable braided fast charge', blurb: 'Braided 100W cable, 10 Gbps data, rated for 30k bends.' },
  { id: 'p-111', name: '65W GaN Charger', category: 'Charging', priceCents: 3900, emoji: '⚡', badge: 'Best seller', rating: 4.9, tags: 'charger usb-c gan fast', blurb: 'Three ports, laptop-class power, smaller than a deck of cards.' },
  { id: 'p-112', name: 'MagSafe Wireless Pad', category: 'Charging', priceCents: 2900, emoji: '🔋', badge: '', rating: 4.3, tags: 'wireless charging pad magnetic', blurb: 'Magnetic 15W pad with a weighted non-slip base.' },
  { id: 'p-113', name: 'Power Bank 20000 mAh', category: 'Charging', priceCents: 4900, emoji: '🪫', badge: '', rating: 4.6, tags: 'battery power bank usb-c travel', blurb: 'Two full phone charges, airline-approved, with a live % display.' },
  { id: 'p-120', name: 'Red Trail Running Shoes', category: 'Footwear', priceCents: 9900, emoji: '👟', badge: 'New', rating: 4.7, tags: 'red shoes running sneakers trail', blurb: 'Grippy lugs, rock plate and a breathable engineered mesh.' },
  { id: 'p-121', name: 'Canvas Low-Top Sneakers', category: 'Footwear', priceCents: 5400, emoji: '🥿', badge: '', rating: 4.2, tags: 'white shoes sneakers canvas casual', blurb: 'Washable canvas uppers on a cushioned recycled-rubber sole.' },
  { id: 'p-122', name: 'Waterproof Hiking Boots', category: 'Footwear', priceCents: 14900, emoji: '🥾', badge: '', rating: 4.8, tags: 'brown boots hiking waterproof', blurb: 'Full-grain leather, taped seams, resoleable Vibram outsole.' },
  { id: 'p-123', name: 'Everyday Slip-on Shoes', category: 'Footwear', priceCents: 6900, emoji: '👞', badge: '', rating: 4.1, tags: 'blue shoes slip-on casual', blurb: 'Stretch knit slip-ons with a memory-foam footbed.' },
  { id: 'p-130', name: 'Mechanical Keyboard', category: 'Office', priceCents: 11900, emoji: '⌨️', badge: 'Best seller', rating: 4.8, tags: 'keyboard mechanical hot-swap wireless', blurb: 'Hot-swappable tactile switches, gasket mount, 3-device Bluetooth.' },
  { id: 'p-131', name: 'Ergonomic Mouse', category: 'Office', priceCents: 4900, emoji: '🖱️', badge: '', rating: 4.5, tags: 'mouse ergonomic wireless', blurb: 'Vertical grip that takes the strain off your wrist.' },
  { id: 'p-132', name: 'Aluminium Laptop Stand', category: 'Office', priceCents: 3500, emoji: '💻', badge: '', rating: 4.6, tags: 'laptop stand aluminium desk', blurb: 'Folds flat to 8 mm, six height settings, passive cooling.' },
  { id: 'p-133', name: '27 inch 4K Monitor', category: 'Office', priceCents: 32900, emoji: '🖥️', badge: '', rating: 4.7, tags: 'monitor 4k display usb-c', blurb: 'Factory-calibrated IPS panel with 90W USB-C docking.' },
  { id: 'p-140', name: 'Insulated Water Bottle', category: 'Outdoor', priceCents: 2800, emoji: '🧴', badge: '', rating: 4.8, tags: 'bottle insulated steel hydration', blurb: 'Keeps drinks ice-cold for 24 h or hot for 12 h.' },
  { id: 'p-141', name: 'Trail Backpack 30L', category: 'Outdoor', priceCents: 8900, emoji: '🎒', badge: 'New', rating: 4.5, tags: 'backpack hiking daypack bag', blurb: 'Ventilated back panel, rain cover and hip-belt pockets.' },
  { id: 'p-142', name: 'Camp Lantern', category: 'Outdoor', priceCents: 3200, emoji: '🏮', badge: '', rating: 4.4, tags: 'lantern light camping rechargeable', blurb: 'Rechargeable 600-lumen lantern with a warm dimming mode.' },
  { id: 'p-143', name: 'Compact 2-Person Tent', category: 'Outdoor', priceCents: 18900, emoji: '⛺', badge: '', rating: 4.6, tags: 'tent camping 2-person ultralight', blurb: '1.9 kg pitch-fly-first tent that sets up in three minutes.' },
  { id: 'p-150', name: 'Pour-over Coffee Set', category: 'Kitchen', priceCents: 4600, emoji: '☕', badge: '', rating: 4.7, tags: 'coffee pour-over dripper kettle', blurb: 'Ceramic dripper, glass server and 100 unbleached filters.' },
  { id: 'p-151', name: 'Cast Iron Skillet', category: 'Kitchen', priceCents: 3800, emoji: '🍳', badge: '', rating: 4.9, tags: 'skillet cast iron pan cookware', blurb: 'Pre-seasoned 12 inch skillet that lasts a lifetime.' },
  { id: 'p-152', name: "Chef's Knife", category: 'Kitchen', priceCents: 7200, emoji: '🔪', badge: '', rating: 4.8, tags: 'knife chef steel cookware', blurb: 'Hand-finished 8 inch blade with a stabilised walnut handle.' },
  { id: 'p-153', name: 'Smart Kettle', category: 'Kitchen', priceCents: 5900, emoji: '🫖', badge: '', rating: 4.3, tags: 'kettle smart temperature tea', blurb: 'Hold any temperature from 40 to 100 degrees for an hour.' },
];

const byId = new Map(PRODUCTS.map((p) => [p.id, p]));
const CATEGORIES = [...new Set(PRODUCTS.map((p) => p.category))];

const all = () => PRODUCTS;
const get = (id) => byId.get(id) || null;

// Every search term must appear somewhere in the product's searchable text.
function find(q, category) {
  const terms = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
  return PRODUCTS.filter((p) => {
    if (category && p.category.toLowerCase() !== String(category).toLowerCase()) return false;
    const hay = `${p.name} ${p.category} ${p.tags}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

// Server-side cart pricing. Free shipping over $75, 8.5% sales tax.
function priceCart(items) {
  let subtotalCents = 0;
  const lines = [];
  for (const it of items) {
    const p = get(it.id);
    const qty = Number(it.qty);
    if (!p || !Number.isInteger(qty) || qty < 1 || qty > 20) return null;
    subtotalCents += p.priceCents * qty;
    lines.push({ id: p.id, name: p.name, qty, unitCents: p.priceCents });
  }
  if (!lines.length) return null;
  const shippingCents = subtotalCents >= 7500 ? 0 : 699;
  const taxCents = Math.round(subtotalCents * 0.085);
  return { lines, subtotalCents, shippingCents, taxCents, totalCents: subtotalCents + shippingCents + taxCents };
}

module.exports = { all, get, find, priceCart, CATEGORIES };
