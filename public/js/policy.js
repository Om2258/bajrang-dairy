// Shared script for the policy / contact pages.
// Fills <span data-s="key"> with live store settings so the pages always match checkout.
(async () => {
  await mountLayout();
  const s = window.STORE || {};
  const missing = (label) => `<mark class="todo" title="Set this in Owner → Store Settings">[${label}]</mark>`;
  const values = {
    store_name: esc(s.store_name || 'Bajrang Dairy'),
    legal_name: s.legal_name ? esc(s.legal_name) : missing('Registered business name'),
    business_address: s.business_address ? esc(s.business_address).replace(/\n/g, '<br>') : missing('Registered business address'),
    gstin: s.gstin ? esc(s.gstin) : '',
    jurisdiction_city: s.jurisdiction_city ? esc(s.jurisdiction_city) : missing('City for courts'),
    support_phone: s.support_phone ? `<a href="tel:${esc(s.support_phone.replace(/\s/g, ''))}">${esc(s.support_phone)}</a>` : missing('Phone'),
    support_email: s.support_email ? `<a href="mailto:${esc(s.support_email)}">${esc(s.support_email)}</a>` : missing('Email'),
    support_hours: esc(s.support_hours || 'Mon–Sat, 10 am – 7 pm'),
    fssai_no: s.fssai_no ? esc(s.fssai_no) : missing('FSSAI licence number'),
    delivery_fee: money(s.delivery_fee),
    free_delivery_above: money(s.free_delivery_above),
    cod_fee: money(s.cod_fee),
    delivery_days: esc(s.delivery_days || '3-6'),
    return_window_hours: esc(String(s.return_window_hours || 48)),
    site: esc(location.host),
  };
  $$('[data-s]').forEach((el) => { if (values[el.dataset.s] !== undefined) el.innerHTML = values[el.dataset.s]; });
  // blocks that only make sense with a setting turned on / filled in
  $$('[data-if]').forEach((el) => {
    const k = el.dataset.if;
    const on = k === 'cod' ? s.cod_enabled : k === 'cod_fee' ? s.cod_enabled && s.cod_fee > 0 : k === 'gstin' ? !!s.gstin : true;
    if (!on) el.remove();
  });
  // staff see a reminder if business details are still empty
  const u = Auth.user;
  if (u && ['owner', 'developer'].includes(u.role) && $('mark.todo')) {
    $('.legal').insertAdjacentHTML('afterbegin', '<div class="msg info">Some business details are missing (highlighted below). Fill them in <a href="/owner#settings">Owner → Store Settings</a> before going live.</div>');
  }
})();
