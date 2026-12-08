(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  let currentUser = null;
  let allUsers = [];
  let allSubs = [];
  let allLeaders = [];

  function toast(msg, kind) {
    const t = $('#adm-toast');
    if (!t) return;
    t.textContent = msg;
    t.className = 'adm-toast is-show' + (kind === 'ok' ? ' adm-toast--ok' : kind === 'err' ? ' adm-toast--err' : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { t.className = 'adm-toast'; }, 3200);
  }

  async function api(path, opts) {
    opts = opts || {};
    const headers = Object.assign({}, opts.headers || {});
    if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, Object.assign({}, opts, { headers, credentials: 'same-origin', cache: 'no-store' }));
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { ok: res.ok, status: res.status, data: data || {} };
  }

  function badge(status) {
    const s = String(status || '').toLowerCase();
    const cls = s === 'approved' || s === 'paid' ? 'adm-badge--ok' : s === 'pending' ? 'adm-badge--warn' : 'adm-badge--bad';
    const label = s === 'approved' ? 'مقبول' : s === 'pending' ? 'قيد المراجعة' : s === 'rejected' ? 'مرفوض' : s;
    return `<span class="adm-badge ${cls}">${label}</span>`;
  }

  function fmtMoney(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '0';
    return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  let started = false;

  function fillAdminHeader(admin) {
    const role = String((admin && admin.role) || 'super_admin');
    const name = $('#adm-user-name');
    const roleEl = $('#adm-user-role');
    if (name) name.textContent = (admin && (admin.full_name || admin.username || admin.email)) || '—';
    if (roleEl) {
      const traderId = String((admin && admin.trader_id) || '').trim();
      roleEl.textContent = role === 'super_admin'
        ? (traderId ? traderId + ' · سوبر أدمن' : 'سوبر أدمن')
        : 'أدمن';
    }
  }

  function showGate(message) {
    document.body.classList.add('adm-locked');
    const gate = $('#adm-gate');
    if (gate) gate.hidden = false;
    const err = $('#adm-login-error');
    if (err) {
      err.hidden = !message;
      if (message) err.textContent = message;
    }
    const password = $('#adm-login-password');
    // نمسح الحقل ونركّز عليه عند الخطأ فقط — فحص الجلسة المتأخر ميمسحش اللي المستخدم بيكتبه
    if (password) {
      if (message) password.value = '';
      if (!password.value) window.setTimeout(() => password.focus(), 80);
    }
  }

  function hideGate() {
    const gate = $('#adm-gate');
    if (gate) gate.hidden = true;
    document.body.classList.remove('adm-locked');
  }

  async function checkAdminSession() {
    const { ok, data } = await api('/api/admin/session');
    if (!ok || !data || !data.ok || !data.admin) return false;
    currentUser = data.admin;
    fillAdminHeader(data.admin);
    return true;
  }

  async function submitAdminLogin(event) {
    event.preventDefault();
    const btn = $('#adm-login-btn');
    const passwordInput = $('#adm-login-password');
    const userInput = $('#adm-login-user');
    const password = passwordInput ? passwordInput.value : '';
    if (!password) { showGate('اكتب كلمة مرور الأدمن'); return; }
    if (btn) { btn.disabled = true; btn.textContent = 'بنتحقق…'; }
    try {
      const { ok, data } = await api('/api/admin/login', {
        method: 'POST',
        body: JSON.stringify({ password, username: userInput ? userInput.value.trim() : '' }),
      });
      if (!ok || !data || !data.ok) {
        const messages = {
          rate_limited: 'محاولات دخول كتير — استنى دقيقة وجرّب تاني',
          admin_bad_credentials: 'كلمة مرور الأدمن غير صحيحة',
          admin_account_missing: 'مفيش حساب أدمن مربوط بالسيرفر — راجع ADMIN_EMAIL في .env',
          csrf_blocked: 'الطلب مرفوض لأسباب أمنية — أعد تحميل الصفحة',
        };
        showGate(messages[(data && data.code) || ''] || (data && data.error) || 'تعذّر تسجيل الدخول');
        return;
      }
      currentUser = data.admin;
      fillAdminHeader(data.admin);
      hideGate();
      await startDashboard();
    } catch (error) {
      showGate('تعذّر الاتصال بالسيرفر — جرّب تاني');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'دخول آمن'; }
    }
  }

  function switchSection(name) {
    $$('.adm-nav__btn').forEach((b) => b.classList.toggle('is-active', b.dataset.section === name));
    $$('.adm-section').forEach((s) => s.classList.toggle('is-active', s.id === 'section-' + name));
    const titles = {
      dashboard: ['نظرة عامة', 'إحصائيات المنصة والمؤشرات الرئيسية'],
      customers: ['العملاء والمشتركين', 'إدارة حسابات المستخدمين'],
      payments: ['المدفوعات والباقات', 'تسجيل دفعات وتفعيل باقات'],
      leaderboard: ['المتصدرين', 'لوحة الصدارة (XP)'],
      settings: ['الإعدادات والمعرّفات', 'معرّفات السوبر أدمن والمزامنة الاحتياطية'],
    };
    const t = titles[name] || titles.dashboard;
    $('#adm-section-title').textContent = t[0];
    $('#adm-section-sub').textContent = t[1];
  }

  async function loadUsers(q) {
    const url = '/api/admin/users?limit=200' + (q ? '&q=' + encodeURIComponent(q) : '');
    const { ok, data } = await api(url);
    if (!ok) { toast(data.error || 'تعذّر تحميل العملاء', 'err'); return; }
    allUsers = Array.isArray(data.users) ? data.users : [];
    renderCustomers();
    updateKpis();
  }

  function renderCustomers() {
    const q = ($('#adm-customers-search') || {}).value || '';
    const ql = q.trim().toLowerCase();
    const rows = allUsers.filter((u) => {
      if (!ql) return true;
      return String(u.username || '').toLowerCase().includes(ql) || String(u.email || '').toLowerCase().includes(ql) || String(u.full_name || '').toLowerCase().includes(ql);
    });
    const table = $('#adm-customers-table');
    if (!rows.length) { table.innerHTML = ''; $('#adm-customers-empty').hidden = false; $('#adm-customers-count').textContent = '0'; return; }
    $('#adm-customers-empty').hidden = true;
    $('#adm-customers-count').textContent = rows.length + ' عميل';
    table.innerHTML = `<thead><tr><th>#</th><th>المعرّف</th><th>الاسم</th><th>اسم المستخدم</th><th>البريد</th><th>الباقة</th><th>الرصيد</th><th>الحالة</th></tr></thead>
      <tbody>${rows.map((u) => `<tr>
        <td>${u.id}</td>
        <td><span class="adm-trader__id"><b dir="ltr">${escapeHtml(u.trader_id || '—')}</b>${u.trader_id ? `<button type="button" class="adm-copy" data-trader-copy="${escapeHtml(u.trader_id)}" title="نسخ المعرّف" aria-label="نسخ معرّف ${escapeHtml(u.trader_id)}">⧉</button>` : ''}</span></td>
        <td>${escapeHtml(u.full_name || '—')}</td>
        <td>${escapeHtml(u.username || '—')}</td>
        <td>${escapeHtml(u.email || '—')}</td>
        <td>${escapeHtml(u.plan || 'free')}</td>
        <td>${fmtMoney(u.balance)}</td>
        <td>${u.active ? '<span class="adm-badge adm-badge--ok">نشط</span>' : '<span class="adm-badge adm-badge--bad">معطّل</span>'}</td>
      </tr>`).join('')}</tbody>`;
    bindTraderCopy(table);
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function loadSubs(status) {
    const url = '/api/admin/subscriptions?limit=200' + (status ? '&status=' + encodeURIComponent(status) : '');
    const { ok, data } = await api(url);
    if (!ok) { toast(data.error || 'تعذّر تحميل المدفوعات', 'err'); return; }
    allSubs = Array.isArray(data.requests) ? data.requests : [];
    renderPayments();
    renderDashPayments();
    updateKpis();
  }

  function renderPayments() {
    const filter = $('#adm-pay-filter').value;
    const rows = filter ? allSubs.filter((r) => String(r.status) === filter) : allSubs;
    const table = $('#adm-pay-table');
    if (!rows.length) { table.innerHTML = ''; $('#adm-pay-empty').hidden = false; return; }
    $('#adm-pay-empty').hidden = true;
    table.innerHTML = `<thead><tr><th>#</th><th>المستخدم</th><th>المعرّف</th><th>الباقة</th><th>المبلغ</th><th>الوسيلة</th><th>رقم العملية</th><th>الحالة</th><th>التاريخ</th></tr></thead>
      <tbody>${rows.map((r) => `<tr>
        <td>${r.id}</td>
        <td>${escapeHtml((r.user && (r.user.username || r.user.email)) || r.user_id || '—')}</td>
        <td><b dir="ltr">${escapeHtml((r.user && r.user.trader_id) || '—')}</b></td>
        <td>${escapeHtml(r.plan || '—')}</td>
        <td>${fmtMoney(r.amount)}</td>
        <td>${escapeHtml(r.method_label || r.method || '—')}</td>
        <td><span dir="ltr">${escapeHtml(r.reference || '—')}</span></td>
        <td>${badge(r.status)}</td>
        <td>${escapeHtml(r.created_at || '—')}</td>
      </tr>`).join('')}</tbody>`;
  }

  function renderDashPayments() {
    const table = $('#adm-dash-payments');
    const rows = allSubs.slice(0, 5);
    if (!rows.length) { table.innerHTML = '<tbody><tr><td class="adm-empty">لا توجد مدفوعات.</td></tr></tbody>'; return; }
    table.innerHTML = `<thead><tr><th>#</th><th>المستخدم</th><th>الباقة</th><th>المبلغ</th><th>الحالة</th></tr></thead>
      <tbody>${rows.map((r) => `<tr>
        <td>${r.id}</td>
        <td>${escapeHtml((r.user && (r.user.username || r.user.email)) || r.user_id || '—')}</td>
        <td>${escapeHtml(r.plan || '—')}</td>
        <td>${fmtMoney(r.amount)}</td>
        <td>${badge(r.status)}</td>
      </tr>`).join('')}</tbody>`;
  }

  async function loadLeaderboard() {
    const { ok, data } = await api('/api/admin/leaderboard?limit=50');
    if (!ok) { toast(data.error || 'تعذّر تحميل المتصدرين', 'err'); return; }
    allLeaders = Array.isArray(data.leaders) ? data.leaders : [];
    renderLeaderboard();
  }

  function initialsOf(value) {
    const name = String(value || '').replace(/@.*/, '').trim();
    if (!name) return '؟';
    const parts = name.split(/[\s._-]+/).filter(Boolean);
    return (parts.slice(0, 2).map((p) => p[0]).join('') || name[0]).toUpperCase();
  }

  function renderLeaderboard() {
    const table = $('#adm-lb-table');
    if (!allLeaders.length) { table.innerHTML = ''; $('#adm-lb-empty').hidden = false; return; }
    $('#adm-lb-empty').hidden = true;
    table.innerHTML = `<thead><tr><th>#</th><th>المستخدم</th><th>معرّف المتداول</th><th>XP</th><th>الصفقات</th><th>الدور</th></tr></thead>
      <tbody>${allLeaders.map((l, i) => `<tr>
        <td>${i + 1}</td>
        <td><span class="adm-trader"><span class="adm-trader__avatar">${l.avatar ? `<img src="${escapeHtml(l.avatar)}" alt="" loading="lazy">` : escapeHtml(initialsOf(l.username || l.email))}</span><span>${escapeHtml(l.username || l.email || '—')}</span></span></td>
        <td><span class="adm-trader__id"><b dir="ltr">${escapeHtml(l.trader_id || '—')}</b>${l.trader_id ? `<button type="button" class="adm-copy" data-trader-copy="${escapeHtml(l.trader_id)}" title="نسخ المعرّف" aria-label="نسخ معرّف ${escapeHtml(l.trader_id)}">⧉</button>` : ''}</span></td>
        <td>${fmtMoney(l.xp)}</td>
        <td>${l.trades}</td>
        <td>${escapeHtml(l.role || 'user')}</td>
      </tr>`).join('')}</tbody>`;
    table.querySelectorAll('[data-trader-copy]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const value = btn.getAttribute('data-trader-copy') || '';
        if (!value) return;
        let ok = false;
        try { await navigator.clipboard.writeText(value); ok = true; } catch (error) { ok = false; }
        toast(ok ? `تم نسخ معرّف المتداول ${value}` : 'تعذّر النسخ — انسخ المعرّف يدويًا', ok ? 'ok' : 'err');
      });
    });
  }

  function updateKpis() {
    // revenue from approved subs
    const approved = allSubs.filter((r) => String(r.status) === 'approved');
    const revenue = approved.reduce((a, r) => a + (Number(r.amount) || 0), 0);
    $('#kpi-revenue').textContent = fmtMoney(revenue);

    $('#kpi-subs').textContent = allUsers.length;

    // top plan by revenue
    const byPlan = {};
    approved.forEach((r) => { const p = r.plan || 'free'; byPlan[p] = (byPlan[p] || 0) + (Number(r.amount) || 0); });
    let topPlan = '—', topAmt = 0;
    Object.keys(byPlan).forEach((p) => { if (byPlan[p] > topAmt) { topAmt = byPlan[p]; topPlan = p; } });
    $('#kpi-topplan').textContent = topPlan === '—' ? '—' : topPlan;
    $('#kpi-topplan-note').textContent = topPlan === '—' ? 'لا توجد بيانات' : fmtMoney(topAmt) + ' USDT';

    // top trader: highest balance among users
    let topUser = null;
    allUsers.forEach((u) => { if (!topUser || (Number(u.balance) || 0) > (Number(topUser.balance) || 0)) topUser = u; });
    if (topUser) {
      $('#kpi-toptrader').textContent = topUser.username || topUser.full_name || '—';
      $('#kpi-toptrader-note').textContent = 'رصيد ' + fmtMoney(topUser.balance) + ' USDT';
    } else {
      $('#kpi-toptrader').textContent = '—';
      $('#kpi-toptrader-note').textContent = 'لا توجد بيانات';
    }

    drawRevenueChart(byPlan);
  }

  function drawRevenueChart(byPlan) {
    const canvas = $('#adm-chart-revenue');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const W = canvas.clientWidth || 600;
    const H = canvas.clientHeight || 220;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const plans = Object.keys(byPlan);
    if (!plans.length) {
      ctx.fillStyle = '#8B93A1';
      ctx.font = '13px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('لا توجد بيانات إيرادات', W / 2, H / 2);
      return;
    }
    const vals = plans.map((p) => byPlan[p] || 0);
    const max = Math.max.apply(null, vals.concat([1]));
    const pad = 30;
    const plotW = W - pad * 2;
    const plotH = H - 40;
    const barW = Math.min(60, plotW / plans.length - 10);
    const gap = (plotW - barW * plans.length) / (plans.length + 1);
    plans.forEach((p, i) => {
      const x = pad + gap + i * (barW + gap);
      const h = (vals[i] / max) * (plotH - 10);
      const y = H - 30 - h;
      ctx.fillStyle = '#F0B90B';
      ctx.fillRect(x, y, barW, h);
      ctx.fillStyle = '#8B93A1';
      ctx.font = '11px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(p, x + barW / 2, H - 12);
      ctx.fillStyle = '#EAECEF';
      ctx.fillText(fmtMoney(vals[i]), x + barW / 2, y - 4);
    });
  }

  function bindTraderCopy(scope) {
    if (!scope) return;
    scope.querySelectorAll('[data-trader-copy]').forEach((btn) => {
      if (btn.dataset.copyBound) return;
      btn.dataset.copyBound = '1';
      btn.addEventListener('click', async () => {
        const value = btn.getAttribute('data-trader-copy') || '';
        if (!value) return;
        let ok = false;
        try { await navigator.clipboard.writeText(value); ok = true; } catch (error) { ok = false; }
        toast(ok ? `تم نسخ معرّف المتداول ${value}` : 'تعذّر النسخ — انسخ المعرّف يدويًا', ok ? 'ok' : 'err');
      });
    });
  }

  function settingsMessage(id, text, kind) {
    const node = $(id);
    if (!node) return;
    node.hidden = !text;
    node.textContent = text || '';
    node.className = 'adm-empty' + (kind === 'ok' ? ' is-ok' : kind === 'err' ? ' is-err' : '');
  }

  function renderTraderIds(data) {
    const slots = Array.isArray(data && data.slots) ? data.slots : [];
    const first = slots.find((s) => s.key === 'super_admin') || slots[0] || {};
    const second = slots.find((s) => s.key === 'second_super_admin') || slots[1] || {};
    const input1 = $('#adm-trader-1');
    const input2 = $('#adm-trader-2');
    if (input1) input1.value = first.trader_id || 'BT-1000';
    if (input2) {
      input2.value = second.trader_id || '';
      input2.disabled = !second.email;
      input2.placeholder = second.email ? 'BT-1001' : 'غير مُعد';
    }
    const email1 = $('#adm-trader-email-1');
    const email2 = $('#adm-trader-email-2');
    if (email1) email1.textContent = first.email ? 'الحساب: ' + first.email : '—';
    if (email2) email2.textContent = second.email
      ? 'الحساب: ' + second.email
      : 'غير مُعد — أضف SECOND_SUPER_ADMIN_EMAIL';
    const next = $('#adm-trader-next');
    if (next) next.textContent = (data && data.next_user_id) || 'BT-1100';
  }

  async function loadTraderIds() {
    const { ok, data } = await api('/api/admin/trader-ids');
    if (!ok || !data || !data.ok) {
      settingsMessage('#adm-trader-msg', (data && data.error) || 'تعذّر تحميل معرّفات المتداولين', 'err');
      return;
    }
    renderTraderIds(data);
  }

  async function saveTraderIds(event) {
    event.preventDefault();
    const payload = {
      super_admin: ($('#adm-trader-1') || {}).value || '',
      second_super_admin: ($('#adm-trader-2') || {}).value || '',
    };
    const btn = event.target.querySelector('button[type="submit"]');
    if (btn) { btn.disabled = true; btn.textContent = 'بنحفظ…'; }
    settingsMessage('#adm-trader-msg', '', '');
    try {
      const { ok, data } = await api('/api/admin/trader-ids', { method: 'POST', body: JSON.stringify(payload) });
      if (!ok || !data || !data.ok) {
        settingsMessage('#adm-trader-msg', (data && data.error) || 'تعذّر حفظ المعرّفات', 'err');
        return;
      }
      renderTraderIds(data);
      settingsMessage('#adm-trader-msg', 'تم حفظ معرّفات السوبر أدمن وتحديثها في الحسابات.', 'ok');
      toast('تم تحديث معرّفات السوبر أدمن', 'ok');
      await loadUsers('');
    } catch (error) {
      settingsMessage('#adm-trader-msg', 'تعذّر الاتصال بالسيرفر', 'err');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'حفظ المعرّفات'; }
    }
  }

  async function syncGoogleSheet() {
    const btn = $('#adm-sheet-sync');
    if (btn) { btn.disabled = true; btn.textContent = 'بنجهّز النسخة…'; }
    settingsMessage('#adm-sync-msg', '', '');
    try {
      const { ok, data } = await api('/api/admin/sync', { method: 'POST', body: JSON.stringify({}) });
      if (!ok || !data || !data.ok) {
        settingsMessage('#adm-sync-msg', (data && data.error) || 'تعذّرت المزامنة', 'err');
        return;
      }
      settingsMessage('#adm-sync-msg', `تمت المزامنة: ${data.users} مستخدم · ${data.subscriptions} اشتراك/دفعة`, 'ok');
      toast('تمت مزامنة Google Sheet', 'ok');
    } catch (error) {
      settingsMessage('#adm-sync-msg', 'تعذّر الاتصال بالسيرفر', 'err');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'مزامنة الآن'; }
    }
  }

  async function tryGoogleSheet() {
    const table = $('#adm-gs-table');
    const empty = $('#adm-gs-empty');
    if (!table || !empty) return;
    empty.hidden = false;
    empty.textContent = 'بنجيب بيانات Google Sheet…';
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 9000);
    try {
      const res = await fetch('/api/admin/sheet', {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || 'تعذّر قراءة Google Sheet');
      const rows = Array.isArray(data.rows) ? data.rows : [];
      const keys = Array.isArray(data.headers) && data.headers.length ? data.headers : (rows[0] ? Object.keys(rows[0]) : []);
      if (!rows.length || !keys.length) { empty.textContent = 'لا توجد بيانات.'; return; }
      empty.hidden = true;
      table.innerHTML = `<thead><tr>${keys.map((k) => `<th>${escapeHtml(k)}</th>`).join('')}</tr></thead>
        <tbody>${rows.slice(0, 50).map((r) => `<tr>${keys.map((k) => `<td>${escapeHtml(r[k])}</td>`).join('')}</tr>`).join('')}</tbody>`;
    } catch (error) {
      empty.hidden = false;
      empty.textContent = (error && error.name === 'AbortError')
        ? 'استغرق التحميل وقت أطول — جرّب «تحديث البيانات» تاني.'
        : 'تعذّر قراءة Google Sheet — ' + ((error && error.message) || 'حاول بعدين');
    } finally {
      window.clearTimeout(timer);
    }
  }

  async function refreshAll() {
    await Promise.all([loadUsers(''), loadSubs(''), loadLeaderboard(), loadTraderIds()]);
    tryGoogleSheet();
  }

  async function startDashboard() {
    if (started) return;
    started = true;

    $$('.adm-nav__btn').forEach((b) => b.addEventListener('click', () => switchSection(b.dataset.section)));

    const search = $('#adm-customers-search');
    if (search) search.addEventListener('input', () => renderCustomers());
    const cRefresh = $('#adm-customers-refresh');
    if (cRefresh) cRefresh.addEventListener('click', () => loadUsers(search.value || ''));

    const payFilter = $('#adm-pay-filter');
    if (payFilter) payFilter.addEventListener('change', () => renderPayments());
    const payRefresh = $('#adm-pay-refresh');
    if (payRefresh) payRefresh.addEventListener('click', () => loadSubs(payFilter.value || ''));

    const lbRefresh = $('#adm-lb-refresh');
    if (lbRefresh) lbRefresh.addEventListener('click', () => loadLeaderboard());

    const traderForm = $('#adm-trader-form');
    if (traderForm) traderForm.addEventListener('submit', saveTraderIds);
    const traderRefresh = $('#adm-trader-refresh');
    if (traderRefresh) traderRefresh.addEventListener('click', loadTraderIds);
    const sheetSync = $('#adm-sheet-sync');
    if (sheetSync) sheetSync.addEventListener('click', syncGoogleSheet);

    const form = $('#adm-payment-form');
    if (form) form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const payload = {
        user_id: Number($('#pay-userid').value),
        plan: $('#pay-plan').value,
        amount: Number($('#pay-amount').value || 0),
        method: $('#pay-method').value,
        status: $('#pay-status').value,
        reference: $('#pay-reference').value || '',
      };
      const { ok, data } = await api('/api/admin/payments', { method: 'POST', body: JSON.stringify(payload) });
      if (!ok || !data.ok) { toast(data.error || 'تعذّر حفظ الدفعة', 'err'); return; }
      toast('تم حفظ الدفعة وإرسالها #' + data.id, 'ok');
      form.reset();
      await loadSubs($('#adm-pay-filter').value || '');
      await loadUsers('');
    });

    // تعبئة المبلغ تلقائياً بسعر الباقة المختارة (لو المستخدم ما كتبش مبلغ)
    const payPlan = $('#pay-plan');
    const payAmount = $('#pay-amount');
    if (payPlan && payAmount) {
      const PRICES = { weekly: 200, monthly: 500, yearly: 2000 };
      const syncAmount = () => {
        if (!Number(payAmount.value)) payAmount.value = PRICES[payPlan.value] || 0;
      };
      payPlan.addEventListener('change', syncAmount);
      syncAmount();
    }

    $('#adm-refresh-all').addEventListener('click', refreshAll);

    window.addEventListener('resize', () => updateKpis());

    await refreshAll();
  }

  async function bootstrapAdmin() {
    const form = $('#adm-login-form');
    if (form) form.addEventListener('submit', submitAdminLogin);
    const passwordField = $('#adm-login-password');
    if (form && passwordField) {
      passwordField.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else form.dispatchEvent(new Event('submit', { cancelable: true }));
      });
    }
    const logout = $('#adm-logout');
    if (logout) logout.addEventListener('click', async () => {
      logout.disabled = true;
      try { await api('/api/admin/logout', { method: 'POST' }); } catch (e) { /* الجلسة بتنتهي من السيرفر */ }
      window.location.href = '/admin';
    });
    const sessionOk = await checkAdminSession();
    if (!sessionOk) { showGate(''); return; }
    hideGate();
    await startDashboard();
  }

  document.addEventListener('DOMContentLoaded', bootstrapAdmin);
})();
