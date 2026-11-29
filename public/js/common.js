// Shared helpers for every page: API calls, auth, cart, header/footer, toasts.
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => '₹' + Number(n || 0).toLocaleString('en-IN');
const fmtDate = (s) => s ? new Date(s.replace(' ', 'T') + (s.includes('Z') || s.includes('+') ? '' : 'Z')).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
const fmtDay = (s) => s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
const STATUS_LABEL = { pending_payment: 'Awaiting payment', placed: 'Order placed', confirmed: 'Confirmed', packed: 'Packed', shipped: 'Shipped', out_for_delivery: 'Out for delivery', delivered: 'Delivered', cancelled: 'Cancelled' };
const FLOW = ['placed', 'confirmed', 'packed', 'shipped', 'out_for_delivery', 'delivered'];

const Auth = {
  get token() { return localStorage.getItem('bd_token'); },
  get user() { try { return JSON.parse(localStorage.getItem('bd_user')); } catch { return null; } },
  set(token, user) { localStorage.setItem('bd_token', token); localStorage.setItem('bd_user', JSON.stringify(user)); },
  clear() { localStorage.removeItem('bd_token'); localStorage.removeItem('bd_user'); },
  logout() { Auth.clear(); location.href = '/'; },
  home(user) { return user?.role === 'developer' ? '/developer' : user?.role === 'owner' ? '/owner' : '/account'; },
  // for dashboard pages: make sure the user is logged in with one of the roles
  async require(roles) {
    if (!Auth.token) { location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search); return null; }
    try {
      const me = await api('/api/auth/me');
      localStorage.setItem('bd_user', JSON.stringify(me));
      if (roles && !roles.includes(me.role)) { location.href = Auth.home(me); return null; }
      return me;
    } catch { return null; }
  },
};

async function api(url, opts = {}) {
  const headers = { ...(opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...(Auth.token ? { Authorization: 'Bearer ' + Auth.token } : {}) };
  const res = await fetch(url, { ...opts, headers, body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && Auth.token) { Auth.clear(); location.href = '/login?next=' + encodeURIComponent(location.pathname); }
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function toast(msg, isErr) {
  let t = $('#toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.textContent = msg; t.className = 'show' + (isErr ? ' err' : '');
  clearTimeout(t._h); t._h = setTimeout(() => (t.className = ''), 2800);
}

function modal(html, onMount) {
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal"><button class="x" aria-label="Close">×</button>${html}</div>`;
  const close = () => bg.remove();
  bg.addEventListener('click', (e) => { if (e.target === bg || e.target.classList.contains('x')) close(); });
  document.body.appendChild(bg);
  onMount && onMount(bg.querySelector('.modal'), close);
  return close;
}

// ---------- cart (stored in the browser) ----------
const Cart = {
  get items() { try { return JSON.parse(localStorage.getItem('bd_cart')) || []; } catch { return []; } },
  save(items) { localStorage.setItem('bd_cart', JSON.stringify(items)); Cart.render(); },
  add(p, qty = 1, openDrawer = true) {
    const items = Cart.items;
    const ex = items.find((i) => i.id === p.id);
    if (ex) ex.qty = Math.min(ex.qty + qty, p.stock ?? 50);
    else items.push({ id: p.id, slug: p.slug, name: p.name, size: p.size_label, price: p.price, image: p.image, qty, stock: p.stock });
    Cart.save(items);
    if (openDrawer) Cart.open();
    else $$('.cart-count').forEach((el) => { el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); });
  },
  setQty(id, qty) {
    let items = Cart.items;
    const it = items.find((i) => i.id === id);
    if (!it) return;
    it.qty = Math.max(0, Math.min(qty, it.stock ?? 50));
    items = items.filter((i) => i.qty > 0);
    Cart.save(items);
  },
  clear() { Cart.save([]); },
  get count() { return Cart.items.reduce((a, i) => a + i.qty, 0); },
  get subtotal() { return Cart.items.reduce((a, i) => a + i.qty * i.price, 0); },
  open() { $('.drawer')?.classList.add('open'); $('.overlay')?.classList.add('open'); },
  close() { $('.drawer')?.classList.remove('open'); $('.overlay')?.classList.remove('open'); },
  render() {
    $$('.cart-count').forEach((el) => { el.textContent = Cart.count || ''; el.dataset.n = Cart.count; });
    const box = $('.drawer .items');
    if (!box) return;
    const items = Cart.items;
    if (!items.length) {
      box.innerHTML = `<div class="empty"><p>Your cart is empty.</p><a class="btn gold" href="/#shop" onclick="Cart.close()">Shop ghee</a><p><a class="small" href="/account#orders">View my orders</a></p></div>`;
      $('.drawer footer').classList.add('hidden');
      return;
    }
    $('.drawer footer').classList.remove('hidden');
    box.innerHTML = items.map((i) => `
      <div class="line-item">
        <img src="${esc(i.image)}" alt="">
        <div><b>${esc(i.name)}</b><div class="small muted">${esc(i.size)} · ${money(i.price)}</div>
          <div class="row" style="margin-top:6px"><div class="qty"><button data-q="${i.id}" data-d="-1" aria-label="Decrease">−</button><span>${i.qty}</span><button data-q="${i.id}" data-d="1" aria-label="Increase">+</button></div>
          <button class="link-btn" data-rm="${i.id}">Remove</button></div></div>
        <b>${money(i.qty * i.price)}</b>
      </div>`).join('');
    const sub = Cart.subtotal, free = window.STORE?.free_delivery_above ?? 999;
    $('.drawer .free-bar').innerHTML = sub >= free
      ? '🎉 You have unlocked <b>free delivery</b>'
      : `Add <b>${money(free - sub)}</b> more for free delivery<div class="bar"><i style="width:${Math.min(100, sub / free * 100)}%"></i></div>`;
    $('.drawer .subtotal').textContent = money(sub);
  },
};

// ---------- layout ----------
const LOGO_URL = '/img/design/logo.jpg';
const mi = (name, extra = '') => `<span class="material-symbols-outlined" ${extra}>${name}</span>`;

// any image that fails to load (e.g. a removed hosted photo) falls back to a local picture
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img.tagName !== 'IMG' || img.dataset.fellBack) return;
  img.dataset.fellBack = '1';
  img.src = img.dataset.fallback || '/img/jar.svg';
}, true);

async function loadStore() {
  if (window.STORE) return window.STORE;
  try { window.STORE = await api('/api/config'); } catch { window.STORE = {}; }
  return window.STORE;
}

async function mountLayout() {
  const s = await loadStore();
  const u = Auth.user;
  const onHome = location.pathname === '/' || location.pathname === '/index.html';
  const initials = u ? u.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase() : '';
  const header = document.createElement('div');
  header.innerHTML = `
    ${s.maintenance_mode ? '<div class="maint">We are doing some maintenance — ordering is paused for a short while.</div>' : ''}
    <header class="site"><div class="wrap">
      <a class="brand" href="/"><img src="${LOGO_URL}" data-fallback="/img/logo.svg" alt="Bajrang Dairy logo"><div><b>${esc(s.store_name || 'Bajrang Dairy')}</b><small>Amrit Shuddh Desi Ghee</small></div></a>
      <nav class="main"><a href="/#shop">Shop</a><a href="/#process">Bilona Process</a><a href="/#faq">FAQ</a><a href="/account#track">Track Order</a></nav>
      <div class="spacer"></div>
      <button class="hbtn" id="searchBtn" aria-label="Search pure ghee">${mi('search')}</button>
      <button class="hbtn" id="cartBtn" aria-label="Shopping cart">${mi('shopping_bag')}<span class="cart-count"></span></button>
      <a class="avatar" href="${u ? Auth.home(u) : '/login'}" aria-label="${u ? 'My account' : 'Login'}" title="${u ? esc(u.name) : 'Login'}">${u ? esc(initials) : mi('person')}</a>
    </div></header>
    <div class="strip"><div class="wrap">
      <span class="strip-l">${mi('verified')}<span>${esc(s.tagline || 'Vedic Heritage Since 1998')}</span></span>
      ${s.announcement ? `<span class="strip-c">${esc(s.announcement)}</span>` : ''}
      <span class="strip-r">${s.fssai_no ? 'FSSAI Lic. ' + esc(s.fssai_no) : ''}</span>
    </div></div>
    <nav class="bottom-nav" aria-label="Quick links">
      <a href="/" class="${onHome ? 'on' : ''}">${mi('cottage')}<span>Home</span></a>
      <a href="/#process">${mi('auto_awesome')}<span>Bilona Process</span></a>
      <a href="/?all=1#shop" id="navShop">${mi('local_mall')}<span>Shop All</span></a>
      <button id="cartBtn2">${mi('receipt_long')}<span>Cart / Orders</span><span class="cart-count"></span></button>
    </nav>`;
  document.body.prepend(...header.children);

  document.body.insertAdjacentHTML('beforeend', `
    <div class="overlay"></div>
    <aside class="drawer" aria-label="Cart">
      <header><h3>Your Cart</h3><button class="icon-btn" id="closeCart" aria-label="Close">✕</button></header>
      <div class="items"></div>
      <footer><div class="free-bar"></div>
        <div class="sum-row"><span>Subtotal</span><b class="subtotal"></b></div>
        <p class="small muted" style="margin:4px 0 12px">Delivery and discounts are applied at checkout.</p>
        <a class="btn gold block" href="/checkout">Checkout securely</a>
        <a class="small center" style="display:block;margin-top:10px" href="/account#orders">View my orders</a></footer>
    </aside>
    <footer class="site"><div class="wrap">
      <div><a class="brand" href="/"><img src="${LOGO_URL}" data-fallback="/img/logo.svg" alt=""><div><b>${esc(s.store_name || '')}</b><small>${esc(s.tagline || '')}</small></div></a>
        <p class="small" style="margin-top:14px;max-width:340px">Shuddh desi ghee made the traditional way — churned, slow-cooked and packed fresh by a family dairy since 1998.</p></div>
      <div><h4>Shop</h4><a href="/#shop">All ghee</a><a href="/#process">How it is made</a><a href="/#faq">FAQ</a></div>
      <div><h4>Account</h4><a href="/account">My orders</a><a href="/account#track">Track order</a><a href="/account#addresses">Addresses</a></div>
      <div><h4>Policies</h4><a href="/privacy-policy">Privacy Policy</a><a href="/terms">Terms &amp; Conditions</a><a href="/refund-policy">Refund &amp; Cancellation</a><a href="/shipping-policy">Shipping &amp; Delivery</a></div>
      <div><h4>Contact</h4><a href="/contact">Contact us</a><a href="tel:${esc((s.support_phone || '').replace(/\s/g, ''))}">${esc(s.support_phone || '')}</a><a href="mailto:${esc(s.support_email || '')}">${esc(s.support_email || '')}</a></div>
      <div class="bottom"><span>© ${new Date().getFullYear()} ${esc(s.store_name || '')}. All rights reserved.</span><span>${s.fssai_no ? 'FSSAI Lic. No. ' + esc(s.fssai_no) : ''}</span></div>
    </div></footer>`);

  $('#cartBtn').onclick = Cart.open;
  $('#cartBtn2').onclick = Cart.open;
  $('#searchBtn').onclick = () => {
    const box = $('#search');
    if (!box) { location.href = '/?search=1#shop'; return; }
    window.showAllProducts?.();
    document.getElementById('shop').scrollIntoView({ behavior: 'smooth' });
    setTimeout(() => box.focus(), 300);
  };
  $('#closeCart').onclick = Cart.close;
  $('.overlay').onclick = Cart.close;
  $('.drawer .items').addEventListener('click', (e) => {
    const q = e.target.closest('[data-q]'), rm = e.target.closest('[data-rm]');
    if (q) { const it = Cart.items.find((i) => i.id == q.dataset.q); Cart.setQty(it.id, it.qty + Number(q.dataset.d)); }
    if (rm) Cart.setQty(Number(rm.dataset.rm), 0);
  });
  Cart.render();
}

// ---------- order UI shared by user + owner dashboards ----------
function trackerHTML(o) {
  if (o.status === 'cancelled') return '<div class="msg err">This order was cancelled.</div>';
  if (o.status === 'pending_payment') return '<div class="msg info">Waiting for payment to be completed.</div>';
  const idx = FLOW.indexOf(o.status);
  const steps = ['placed', 'packed', 'shipped', 'out_for_delivery', 'delivered'];
  const fillTo = steps.reduce((acc, s, i) => (FLOW.indexOf(s) <= idx ? i : acc), 0);
  return `<div class="tracker"><span class="fill" style="width:${fillTo / (steps.length - 1) * 88}%"></span>
    ${steps.map((s) => `<div class="s ${FLOW.indexOf(s) <= idx ? 'done' : ''}"><i></i>${STATUS_LABEL[s]}</div>`).join('')}</div>`;
}
function timelineHTML(events) {
  return `<ul class="timeline">${events.slice().reverse().map((e, i) => `
    <li class="${e.status === 'cancelled' ? 'cancel' : i === 0 ? 'now' : 'done'}"><i></i><b>${STATUS_LABEL[e.status] || esc(e.status)}</b>
    ${e.note ? `<div class="small">${esc(e.note)}</div>` : ''}<small>${fmtDate(e.created_at)}</small></li>`).join('')}</ul>`;
}
function itemsHTML(o) {
  return `<table class="t"><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Total</th></tr></thead><tbody>
    ${o.items.map((i) => `<tr><td><div class="row"><img class="thumb" src="${esc(i.image)}" alt=""><div><b>${esc(i.name)}</b><div class="small muted">${esc(i.size)}</div></div></div></td><td class="num">${i.qty}</td><td class="num">${money(i.price)}</td><td class="num">${money(i.line_total)}</td></tr>`).join('')}
    </tbody></table>
    <div style="max-width:300px;margin-left:auto;margin-top:12px">
      <div class="sum-row"><span>Subtotal</span><span>${money(o.subtotal)}</span></div>
      ${o.discount ? `<div class="sum-row"><span>Discount ${o.coupon ? '(' + esc(o.coupon) + ')' : ''}</span><span style="color:var(--ok)">−${money(o.discount)}</span></div>` : ''}
      <div class="sum-row"><span>Delivery</span><span>${o.delivery_fee ? money(o.delivery_fee) : 'Free'}</span></div>
      <div class="sum-row total"><span>Total</span><span>${money(o.total)}</span></div></div>`;
}
function addressHTML(a) {
  return `<b>${esc(a.name)}</b><br>${esc(a.line1)}${a.line2 ? ', ' + esc(a.line2) : ''}<br>${esc(a.city)}, ${esc(a.state)} – ${esc(a.pincode)}<br>📞 ${esc(a.phone)}`;
}
const payLabel = (m) => ({ cod: 'Cash on delivery', razorpay: 'Online (Razorpay)', demo: 'Test payment' }[m] || m);

// Razorpay checkout (used by checkout + "complete payment" in My Orders)
function loadRazorpay() {
  return new Promise((res, rej) => {
    if (window.Razorpay) return res();
    const sc = document.createElement('script'); sc.src = 'https://checkout.razorpay.com/v1/checkout.js';
    sc.onload = res; sc.onerror = () => rej(new Error('Could not load the payment window. Check your internet connection.'));
    document.head.appendChild(sc);
  });
}
async function payWithRazorpay(rzInfo, order, prefill) {
  await loadRazorpay();
  return new Promise((resolve, reject) => {
    const rz = new Razorpay({
      key: rzInfo.key, order_id: rzInfo.order_id, amount: rzInfo.amount, currency: 'INR',
      name: rzInfo.name, description: 'Order ' + order.order_no, image: location.origin + '/img/logo.svg',
      prefill, theme: { color: '#0F2C59' },
      handler: async (resp) => {
        try { resolve(await api(`/api/orders/${order.id}/verify`, { method: 'POST', body: resp })); } catch (e) { reject(e); }
      },
      modal: { ondismiss: () => reject(Object.assign(new Error('Payment was not completed'), { dismissed: true })) },
    });
    rz.on('payment.failed', (e) => toast(e.error?.description || 'Payment failed — you can try again', true));
    rz.open();
  });
}
