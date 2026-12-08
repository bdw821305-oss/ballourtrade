/* ============================================================
   BallourTrade — شاشة التداول التجريبية (Trade View)
   - بيانات الأسعار بتوصل لحظياً من app.js عبر حدث pulse:snapshot
   - محفظة وهمية 10,000 USDT محفوظة في localStorage
   - Market / Limit · سجل طلبات · شريط صفقات · قائمة أسواق
   ============================================================ */
(() => {
  'use strict';

  const STORE_KEY = 'pulselive.demo.trading.v1';
  const START_USDT = 10000;
  const FEE_RATE = 0.001; // 0.1% عمولة
  const MAX_LEVERAGE = 50;
  const BOOK_ROWS = 11;

  /* ------------------------------------------------------------
     تفضيلات المتداول المحفوظة (وضع الحجم · الرافعة · فريم الشارت · آخر أصل)
     ------------------------------------------------------------ */
  const PREFS_KEY = 'pulselive.trade.prefs.v1';
  const TF_VALUES = ['1', '15', '30', '60', '240', 'D', 'W'];
  function loadPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || 'null');
      if (raw && typeof raw === 'object') {
        return {
          sizeMode: raw.sizeMode === 'lot' ? 'lot' : 'value',
          leverage: Math.min(MAX_LEVERAGE, Math.max(1, Math.round(Number(raw.leverage) || 1))),
          timeframe: TF_VALUES.indexOf(String(raw.timeframe)) !== -1 ? String(raw.timeframe) : '15',
          key: typeof raw.key === 'string' ? raw.key : '',
        };
      }
    } catch (error) { /* تجاهل */ }
    return { sizeMode: 'value', leverage: 1, timeframe: '15', key: '' };
  }
  let prefs = loadPrefs();
  function savePrefs(patch) {
    prefs = Object.assign({}, prefs, patch || {});
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (error) { /* تجاهل */ }
  }

  /* ------------------------------------------------------------
     مواصفات العقود (Contract Specs) — نفس معايير البروكرات الحقيقية
     حجم الصفقة (الكمية) = حجم اللوت × حجم العقد
     قيمة الصفقة بالـ USDT = الكمية × السعر
     ------------------------------------------------------------ */
  const CONTRACT_SPECS = {
    crypto: { contract: 1, minLot: 0.01, maxLot: 100, step: 0.01, label: 'عملات رقمية' },
    stock: { contract: 1, minLot: 0.01, maxLot: 100, step: 0.01, label: 'أسهم عالمية' },
    metals: { contract: 10, minLot: 0.01, maxLot: 50, step: 0.01, label: 'معادن' },
    commodity: { contract: 100, minLot: 0.01, maxLot: 20, step: 0.01, label: 'سلع' },
  };
  const lotFixed = (value) => {
    const n = Math.round((Number(value) + Number.EPSILON) * 100) / 100;
    return Object.is(n, -0) ? 0 : n;
  };
  function specFor(asset) {
    if (!asset) return CONTRACT_SPECS.crypto;
    if (asset.kind === 'crypto') return CONTRACT_SPECS.crypto;
    if (asset.kind === 'stock') return CONTRACT_SPECS.stock;
    const sym = String(asset.symbol || '').toUpperCase();
    return METALS.has(sym) ? CONTRACT_SPECS.metals : CONTRACT_SPECS.commodity;
  }
  const qtyFromLot = (lot, spec) => qtyRound(Math.max(0, Number(lot) || 0) * (spec ? spec.contract : 1));
  // اللوت بيتحرك بخطوة الأصل (Lot Step) ويفضل جوّا الحدود — نفس سلوك البروكر
  function snapLot(value, spec) {
    const step = Number(spec && spec.step) > 0 ? Number(spec.step) : 0.01;
    const raw = Number(value) || 0;
    const snapped = Math.round(raw / step) * step;
    return lotFixed(Math.min(spec.maxLot, Math.max(spec.minLot, snapped)));
  }

  /* ------------------------------------------------------------
     محرك الحسابات المالية الموحّد (دقة 2 خانة للـ USDT · 8 للكمية)
     PnL = اتجاه × (سعر الخروج − سعر الدخول) × الكمية
     ROI% = صافي PnL ÷ الهامش المحجوز × 100
     ------------------------------------------------------------ */
  const money = (value) => {
    const n = Math.round((Number(value) + Number.EPSILON) * 100) / 100;
    return Object.is(n, -0) ? 0 : n;
  };
  const qtyRound = (value) => {
    const n = Math.round((Number(value) + Number.EPSILON) * 1e8) / 1e8;
    return Object.is(n, -0) ? 0 : n;
  };
  const pctRound = (value) => {
    const n = Math.round((Number(value) + Number.EPSILON) * 100) / 100;
    return Object.is(n, -0) ? 0 : n;
  };
  function pnlMath({ side: tradeSide, entry, exit, qty, leverage, feeRate = FEE_RATE }) {
    const lev = Math.min(MAX_LEVERAGE, Math.max(1, Number(leverage) || 1));
    const e = Number(entry) || 0;
    const x = Number(exit) || 0;
    const q = Number(qty) || 0;
    const dir = tradeSide === 'sell' ? -1 : 1;
    const entryNotional = q * e;
    const exitNotional = q * x;
    const margin = entryNotional / lev;
    const gross = dir * (x - e) * q;
    const feeOpen = entryNotional * feeRate;
    const feeClose = exitNotional * feeRate;
    const net = gross - feeOpen - feeClose;
    return {
      dir,
      qty: q,
      entryNotional,
      exitNotional,
      exposure: entryNotional,
      margin,
      gross,
      feeOpen,
      feeClose,
      fees: feeOpen + feeClose,
      net,
      pricePct: e > 0 ? dir * (x - e) / e * 100 : 0,
      roiPct: margin > 0 ? net / margin * 100 : 0,
    };
  }

  /* ------------------------------------------------------------
     حالة عامة
     ------------------------------------------------------------ */
  const els = {};
  let modal = null;
  let openKey = null;          // مفتاح الأصل المعروض حالياً
  let assets = new Map();      // نسخة من آخر snapshot
  let pairListKeys = [];       // ترتيب قائمة الأسواق
  let side = 'buy';
  let orderType = 'market';   // market | pending
  let pendingTrigger = 'limit'; // limit | stop
  let orderEditId = null;
  let levelDrag = null;   // مستوى SL/TP تحت السحب على الشارت
  let levelTimer = 0;     // فحص SL/TP + الوقف المتحرك للمراكز ذات الرافعة
  let leverage = prefs.leverage;
  // مدة الصفقة: 0 = بدون مؤقت (يدوي) · الباقي بالمللي ثانية
  const TRADE_DURATIONS = [0, 5000, 15000, 60000, 300000];
  let tradeDuration = 15000;
  const durationLabel = (ms) => (!ms ? 'يدوي' : ms >= 60000 ? `${Math.round(ms / 60000)}m` : `${Math.round(ms / 1000)}s`);
  let timedWatchTimer = 0;
  let timeframe = prefs.timeframe; // فريم الشارت الحالي (محفوظ)
  let chartType = 'candle';  // candle | line | area
  const indicators = { ema20: true, ema50: false, ema200: false, bb: false, rsi: false, volume: true };
  let marketTab = 'crypto';  // تبويب قائمة الأسواق: crypto | metals | stock
  let activePct = 0;
  let sizeMode = prefs.sizeMode; // value = USDT/الكمية · lot = حجم اللوت (محفوظ)
  let lotHintTimer = 0;
  let bookTimer = 0;
  let tapeTimer = 0;
  let tape = [];
  let dockTab = 'orders';
  // حاسبة اللوت بالمخاطرة
  let riskPct = 1;          // نسبة المخاطرة من الرصيد
  let riskSlMode = 'pct';   // pct = وقف بنسبة · price = وقف بسعر
  let riskSlPct = 1.5;      // نسبة وقف الخسارة
  let riskSlPrice = 0;      // سعر وقف الخسارة في وضع «سعر»
  let riskLot = null;       // آخر لوت مقترح جاهز للتطبيق
  // التنفيذ الحقيقي على Binance Futures USDT-M (بوضع المالك)
  let execMode = 'off';        // off | testnet | live
  let execReady = false;
  let execCfg = null;
  let execBalance = null;      // {usdt, wallet} من حساب Futures
  let execPositions = [];      // مراكز حقيقية من Binance
  let execPollTimer = 0;
  let execBusy = false;
  let realTrade = false;       // توجيه الفورم للتنفيذ الحقيقي
  let execCfgLoaded = false;

  // شريط الحالة السفلي (اتصال / آخر صفقة / حركة السعر)
  let statusOpenPrice = null;
  let statusBarLast = 0;

  /* ------------------------------------------------------------
     المحفظة التجريبية
     ------------------------------------------------------------ */
  // سعر الدخول (متوسط التكلفة) لكل أصل — بيتحسب من الصفقات القديمة لو المحفظة قديمة
  function rebuildEntries(fills) {
    const entries = {};
    for (const f of [...fills].reverse()) {
      const ticker = String(f.symbol).toUpperCase();
      const e = entries[ticker] || { qty: 0, cost: 0 };
      if (f.side === 'buy') {
        e.qty += f.amount;
        e.cost += f.total + (f.fee || 0);
      } else if (e.qty > 0) {
        const avg = e.cost / e.qty;
        const sold = Math.min(f.amount, e.qty);
        e.qty -= sold;
        e.cost -= avg * sold;
      }
      entries[ticker] = e;
    }
    return entries;
  }

  function loadAccount() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      if (raw && typeof raw === 'object' && typeof raw.usdt === 'number') {
        const fills = Array.isArray(raw.fills) ? raw.fills : [];
        return {
          usdt: raw.usdt,
          uid: Number(raw.uid) || 0,
          holdings: raw.holdings || {},
          entries: raw.entries && typeof raw.entries === 'object' ? raw.entries : rebuildEntries(fills),
          orders: Array.isArray(raw.orders) ? raw.orders : [],
          fills,
          closed: Array.isArray(raw.closed) ? raw.closed : [],
          leveraged: Array.isArray(raw.leveraged) ? raw.leveraged : [],
          timed: Array.isArray(raw.timed) ? raw.timed : [],
        };
      }
    } catch (error) { /* تجاهل */ }
    return { usdt: START_USDT, holdings: {}, entries: {}, orders: [], fills: [], closed: [], leveraged: [], timed: [] };
  }

  let account = loadAccount();

  /* ------------------------------------------------------------
     ربط المحفظة التجريبية برصيد الحساب الفعلي (users.demo_balance)
     - الرصيد الافتراضي/الفعلي بيتقرا من السيرفر أول ما الفورم يفتح
     - أي تغيير في المحفظة بيتبعت للسيرفر عشان الملف الشخصي والفورم يفضلوا متساويين
     ------------------------------------------------------------ */
  let walletUserId = 0;   // صاحب المحفظة المرتبطة بالحساب (0 = زائر)
  let demoPushTimer = 0;
  let demoLastPushed = null;

  function freshAccount(usdt, uid) {
    const value = Number(usdt);
    return {
      usdt: money(Number.isFinite(value) && value >= 0 ? value : START_USDT),
      uid: Number(uid) || 0,
      holdings: {}, entries: {}, orders: [], fills: [], closed: [], leveraged: [], timed: [],
    };
  }

  // محفظة فاضية = مفيش صفقات/أصول/أوامر محفوظة (يعني لسه مفيش تاريخ يستحق الحفاظ عليه)
  function walletIsEmpty() {
    return !(account.fills && account.fills.length)
      && !(account.closed && account.closed.length)
      && !(account.orders && account.orders.length)
      && !(account.leveraged && account.leveraged.length)
      && !(account.timed && account.timed.length)
      && !(account.holdings && Object.keys(account.holdings).length);
  }

  function pushDemoBalance() {
    if (!walletUserId) return;
    const value = money(Number(account.usdt));
    if (!Number.isFinite(value) || value < 0) return;
    if (demoLastPushed != null && Math.abs(demoLastPushed - value) < 0.005) return;
    demoLastPushed = value;
    window.clearTimeout(demoPushTimer);
    demoPushTimer = window.setTimeout(() => {
      fetch('/api/demo/balance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ balance: value }),
      }).catch(() => { /* زائر أو الشبكة واقفة — المحفظة المحلية شغالة */ });
      // مزامنة أداء المتداول (Equity/Net Profit/Win Rate) مع جدول المتصدرين (async, non-blocking)
      try {
        const s = journalStats();
        const eq = money(account.usdt + (typeof holdingsValue === 'function' ? holdingsValue() : 0) + (typeof openPositionsValue === 'function' ? openPositionsValue() : 0));
        fetch('/api/leaderboard/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ equity: eq, netProfit: s.net, winRate: s.winRate }),
        }).catch(() => { /* تجاهل */ });
      } catch (e) { /* تجاهل */ }
    }, 400);
  }

  function syncLeaderboardNow() {
    if (!walletUserId) return;
    try {
      const s = journalStats();
      const eq = money(account.usdt + (typeof holdingsValue === 'function' ? holdingsValue() : 0) + (typeof openPositionsValue === 'function' ? openPositionsValue() : 0));
      fetch('/api/leaderboard/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ equity: eq, netProfit: s.net, winRate: s.winRate }),
      }).catch(() => { /* تجاهل */ });
    } catch (e) { /* تجاهل */ }
  }

  async function syncDemoWallet() {
    let user = null;
    try {
      const res = await fetch('/api/auth/me', {
        headers: { Accept: 'application/json' }, cache: 'no-store', credentials: 'same-origin',
      });
      if (!res.ok) return;
      const data = await res.json();
      user = data && data.ok ? data.user : null;
    } catch (error) {
      return;
    }
    if (!user) { walletUserId = 0; return; }   // زائر — بنسيب المحفظة المحلية زي ما هي

    const uid = Number(user.id) || 0;
    const rawServer = user.balance != null ? user.balance : user.demo_balance;
    const server = Number(rawServer);
    const hasServer = Number.isFinite(server) && server >= 0;
    walletUserId = uid;

    let changed = false;
    if (account.uid && uid && Number(account.uid) !== uid) {
      // حساب تدريبي جديد/مستخدم مختلف: محفظة نضيفة برصيده الفعلي
      account = freshAccount(hasServer ? server : START_USDT, uid);
      changed = true;
    } else {
      if (!account.uid && uid) { account.uid = uid; changed = true; }
      const local = Number(account.usdt);
      // محفظة فاضية ورقمها مش متساوي مع رصيد الحساب → نعتمد رصيد الحساب الفعلي
      if (hasServer && walletIsEmpty() && (!Number.isFinite(local) || Math.abs(local - server) > 0.005)) {
        account.usdt = money(server);
        changed = true;
      }
    }

    if (changed) {
      try { localStorage.setItem(STORE_KEY, JSON.stringify(account)); } catch (error) { /* تجاهل */ }
      updateWalletChip();
      if (modal) { renderWallet(); syncForm(); renderDock(); }
    }
    demoLastPushed = money(Number(account.usdt));
  }

  const saveAccount = () => {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(account)); } catch (error) { /* تجاهل */ }
    updateWalletChip();
    renderWalletModal();
    pushDemoBalance();
    window.dispatchEvent(new CustomEvent('pulse:wallet', { detail: { usdt: account.usdt } }));
  };

  // دفتر الصفقات المغلقة — نقطة الكتابة الوحيدة (تقريب مالي موحّد)
  function pushClosed(trade) {
    if (!Array.isArray(account.closed)) account.closed = [];
    account.closed.unshift({
      symbol: String(trade.symbol || '').toUpperCase(),
      side: trade.side === 'sell' ? 'sell' : 'buy',
      amount: qtyRound(trade.amount),
      entry: Number(trade.entry) || 0,
      exit: Number(trade.exit) || 0,
      pnl: money(trade.pnl),
      pct: pctRound(trade.pct),
      leverage: Math.min(MAX_LEVERAGE, Math.max(1, Number(trade.leverage) || 1)),
      margin: money(trade.margin),
      fees: money(trade.fees),
      source: trade.source === 'copy' ? 'copy' : trade.source === 'bot' ? 'bot' : trade.source === 'assistant' ? 'assistant' : 'manual',
      timed: !!trade.timed,
      note: noteText(trade.note),
      ts: Number(trade.ts) || Date.now(),
    });
    if (account.closed.length > 120) account.closed.length = 120;
    reportTradeXp(account.closed[0]);
    // مزامنة أداء المتداول مع جدول المتصدرين (async)
    try { syncLeaderboardNow(); } catch (e) { /* تجاهل */ }
  }

  // إبلاغ السيرفر بنتيجة الصفقة المغلقة لحساب نقاط الأسبوع (idempotent بـ trade_ref)
  function reportTradeXp(trade) {
    if (!trade) return;
    const pnl = Number(trade.pnl);
    if (!Number.isFinite(pnl) || pnl <= 0) return;
    const ref = `${trade.symbol}-${trade.ts}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      fetch('/api/xp/trade-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ trade_ref: ref, profit: pnl, symbol: trade.symbol, ts: trade.ts }),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data && data.ok && data.week) {
            window.dispatchEvent(new CustomEvent('pulse:xp', { detail: data.week }));
          }
        })
        .catch(() => { /* تجاهل */ });
    } catch (error) { /* تجاهل */ }
  }

  /* ------------------------------------------------------------
     شارة المحفظة في الشريط العلوي (ظاهرة دايماً حتى خارج شاشة التداول)
     ------------------------------------------------------------ */
  let chipLastBalance = null;
  function updateWalletChip() {
    const valueNode = $('demo-wallet-value');
    if (!valueNode) return;
    valueNode.textContent = fmt(account.usdt, 2);
    if (chipLastBalance != null && Math.abs(chipLastBalance - account.usdt) > 1e-9) {
      valueNode.classList.remove('flash-up', 'flash-down');
      void valueNode.offsetWidth;
      valueNode.classList.add(account.usdt > chipLastBalance ? 'flash-up' : 'flash-down');
    }
    chipLastBalance = account.usdt;
  }

  function initWalletChip() {
    const chip = $('demo-wallet');
    if (!chip) return;
    chip.addEventListener('click', openWalletModal);
    updateWalletChip();
    syncDemoWallet();
  }

  /* ------------------------------------------------------------
     نافذة تفاصيل المحفظة (Wallet & PnL Tracker)
     - الرصيد الحالي + إجمالي الأرباح/الخسائر وصافي PnL
     - سجل الصفقات المنتهية: بكل عملية بيع بنطابقها بمتوسط تكلفة الشراء
     ------------------------------------------------------------ */
  let walletPrevOverflow = '';

  function closedTrades() {
    const book = new Map();
    const out = [];
    const fills = Array.isArray(account.fills) ? [...account.fills].reverse() : [];
    for (const f of fills) {
      const ticker = String(f.symbol || '').toUpperCase();
      const cur = book.get(ticker) || { qty: 0, cost: 0, fees: 0, note: '' };
      const amount = Number(f.amount) || 0;
      if (f.side === 'buy') {
        cur.qty += amount;
        cur.cost += Number(f.total) || 0;
        cur.fees += Number(f.fee) || 0;
        if (f.note) cur.note = f.note;
        book.set(ticker, cur);
        continue;
      }
      if (cur.qty <= 1e-12 || amount <= 0) { book.set(ticker, cur); continue; }
      const sold = Math.min(amount, cur.qty);
      const avg = cur.cost / cur.qty;
      const price = Number(f.price) || 0;
      const buyFeeShare = cur.fees * (sold / cur.qty);
      const sellFeeShare = (Number(f.fee) || 0) * (sold / amount);
      out.push({
        symbol: ticker,
        side: 'buy',
        amount: qtyRound(sold),
        entry: avg,
        exit: price,
        pnl: money((price - avg) * sold - buyFeeShare - sellFeeShare),
        pct: pctRound(avg > 0 ? ((price - avg) / avg) * 100 : 0),
        leverage: 1,
        margin: money(avg * sold),
        fees: money(buyFeeShare + sellFeeShare),
        source: 'manual',
        timed: false,
        note: noteText(f.note || cur.note),
        ts: f.ts,
      });
      cur.qty -= sold;
      cur.cost -= avg * sold;
      cur.fees -= buyFeeShare;
      book.set(ticker, cur);
    }
    const manual = out.reverse();
    const ledger = Array.isArray(account.closed)
      ? account.closed.map((t) => ({
          symbol: String(t.symbol || '').toUpperCase(),
          side: t.side === 'sell' ? 'sell' : 'buy',
          amount: Number(t.amount) || 0,
          entry: Number(t.entry) || 0,
          exit: Number(t.exit) || 0,
          pnl: money(t.pnl),
          pct: pctRound(t.pct),
          leverage: Math.min(MAX_LEVERAGE, Math.max(1, Number(t.leverage) || 1)),
          margin: money(t.margin),
          fees: money(t.fees),
          source: t.source || 'bot',
          timed: !!t.timed,
          note: noteText(t.note),
          ts: Number(t.ts) || 0,
        }))
      : [];
    return manual.concat(ledger).sort((a, b) => a.ts - b.ts);
  }

  function renderWalletModal() {
    const box = $('wallet-modal');
    if (!box || box.hidden) return;

    const balance = $('wallet-balance');
    if (balance) balance.textContent = fmt(account.usdt, 2);

    const trades = closedTrades();
    let profit = 0;
    let loss = 0;
    let wins = 0;
    for (const t of trades) {
      if (t.pnl > 0) profit += t.pnl;
      else if (t.pnl < 0) loss += -t.pnl;
      if (t.pnl > 0) wins += 1;
    }
    profit = money(profit);
    loss = money(loss);
    const net = money(profit - loss);

    const profitNode = $('wallet-profit');
    if (profitNode) profitNode.textContent = `+${fmt(profit, 2)}`;
    const lossNode = $('wallet-loss');
    if (lossNode) lossNode.textContent = `−${fmt(loss, 2)}`;
    const netNode = $('wallet-net');
    if (netNode) netNode.textContent = `${net >= 0 ? '+' : '−'}${fmt(Math.abs(net), 2)}`;
    const netCard = $('wallet-net-card');
    if (netCard) {
      netCard.classList.toggle('is-up', net > 1e-9);
      netCard.classList.toggle('is-down', net < -1e-9);
    }

    const count = $('wallet-trade-count');
    if (count) count.textContent = `${trades.length} صفقة منتهية`;
    const winrate = $('wallet-winrate');
    if (winrate) winrate.textContent = trades.length ? `نسبة النجاح ${Math.round((wins / trades.length) * 100)}%` : 'نسبة النجاح —';

    const body = $('wallet-history-body');
    if (!body) return;
    if (!trades.length) {
      body.innerHTML = '<div class="wallet-empty">لسه مفيش صفقات مغلقة.<br>أي عملية بيع بتحقق الربح أو الخسارة وبتظهر هنا فورًا.</div>';
      return;
    }
    body.innerHTML = `<table class="wallet-table">
      <thead><tr>
        <th>الوقت</th><th>الزوج</th><th>نوع الصفقة</th><th>سعر الدخول</th><th>سعر الخروج</th><th>الهامش</th><th>ROI %</th><th>PnL</th>
      </tr></thead><tbody>${trades.slice(-30).reverse().map((t) => {
        const up = t.pnl >= 0;
        const pct = Math.abs(t.pct) < 0.005 ? 0 : t.pct;
        const dir = t.side === 'sell' ? 'بيع' : 'شراء';
        const src = t.source === 'bot' ? 'AI' : t.source === 'assistant' ? 'AI مساعد' : t.source === 'copy' ? 'نسخ' : 'يدوي';
        const levTag = t.leverage > 1 ? `<span class="wallet-tag">${t.leverage}x</span>` : '';
        const timedTag = t.timed ? '<span class="wallet-tag">تلقائي</span>' : '';
        return `<tr>
          <td>${clockTime(t.ts)}</td>
          <td><b>${tickerLabel(t.symbol)}</b>${noteTag(t.note)}</td>
          <td><span class="wallet-tag">${dir}</span> <span class="wallet-tag">${src}</span> ${levTag}${timedTag}</td>
          <td>${fmt(t.entry)}</td>
          <td>${fmt(t.exit)}</td>
          <td>${Number(t.margin) > 0 ? fmt(t.margin, 2) : '—'}</td>
          <td class="wallet-result ${up ? 'wallet-result--up' : 'wallet-result--down'}" title="النسبة على الهامش${t.leverage > 1 ? ` (رافعة ${t.leverage}x)` : ''}">${pct > 0 ? '+' : pct < 0 ? '−' : ''}${Math.abs(pct).toFixed(2)}%</td>
          <td class="wallet-result ${up ? 'wallet-result--up' : 'wallet-result--down'}">${up ? '+' : '−'}${fmt(Math.abs(t.pnl), 2)}</td>
        </tr>`;
      }).join('')}</tbody></table>`;
  }

  function openWalletModal() {
    const box = $('wallet-modal');
    if (!box) return;
    walletPrevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    box.hidden = false;
    renderWalletModal();
  }

  function closeWalletModal() {
    const box = $('wallet-modal');
    if (!box || box.hidden) return;
    box.hidden = true;
    document.body.style.overflow = walletPrevOverflow || '';
  }

  function initWalletModal() {
    const box = $('wallet-modal');
    if (!box) return;
    const closeBtn = $('wallet-close');
    if (closeBtn) closeBtn.addEventListener('click', closeWalletModal);
    const done = $('wallet-done');
    if (done) done.addEventListener('click', closeWalletModal);
    box.querySelectorAll('[data-wallet-close]').forEach((n) => n.addEventListener('click', closeWalletModal));
    const tradeBtn = $('wallet-trade');
    if (tradeBtn) tradeBtn.addEventListener('click', () => {
      closeWalletModal();
      const target = (openKey && assets.has(openKey)) ? openKey
        : assets.has('crypto:bitcoin') ? 'crypto:bitcoin'
        : pairListKeys[0];
      if (target) open(target);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !box.hidden) closeWalletModal();
    });
    // زر "التفاصيل" جوه شاشة التداول بيفتح نفس النافذة فوق الشاشة
    document.addEventListener('click', (e) => {
      if (e.target.closest('#tv-wallet-detail')) openWalletModal();
    });
  }

  /* ------------------------------------------------------------
     أدوات تنسيق
     ------------------------------------------------------------ */
  const formatters = new Map();
  function nf(digits) {
    if (!formatters.has(digits)) {
      formatters.set(digits, new Intl.NumberFormat('en-US', {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      }));
    }
    return formatters.get(digits);
  }

  function decimalsFor(value) {
    const abs = Math.abs(Number(value) || 0);
    if (abs >= 1000) return 2;
    if (abs >= 1) return 2;
    if (abs >= 0.01) return 4;
    if (abs >= 0.0001) return 5;
    return 8;
  }

  const fmt = (value, digits) =>
    value == null || !Number.isFinite(Number(value))
      ? '—'
      : nf(digits == null ? decimalsFor(value) : digits).format(Number(value));

  const fmtPct = (value) =>
    value == null || !Number.isFinite(Number(value))
      ? '—'
      : `${Number(value) >= 0 ? '+' : ''}${Number(value).toFixed(2)}%`;

  function fmtCompact(value) {
    const v = Number(value);
    if (value == null || !Number.isFinite(v)) return '—';
    const abs = Math.abs(v);
    if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${(v / 1e3).toFixed(2)}K`;
    return nf(abs >= 1 ? 2 : 4).format(v);
  }

  function amountDecimals(price) {
    const p = Number(price) || 0;
    if (p >= 1000) return 5;
    if (p >= 1) return 4;
    if (p >= 0.01) return 2;
    return 0;
  }

  function clockTime(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  const $ = (id) => document.getElementById(id);

  /* ------------------------------------------------------------
     رسائل النجاح / الخطأ (Toast) — نفس ستايل الصفحة الرئيسية
     ------------------------------------------------------------ */
  function toast(message, kind = 'success', opts) {
    if (window.PulseSound && !(opts && opts.silent)) window.PulseSound.play(kind);
    const wrap = $('toasts');
    if (!wrap) return;
    const node = document.createElement('div');
    node.className = `toast toast--${kind}`;
    const icon = kind === 'error' ? '!' : kind === 'info' ? 'i' : kind === 'sell' ? '↓' : kind === 'alert' ? '🔔' : '✓';
    node.innerHTML = `<span class="toast__icon">${icon}</span><span class="toast__text"></span>`;
    node.querySelector('.toast__text').textContent = message;
    wrap.appendChild(node);
    window.setTimeout(() => {
      node.classList.add('toast--out');
      window.setTimeout(() => node.remove(), 260);
    }, kind === 'error' ? 5200 : kind === 'alert' ? 6000 : 3600);
  }

  /* ------------------------------------------------------------
     بيانات الزوج الحالي
     ------------------------------------------------------------ */
  const currentAsset = () => (openKey ? assets.get(openKey) : null);

  // عملة التسعير: كل اللي على Binance (عملات + أسهم مُرمّزة) بالـ USDT، والباقي USD
  const isBinanceAsset = (asset) => !!asset && (asset.kind === 'crypto' || asset.source === 'binance');
  const quoteOf = (asset) => (isBinanceAsset(asset) ? 'USDT' : 'USD');

  function pairLabel(asset) {
    const sym = prettySymbol(asset);
    return PRETTY_SYMBOLS[String(asset && asset.symbol ? asset.symbol : '').toUpperCase()] ? sym : `${sym}/${quoteOf(asset)}`;
  }

  // اسم موحّد للرمز في كل الشاشات (XAU/USD بدل GC=F) مهما كان مصدر السعر
  function tickerLabel(ticker) {
    const asset = findAssetByTicker(ticker);
    return asset ? pairLabel(asset) : String(ticker || '').toUpperCase();
  }

  /* ------------------------------------------------------------
     مصدر البيانات / نوع الأصل
     شارة صغيرة في الهيدر وكروت القائمة عشان المستخدم يعرف
     السعر جاي منين (Binance / Yahoo Finance / سوق السلع...)
     بدل الحيرة لما نفس الاسم يتكرر بأكثر من نتيجة
     ------------------------------------------------------------ */
  const SOURCE_NAMES = {
    binance: 'Binance',
    okx: 'OKX',
    bybit: 'Bybit',
    coingecko: 'CoinGecko',
    yfinance: 'Yahoo Finance',
    yahoo: 'Yahoo Finance',
    'yahoo-spark': 'Yahoo Finance',
  };

  function assetSourceInfo(asset) {
    if (!asset) return { text: '—', title: 'مصدر البيانات غير معروف' };
    const key = String(asset.source || '').toLowerCase();
    const vendor = SOURCE_NAMES[key] || '';
    const quote = quoteOf(asset);
    const kindName = chartCategory(asset);
    const text = vendor ? `${vendor} · ${quote}` : `${kindName} · ${quote}`;
    let title;
    if (vendor && key === 'binance' && asset.kind === 'stock') {
      title = `سهم مُرمّز على ${vendor} — سعر لحظي مقوّم بـ ${quote}`;
    } else if (vendor) {
      title = `مصدر السعر: ${vendor} — التسعير بعملة ${quote}`;
    } else {
      title = `نوع الأصل: ${kindName} — التسعير بعملة ${quote}`;
    }
    return { text, title };
  }

  /* ------------------------------------------------------------
     أيقونات الأصول: لوجو العملات (CoinGecko ← CoinCap ← CryptoIcons)
     + لوجوهات الشركات للأسهم (FMP) + إيموجي المعادن والسلع
     كل الصور lazy عشان القائمة الكبيرة (200+ أصل) تفضل سريعة
     ------------------------------------------------------------ */
  const COMMODITY_ICONS = {
    'GC=F': '🥇', 'SI=F': '🥈', 'CL=F': '🛢️', 'NG=F': '🔥', 'BZ=F': '🛢️',
    'HG=F': '🟠', 'PL=F': '⚪', 'PA=F': '🔘', 'HO=F': '🛢️', 'RB=F': '⛽',
    'ZC=F': '🌽', 'ZW=F': '🌾', 'ZS=F': '🫘', 'KC=F': '☕', 'SB=F': '🍬',
    'CT=F': '☁️', 'CC=F': '🍫', 'LE=F': '🐄', 'HE=F': '🐖',
  };
  const BADGE_HUES = [16, 200, 280, 340, 45, 160, 220, 300];
  // المعادن الرئيسية الخمسة ليها تبويب مستقل في قائمة الأسواق، والنفط/الغاز في تبويب السلع
  const METALS = new Set(['GC=F', 'SI=F', 'PL=F', 'PA=F', 'HG=F']);
  const isMetalAsset = (asset) => !!asset && asset.kind === 'commodity'
    && METALS.has(String(asset.symbol || '').toUpperCase());
  const PRETTY_SYMBOLS = {
    'GC=F': 'XAU/USD', 'SI=F': 'XAG/USD', 'PL=F': 'XPT/USD', 'PA=F': 'XPD/USD',
    'HG=F': 'HG/USD', 'CL=F': 'WTI/USD', 'NG=F': 'NG/USD', 'RB=F': 'RBOB/USD',
  };
  const prettySymbol = (asset) => PRETTY_SYMBOLS[String(asset && asset.symbol ? asset.symbol : '').toUpperCase()]
    || String(asset && asset.symbol ? asset.symbol : '').toUpperCase();
  function hashStr(s) {
    let h = 0;
    for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) | 0;
    return Math.abs(h);
  }
  const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

  // ملحوظة الصفقة: نص قصير وآمن للعرض في الجداول
  const noteText = (value) => String(value == null ? '' : value).trim().slice(0, 80);
  const noteTag = (value) => {
    const text = noteText(value);
    return text ? `<span class="tv-trade-note" title="ملحوظة الصفقة">✎ ${escAttr(text)}</span>` : '';
  };

  // سلسلة احتياطية للصور: لو أول CDN فشل يجرب اللي بعده، ولو كلهم فشلوا تظهر الشارة الملونة
  window.pulseIconError = function pulseIconError(img) {
    const alts = (img.dataset.alts || '').split('|').filter(Boolean);
    if (alts.length) {
      img.dataset.alts = alts.slice(1).join('|');
      img.src = alts[0];
    } else {
      img.remove();
    }
  };

  function iconSources(asset, sym) {
    const kind = asset ? asset.kind : '';
    if (kind === 'crypto') {
      const t = encodeURIComponent(sym.toLowerCase());
      const urls = [];
      if (asset.image) urls.push(asset.image); // CoinGecko (الأدق)
      urls.push(`https://assets.coincap.io/assets/icons/${t}@2x.png`);
      urls.push(`https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/128/color/${t}.png`);
      return urls;
    }
    if (kind === 'stock') {
      // السهم المُرمّز على Binance (AAPLB) نفس شركة السهم الأصلي (AAPL)
      const ticker = asset.source === 'binance' && sym.endsWith('B') ? sym.slice(0, -1) : sym;
      return [`https://financialmodelingprep.com/image-stock/${encodeURIComponent(ticker)}.png`];
    }
    return []; // السلع والمعادن: إيموجي من غير أي طلب شبكة
  }

  // بيرجع عنصر أيقونة موحّد: اللوجو الحقيقي لو متاح، وإلا شارة ملونة / إيموجي المعدن
  function assetIconHtml(asset) {
    const sym = String(asset && asset.symbol ? asset.symbol : '').toUpperCase();
    const hue = BADGE_HUES[hashStr(sym) % BADGE_HUES.length];
    const letter = (sym.replace(/[^A-Z0-9]/g, '')[0] || '?');
    const emoji = COMMODITY_ICONS[sym];
    const fallback = emoji
      ? `<span class="tv-coin__fallback tv-coin__fallback--emoji">${emoji}</span>`
      : `<span class="tv-coin__fallback" style="--badge-hue:${hue}">${letter}</span>`;
    const urls = iconSources(asset, sym);
    const stockCls = asset && asset.kind === 'stock' ? ' tv-coin__img--stock' : '';
    const img = urls.length
      ? `<img class="tv-coin__img${stockCls}" src="${escAttr(urls[0])}" data-alts="${escAttr(urls.slice(1).join('|'))}" alt="" loading="lazy" decoding="async" onerror="pulseIconError(this)">`
      : '';
    return `<span class="tv-coin">${fallback}${img}</span>`;
  }

  function refPrice(asset) {
    if (orderType === 'pending') {
      const typed = Number(els.price.value);
      if (Number.isFinite(typed) && typed > 0) return typed;
    }
    return asset ? Number(asset.price) : null;
  }

  /* ------------------------------------------------------------
     فتح / إغلاق الشاشة
     ------------------------------------------------------------ */
  function open(key) {
    // من غير زوج محدد: نرجع لآخر أصل كان المتداول بيتصفحه
    const wanted = key || prefs.key;
    const asset = assets.get(wanted);
    if (!asset) return;
    key = wanted;
    modal = modal || buildModal();
    openKey = key;
    tape = [];
    document.body.style.overflow = 'hidden';
    modal.hidden = false;

    const switching = modal.dataset.pair !== key;
    modal.dataset.pair = key;
    if (switching) {
      drawDraft = null;
      drawHover = null;
      measureDraft = null;
      selectedDrawingId = null;
      hideTextPopup();
      setMarketTab(asset.kind === 'crypto' ? 'crypto' : asset.kind === 'stock' ? 'stock' : isMetalAsset(asset) ? 'metals' : 'commodity');
      renderHead(true);
      renderChart(true);
      drawOverlay();
      renderBook();
      wsConnect(asset);
      renderMarkets();
      renderDock();
      if (orderType === 'pending') {
        els.price.value = asset.price == null
          ? ''
          : Number(asset.price).toFixed(decimalsFor(Number(asset.price)));
      }
    } else {
      renderHead();
    }
    syncForm();
    renderWallet();
    syncDemoWallet();
    renderTimersBar();
    renderDock();
    seedRiskStop(switching);
    closeAlerts();
    applyPrefsUi();
    closeSwitcher();
    updateCandleTimer(true);
    savePrefs({ key });
    renderAlerts();
    paintRisk();
    startTimers();
    renderTape();
    renderRealUi();
    if (!execCfgLoaded) {
      execCfgLoaded = true;
      loadExecConfig();
    } else if (execReady) {
      loadExecPositions(true);
    }
    startExecPoll();
  }

  // خلي تبويب القائمة متوافق مع الأصل المفتوح (عشان القائمة ما تضيعش الزوج الحالي)
  function setMarketTab(tab) {
    if (marketTab === tab) return;
    marketTab = tab;
    els['tv-search'].value = '';
    modal.querySelectorAll('[data-market-tab]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.marketTab === tab);
    });
  }

  function close() {
    if (!modal) return;
    modal.hidden = true;
    modal.dataset.pair = '';
    openKey = null;
    selectedDrawingId = null;
    hideTextPopup();
    stopTimers();
    stopExecPoll();
    wsDisconnect();
    document.body.style.overflow = '';
  }

  /* ------------------------------------------------------------
     مؤقّت إغلاق الشمعة الحالية (Candle Timer)
     ------------------------------------------------------------ */
  const TF_SECONDS = { '1': 60, '15': 900, '30': 1800, '60': 3600, '240': 14400, 'D': 86400, 'W': 604800 };
  let candleTimer = 0;
  let candleLast = 0;

  function candleLabel(secs) {
    if (secs >= 86400) {
      const d = Math.floor(secs / 86400);
      const h = Math.floor((secs % 86400) / 3600);
      return `${d}ي ${String(h).padStart(2, '0')}س`;
    }
    const pad = (n) => String(n).padStart(2, '0');
    if (secs >= 3600) {
      return `${Math.floor(secs / 3600)}:${pad(Math.floor((secs % 3600) / 60))}:${pad(secs % 60)}`;
    }
    return `${pad(Math.floor(secs / 60))}:${pad(secs % 60)}`;
  }

  function updateCandleTimer(force) {
    const txt = els['tv-candle-txt'];
    if (!txt) return;
    const now = Date.now();
    if (!force && now - candleLast < 400) return;
    candleLast = now;
    const span = (TF_SECONDS[String(timeframe)] || 900) * 1000;
    const left = span - (now % span);
    const secs = Math.max(0, Math.ceil(left / 1000));
    txt.textContent = candleLabel(secs);
    const fill = els['tv-candle-fill'];
    if (fill) fill.style.width = `${Math.min(100, Math.max(0, 100 - (left / span) * 100)).toFixed(1)}%`;
    const wrap = els['tv-candle'];
    if (wrap) {
      wrap.classList.toggle('is-soon', secs <= 30);
      wrap.dataset.tf = String(timeframe);
      wrap.title = `الوقت المتبقي لإغلاق شمعة ${tfLabel(timeframe)}`;
    }
  }

  function tfLabel(tf) {
    const map = { '1': '1m', '15': '15m', '30': '30m', '60': '1H', '240': '4H', D: '1D', W: '1W' };
    return map[String(tf)] || String(tf);
  }

  function startTimers() {
    stopTimers();
    bookTimer = window.setInterval(() => renderBook(), 700);
    tapeTimer = window.setInterval(() => pushFakeTrade(), 900);
    candleTimer = window.setInterval(() => updateCandleTimer(), 500);
    levelTimer = window.setInterval(() => guardPositions(), 600);
    updateCandleTimer(true);
  }

  function stopTimers() {
    window.clearInterval(bookTimer);
    window.clearInterval(tapeTimer);
    window.clearInterval(candleTimer);
    window.clearInterval(levelTimer);
    bookTimer = 0;
    tapeTimer = 0;
    candleTimer = 0;
    levelTimer = 0;
  }

  /* ------------------------------------------------------------
     بناء النافذة (مرة واحدة)
     ------------------------------------------------------------ */
  function buildModal() {
    const node = document.createElement('div');
    node.className = 'tv-modal';
    node.hidden = true;
    node.innerHTML = `
      <div class="tv-modal__backdrop" data-tv-close></div>
      <div class="tv-shell" role="dialog" aria-modal="true" aria-label="شاشة التداول">

        <header class="tv-head" dir="ltr">
          <div class="tv-head__start">
            <span id="tv-logo" class="tv-coin tv-coin--lg"></span>
            <div class="tv-head__pairtext">
              <div class="tv-head__pairrow">
                <h2 id="tv-pair" class="tv-num">—</h2>
                <span class="tv-head__cat" id="tv-head-cat">—</span>
                <span class="tv-head__src" id="tv-head-src" dir="ltr" title="مصدر السعر">—</span>
              </div>
              <small id="tv-name">—</small>
            </div>
          </div>
          <div class="tv-head__market">
            <dl class="tv-stats">
              <div><dt id="tv-vol-base-label">حجم 24س</dt><dd id="tv-vol-base">—</dd></div>
              <div><dt>أعلى 24س</dt><dd id="tv-high">—</dd></div>
              <div><dt>أقل 24س</dt><dd id="tv-low">—</dd></div>
              <div><dt>أكبر تغير</dt><dd id="tv-change-abs">—</dd></div>
              <div class="tv-stat--hide"><dt>حجم 24س (USDT)</dt><dd id="tv-vol-quote">—</dd></div>
            </dl>
            <div class="tv-head__price">
              <span id="tv-last-price" class="tv-price-big">—</span>
              <span class="tv-head__pricemeta">
                <span id="tv-change" class="tv-chip flat">—</span>
                <span id="tv-fresh" class="tv-fresh" data-tone="ok" hidden>—</span>
              </span>
            </div>
          </div>
          <div class="tv-head__end">
            <span class="tv-head__mini">
              <b id="tv-mini-pair" class="tv-num">—</b>
              <i>1W</i>
            </span>
            <div class="tv-lang" id="tv-lang" role="group" aria-label="Language / اللغة">
              <button type="button" data-lang="ar" class="is-active" aria-pressed="true" title="العربية">AR</button>
              <button type="button" data-lang="en" aria-pressed="false" title="English">EN</button>
            </div>
            <button class="tv-alert-btn" id="tv-switch-btn" type="button" aria-expanded="false" aria-controls="tv-switch" title="تبديل سريع للأصول (Ctrl + K)">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="6.5"/><path d="m20 20-3.6-3.6"/><path d="M11 8.5v5M8.5 11h5"/>
              </svg>
            </button>
            <button class="tv-alert-btn" id="tv-alerts-btn" type="button" aria-expanded="false" aria-controls="tv-alerts" title="تنبيهات السعر">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M18 8a6 6 0 1 0-12 0c0 6-2 7-2 7h16s-2-1-2-7"/>
                <path d="M10.3 20a2 2 0 0 0 3.4 0"/>
              </svg>
              <span class="tv-alert-btn__count" id="tv-alerts-count" hidden>0</span>
            </button>
            <button class="tv-sound" id="tv-sound" type="button" aria-pressed="false" title="كتم أصوات التداول">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M11 5 6 9H3v6h3l5 4V5z"/>
                <path class="sound-toggle__wave" d="M15.5 8.5a5 5 0 0 1 0 7"/>
                <path class="sound-toggle__wave" d="M18.5 5.5a9 9 0 0 1 0 13"/>
                <path class="sound-toggle__mute" d="M22 9l-6 6M16 9l6 6"/>
              </svg>
            </button>
            <button class="tv-close" type="button" data-tv-close aria-label="إغلاق">✕</button>
          </div>
        </header>

        <!-- لوحة تنبيهات السعر -->
        <div class="tv-alerts" id="tv-alerts" hidden role="dialog" aria-label="تنبيهات السعر">
          <header class="tv-alerts__head">
            <b>تنبيهات السعر</b>
            <span class="tv-alerts__tools">
              <button class="tv-alerts__sound" id="tv-alerts-sound" type="button" aria-pressed="false" title="كتم صوت التنبيهات">🔔</button>
              <button class="tv-alerts__close" type="button" data-alerts-close aria-label="إغلاق التنبيهات">✕</button>
            </span>
          </header>
          <div class="tv-alerts__pair" id="tv-alerts-pair">—</div>
          <div class="tv-alerts__dir" role="group" aria-label="اتجاه الوصول للسعر">
            <button type="button" data-alert-dir="above" class="is-active">أعلى من</button>
            <button type="button" data-alert-dir="below">أقل من</button>
          </div>
          <label class="tv-alerts__field">
            <span>السعر المستهدف</span>
            <input id="tv-alerts-price" type="number" step="any" min="0" inputmode="decimal" placeholder="0.00">
          </label>
          <div class="tv-alerts__quick" role="group" aria-label="أسعار سريعة">
            <button type="button" data-alert-quick="now">السعر الحالي</button>
            <button type="button" data-alert-quick="1">+1%</button>
            <button type="button" data-alert-quick="2">+2%</button>
            <button type="button" data-alert-quick="-1">−1%</button>
          </div>
          <button class="tv-alerts__add" id="tv-alerts-add" type="button">إضافة تنبيه</button>
          <div class="tv-alerts__list" id="tv-alerts-list"></div>
        </div>

        <!-- التبديل السريع للأصول -->
        <div class="tv-switch" id="tv-switch" hidden role="dialog" aria-label="تبديل سريع للأصول">
          <header class="tv-switch__head">
            <b>تبديل سريع للأصول</b>
            <span class="tv-switch__kbd">Ctrl + K</span>
            <button class="tv-alerts__close" type="button" data-switch-close aria-label="إغلاق التبديل السريع">✕</button>
          </header>
          <label class="tv-switch__search">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
            <input id="tv-switch-input" type="search" placeholder="ابحث بالاسم أو الرمز… مثال: BTC" autocomplete="off" spellcheck="false">
          </label>
          <div class="tv-switch__list" id="tv-switch-list"></div>
        </div>

        <!-- شريط الحساب: الرصيد والهامش في سطر واحد -->
        <div class="tv-walletbar" dir="rtl">
          <div class="tv-strip" id="tv-strip" aria-label="بيانات الحساب والهامش">
            <span class="tv-strip__cell"><i>Balance</i><b id="tv-balance">—</b></span>
            <span class="tv-strip__cell"><i>Equity</i><b id="tv-equity">—</b></span>
            <span class="tv-strip__cell"><i>Margin</i><b id="tv-strip-margin">—</b></span>
            <span class="tv-strip__cell"><i>Free Margin</i><b id="tv-strip-free">—</b></span>
            <span class="tv-strip__cell"><i>Margin Level</i><b id="tv-strip-level">—</b></span>
            <button class="tv-strip__more" id="tv-wallet-detail" type="button" title="تفاصيل المحفظة والأصول">التفاصيل</button>
          </div>
          <div class="tv-margin-alert" id="tv-margin-alert" hidden role="status" aria-live="polite"></div>
        </div>

        <!-- تنويه المنصة التعليمية -->
        <div class="tv-demo-notice" id="tv-demo-notice" role="note">
          <span class="tv-demo-notice__text" id="tv-demo-notice-text">منصة تعليمية — رصيد افتراضي وأسعار سوق حقيقية.</span>
        </div>

        <!-- شريط العدّادات: كل صفقة مؤقتة نشطة ووقتها المتبقي -->
        <div class="tv-timers" id="tv-timers" hidden></div>

        <div class="tv-body" dir="ltr">

          <!-- اليسار: سجل الطلبات / الصفقات -->
          <aside class="tv-col tv-col--book tv-panel">
            <div class="tv-tabs">
              <button type="button" data-book-tab="book" class="is-active">Order Book</button>
              <button type="button" data-book-tab="trades">Trades</button>
              <span id="tv-ws-badge" class="tv-ws-badge" hidden title="بث لحظي مباشر من Binance">● LIVE</span>
            </div>
            <div class="tv-book__pair">
              <span id="tv-book-logo" class="tv-coin"></span>
              <b id="tv-book-pair" class="tv-num">—</b>
            </div>
            <div class="tv-book__meter" id="tv-book-meter" hidden title="توازن العمق بين الطلبات والعروض">
              <span class="tv-book__meter-bid" id="tv-book-bid-pct">—</span>
              <span class="tv-book__meter-track"><i id="tv-book-bid-bar"></i></span>
              <span class="tv-book__meter-ask" id="tv-book-ask-pct">—</span>
            </div>
            <div id="tv-book-view" class="tv-book">
              <div class="tv-book__head">
                <span id="tv-book-price-head">Price (USDT)</span><span>Amount</span><span>Total</span>
              </div>
              <div id="tv-asks"></div>
              <div class="tv-mid"><b id="tv-mid-price">—</b><small id="tv-mid-spread">Spread —</small></div>
              <div id="tv-bids"></div>
            </div>
            <div id="tv-trades-view" class="tv-book" hidden>
              <div class="tv-book__head">
                <span>Price (USDT)</span><span>Amount</span><span>Time</span>
              </div>
              <div id="tv-tape" class="tv-tape"></div>
            </div>
          </aside>

          <!-- المنتصف: الشارت + فورم الأوامر -->
          <section class="tv-col tv-col--main">
            <div class="tv-panel tv-chart-panel">
              <!-- شريط بيانات حي: الأصل + الفئة + حالة السوق + OHLC -->
              <div class="tv-ohlc" id="tv-ohlc">
                <div class="tv-ohlc__id">
                  <span class="tv-ohlc__cat" id="tv-chart-cat">—</span>
                  <b class="tv-ohlc__name" id="tv-chart-name">—</b>
                  <span class="tv-ohlc__status" id="tv-chart-status" data-state="closed"><i aria-hidden="true"></i><span id="tv-chart-status-text">—</span></span>
                </div>
                <div class="tv-ohlc__values tv-num" id="tv-ohlc-values">
                  <span>O <b id="tv-ohlc-o">—</b></span>
                  <span>H <b id="tv-ohlc-h">—</b></span>
                  <span>L <b id="tv-ohlc-l">—</b></span>
                  <span>C <b id="tv-ohlc-c" class="is-flat">—</b></span>
                  <span class="tv-ohlc__chg" id="tv-ohlc-chg">—</span>
                  <span class="tv-ohlc__vol">Vol <b id="tv-ohlc-vol">—</b></span>
                </div>
              </div>
              <div class="tv-tf" role="toolbar" aria-label="أدوات الشارت">
                <span class="tv-tf__group" role="group" aria-label="الفريم الزمني">
                  <button type="button" data-tf="1">1m</button>
                  <button type="button" data-tf="15" class="is-active">15m</button>
                  <button type="button" data-tf="30">30m</button>
                  <button type="button" data-tf="60">1H</button>
                  <button type="button" data-tf="240">4H</button>
                  <button type="button" data-tf="D">1D</button>
                  <button type="button" data-tf="W">1W</button>
                </span>
                <span class="tv-candle" id="tv-candle" title="الوقت المتبقي لإغلاق الشمعة الحالية">
                  <span class="tv-candle__ring"><b id="tv-candle-fill"></b></span>
                  <span class="tv-candle__txt"><i>إغلاق الشمعة</i><b id="tv-candle-txt">—</b></span>
                </span>
                <span class="tv-tf__spacer"></span>
                <span class="tv-ctype" role="group" aria-label="نوع عرض الشارت">
                  <button type="button" data-ctype="candle" class="is-active" aria-pressed="true" title="شموع يابانية">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M7 4v3M7 17v3M17 6v3M17 15v3"/><rect x="4.5" y="7" width="5" height="10" rx="1"/><rect x="14.5" y="9" width="5" height="6" rx="1"/></svg>
                  </button>
                  <button type="button" data-ctype="line" aria-pressed="false" title="خط سعري">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 17l5-6 4 3 5-7 4 3"/></svg>
                  </button>
                  <button type="button" data-ctype="area" aria-pressed="false" title="منطقة سعرية">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 16l5-7 4 3 5-6 4 3"/><path d="M3 20h18" opacity=".45"/></svg>
                  </button>
                </span>
                <span class="tv-ind">
                  <button type="button" class="tv-ind__btn" id="tv-ind-btn" aria-expanded="false" aria-controls="tv-ind-menu" title="قائمة المؤشرات الفنية">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19V5M4 19h16"/><path d="M7 15c2 0 2-6 4-6s2 4 3.5 4 2-5 3.5-5"/></svg>
                    المؤشرات
                  </button>
                  <div class="tv-ind__menu" id="tv-ind-menu" hidden>
                    <label><input type="checkbox" data-ind="ema20" checked> <span>EMA 20</span><i class="tv-ind__sw" style="--sw:#f0b90b"></i></label>
                    <label><input type="checkbox" data-ind="ema50"> <span>EMA 50</span><i class="tv-ind__sw" style="--sw:#4b8bf5"></i></label>
                    <label><input type="checkbox" data-ind="ema200"> <span>EMA 200</span><i class="tv-ind__sw" style="--sw:#c084fc"></i></label>
                    <label><input type="checkbox" data-ind="bb"> <span>Bollinger (20, 2)</span><i class="tv-ind__sw" style="--sw:#38bdf8"></i></label>
                    <label><input type="checkbox" data-ind="rsi"> <span>RSI 14</span><i class="tv-ind__sw" style="--sw:#c084fc"></i></label>
                    <label><input type="checkbox" data-ind="volume" checked> <span>Volume</span><i class="tv-ind__sw" style="--sw:#0ecb81"></i></label>
                  </div>
                </span>
                <button type="button" class="tv-order-btn" id="tv-order-btn" title="تنفيذ أمر شراء / بيع">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
                  تنفيذ أمر
                </button>
                <button type="button" class="tv-mode" id="tv-mode" data-chart-mode title="بدّل بين شارت TradingView والشارت المحلي">TV</button>
                <button type="button" class="tv-fullscreen" id="tv-fullscreen" data-fullscreen aria-label="ملء الشاشة" title="ملء الشاشة (F)">⛶</button>
                <span class="tv-zoom" title="اسحب بالماوس للتحرك · عجلة الماوس للتكبير">
                  <button type="button" data-zoom="out" aria-label="تصغير" title="تصغير (−)">−</button>
                  <button type="button" data-zoom="in" aria-label="تكبير" title="تكبير (+)">+</button>
                  <button type="button" data-zoom="fit" aria-label="كل الشموع" title="كل الشموع">⤢</button>
                  <button type="button" data-zoom="latest" class="tv-zoom__latest" aria-label="أحدث الشموع" title="أحدث الشموع" hidden>أحدث ⟶</button>
                </span>
              </div>
              <div class="tv-chart" id="tv-chart">
                <aside class="chart-draw-toolbar" id="tv-draw-toolbar" role="toolbar" aria-label="أدوات الرسم والتحليل الفني على الشارت">
                  <button type="button" class="chart-draw-btn is-active" data-draw-tool="select" title="مؤشر الاختيار والتحريك (V)" aria-pressed="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M5 3l14 7.5-6.2 1.8L11 18.5 5 3z"/>
                    </svg>
                  </button>
                  <button type="button" class="chart-draw-btn" data-draw-tool="crosshair" title="مؤشر التقاطع (Crosshair)" aria-pressed="false">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M12 3v6M12 15v6M3 12h6M15 12h6"/>
                      <circle cx="12" cy="12" r="1.6"/>
                    </svg>
                  </button>
                  <span class="chart-draw-sep" aria-hidden="true"></span>
                  <button type="button" class="chart-draw-btn chart-draw-btn--group" data-draw-group="lines" title="أدوات الخطوط: اتجاه، شعاع، أفقي، عمودي، قناة" aria-pressed="false">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M4 18L20 6"/><circle cx="4" cy="18" r="1.7"/><circle cx="20" cy="6" r="1.7"/>
                    </svg>
                    <i class="chart-draw-caret" aria-hidden="true"></i>
                  </button>
                  <button type="button" class="chart-draw-btn chart-draw-btn--group" data-draw-group="fib" title="تصحيح فيبوناتشي" aria-pressed="false">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M4 5.5h16M4 9.5h16M4 13.5h16M4 18h16" opacity=".85"/>
                      <path d="M4.5 18L19.5 5.5" opacity=".5" stroke-dasharray="2 2"/>
                    </svg>
                    <i class="chart-draw-caret" aria-hidden="true"></i>
                  </button>
                  <button type="button" class="chart-draw-btn chart-draw-btn--group" data-draw-group="shapes" title="الأشكال: مستطيل، بيضاوي، فرشاة" aria-pressed="false">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <rect x="4" y="6.5" width="11" height="9" rx="1.5"/>
                      <ellipse cx="16" cy="14" rx="4.5" ry="3.5"/>
                    </svg>
                    <i class="chart-draw-caret" aria-hidden="true"></i>
                  </button>
                  <button type="button" class="chart-draw-btn chart-draw-btn--group" data-draw-group="markup" title="نصوص وأسهم إشارة" aria-pressed="false">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M4 6.5V4.5h10v2"/><path d="M9 4.5v11"/><path d="M5.5 15.5h7"/>
                      <path d="M18 19V9"/><path d="M15.5 11.5L18 9l2.5 2.5"/>
                    </svg>
                    <i class="chart-draw-caret" aria-hidden="true"></i>
                  </button>
                  <button type="button" class="chart-draw-btn chart-draw-btn--group" data-draw-group="positions" title="أدوات الصفقات: شراء / بيع" aria-pressed="false">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <rect x="4" y="5" width="16" height="6" rx="1.2"/>
                      <rect x="4" y="13" width="16" height="6" rx="1.2" opacity=".45"/>
                    </svg>
                    <i class="chart-draw-caret" aria-hidden="true"></i>
                  </button>
                  <button type="button" class="chart-draw-btn" data-draw-tool="measure" title="مسطرة القياس (Measure)" aria-pressed="false">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M4 16L16 4"/><path d="M7 19l12-12"/><path d="M4 16h3v3"/>
                    </svg>
                  </button>
                  <span class="chart-draw-sep" aria-hidden="true"></span>
                  <button type="button" class="chart-draw-btn chart-draw-btn--toggle" id="tv-draw-magnet" title="المغناطيس: الالتصاق بأسعار الشموع (Magnet)" aria-pressed="false">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M6 4v7a6 6 0 0 0 12 0V4"/><path d="M6 8h4M14 8h4"/>
                    </svg>
                  </button>
                  <button type="button" class="chart-draw-btn chart-draw-btn--toggle" id="tv-draw-lock" title="قفل الرسومات (Lock)" aria-pressed="false">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <rect x="5" y="10.5" width="14" height="9" rx="2"/>
                      <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>
                    </svg>
                  </button>
                  <button type="button" class="chart-draw-btn chart-draw-btn--toggle" id="tv-draw-hide" title="إخفاء / إظهار الرسومات" aria-pressed="false">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.6"/>
                    </svg>
                  </button>
                  <button type="button" class="chart-draw-btn chart-draw-btn--clear" id="tv-draw-clear" title="حذف كل الرسومات (Delete All)" aria-label="حذف كل الرسومات">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M3 6h18"/>
                      <path d="M8 6V4.5A1.5 1.5 0 0 1 9.5 3h5A1.5 1.5 0 0 1 16 4.5V6"/>
                      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
                      <path d="M10 11v6M14 11v6"/>
                    </svg>
                  </button>
                </aside>
                <div class="tv-chart__stage" id="tv-chart-stage">
                  <div id="tv-widget" class="tv-widget"></div>
                  <canvas id="tv-canvas" tabindex="0"></canvas>
                  <canvas id="tv-draw-canvas" class="tv-draw-canvas" aria-label="طبقة الرسم على الشارت"></canvas>
                  <div class="tv-hist-hint" id="tv-hist-hint" hidden>جارٍ تحميل شموع أقدم…</div>
                </div>
              </div>
            </div>
            <div class="tv-panel tv-form-panel">
              <div class="tv-form">
                <div class="tv-spec" id="tv-spec" aria-label="مواصفات الأصل والعقد">
                  <div class="tv-spec__head">
                    <span>مواصفات العقـد</span>
                    <b id="tv-spec-label">—</b>
                  </div>
                  <div class="tv-spec__grid">
                    <span class="tv-spec__cell"><i>حجم العقد</i><b id="tv-spec-contract">—</b></span>
                    <span class="tv-spec__cell"><i>أقل لوت</i><b id="tv-spec-minlot">—</b></span>
                    <span class="tv-spec__cell"><i>أقصى لوت</i><b id="tv-spec-maxlot">—</b></span>
                    <span class="tv-spec__cell"><i>خطوة اللوت</i><b id="tv-spec-step">—</b></span>
                    <span class="tv-spec__cell"><i>الرافعة</i><b id="tv-spec-lev">—</b></span>
                    <span class="tv-spec__cell"><i>العمولة</i><b id="tv-spec-fee">—</b></span>
                  </div>
                </div>
                <div class="tv-side" id="tv-side" data-active="buy">
                  <span class="tv-side__glider"></span>
                  <button type="button" data-side="buy" class="is-active">شراء</button>
                  <button type="button" data-side="sell">بيع</button>
                </div>
                <div class="tv-types" id="tv-order-types">
                  <button type="button" data-type="market" class="is-active">تنفيذ فوري Market</button>
                  <button type="button" data-type="pending">أمر معلق Pending</button>
                </div>
                <div class="tv-pend" id="tv-pend" hidden role="group" aria-label="نوع الأمر المعلق">
                  <button type="button" data-pend="limit" class="is-active">Limit</button>
                  <button type="button" data-pend="stop">Stop</button>
                </div>
                <div class="tv-real" id="tv-real" hidden>
                  <button class="tv-real__toggle" id="tv-real-toggle" type="button" aria-pressed="false" title="بدّل بين التداول التجريبي والتنفيذ الحقيقي">
                    <span class="tv-real__glider"></span>
                  </button>
                  <div class="tv-real__info">
                    <b id="tv-real-label">وضع تجريبي</b>
                    <small id="tv-real-sub">التنفيذ على محفظة وهمية</small>
                  </div>
                </div>
                <label class="tv-field" id="tv-price-field" hidden>
                  <span class="tv-field__label">سعر التفعيل</span>
                  <input id="tv-price" type="number" step="any" min="0" inputmode="decimal" placeholder="0.00">
                  <span class="tv-field__unit" id="tv-price-unit">USDT</span>
                </label>
                <small class="tv-pend-note" id="tv-pend-note" hidden></small>
                <div class="tv-sizemode" id="tv-sizemode" data-mode="value" role="group" aria-label="طريقة إدخال حجم الصفقة">
                  <button type="button" data-size-mode="lot">حجم اللوت</button>
                  <button type="button" data-size-mode="value" class="is-active">USDT / الكمية</button>
                </div>
                <div class="tv-lot" id="tv-lot-field" hidden>
                  <div class="tv-lot__row">
                    <button type="button" class="tv-lot__step" data-lot-step="-1" aria-label="تقليل حجم اللوت">−</button>
                    <label class="tv-field tv-field--lot">
                      <span class="tv-field__label">حجم اللوت</span>
                      <input id="tv-lot" type="number" step="0.01" min="0.01" max="100" inputmode="decimal" placeholder="0.01" autocomplete="off">
                      <span class="tv-field__unit">LOT</span>
                    </label>
                    <button type="button" class="tv-lot__step" data-lot-step="1" aria-label="زيادة حجم اللوت">+</button>
                  </div>
                  <div class="tv-lot__quick" id="tv-lot-quick">
                    <button type="button" data-lot-quick="0.01">0.01</button>
                    <button type="button" data-lot-quick="0.05">0.05</button>
                    <button type="button" data-lot-quick="0.1">0.10</button>
                    <button type="button" data-lot-quick="0.5">0.50</button>
                    <button type="button" data-lot-quick="1">1.00</button>
                  </div>
                  <small class="tv-lot__spec" id="tv-lot-spec">—</small>
                  <p class="tv-lot__hint" id="tv-lot-hint" hidden></p>
                </div>
                <label class="tv-field">
                  <span class="tv-field__label">الكمية</span>
                  <input id="tv-amount" type="number" step="any" min="0" inputmode="decimal" placeholder="0.00">
                  <span class="tv-field__unit" id="tv-amount-unit">—</span>
                </label>
                <div class="tv-pcts">
                  <button type="button" data-pct="25">25%</button>
                  <button type="button" data-pct="50">50%</button>
                  <button type="button" data-pct="75">75%</button>
                  <button type="button" data-pct="100">100%</button>
                </div>
                <div class="tv-lev">
                  <div class="tv-lev__top">
                    <span>الرافعة المالية</span>
                    <b id="tv-lev-val">1x · Spot</b>
                  </div>
                  <input id="tv-lev" type="range" min="1" max="50" step="1" value="1" aria-label="الرافعة المالية">
                  <div class="tv-lev__marks"><span>1x</span><span>5x</span><span>10x</span><span>25x</span><span>50x</span></div>
                </div>
                <div class="tv-dur" id="tv-dur">
                  <div class="tv-dur__top">
                    <span>مدة الصفقة · إغلاق تلقائي</span>
                    <b id="tv-dur-val">15s</b>
                  </div>
                  <div class="tv-dur__segs" id="tv-dur-segs">
                    <button type="button" data-trade-duration="0">يدوي</button>
                    <button type="button" data-trade-duration="5000">5s</button>
                    <button type="button" data-trade-duration="15000" class="is-active">15s</button>
                    <button type="button" data-trade-duration="60000">1m</button>
                    <button type="button" data-trade-duration="300000">5m</button>
                  </div>
                  <small class="tv-dur__hint" id="tv-dur-hint">الصفقة هتتقفل تلقائيًا عند نهاية العداد بالسعر اللحظي.</small>
                </div>
                <div class="tv-info"><span>المتاح</span><b id="tv-avail">—</b></div>
                <div class="tv-info" id="tv-power-row" hidden><span>القوة الشرائية</span><b id="tv-power">—</b></div>
                <div class="tv-info"><span id="tv-total-label">الإجمالي</span><b id="tv-total">—</b></div>
                <div class="tv-info" id="tv-margin-row" hidden><span>الهامش المطلوب</span><b id="tv-margin">—</b></div>
                <div class="tv-info"><span>العمولة 0.1%</span><b id="tv-fee">—</b></div>
                <div class="tv-calc" id="tv-calc">
                  <div class="tv-calc__head">
                    <span class="tv-calc__title">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 7h8M8 11h2M14 11h2M8 15h2M14 15h2"/></svg>
                      حاسبة الربح والمخاطرة
                    </span>
                    <span class="tv-calc__rr" id="tv-calc-rr" title="نسبة العائد إلى المخاطرة">R:R —</span>
                  </div>
                  <div class="tv-calc__grid">
                    <label class="tv-calc__field tv-calc__field--tp">
                      <span>هدف الربح %</span>
                      <input id="tv-tp" type="number" step="0.5" min="0" value="5" inputmode="decimal">
                    </label>
                    <label class="tv-calc__field tv-calc__field--sl">
                      <span>وقف الخسارة %</span>
                      <input id="tv-sl" type="number" step="0.5" min="0" value="3" inputmode="decimal">
                    </label>
                  </div>
                  <div class="tv-calc__bar"><i class="tv-calc__reward" id="tv-calc-reward"></i><i class="tv-calc__risk" id="tv-calc-risk"></i></div>
                  <div class="tv-calc__rows">
                    <div class="tv-calc__row tv-calc__row--up"><span>ربح متوقع</span><b id="tv-calc-profit">—</b></div>
                    <div class="tv-calc__row tv-calc__row--down"><span>خسارة متوقعة</span><b id="tv-calc-loss">—</b></div>
                  </div>
                  <p class="tv-calc__riskline" id="tv-calc-riskline" hidden></p>
                </div>
                <div class="tv-risk" id="tv-risk">
                  <div class="tv-risk__head">
                    <span class="tv-risk__title">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l8 4v5c0 4.6-3.4 8.2-8 9-4.6-.8-8-4.4-8-9V7z"/><path d="M12 8v4M12 15.5h.01"/></svg>
                      حاسبة اللوت حسب المخاطرة
                    </span>
                    <span class="tv-risk__tag" id="tv-risk-tag">—</span>
                  </div>
                  <div class="tv-risk__pcts" role="group" aria-label="نسبة المخاطرة من الرصيد">
                    <button type="button" data-risk-pct="0.5">0.5%</button>
                    <button type="button" data-risk-pct="1" class="is-active">1%</button>
                    <button type="button" data-risk-pct="2">2%</button>
                    <button type="button" data-risk-pct="5">5%</button>
                    <label class="tv-risk__custom">
                      <input id="tv-risk-pct" type="number" min="0" max="50" step="0.1" value="1" inputmode="decimal" aria-label="نسبة المخاطرة">
                      <span>%</span>
                    </label>
                  </div>
                  <div class="tv-risk__modes" role="group" aria-label="طريقة تحديد وقف الخسارة">
                    <button type="button" data-risk-sl="pct" class="is-active">وقف بنسبة</button>
                    <button type="button" data-risk-sl="price">وقف بسعر</button>
                  </div>
                  <div class="tv-risk__grid">
                    <label class="tv-risk__field" id="tv-risk-slpct-field">
                      <span>وقف الخسارة %</span>
                      <input id="tv-risk-slpct" type="number" min="0" step="0.1" value="1.5" inputmode="decimal">
                    </label>
                    <label class="tv-risk__field" id="tv-risk-slprice-field" hidden>
                      <span>سعر وقف الخسارة</span>
                      <input id="tv-risk-slprice" type="number" min="0" step="any" inputmode="decimal" placeholder="0.00">
                    </label>
                  </div>
                  <div class="tv-risk__out">
                    <div class="tv-risk__cell"><span>اللوت المقترح</span><b id="tv-risk-lot">—</b></div>
                    <div class="tv-risk__cell"><span>الخسارة عند الوقف</span><b id="tv-risk-loss">—</b></div>
                    <div class="tv-risk__cell"><span>قيمة الصفقة</span><b id="tv-risk-value">—</b></div>
                    <div class="tv-risk__cell"><span>الهامش المطلوب</span><b id="tv-risk-margin">—</b></div>
                    <div class="tv-risk__cell"><span>العمولة (دخول + خروج)</span><b id="tv-risk-fee">—</b></div>
                    <div class="tv-risk__cell"><span>العائد / المخاطرة</span><b id="tv-risk-rr">—</b></div>
                  </div>
                  <button class="tv-risk__apply" id="tv-risk-apply" type="button" disabled>تطبيق اللوت</button>
                  <p class="tv-risk__note" id="tv-risk-note" hidden></p>
                </div>
                <label class="tv-note">
                  <span class="tv-note__label">ملحوظة على الصفقة <i>اختياري</i></span>
                  <input id="tv-note" type="text" maxlength="80" placeholder="سبب الدخول… مثل: كسر مقاومة أو إعادة اختبار" autocomplete="off">
                </label>
                <button class="tv-submit tv-submit--buy" id="tv-submit" type="button">شراء</button>
              </div>
            </div>
          </section>

          <!-- اليمين: قائمة الأسواق -->
          <aside class="tv-col tv-col--markets tv-panel">
            <div class="tv-market-tabs" dir="ltr">
                              <button type="button" data-market-tab="commodity" title="السلع والطاقة: نفط، غاز، ومنتجات زراعية">سلع</button>
              <button type="button" data-market-tab="stock" title="الأسهم العالمية: أسهم السوق الأمريكي وأسهم مُرمّزة على Binance">أسهم</button>
              <button type="button" data-market-tab="metals" title="المعادن: ذهب، فضة، بلاتين، بالاديوم">معادن</button>
              <button type="button" data-market-tab="crypto" class="is-active" title="أزواج العملات الرقمية المقوّمة بالـ USDT">USDT</button>
            </div>
            <label class="tv-search">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                <circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>
              </svg>
              <input id="tv-search" type="search" placeholder="ابحث في كل الأسواق (اسم أو رمز)…" autocomplete="off" spellcheck="false" aria-label="البحث في كل الأسواق">
            </label>
            <div class="tv-pairs__head" dir="ltr">
              <span>الزوج</span>
              <span>آخر سعر</span>
              <span>24س تغير</span>
            </div>
            <div id="tv-pairs" class="tv-pairs"></div>
          </aside>
        </div>

        <!-- الشريط السفلي: الأوامر المعلقة / أصولي / السجل -->
        <footer class="tv-dock" dir="ltr">
          <div class="tv-dock__tabs" dir="rtl">
            <button type="button" data-dock-tab="history">سجل الصفقات</button>
            <button type="button" data-dock-tab="journal">أداء المتداول</button>
            <button type="button" data-dock-tab="assets">أصولي</button>
            <button type="button" data-dock-tab="orders" class="is-active">أوامر معلقة <span id="tv-orders-count">0</span></button>
            <button type="button" data-dock-tab="realtime" hidden>مراكز حقيقية <span id="tv-real-count">0</span></button>
          </div>
          <div class="tv-dock__body" id="tv-dock-body"></div>
        </footer>

        <!-- شريط حالة سفلي: الاتصال + آخر صفقة + التدفق + حركة السعر -->
        <div class="tv-statusbar" id="tv-statusbar" dir="ltr" role="status" aria-live="off">
          <span class="tv-statusbar__item tv-statusbar__conn" id="tv-status-conn"><i aria-hidden="true"></i><span>—</span></span>
          <span class="tv-statusbar__sep" aria-hidden="true"></span>
          <span class="tv-statusbar__item" id="tv-status-feed">آخر صفقة —</span>
          <span class="tv-statusbar__sep" aria-hidden="true"></span>
          <span class="tv-statusbar__item" id="tv-status-flow">تدفق —</span>
          <span class="tv-statusbar__sep" aria-hidden="true"></span>
          <span class="tv-statusbar__item" id="tv-status-move">منذ الفتح —</span>
          <span class="tv-statusbar__spacer"></span>
          <span class="tv-statusbar__item tv-statusbar__muted" id="tv-status-clock">—</span>
        </div>

        <!-- درج تنفيذ الأمر (فورم الشراء/البيع) -->
        <div class="tv-drawer" id="tv-drawer" hidden>
          <div class="tv-drawer__scrim" data-drawer-close></div>
          <aside class="tv-drawer__panel" role="dialog" aria-label="تنفيذ أمر">
            <header class="tv-drawer__head">
              <b>تنفيذ أمر</b>
              <span class="tv-drawer__pair" id="tv-drawer-pair">—</span>
              <button type="button" class="tv-close" data-drawer-close aria-label="إغلاق">✕</button>
            </header>
          </aside>
        </div>
      </div>`;

    document.body.appendChild(node);

    // نقل فورم التنفيذ لدرج جانبي، والشريط السفلي جوه شبكة الجسم (زي التصميم المرجعي)
    const drawerPanel = node.querySelector('.tv-drawer__panel');
    const formPanel = node.querySelector('.tv-form-panel');
    if (drawerPanel && formPanel) drawerPanel.appendChild(formPanel);
    const bodyEl = node.querySelector('.tv-body');
    const dockEl = node.querySelector('.tv-dock');
    if (bodyEl && dockEl) bodyEl.appendChild(dockEl);

    // مراجع العناصر
    ['tv-logo', 'tv-pair', 'tv-name', 'tv-last-price', 'tv-change', 'tv-high', 'tv-low',
     'tv-change-abs', 'tv-vol-base', 'tv-vol-base-label', 'tv-vol-quote',
     'tv-balance', 'tv-equity', 'tv-wallet-detail', 'tv-strip', 'tv-strip-margin', 'tv-strip-free', 'tv-strip-level', 'tv-margin-alert',
     'tv-spec', 'tv-spec-label', 'tv-spec-contract', 'tv-spec-minlot', 'tv-spec-maxlot', 'tv-spec-step', 'tv-spec-lev', 'tv-spec-fee',
     'tv-book-view', 'tv-trades-view', 'tv-asks', 'tv-bids', 'tv-mid-price', 'tv-mid-spread',
     'tv-book-meter', 'tv-book-bid-pct', 'tv-book-ask-pct', 'tv-book-bid-bar',
     'tv-statusbar', 'tv-status-conn', 'tv-status-feed', 'tv-status-flow', 'tv-status-move', 'tv-status-clock',
     'tv-tape', 'tv-chart', 'tv-chart-stage', 'tv-draw-toolbar', 'tv-draw-canvas', 'tv-draw-clear', 'tv-canvas', 'tv-widget', 'tv-mode', 'tv-fullscreen', 'tv-ws-badge', 'tv-book-logo', 'tv-book-pair', 'tv-book-price-head', 'tv-side', 'tv-price-field', 'tv-price',
     'tv-ohlc', 'tv-chart-cat', 'tv-chart-name', 'tv-chart-status', 'tv-chart-status-text',
     'tv-ohlc-o', 'tv-ohlc-h', 'tv-ohlc-l', 'tv-ohlc-c', 'tv-ohlc-chg', 'tv-ohlc-vol', 'tv-ind-btn', 'tv-ind-menu', 'tv-hist-hint',
     'tv-price-unit', 'tv-amount', 'tv-amount-unit', 'tv-avail', 'tv-power', 'tv-power-row', 'tv-total', 'tv-total-label', 'tv-margin', 'tv-margin-row', 'tv-fee', 'tv-fresh',
     'tv-sizemode', 'tv-lot-field', 'tv-lot', 'tv-lot-spec', 'tv-lot-hint',
     'tv-lev', 'tv-lev-val',
     'tv-real', 'tv-real-toggle', 'tv-real-label', 'tv-real-sub',
     'tv-dur', 'tv-dur-val', 'tv-dur-hint', 'tv-timers',
     'tv-pend', 'tv-pend-note', 'tv-tp', 'tv-sl', 'tv-calc-rr', 'tv-calc-profit', 'tv-calc-loss', 'tv-calc-reward', 'tv-calc-risk', 'tv-calc-riskline',
     'tv-submit', 'tv-pairs', 'tv-search', 'tv-dock-body', 'tv-real-count',
     'tv-head-cat', 'tv-head-src', 'tv-mini-pair', 'tv-order-btn', 'tv-drawer', 'tv-drawer-pair',
     'tv-risk-pct', 'tv-risk-slpct', 'tv-risk-slprice', 'tv-risk-lot', 'tv-risk-loss', 'tv-risk-value',
     'tv-risk-margin', 'tv-risk-fee', 'tv-risk-rr', 'tv-risk-tag', 'tv-risk-note', 'tv-risk-apply',
     'tv-risk-slpct-field', 'tv-risk-slprice-field',
     'tv-alerts', 'tv-alerts-btn', 'tv-alerts-price', 'tv-alerts-add', 'tv-alerts-list', 'tv-alerts-count',
     'tv-alerts-pair', 'tv-alerts-sound', 'tv-note',
     'tv-switch', 'tv-switch-btn', 'tv-switch-input', 'tv-switch-list',
     'tv-candle', 'tv-candle-txt', 'tv-candle-fill',
     'tv-draw-magnet', 'tv-draw-lock', 'tv-draw-hide'].forEach((id) => {
      els[id] = node.querySelector(`#${id}`);
    });

    // اختصارات متكررة (tv-price = خانة سعر الأمر المحدد فقط)
    els.lastPrice = els['tv-last-price'];
    els.price = els['tv-price'];
    els.amount = els['tv-amount'];

    bindModal(node);
    return node;
  }

  function bindModal(node) {
    node.addEventListener('click', (event) => {
      if (event.target.closest('[data-tv-close]')) close();
      const drawer = els['tv-drawer'];
      if (!drawer) return;
      if (event.target.closest('#tv-order-btn')) {
        drawer.hidden = false;
      } else if (event.target.closest('[data-drawer-close]')) {
        drawer.hidden = true;
      }
    });

    // Esc يقفل التبديل السريع، ثم درج التنفيذ، ثم الشاشة نفسها
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (switchOpen) {
        closeSwitcher();
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      const drawer = els['tv-drawer'];
      if (drawer && !drawer.hidden) {
        drawer.hidden = true;
        event.stopImmediatePropagation();
      }
    }, true);

    document.addEventListener('keydown', (event) => {
      if (!node || node.hidden) return;
      const panel = node.querySelector('.tv-chart-panel');
      const isFs = panel && panel.classList.contains('is-fullscreen');
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '');
      if (event.key === 'Escape') {
        if (drawDraft) {
          drawDraft = null;
          drawOverlay();
          return;
        }
        if (drawTool !== 'select') {
          setDrawTool('select');
          return;
        }
        if (selectedDrawingId) {
          selectedDrawingId = null;
          drawOverlay();
          return;
        }
        if (isFs) setChartFullscreen(false);
        else close();
      } else if ((event.key === 'f' || event.key === 'F') && !typing) {
        setChartFullscreen(!isFs);
      } else if ((event.key === 'v' || event.key === 'V') && !typing && chartMode === 'local') {
        setDrawTool('select');
      }
    });

    // تبويبات سجل الطلبات / الصفقات
    node.querySelectorAll('[data-book-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        node.querySelectorAll('[data-book-tab]').forEach((b) => b.classList.toggle('is-active', b === btn));
        const isBook = btn.dataset.bookTab === 'book';
        els['tv-book-view'].hidden = !isBook;
        els['tv-trades-view'].hidden = isBook;
        // مؤشر توازن العمق بيخص دفتر الأوامر بس
        if (els['tv-book-meter']) els['tv-book-meter'].hidden = true;
        if (isBook) renderBook();
      });
    });

    // شراء / بيع
    els['tv-side'].querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        side = btn.dataset.side;
        els['tv-side'].dataset.active = side;
        els['tv-side'].querySelectorAll('button').forEach((b) => b.classList.toggle('is-active', b === btn));
        activePct = 0;
        syncPctButtons();
        syncForm();
      });
    });

    // Market / Pending (Limit · Stop)
    node.querySelectorAll('[data-type]').forEach((btn) => {
      btn.addEventListener('click', () => {
        orderType = btn.dataset.type === 'pending' ? 'pending' : 'market';
        node.querySelectorAll('[data-type]').forEach((b) => b.classList.toggle('is-active', b === btn));
        els['tv-price-field'].hidden = orderType !== 'pending';
        if (orderType === 'pending' && !els.price.value) {
          const asset = currentAsset();
          if (asset && asset.price != null) els.price.value = Number(asset.price).toFixed(decimalsFor(asset.price));
        }
        syncPendingHint();
        syncForm();
      });
    });

    node.querySelectorAll('[data-pend]').forEach((btn) => {
      btn.addEventListener('click', () => {
        pendingTrigger = btn.dataset.pend === 'stop' ? 'stop' : 'limit';
        node.querySelectorAll('[data-pend]').forEach((b) => b.classList.toggle('is-active', b === btn));
        syncPendingHint();
        syncForm();
      });
    });

    // التبديل بين التنفيذ التجريبي والحقيقي (Binance Futures)
    const realToggle = node.querySelector('#tv-real-toggle');
    if (realToggle) realToggle.addEventListener('click', () => {
      const asset = currentAsset();
      if (!asset || asset.kind !== 'crypto') {
        toast('التنفيذ الحقيقي متاح للعملات على Binance Futures بس', 'info');
        return;
      }
      if (!realTrade && !adminKeyNow()) {
        toast('سجّل كأدمن من لوحة الإدارة الأول عشان التنفيذ الحقيقي', 'error');
        return;
      }
      realTrade = !realTrade;
      renderRealUi();
      if (realTrade) {
        loadExecPositions(true);
      } else if (tradeDuration === 0) {
        tradeDuration = 15000;
      }
      syncForm();
    });
    node.querySelectorAll('[data-tf]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tf = btn.dataset.tf;
        if (tf === timeframe) return;
        timeframe = tf;
        node.querySelectorAll('[data-tf]').forEach((b) => b.classList.toggle('is-active', b === btn));
        savePrefs({ timeframe: tf });
        updateCandleTimer(true);
        renderChart(true);
      });
    });

    bindChartPointer();
    bindChartDraw(node);
    bindZoomButtons(node);
    bindChartTools(node);
    bindChartMode();
    bindFullscreen();
    bindBookClicks();

    // نسب المحفظة
    node.querySelectorAll('[data-pct]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pct = Number(btn.dataset.pct);
        activePct = activePct === pct ? 0 : pct;
        syncPctButtons();
        applyPct();
      });
    });

    els.price.addEventListener('input', () => { activePct = 0; syncPctButtons(); syncForm(); });
    els.amount.addEventListener('input', () => { activePct = 0; syncPctButtons(); syncForm(); });
    // بعد ما يخلص كتابة الكمية: نلاقيها بخطوة اللوت بالظبط عشان الأرقام متتطابقش
    els.amount.addEventListener('blur', () => {
      const asset = currentAsset();
      if (!asset) return;
      const spec = specFor(asset);
      const qty = qtyRound(Number(els.amount.value) || 0);
      if (!(qty > 0)) return;
      const snapped = qtyFromLot(snapLot(qty / spec.contract, spec), spec);
      if (Math.abs(snapped - qty) > 1e-9) {
        els.amount.value = String(snapped);
        syncForm();
      }
    });

    // التبديل بين إدخال حجم اللوت والطريقة الحالية (USDT / الكمية)
    node.querySelectorAll('[data-size-mode]').forEach((btn) => {
      btn.addEventListener('click', () => setSizeMode(btn.dataset.sizeMode));
    });
    if (els['tv-lot']) {
      els['tv-lot'].addEventListener('input', () => applyLot(els['tv-lot'].value, { keepInput: true }));
      els['tv-lot'].addEventListener('blur', () => {
        const value = Number(els['tv-lot'].value);
        if (Number.isFinite(value) && value > 0) applyLot(value);
      });
    }
    node.querySelectorAll('[data-lot-step]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const spec = specFor(currentAsset());
        const current = Number(els['tv-lot'].value) || 0;
        const next = current > 0 ? current + Number(btn.dataset.lotStep) * spec.step : spec.minLot;
        applyLot(next);
      });
    });
    node.querySelectorAll('[data-lot-quick]').forEach((btn) => {
      btn.addEventListener('click', () => applyLot(Number(btn.dataset.lotQuick)));
    });
    if (els['tv-lev']) els['tv-lev'].addEventListener('input', () => {
      leverage = Math.min(MAX_LEVERAGE, Math.max(1, Math.round(Number(els['tv-lev'].value) || 1)));
      // النص والقوة الشرائية يتحدثوا فوراً مع حركة المؤشر قبل أي حساب تاني
      paintLeverage();
      savePrefs({ leverage });
      if (activePct) applyPct();
      else syncForm();
    });
    node.querySelectorAll('[data-trade-duration]').forEach((btn) => {
      btn.addEventListener('click', () => {
        tradeDuration = TRADE_DURATIONS.includes(Number(btn.dataset.tradeDuration)) ? Number(btn.dataset.tradeDuration) : 0;
        syncDurationUi(true);
        syncForm();
      });
    });
    els['tv-tp'].addEventListener('input', () => { renderCalc(); paintRisk(); });
    els['tv-sl'].addEventListener('input', () => { renderCalc(); paintRisk(); });
    bindRisk(node);
    bindAlerts(node);
    bindSwitcher(node);
    bindTradeLevelDrag();

    // تنفيذ الأمر
    els['tv-submit'].addEventListener('click', submitOrder);

    // زر كتم الصوت في الهيدر — مرتبط بنفس حالة الصوت العامة
    const soundBtn = node.querySelector('#tv-sound');
    if (soundBtn && window.PulseSound) {
      window.PulseSound.onChange((on) => {
        soundBtn.classList.toggle('is-muted', !on);
        soundBtn.setAttribute('aria-pressed', String(!on));
        soundBtn.title = on ? 'كتم أصوات التداول' : 'تفعيل أصوات التداول';
      });
      soundBtn.addEventListener('click', () => window.PulseSound.toggle());
    }

    // تبويبات قائمة الأسواق (USDT / أسهم)
    node.querySelectorAll('[data-market-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setMarketTab(btn.dataset.marketTab);
        renderMarkets();
      });
    });

    // البحث في قائمة الأسواق
    els['tv-search'].addEventListener('input', () => renderMarkets());

    // تبويبات الشريط السفلي
    node.querySelectorAll('[data-dock-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        dockTab = btn.dataset.dockTab;
        node.querySelectorAll('[data-dock-tab]').forEach((b) => b.classList.toggle('is-active', b === btn));
        renderDock();
      });
    });

  }

  /* ------------------------------------------------------------
     الهيدر: السعر اللحظي والإحصائيات
     ------------------------------------------------------------ */
  let lastShownPrice = null;

  function renderHead(force) {
    const asset = currentAsset();
    if (!asset) return;

    els['tv-logo'].innerHTML = assetIconHtml(asset);

    els['tv-pair'].textContent = pairLabel(asset);
    els['tv-name'].textContent = asset.name || '';
    if (els['tv-mini-pair']) els['tv-mini-pair'].textContent = pairLabel(asset);
    if (els['tv-drawer-pair']) els['tv-drawer-pair'].textContent = pairLabel(asset);
    els['tv-book-price-head'].textContent = `Price (${quoteOf(asset)})`;
    if (els['tv-book-logo']) els['tv-book-logo'].innerHTML = assetIconHtml(asset);
    if (els['tv-book-pair']) els['tv-book-pair'].textContent = pairLabel(asset);

    // شريط بيانات الشارت: اسم الأصل + الفئة + حالة السوق
    if (els['tv-chart-name']) els['tv-chart-name'].textContent = `${pairLabel(asset)} · ${asset.name || ''}`.trim();
    if (els['tv-chart-cat']) els['tv-chart-cat'].textContent = chartCategory(asset);
    if (els['tv-head-cat']) els['tv-head-cat'].textContent = headCategory(asset);
    const srcBadge = els['tv-head-src'];
    if (srcBadge) {
      const src = assetSourceInfo(asset);
      srcBadge.textContent = src.text;
      srcBadge.title = src.title;
    }
    const status = marketStatus(asset);
    if (els['tv-chart-status']) els['tv-chart-status'].dataset.state = status.state;
    if (els['tv-chart-status-text']) els['tv-chart-status-text'].textContent = status.text;

    const price = Number(asset.price);
    const priceNode = els.lastPrice;
    if (Number.isFinite(price)) {
      priceNode.textContent = fmt(price);
      if (!force && lastShownPrice != null && price !== lastShownPrice) {
        priceNode.classList.remove('tv-flash-up', 'tv-flash-down');
        void priceNode.offsetWidth;
        priceNode.style.color = price > lastShownPrice ? 'var(--tv-up)' : 'var(--tv-down)';
      } else if (force) {
        priceNode.style.color = '';
      }
      lastShownPrice = price;
    } else {
      priceNode.textContent = '—';
      priceNode.style.color = '';
      lastShownPrice = null;
    }

    const pct = asset.change_pct == null ? null : Number(asset.change_pct);
    const chip = els['tv-change'];
    chip.textContent = `${pct == null ? '—' : (pct >= 0 ? '▲ ' : '▼ ') + fmtPct(pct)}`;
    chip.className = `tv-chip ${pct == null ? 'flat' : pct >= 0 ? 'up' : 'down'}`;

    els['tv-high'].textContent = fmt(asset.high);
    els['tv-low'].textContent = fmt(asset.low);
    const change = asset.change;
    els['tv-change-abs'].textContent =
      change == null ? '—' : `${change >= 0 ? '+' : ''}${fmt(change)}`;

    els['tv-vol-base-label'].textContent = `حجم 24س (${prettySymbol(asset)})`;
    els['tv-vol-base'].textContent = fmtCompact(asset.volume);
    els['tv-vol-quote'].textContent = fmtCompact(asset.quote_volume);

    // مؤشر حداثة البيانات — يوضّح لو المصدر تأخر بدل ما الصفحة تبان متجمدة
    const fresh = els['tv-fresh'];
    if (fresh) {
      const ts = asset.updated_ts ? Number(asset.updated_ts) * 1000 : null;
      const age = ts ? Date.now() - ts : null;
      let label = '';
      let tone = 'ok';
      if (asset.price == null) { label = 'بانتظار السعر'; tone = 'wait'; }
      else if (asset.stale) { label = 'بيانات متأخرة'; tone = 'warn'; }
      else if (age != null && age > 180000) { label = `آخر تحديث قبل ${Math.max(1, Math.round(age / 60000))} دقيقة`; tone = 'warn'; }
      else if (asset.kind === 'crypto') { label = 'لحظي'; tone = 'ok'; }
      else if (age != null) { label = `قبل ${Math.max(1, Math.round(age / 1000))} ث`; tone = 'ok'; }
      fresh.hidden = !label;
      fresh.textContent = label;
      fresh.dataset.tone = tone;
    }
  }

  /* ------------------------------------------------------------
     شريط الحالة السفلي — اتصال + آخر صفقة + تدفق + حركة السعر
     ------------------------------------------------------------ */
  function updateStatusBar(force) {
    const bar = els['tv-statusbar'];
    if (!bar) return;
    const now = Date.now();
    if (!force && now - statusBarLast < 220) return;
    statusBarLast = now;

    const asset = currentAsset();
    const conn = els['tv-status-conn'];
    if (conn) {
      conn.classList.toggle('is-live', !!wsLive);
      conn.classList.toggle('is-sim', !wsLive);
      const label = conn.querySelector('span');
      if (label) label.textContent = wsLive ? 'بث لحظي متصل' : 'تحديث دوري';
    }

    const price = asset ? Number(asset.price) : NaN;
    if (Number.isFinite(price) && price > 0) {
      if (statusOpenPrice == null) statusOpenPrice = price;
      const move = ((price - statusOpenPrice) / statusOpenPrice) * 100;
      const moveNode = els['tv-status-move'];
      if (moveNode) {
        moveNode.textContent = `منذ الفتح ${move >= 0 ? '+' : '−'}${Math.abs(move).toFixed(2)}%`;
        moveNode.classList.toggle('is-up', move > 0);
        moveNode.classList.toggle('is-down', move < 0);
      }
    }

    const feed = els['tv-status-feed'];
    if (feed) {
      const last = tape[0];
      if (last && Number.isFinite(Number(last.price))) {
        const dir = last.side === 'buy' ? '▲' : '▼';
        feed.textContent = `آخر صفقة ${fmt(last.price, decimalsFor(Number(last.price)))} ${dir}`;
        feed.classList.toggle('is-up', last.side === 'buy');
        feed.classList.toggle('is-down', last.side === 'sell');
      } else if (Number.isFinite(price)) {
        feed.textContent = `آخر سعر ${fmt(price)}`;
        feed.classList.remove('is-up', 'is-down');
      }
    }

    const flow = els['tv-status-flow'];
    if (flow) {
      const recent = tape.slice(0, 24);
      if (recent.length) {
        const buys = recent.filter((t) => t.side === 'buy').reduce((sum, t) => sum + (Number(t.qty) || 0), 0);
        const sells = recent.filter((t) => t.side === 'sell').reduce((sum, t) => sum + (Number(t.qty) || 0), 0);
        const total = buys + sells;
        const buyPct = total > 0 ? Math.round((buys / total) * 100) : 50;
        flow.textContent = `تدفق شراء ${buyPct}%`;
        flow.classList.toggle('is-up', buyPct >= 55);
        flow.classList.toggle('is-down', buyPct <= 45);
      } else {
        flow.textContent = 'تدفق —';
        flow.classList.remove('is-up', 'is-down');
      }
    }

    const clock = els['tv-status-clock'];
    if (clock) {
      const ts = asset && asset.updated_ts ? Number(asset.updated_ts) * 1000 : now;
      clock.textContent = `آخر تحديث ${clockTime(ts)}`;
    }
  }

  /* ------------------------------------------------------------
     المحفظة: الرصيد والقيمة الإجمالية
     ------------------------------------------------------------ */
  function holdingsValue() {
    let total = 0;
    for (const [ticker, qty] of Object.entries(account.holdings)) {
      if (!qty) continue;
      const asset = findAssetByTicker(ticker);
      if (asset && asset.price != null) total += qty * Number(asset.price);
    }
    return total;
  }

  // قيمة المراكز المفتوحة (رافعة + مؤقتة) بسعر السوق — بتدخل في إجمالي المحفظة
  function openPositionsValue() {
    let total = 0;
    const rows = [].concat(account.leveraged || [], account.timed || []);
    for (const p of rows) {
      const live = livePriceFor(p);
      const exit = live == null ? Number(p.entry) : live;
      const m = pnlMath({ side: p.side, entry: p.entry, exit, qty: p.qty, leverage: p.leverage });
      total += Math.max(0, money(money(p.margin) + m.gross - m.feeClose));
    }
    return money(total);
  }

  function findAssetByTicker(ticker) {
    for (const asset of assets.values()) {
      if (String(asset.symbol).toUpperCase() === String(ticker).toUpperCase()) return asset;
    }
    return null;
  }

  function renderWallet() {
    const balanceNode = els['tv-balance'];
    if (!balanceNode) return;
    const value = money(holdingsValue() + openPositionsValue());
    balanceNode.textContent = `${fmt(account.usdt, 2)} USDT`;
    if (renderWallet._last != null && Math.abs(renderWallet._last - account.usdt) > 1e-9) {
      balanceNode.classList.remove('tv-flash-up', 'tv-flash-down');
      void balanceNode.offsetWidth;
      balanceNode.classList.add(account.usdt > renderWallet._last ? 'tv-flash-up' : 'tv-flash-down');
    }
    renderWallet._last = account.usdt;
    const equity = money(account.usdt + value);
    els['tv-equity'].textContent = `${fmt(equity, 2)} USDT`;
    els['tv-equity'].title = `الرصيد ${fmt(account.usdt, 2)} + الأصول ${fmt(value, 2)} USDT`;
    updateMarginStrip();
  }

  /* ------------------------------------------------------------
     سجل الطلبات (محاكاة حول السعر الحقيقي)
     ------------------------------------------------------------ */
  function buildLadder(price) {
    const asks = [];
    const bids = [];
    const step = Math.max(price * 0.0004, price > 500 ? 0.01 : 0.0001);
    for (let i = 0; i < BOOK_ROWS; i += 1) {
      const askQty = (0.4 + Math.random() * 2.6) * (1 + i * 0.35);
      const bidQty = (0.4 + Math.random() * 2.6) * (1 + i * 0.35);
      asks.push({ price: price + step * (i + 1), qty: askQty });
      bids.push({ price: Math.max(step, price - step * (i + 1)), qty: bidQty });
    }
    return { asks, bids };
  }

  function renderBook() {
    if (wsLive) return;  // فيه بث لحظي حقيقي من Binance → هو اللي بيرسم الدفتر
    const asset = currentAsset();
    if (!asset || asset.price == null) return;
    const price = Number(asset.price);
    paintBook(buildLadder(price), price);
  }

  // رسم الدفتر من أي مصدر (محاكاة أو WebSocket حقيقي)
  function paintBook(ladder, price) {
    const dp = decimalsFor(price);
    const adp = amountDecimals(price);
    const asks = ladder.asks.slice(0, BOOK_ROWS);
    const bids = ladder.bids.slice(0, BOOK_ROWS);
    if (!asks.length || !bids.length) return;

    // أقصى تراكمي لعرض أعمدة العمق
    let maxCum = 0;
    let cum = 0;
    const askCums = asks.map((row) => { cum += row.qty; maxCum = Math.max(maxCum, cum); return cum; });
    cum = 0;
    const bidCums = bids.map((row) => { cum += row.qty; maxCum = Math.max(maxCum, cum); return cum; });

    // العروض (asks) تُعرض من الأعلى للأقل نزولاً للسعر الوسطي
    let html = '';
    for (let i = asks.length - 1; i >= 0; i -= 1) {
      html += bookRow('ask', asks[i].price, asks[i].qty, askCums[i], maxCum, dp, adp);
    }
    els['tv-asks'].innerHTML = html;

    html = '';
    for (let i = 0; i < bids.length; i += 1) {
      html += bookRow('bid', bids[i].price, bids[i].qty, bidCums[i], maxCum, dp, adp);
    }
    els['tv-bids'].innerHTML = html;

    // السعر الوسطي + السبريد
    const mid = els['tv-mid-price'];
    mid.textContent = fmt(price, dp);
    const prev = Number(mid.dataset.v);
    if (Number.isFinite(prev) && prev !== price) {
      mid.style.color = price > prev ? 'var(--tv-up)' : 'var(--tv-down)';
    }
    mid.dataset.v = String(price);
    const spread = asks[0].price - bids[0].price;
    els['tv-mid-spread'].textContent = `Spread ${fmt(spread, dp)}`;

    // توازن العمق: نسبة أحجام الطلبات مقابل العروض في الصفوف المعروضة
    const meter = els['tv-book-meter'];
    if (meter) {
      const bidVol = bids.reduce((sum, row) => sum + row.qty, 0);
      const askVol = asks.reduce((sum, row) => sum + row.qty, 0);
      const volTotal = bidVol + askVol;
      if (volTotal > 0) {
        const bidPct = Math.round((bidVol / volTotal) * 100);
        meter.hidden = false;
        if (els['tv-book-bid-pct']) els['tv-book-bid-pct'].textContent = `${bidPct}%`;
        if (els['tv-book-ask-pct']) els['tv-book-ask-pct'].textContent = `${100 - bidPct}%`;
        if (els['tv-book-bid-bar']) els['tv-book-bid-bar'].style.width = `${bidPct}%`;
      } else {
        meter.hidden = true;
      }
    }
  }

  function bookRow(kind, price, qty, total, maxCum, dp, adp) {
    const width = Math.max(4, (total / maxCum) * 100).toFixed(1);
    return `<div class="tv-row tv-row--${kind}" data-price="${price.toFixed(dp)}">
      <i class="depth" style="width:${width}%"></i>
      <span class="p">${fmt(price, dp)}</span>
      <span>${fmt(qty, adp)}</span>
      <span>${fmt(total, 2)}</span>
    </div>`;
  }

  function bindBookClicks() {
    // الضغط على سعر من دفتر الأوامر ينقله لفورم الأوامر كأمر محدد
    [els['tv-asks'], els['tv-bids']].forEach((host) => {
      host.addEventListener('click', (event) => {
        const row = event.target.closest('.tv-row');
        if (!row || !row.dataset.price) return;
        const typeBtn = modal.querySelector('[data-type="pending"]');
        const limitBtn = modal.querySelector('[data-pend="limit"]');
        if (limitBtn) limitBtn.click();
        if (typeBtn) typeBtn.click();
        els.price.value = row.dataset.price;
        syncForm();
        els.amount.focus();
      });
    });
  }

  /* ------------------------------------------------------------
     شريط الصفقات (محاكاة بسيطة)
     ------------------------------------------------------------ */
  function pushFakeTrade() {
    if (wsLive) return;  // الصفقات الحقيقية بتيجي من WebSocket
    const asset = currentAsset();
    if (!asset || asset.price == null) return;
    const price = Number(asset.price);
    const adp = amountDecimals(price);
    const isBuy = Math.random() > 0.5;
    const qty = Math.max(amountStep(price), (0.05 + Math.random() * 1.4) / (price > 1000 ? 60 : 1));
    tape.unshift({ price, qty, side: isBuy ? 'buy' : 'sell', ts: Date.now() });
    if (tape.length > 22) tape.pop();
    renderTape();
    void adp;
  }

  function amountStep(price) {
    const p = Number(price) || 1;
    if (p >= 1000) return 0.00001;
    if (p >= 100) return 0.0001;
    if (p >= 1) return 0.001;
    return 1;
  }

  function renderTape() {
    const asset = currentAsset();
    if (!asset || asset.price == null) return;
    const price = Number(asset.price);
    const dp = decimalsFor(price);
    const adp = amountDecimals(price);
    els['tv-tape'].innerHTML = tape
      .map((t) => `<div class="tv-row">
        <span class="${t.side === 'buy' ? 'p' : 'p'}" style="color:${t.side === 'buy' ? 'var(--tv-up)' : 'var(--tv-down)'}">${fmt(t.price, dp)}</span>
        <span>${fmt(t.qty, adp)}</span>
        <span class="t">${clockTime(t.ts)}</span>
      </div>`)
      .join('');
  }

  /* ------------------------------------------------------------
     بث Binance اللحظي (WebSocket): دفتر أوامر حقيقي + صفقات + سعر
     لو البث مش متاح (حجب/شبكة) بنرجع للمحاكاة تلقائياً
     ------------------------------------------------------------ */
  let ws = null;
  let wsLive = false;
  let wsPair = '';

  // زوج Binance للـ WebSocket (للعملات والأسهم المُرمّزة فقط)
  function wsPairFor(asset) {
    if (!asset) return '';
    const sym = String(asset.symbol || '').toUpperCase();
    if (asset.kind === 'crypto' || asset.source === 'binance') return `${sym}USDT`.toLowerCase();
    return '';  // أسهم Yahoo / سلع → مفيش بث Binance
  }

  function setWsBadge(on) {
    const badge = els['tv-ws-badge'];
    if (badge) badge.hidden = !on;
  }

  function wsDisconnect() {
    wsLive = false;
    wsPair = '';
    setWsBadge(false);
    if (ws) {
      try { ws.onclose = null; ws.onerror = null; ws.onmessage = null; ws.onopen = null; ws.close(); } catch (error) { /* تجاهل */ }
      ws = null;
    }
  }

  function wsConnect(asset) {
    wsDisconnect();
    const pair = wsPairFor(asset);
    if (!pair || typeof WebSocket === 'undefined') return;  // هيشتغل بالمحاكاة
    wsPair = pair;
    const url = `wss://stream.binance.com:9443/stream?streams=${pair}@depth20@100ms/${pair}@trade`;
    let socket;
    try { socket = new WebSocket(url); } catch (error) { return; }
    ws = socket;

    socket.onopen = () => {
      if (ws !== socket) return;
      wsLive = true;
      tape = [];
      setWsBadge(true);
    };
    socket.onmessage = (event) => {
      if (ws !== socket) return;
      let msg;
      try { msg = JSON.parse(event.data); } catch (error) { return; }
      const data = msg.data || msg;
      const stream = msg.stream || '';
      if (data.bids || data.asks || stream.includes('@depth')) handleDepth(data);
      else if (data.e === 'trade' || stream.includes('@trade')) handleTrade(data);
    };
    const fail = () => {
      if (ws !== socket) return;
      wsLive = false;
      setWsBadge(false);  // المحاكاة بتستأنف تلقائياً (التايمرات شغالة)
    };
    socket.onerror = fail;
    socket.onclose = fail;
  }

  function handleDepth(data) {
    const asks = (data.asks || []).map(([p, q]) => ({ price: Number(p), qty: Number(q) })).filter((r) => r.price > 0 && r.qty > 0);
    const bids = (data.bids || []).map(([p, q]) => ({ price: Number(p), qty: Number(q) })).filter((r) => r.price > 0 && r.qty > 0);
    if (!asks.length || !bids.length) return;
    const mid = (asks[0].price + bids[0].price) / 2;
    paintBook({ asks, bids }, mid);
  }

  function handleTrade(data) {
    const price = Number(data.p);
    const qty = Number(data.q);
    if (!Number.isFinite(price) || !Number.isFinite(qty) || price <= 0) return;
    const side = data.m ? 'sell' : 'buy';  // المشتري maker → صفقة بيع
    tape.unshift({ price, qty, side, ts: data.T || Date.now() });
    if (tape.length > 22) tape.pop();
    renderTape();
    // سعر لحظي في الهيدر (أجزاء من الثانية)
    if (els.lastPrice) {
      els.lastPrice.textContent = fmt(price, decimalsFor(price));
      els.lastPrice.style.color = side === 'buy' ? 'var(--tv-up)' : 'var(--tv-down)';
    }
  }

  /* ------------------------------------------------------------
     شارت TradingView_ADVANCED (مع رجوع تلقائي للشارت المحلي لو فشل)
     ------------------------------------------------------------ */
  let chartMode = 'local';   // 'local' = شارت احترافي مدمج | 'tv' = TradingView widget
  let tvRenderSeq = 0;    // رقم تسلسلي لمنع سباق التحميل عند تغيير الزوج/الفريم بسرعة
  let tvWatchdog = 0;

  // رمز TradingView المناسب لكل أصل (مباشرة من سيرفرات Binance للعملات)
  function tvSymbolFor(asset) {
    if (!asset) return 'BINANCE:BTCUSDT';
    const sym = String(asset.symbol || '').toUpperCase();
    if (asset.kind === 'crypto') return `BINANCE:${sym}USDT`;
    const commodities = { 'GC=F': 'COMEX:GC1!', 'SI=F': 'COMEX:SI1!', 'CL=F': 'NYMEX:CL1!', 'NG=F': 'NYMEX:NG1!' };
    if (commodities[sym]) return commodities[sym];
    // سهم Binance مُرمّز (AAPLB) → السهم الحقيقي على TradingView (AAPL)
    if (asset.source === 'binance' && sym.endsWith('B')) return sym.slice(0, -1);
    return sym;
  }

  // تحميل مكتبة TradingView في رأس الصفحة عند الطلب، بمهلة قصوى.
  // بنحقن السكريبت ديناميكياً (مش وسم ثابت في الـ head) عشان لو الشبكة بطيئة/محجوبة
  // ما يعلّقش تحميل الصفحة كلها — والشارت المحلي بيشتغل بديل تلقائياً.
  let tvLoadPromise = null;
  function ensureTradingView(timeoutMs = 6000) {
    if (window.TradingView && window.TradingView.widget) return Promise.resolve(true);
    if (tvLoadPromise) return tvLoadPromise;
    tvLoadPromise = new Promise((resolve) => {
      let done = false;
      let timer = 0;
      const finish = (ok) => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        resolve(ok && !!(window.TradingView && window.TradingView.widget));
      };
      const script = document.createElement('script');
      script.src = 'https://s3.tradingview.com/tv.js';
      script.async = true;
      script.onload = () => finish(true);
      script.onerror = () => finish(false);
      timer = window.setTimeout(() => finish(false), timeoutMs);
      document.head.appendChild(script);
    });
    return tvLoadPromise;
  }

  function showLocalChart() {
    chartMode = 'local';
    window.clearTimeout(tvWatchdog);
    tvRenderSeq += 1;
    els['tv-widget'].innerHTML = '';
    els['tv-widget'].hidden = true;
    els['tv-canvas'].hidden = false;
    if (els['tv-draw-canvas']) els['tv-draw-canvas'].hidden = false;
    els['tv-mode'].textContent = 'TradingView';
    const panel = modal.querySelector('.tv-chart-panel');
    if (panel) panel.classList.remove('is-tv');
    loadCandles(true);
  }

  function showTvChart() {
    els['tv-widget'].hidden = false;
    els['tv-canvas'].hidden = true;
    if (els['tv-draw-canvas']) els['tv-draw-canvas'].hidden = true;
    setDrawTool('select');
    els['tv-mode'].textContent = 'الشارت المحلي';
    // في وضع TradingView بنخفي شريط الفريمات المحلي — شارت TradingView بيعرض شريطه العلوي الكامل
    const panel = modal.querySelector('.tv-chart-panel');
    if (panel) panel.classList.add('is-tv');
  }

  // تهيئة شارت TradingView بالرموز المباشرة + الشموع + أدوات الرسم + الفريمات
  async function initTradingViewWidget() {
    const asset = currentAsset();
    const mount = els['tv-widget'];
    if (!asset || !mount) return;
    const seq = ++tvRenderSeq;
    showTvChart();
    mount.innerHTML = '<div class="tv-widget__loading">جارٍ تحميل شارت TradingView…</div>';

    const ready = await ensureTradingView();
    if (seq !== tvRenderSeq) return;        // الزوج/الفريم اتغيّر قبل ما المكتبة تجهز
    if (!ready) { showLocalChart(); return; } // المكتبة مش متاحة (شبكة/حجب) → المحلي

    mount.innerHTML = '';
    const containerId = 'tv-widget-container';
    const inner = document.createElement('div');
    inner.id = containerId;
    inner.style.height = '100%';
    mount.appendChild(inner);

    try {
      new window.TradingView.widget({
        container: containerId,
        autosize: true,                      // يملأ الحاوية بالكامل بدون اقتصاص
        symbol: tvSymbolFor(asset),
        interval: timeframe,                 // 1m / 15m / 1H / 4H / 1D / 1W
        timezone: 'Etc/UTC',
        theme: 'dark',                       // ثيم داكن متوافق مع السايبربنك
        style: '1',                          // شموع يابانية
        locale: 'ar',
        toolbar_bg: '#181a20',
        enable_publishing: false,
        hide_top_toolbar: false,             // الشريط العلوي كامل (فريمات + مؤشرات + إعدادات)
        hide_legend: false,                  // بيانات OHLC فوق الشارت
        hide_side_toolbar: false,            // شريط أدوات الرسم الجانبي (خطوط اتجاه، أسهم…)
        allow_symbol_change: true,           // البحث وتغيير الرمز من الشريط العلوي
        withdateranges: true,                // أزرار المدى الزمني (1D / 1W / 1M …)
        save_image: true,                    // زر حفظ صورة الشارت
        show_popup_button: true,             // زر فتح الشارت في نافذة مستقلة
        popup_width: '1100',
        popup_height: '700',
        details: false,
        hotlist: false,
        calendar: false,
        studies: [                           // مؤشرات مفعّلة افتراضياً
          'MASimple@tv-basicstudies',
          'Volume@tv-basicstudies',
        ],
        studies_overrides: {
          'moving average.plot.color': '#f0b90b',
          'volume.volume.color.0': '#0ecb81',
          'volume.volume.color.1': '#f6465d',
        },
        // تفعيل كل أدوات الشريط العلوي الاحترافية بدون إخفاء أي منها
        enabled_features: [
          'study_templates',
          'header_indicators',
          'header_chart_type',
          'header_settings',
          'header_fullscreen_button',
          'header_screenshot',
          'header_compare',
          'header_undo_redo',
          'header_resample',
          'header_saveload',
          'items_favoriting',
          'header_chart_save_load',
        ],
        disabled_features: [
          'use_localstorage_for_settings',   // ما يحفظش إعدادات تتعارض مع ثيم المنصة
        ],
        loading_screen: { backgroundColor: '#181a20', foregroundColor: '#f0b90b' },
        overrides: {
          'mainSeriesProperties.candleStyle.upColor': '#0ecb81',
          'mainSeriesProperties.candleStyle.downColor': '#f6465d',
          'mainSeriesProperties.candleStyle.borderUpColor': '#0ecb81',
          'mainSeriesProperties.candleStyle.borderDownColor': '#f6465d',
          'mainSeriesProperties.candleStyle.wickUpColor': '#0ecb81',
          'mainSeriesProperties.candleStyle.wickDownColor': '#f6465d',
          'paneProperties.background': '#181a20',
          'paneProperties.backgroundType': 'solid',
          'paneProperties.vertGridProperties.color': 'rgba(0,242,254,0.05)',
          'paneProperties.horzGridProperties.color': 'rgba(0,242,254,0.05)',
          'paneProperties.legendProperties.showBackground': true,
          'paneProperties.legendProperties.background': 'rgba(13,17,23,0.7)',
          'scalesProperties.textColor': '#848e9c',
          'scalesProperties.lineColor': '#2b3139',
        },
      });
    } catch (error) {
      showLocalChart();
      return;
    }

    // مراقب: لو الـ iframe ما ظهرش خلال المهلة (حجب/بطء) → ارجع للشارت المحلي تلقائياً
    window.clearTimeout(tvWatchdog);
    tvWatchdog = window.setTimeout(() => {
      if (seq !== tvRenderSeq) return;
      if (!mount.querySelector('iframe')) showLocalChart();
    }, 5000);
  }

  // الموزّع: بيختار TradingView أو المحلي حسب الوضع الحالي
  function renderChart(force) {
    if (chartMode === 'tv') initTradingViewWidget();
    else loadCandles(force);
  }

  function bindChartMode() {
    els['tv-mode'].addEventListener('click', () => {
      if (chartMode === 'tv') {
        chartMode = 'local';
        showLocalChart();
      } else {
        chartMode = 'tv';
        initTradingViewWidget();
      }
    });
  }

  // أدوات الشارت: نوع العرض + قائمة المؤشرات
  function bindChartTools(node) {
    node.querySelectorAll('[data-ctype]').forEach((btn) => {
      btn.addEventListener('click', () => {
        chartType = btn.dataset.ctype;
        node.querySelectorAll('[data-ctype]').forEach((b) => {
          const on = b === btn;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', String(on));
        });
        if (chartMode === 'local') drawChart();
      });
    });

    const indBtn = els['tv-ind-btn'];
    const indMenu = els['tv-ind-menu'];
    if (indBtn && indMenu) {
      const setOpen = (open) => {
        indMenu.hidden = !open;
        indBtn.setAttribute('aria-expanded', String(open));
        indBtn.classList.toggle('is-open', open);
      };
      indBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        setOpen(indMenu.hidden);
      });
      indMenu.addEventListener('click', (event) => event.stopPropagation());
      indMenu.querySelectorAll('[data-ind]').forEach((box) => {
        box.addEventListener('change', () => {
          const key = box.dataset.ind;
          if (key in indicators) indicators[key] = box.checked;
          if (chartMode === 'local' && candles.length) drawChart();
        });
      });
      document.addEventListener('click', () => setOpen(false));
      node.addEventListener('keydown', (event) => { if (event.key === 'Escape') setOpen(false); });
    }
  }

  // ------------------------------------------------------------
  // أدوات الرسم على الشارت — طبقة Canvas شفافة + حفظ محلي لكل زوج
  // خطوط · فيبوناتشي · أشكال · نصوص وأسهم · صفقات · مسطرة قياس
  // ------------------------------------------------------------
  const DRAW_STORE_KEY = 'pulselive.chart.drawings.v2';
  const DRAW_LEGACY_KEY = 'pulselive.chart.drawings.v1';
  const DRAW_SETTINGS_KEY = 'pulselive.chart.draw.settings.v1';
  const DRAW_TEXT_MAX = 64;
  const DRAW_COLORS = ['#f0b90b', '#0ecb81', '#f6465d', '#60a5fa', '#c084fc', '#eaecef'];
  const DRAW_HANDLE_TOL = 8;
  const DRAW_FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.75, 1];
  const DRAW_LEGACY_TYPE = { zone: 'rect' };
  const DRAW_TYPES = new Set([
    'trendline', 'ray', 'hline', 'vline', 'price', 'channel', 'fib',
    'rect', 'ellipse', 'brush', 'text', 'arrow-up', 'arrow-down', 'long', 'short',
  ]);
  const DRAW_TOOLS = new Set(['select', 'crosshair', 'measure', ...DRAW_TYPES]);
  const DRAW_MENU = {
    lines: [['trendline', 'خط اتجاه'], ['ray', 'شعاع'], ['hline', 'خط أفقي'], ['vline', 'خط عمودي'], ['channel', 'قناة متوازية'], ['price', 'مستوى سعري']],
    fib: [['fib', 'تصحيح فيبوناتشي']],
    shapes: [['rect', 'مستطيل'], ['ellipse', 'دائرة / بيضاوي'], ['brush', 'فرشاة رسم حر']],
    markup: [['text', 'نص'], ['arrow-up', 'سهم صعود'], ['arrow-down', 'سهم هبوط']],
    positions: [['long', 'صفقة شراء'], ['short', 'صفقة بيع']],
  };
  const DRAW_MENU_TITLE = { lines: 'أدوات الخطوط', fib: 'فيبوناتشي', shapes: 'الأشكال', markup: 'نصوص وأسهم', positions: 'أدوات الصفقات' };
  const TOOL_ICON = {
    trendline: '<path d="M4 19L20 5"/><circle cx="4" cy="19" r="1.8"/><circle cx="20" cy="5" r="1.8"/>',
    ray: '<path d="M5 19L19 5"/><path d="M12.5 5H19v6.5"/>',
    hline: '<path d="M3 12h18"/><circle cx="12" cy="12" r="2"/>',
    vline: '<path d="M12 3v18"/><circle cx="12" cy="12" r="2"/>',
    channel: '<path d="M4 16L20 6"/><path d="M4 20L20 10"/>',
    price: '<path d="M3 12h7" stroke-dasharray="2 2"/><rect x="11" y="8.5" width="9" height="7" rx="1.5"/>',
    fib: '<path d="M4 5h16M4 9.5h16M4 14h16M4 18h16"/>',
    rect: '<rect x="4" y="6.5" width="16" height="11" rx="1.5"/>',
    ellipse: '<ellipse cx="12" cy="12" rx="8" ry="5.5"/>',
    brush: '<path d="M4 19c3-1 4-4 6-6s5-1 6-4 3-3 4-3"/>',
    text: '<path d="M5 6.5V4.5h14v2"/><path d="M12 4.5v15"/><path d="M8.5 19.5h7"/>',
    'arrow-up': '<path d="M12 20V5"/><path d="M6 11l6-6 6 6"/>',
    'arrow-down': '<path d="M12 4v15"/><path d="M6 13l6 6 6-6"/>',
    long: '<rect x="4" y="5" width="16" height="6" rx="1"/><rect x="4" y="13" width="16" height="6" rx="1" opacity=".45"/>',
    short: '<rect x="4" y="5" width="16" height="6" rx="1" opacity=".45"/><rect x="4" y="13" width="16" height="6" rx="1"/>',
    measure: '<path d="M4 16L16 4"/><path d="M7 19l12-12"/><path d="M4 16h3v3"/>',
  };

  let drawTool = 'select';
  let drawDraft = null;
  let drawHover = null;
  let measureDraft = null;
  let selectedDrawingId = null;
  let textPopup = null;
  let textPopupPoint = null;
  let drawMove = null;
  let drawChartNode = null;
  let styleBar = null;
  let flyoutNode = null;
  let drawingsByKey = loadAllDrawings();

  const drawSettings = loadDrawSettings();
  let drawMagnet = !!drawSettings.magnet;
  let drawLocked = !!drawSettings.locked;
  let drawHidden = !!drawSettings.hidden;

  function loadDrawSettings() {
    const fallback = { magnet: false, locked: false, hidden: false };
    try {
      const raw = window.localStorage.getItem(DRAW_SETTINGS_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return {
        magnet: !!parsed.magnet,
        locked: !!parsed.locked,
        hidden: !!parsed.hidden,
      };
    } catch (error) {
      return fallback;
    }
  }

  function saveDrawSettings() {
    try {
      window.localStorage.setItem(DRAW_SETTINGS_KEY, JSON.stringify({ magnet: drawMagnet, locked: drawLocked, hidden: drawHidden }));
    } catch (error) {
      /* تجاهل امتلاء التخزين المحلي */
    }
  }

  function newDrawId() {
    return 'd' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
  }

  function defaultColor(type) {
    if (type === 'hline' || type === 'price') return '#38bdf8';
    if (type === 'vline') return '#94a3b8';
    if (type === 'fib') return '#60a5fa';
    if (type === 'long' || type === 'arrow-up') return '#0ecb81';
    if (type === 'short' || type === 'arrow-down') return '#f6465d';
    if (type === 'brush') return '#e879f9';
    if (type === 'text') return '#eaecef';
    return '#f0b90b';
  }

  function sanitizePoint(p) {
    if (!p || !Number.isFinite(Number(p.t)) || !Number.isFinite(Number(p.price))) return null;
    return { t: Number(p.t), price: Number(p.price) };
  }

  function defaultStop(p1, p2, type) {
    const dist = Math.abs(p2.price - p1.price) || Math.abs(p1.price) * 0.01 || 0.01;
    return { t: p1.t, price: type === 'long' ? p1.price - dist * 0.5 : p1.price + dist * 0.5 };
  }

  function sanitizeDrawing(item) {
    if (!item || typeof item !== 'object') return null;
    const type = DRAW_LEGACY_TYPE[String(item.type || '')] || String(item.type || '');
    if (!DRAW_TYPES.has(type)) return null;
    const color = /^#[0-9a-f]{6}$/i.test(String(item.color || '')) ? String(item.color) : defaultColor(type);
    const base = { id: String(item.id || newDrawId()), type, color };
    if (type === 'hline' || type === 'price') {
      if (!Number.isFinite(Number(item.price))) return null;
      return { ...base, price: Number(item.price) };
    }
    if (type === 'vline') {
      const p1 = sanitizePoint(item.p1);
      return p1 ? { ...base, p1 } : null;
    }
    if (type === 'text') {
      const p1 = sanitizePoint(item.p1);
      const text = String(item.text || '').trim().slice(0, DRAW_TEXT_MAX);
      return p1 && text ? { ...base, p1, text } : null;
    }
    if (type === 'arrow-up' || type === 'arrow-down') {
      const p1 = sanitizePoint(item.p1);
      return p1 ? { ...base, p1 } : null;
    }
    if (type === 'brush') {
      const points = (Array.isArray(item.points) ? item.points : []).map(sanitizePoint).filter(Boolean);
      return points.length >= 2 ? { ...base, points } : null;
    }
    if (type === 'channel') {
      const p1 = sanitizePoint(item.p1);
      const p2 = sanitizePoint(item.p2);
      const p3 = sanitizePoint(item.p3);
      return p1 && p2 && p3 ? { ...base, p1, p2, p3 } : null;
    }
    const p1 = sanitizePoint(item.p1);
    const p2 = sanitizePoint(item.p2);
    if (!p1 || !p2) return null;
    const out = { ...base, p1, p2 };
    if (type === 'long' || type === 'short') {
      out.p3 = sanitizePoint(item.p3) || defaultStop(p1, p2, type);
    }
    return out;
  }

  function sanitizeDrawingList(list) {
    if (!Array.isArray(list)) return [];
    return list.map(sanitizeDrawing).filter(Boolean);
  }

  function loadAllDrawings() {
    try {
      let raw = window.localStorage.getItem(DRAW_STORE_KEY);
      if (!raw) raw = window.localStorage.getItem(DRAW_LEGACY_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const clean = {};
      for (const [k, v] of Object.entries(parsed)) {
        const rows = sanitizeDrawingList(v);
        if (rows.length) clean[k] = rows;
      }
      return clean;
    } catch (error) {
      return {};
    }
  }

  function saveAllDrawings() {
    try {
      window.localStorage.setItem(DRAW_STORE_KEY, JSON.stringify(drawingsByKey));
    } catch (error) {
      /* تجاهل امتلاء التخزين المحلي */
    }
  }

  function currentDrawings() {
    if (!openKey) return [];
    return drawingsByKey[openKey] || [];
  }

  function addDrawing(item) {
    if (!openKey || !item) return;
    if (!drawingsByKey[openKey]) drawingsByKey[openKey] = [];
    drawingsByKey[openKey].push(item);
    saveAllDrawings();
    drawOverlay();
  }

  function clearCurrentDrawings() {
    drawDraft = null;
    drawHover = null;
    measureDraft = null;
    selectedDrawingId = null;
    if (!openKey) return;
    const had = Array.isArray(drawingsByKey[openKey]) && drawingsByKey[openKey].length > 0;
    delete drawingsByKey[openKey];
    saveAllDrawings();
    drawOverlay();
    if (had) toast('تم مسح رسومات الشارت', 'info');
  }

  function deleteDrawingById(id) {
    if (!openKey || !id) return false;
    const rows = drawingsByKey[openKey];
    if (!Array.isArray(rows)) return false;
    const next = rows.filter((item) => item.id !== id);
    if (next.length === rows.length) return false;
    if (next.length) drawingsByKey[openKey] = next;
    else delete drawingsByKey[openKey];
    saveAllDrawings();
    if (selectedDrawingId === id) selectedDrawingId = null;
    drawOverlay();
    return true;
  }

  function deleteSelectedDrawing() {
    if (!selectedDrawingId) return false;
    const removed = deleteDrawingById(selectedDrawingId);
    if (removed) toast('تم حذف الرسم المحدد', 'info');
    return removed;
  }

  function hideTextPopup() {
    textPopupPoint = null;
    if (textPopup) {
      textPopup.hidden = true;
      const input = textPopup.querySelector('input');
      if (input) input.value = '';
    }
  }

  function isDrawingTool() {
    return drawTool !== 'select' && drawTool !== 'crosshair';
  }

  function setDrawTool(tool) {
    const next = DRAW_TOOLS.has(tool) ? tool : 'select';
    drawTool = next;
    drawDraft = null;
    drawHover = null;
    measureDraft = null;
    hideTextPopup();
    closeFlyout();
    if (next !== 'select') selectedDrawingId = null;
    const overlay = els['tv-draw-canvas'];
    if (overlay) {
      const interactive = isDrawingTool();
      overlay.classList.toggle('is-active', interactive);
      overlay.dataset.tool = next;
      if (!interactive) overlay.style.pointerEvents = '';
    }
    syncDrawToolbar();
    if (next !== 'select' && chartPointer) {
      chartPointer = null;
      if (chartMode === 'local' && candles.length) drawChart();
    } else {
      drawOverlay();
    }
  }

  function syncDrawToolbar() {
    if (!modal) return;
    modal.querySelectorAll('[data-draw-tool]').forEach((btn) => {
      const active = btn.dataset.drawTool === drawTool;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    modal.querySelectorAll('[data-draw-group]').forEach((btn) => {
      const menu = DRAW_MENU[btn.dataset.drawGroup] || [];
      const active = menu.some((row) => row[0] === drawTool);
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    const magnetBtn = els['tv-draw-magnet'];
    if (magnetBtn) {
      magnetBtn.classList.toggle('is-on', drawMagnet);
      magnetBtn.setAttribute('aria-pressed', String(drawMagnet));
    }
    const lockBtn = els['tv-draw-lock'];
    if (lockBtn) {
      lockBtn.classList.toggle('is-on', drawLocked);
      lockBtn.setAttribute('aria-pressed', String(drawLocked));
    }
    const hideBtn = els['tv-draw-hide'];
    if (hideBtn) {
      hideBtn.classList.toggle('is-on', drawHidden);
      hideBtn.setAttribute('aria-pressed', String(drawHidden));
    }
    const overlay = els['tv-draw-canvas'];
    if (overlay) {
      overlay.classList.toggle('is-hidden-drawings', drawHidden);
      overlay.classList.toggle('is-locked', drawLocked);
    }
  }

  function barFloatToTime(barFloat) {
    if (!candles.length) return Math.floor(Date.now() / 1000);
    const stepSec = intervalSeconds();
    const last = candles.length - 1;
    if (barFloat <= 0) return candles[0].t + barFloat * stepSec;
    if (barFloat >= last) return candles[last].t + (barFloat - last) * stepSec;
    const i0 = Math.floor(barFloat);
    const f = barFloat - i0;
    const t0 = candles[i0].t;
    const t1 = candles[i0 + 1].t;
    return t0 + f * (t1 - t0);
  }

  function timeToBarFloat(t) {
    if (!candles.length) return 0;
    const stepSec = intervalSeconds();
    const last = candles.length - 1;
    if (t <= candles[0].t) return (t - candles[0].t) / stepSec;
    if (t >= candles[last].t) return last + (t - candles[last].t) / stepSec;
    let lo = 0;
    let hi = last;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (candles[mid].t <= t) lo = mid;
      else hi = mid;
    }
    const span = candles[lo + 1].t - candles[lo].t;
    return span > 0 ? lo + (t - candles[lo].t) / span : lo;
  }

  function pixelToChartCoord(px, py, geom) {
    const cx = Math.max(0, Math.min(geom.plotW, px));
    const cy = Math.max(0, Math.min(geom.priceH, py));
    const barFloat = geom.from + (cx - geom.step / 2) / geom.step;
    const t = barFloatToTime(barFloat);
    const price = geom.max - (cy / geom.priceH) * (geom.max - geom.min);
    return { t, price };
  }

  function chartCoordToPixel(coord, geom) {
    const barFloat = timeToBarFloat(coord.t);
    const x = (barFloat - geom.from) * geom.step + geom.step / 2;
    const y = ((geom.max - coord.price) / (geom.max - geom.min)) * geom.priceH;
    return { x, y };
  }

  // التصاق بأسعار الشموع (المغناطيس) — أقرب سعر (افتتاح/أعلى/أدنى/إغلاق) في حدود 10 بكسل
  function snapCoord(coord, geom) {
    if (!drawMagnet || !candles.length) return coord;
    const yPix = ((geom.max - coord.price) / (geom.max - geom.min)) * geom.priceH;
    const from = Math.max(0, geom.from - 1);
    const to = Math.min(candles.length - 1, geom.to);
    let best = null;
    let bestD = 10;
    for (let i = from; i <= to; i += 1) {
      const c = candles[i];
      for (const v of [c.o, c.h, c.l, c.c]) {
        const d = Math.abs((((geom.max - v) / (geom.max - geom.min)) * geom.priceH) - yPix);
        if (d < bestD) {
          bestD = d;
          best = v;
        }
      }
    }
    return best == null ? coord : { t: coord.t, price: best };
  }

  // نهاية الشعاع: من p1 باتجاه p2 ثم امتداد لحد حافة الشارت
  function rayEnd(a, b, geom) {
    if (Math.abs(b.x - a.x) < 0.5) return { x: a.x, y: b.y };
    const targetX = b.x >= a.x ? geom.plotW : 0;
    const t = (targetX - a.x) / (b.x - a.x);
    if (t <= 1) return { x: b.x, y: b.y };
    return { x: targetX, y: a.y + (b.y - a.y) * t };
  }

  function distanceToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    if (!len2) return Math.hypot(px - x1, py - y1);
    let t = ((px - x1) * dx + (py - y1) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  function linePriceAt(a, b, t) {
    if (!a || !b) return 0;
    if (b.t === a.t) return a.price;
    return a.price + ((t - a.t) / (b.t - a.t)) * (b.price - a.price);
  }

  function itemPoints(item) {
    if (item.type === 'brush' || item.type === 'hline' || item.type === 'price') return {};
    if (item.p3) return { p1: item.p1, p2: item.p2, p3: item.p3 };
    if (item.p1 && item.p2) return { p1: item.p1, p2: item.p2 };
    if (item.p1) return { p1: item.p1 };
    return {};
  }

  function handleHit(item, x, y, geom) {
    if (item.type === 'brush') {
      const pts = Array.isArray(item.points) ? item.points : [];
      for (let i = 0; i < pts.length; i += 1) {
        const p = chartCoordToPixel(pts[i], geom);
        if (Math.hypot(p.x - x, p.y - y) <= DRAW_HANDLE_TOL) return `pt:${i}`;
      }
      return null;
    }
    const points = itemPoints(item);
    for (const key of Object.keys(points)) {
      const p = chartCoordToPixel(points[key], geom);
      if (Math.hypot(p.x - x, p.y - y) <= DRAW_HANDLE_TOL) return key;
    }
    return null;
  }

  // اختبار إصابة الرسم (للاختيار والتحريك)
  function drawingHit(item, x, y, geom) {
    const tol = 7;
    const priceY = (p) => ((geom.max - p) / (geom.max - geom.min)) * geom.priceH;
    if (item.type === 'hline' || item.type === 'price') {
      return Math.abs(y - priceY(item.price)) <= tol;
    }
    if (item.type === 'vline') {
      const px = chartCoordToPixel(item.p1, geom).x;
      return Math.abs(x - px) <= tol;
    }
    if (item.type === 'text') {
      const p = chartCoordToPixel(item.p1, geom);
      const width = Math.min(220, String(item.text || '').length * 6.4 + 18);
      return x >= p.x - 4 && x <= p.x + width + 4 && Math.abs(y - p.y) <= 13;
    }
    if (item.type === 'arrow-up' || item.type === 'arrow-down') {
      const p = chartCoordToPixel(item.p1, geom);
      return Math.hypot(p.x - x, p.y - y) <= 12;
    }
    if (item.type === 'brush') {
      const pts = Array.isArray(item.points) ? item.points : [];
      for (let i = 1; i < pts.length; i += 1) {
        const a = chartCoordToPixel(pts[i - 1], geom);
        const b = chartCoordToPixel(pts[i], geom);
        if (distanceToSegment(x, y, a.x, a.y, b.x, b.y) <= tol) return true;
      }
      return false;
    }
    if (item.type === 'channel') {
      const a = chartCoordToPixel(item.p1, geom);
      const b = chartCoordToPixel(item.p2, geom);
      const off = item.p3.price - linePriceAt(item.p1, item.p2, item.p3.t);
      const a2 = { x: a.x, y: priceY(item.p1.price + off) };
      const b2 = { x: b.x, y: priceY(item.p2.price + off) };
      return distanceToSegment(x, y, a.x, a.y, b.x, b.y) <= tol
        || distanceToSegment(x, y, a2.x, a2.y, b2.x, b2.y) <= tol;
    }
    const a = chartCoordToPixel(item.p1, geom);
    const b = chartCoordToPixel(item.p2, geom);
    if (item.type === 'rect' || item.type === 'long' || item.type === 'short') {
      const p3 = item.p3 ? chartCoordToPixel(item.p3, geom) : null;
      const x1 = Math.min(a.x, b.x);
      const x2 = Math.max(a.x, b.x);
      const y1 = Math.min(a.y, b.y);
      const y2 = Math.max(a.y, b.y);
      if (x >= x1 - tol && x <= x2 + tol && y >= y1 - tol && y <= y2 + tol) return true;
      if (p3 && Math.abs(y - p3.y) <= tol && x >= x1 - tol && x <= x2 + tol) return true;
      return false;
    }
    if (item.type === 'ellipse') {
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      const rx = Math.abs(b.x - a.x) / 2;
      const ry = Math.abs(b.y - a.y) / 2;
      if (rx < 1 || ry < 1) return false;
      const norm = Math.hypot((x - cx) / rx, (y - cy) / ry);
      return Math.abs(norm - 1) <= 0.18;
    }
    if (item.type === 'fib') {
      const x1 = Math.min(a.x, b.x);
      const x2 = Math.max(a.x, b.x);
      if (x < x1 - tol || x > x2 + tol) {
        return distanceToSegment(x, y, a.x, a.y, b.x, b.y) <= tol;
      }
      for (const ratio of DRAW_FIB_LEVELS) {
        const price = item.p1.price + (item.p2.price - item.p1.price) * ratio;
        if (Math.abs(y - priceY(price)) <= tol) return true;
      }
      if (x >= x1 - tol && x <= x2 + tol && y >= Math.min(a.y, b.y) - tol && y <= Math.max(a.y, b.y) + tol) return true;
      return distanceToSegment(x, y, a.x, a.y, b.x, b.y) <= tol;
    }
    if (item.type === 'trendline' || item.type === 'ray') {
      const end = item.type === 'ray' ? rayEnd(a, b, geom) : b;
      return distanceToSegment(x, y, a.x, a.y, end.x, end.y) <= tol;
    }
    return false;
  }

  function shiftDrawing(item, orig, dT, dPrice) {
    if (orig.type === 'hline' || orig.type === 'price') {
      item.price = orig.price + dPrice;
      return;
    }
    for (const key of ['p1', 'p2', 'p3']) {
      if (orig[key]) item[key] = { t: orig[key].t + dT, price: orig[key].price + dPrice };
    }
    if (Array.isArray(orig.points)) {
      item.points = orig.points.map((p) => ({ t: p.t + dT, price: p.price + dPrice }));
    }
  }

  function styleBarAnchor() {
    const item = currentDrawings().find((row) => row.id === selectedDrawingId);
    if (!item) return null;
    const geom = els['tv-canvas'] && els['tv-canvas']._chartGeom;
    if (!geom) return null;
    if (item.type === 'hline' || item.type === 'price') {
      return { x: geom.plotW * 0.5, y: ((geom.max - item.price) / (geom.max - geom.min)) * geom.priceH };
    }
    const first = item.type === 'brush'
      ? (item.points && item.points[0])
      : (item.p1 || item.p3);
    if (!first) return null;
    const p = chartCoordToPixel(first, geom);
    return { x: Math.max(10, Math.min(geom.plotW - 10, p.x)), y: Math.max(0, p.y) };
  }

  function syncStyleBar() {
    if (!styleBar) return;
    const item = selectedDrawingId ? currentDrawings().find((row) => row.id === selectedDrawingId) : null;
    if (!item || drawHidden || drawLocked || drawMove) {
      styleBar.hidden = true;
      return;
    }
    const anchor = styleBarAnchor();
    if (!anchor) {
      styleBar.hidden = true;
      return;
    }
    styleBar.querySelectorAll('[data-draw-color]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.drawColor.toLowerCase() === String(item.color || '').toLowerCase());
    });
    if (!drawChartNode) return;
    const chartRect = drawChartNode.getBoundingClientRect();
    const overlayRect = els['tv-draw-canvas'].getBoundingClientRect();
    styleBar.hidden = false;
    const barWidth = styleBar.offsetWidth || 210;
    const left = Math.max(4, Math.min(overlayRect.left - chartRect.left + anchor.x - barWidth / 2, chartRect.width - barWidth - 4));
    const top = Math.max(4, overlayRect.top - chartRect.top + anchor.y - 40);
    styleBar.style.left = `${Math.round(left)}px`;
    styleBar.style.top = `${Math.round(top)}px`;
  }

  function drawOverlay() {
    const overlay = els['tv-draw-canvas'];
    const base = els['tv-canvas'];
    if (!overlay) return;
    const dpr = window.devicePixelRatio || 1;
    const w = overlay.clientWidth || (base ? base.clientWidth : 0);
    const h = overlay.clientHeight || (base ? base.clientHeight : 0);
    if (w < 10 || h < 10) return;
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (overlay.width !== targetW) overlay.width = targetW;
    if (overlay.height !== targetH) overlay.height = targetH;

    const ctx = overlay.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    if (chartMode !== 'local' || !candles.length || drawHidden) {
      syncStyleBar();
      return;
    }
    const geom = base && base._chartGeom;
    if (!geom || !(geom.priceH > 0) || !(geom.plotW > 0) || !(geom.max > geom.min)) {
      syncStyleBar();
      return;
    }

    const saved = currentDrawings();
    const tradeLines = tradeLinesForCurrent();
    const hoverTool = drawTool === 'hline' || drawTool === 'price';
    const hasHoverPreview = hoverTool && drawHover && drawHover.y >= 0 && drawHover.y <= geom.priceH;
    const hasDraft = !!drawDraft || !!measureDraft;
    if (!saved.length && !hasDraft && !hasHoverPreview && !tradeLines.length) {
      syncStyleBar();
      return;
    }

    const priceY = (p) => ((geom.max - p) / (geom.max - geom.min)) * geom.priceH;
    const timeX = (t) => chartCoordToPixel({ t, price: geom.min }, geom).x;
    const axisTags = [];

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, geom.plotW, geom.priceH);
    ctx.clip();

    const paintHandle = (pt, color, radius = 3.2) => {
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = '#0b0e11';
      ctx.fill();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = color;
      ctx.stroke();
    };

    const roundedRect = (x, y, rw, rh, radius) => {
      const r = Math.min(radius, rw / 2, rh / 2);
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + rw, y, x + rw, y + rh, r);
      ctx.arcTo(x + rw, y + rh, x, y + rh, r);
      ctx.arcTo(x, y + rh, x, y, r);
      ctx.arcTo(x, y, x + rw, y, r);
      ctx.closePath();
    };

    const paintTag = (x, y, text, bg, fg) => {
      ctx.font = '700 9.5px "JetBrains Mono", monospace';
      const tw = ctx.measureText(text).width + 12;
      ctx.fillStyle = bg;
      roundedRect(x, y - 8.5, tw, 17, 4);
      ctx.fill();
      ctx.fillStyle = fg;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, x + 6, y + 0.5);
    };

    // خطوط الصفقة والأمر المعلق (Entry · SL · TP) مع الربح/الخسارة المتوقعة
    if (tradeLines.length) {
      const toneColor = { entry: '#9aa7b8', sl: '#f6465d', tp: '#0ecb81' };
      tradeLines.forEach((line) => {
        const y = priceY(line.price);
        if (!Number.isFinite(y) || y < -6 || y > geom.priceH + 6) return;
        let color = toneColor[line.kind] || '#f0b90b';
        let text;
        if (line.type === 'order') {
          color = line.side === 'buy' ? '#0ecb81' : '#f6465d';
          text = `${orderLabel(line.pos)} · ${fmt(line.price, geom.dp)}`;
        } else {
          const pnl = openPnlOf(line.pos, line.price);
          const tag = line.kind === 'entry' ? 'ENTRY' : line.kind === 'sl' ? 'SL' : 'TP';
          text = `${tag} ${fmt(line.price, geom.dp)} · ${pnl >= 0 ? '+' : '−'}${fmt(Math.abs(pnl), 2)} USDT`;
        }
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = line.kind === 'entry' ? 1.1 : 1.4;
        ctx.globalAlpha = line.kind === 'entry' ? 0.6 : 0.95;
        ctx.setLineDash(line.kind === 'order' ? [6, 4] : line.kind === 'entry' ? [2, 4] : [7, 4]);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(geom.plotW, y);
        ctx.stroke();
        ctx.restore();
        paintTag(5, y, text, color, '#080b10');
        axisTags.push({ y, price: line.price, color });
      });
    }

    const paintItem = (item, isPreview) => {
      if (!item) return;
      const selected = !isPreview && item.id && item.id === selectedDrawingId;
      const color = item.color || defaultColor(item.type);

      if (item.type === 'hline' || item.type === 'price') {
        const isPrice = item.type === 'price';
        const y = priceY(item.price);
        ctx.save();
        if (selected) {
          ctx.shadowColor = 'rgba(255,255,255,0.8)';
          ctx.shadowBlur = 7;
        }
        if (isPrice && !isPreview) {
          ctx.fillStyle = 'rgba(34, 211, 238, 0.055)';
          ctx.fillRect(0, y - 7, geom.plotW, 14);
        }
        ctx.strokeStyle = isPreview ? 'rgba(56, 189, 248, 0.72)' : color;
        ctx.lineWidth = isPreview ? 1.2 : (isPrice ? 1.7 : 1.5);
        if (isPreview) ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(geom.plotW, y);
        ctx.stroke();
        ctx.restore();
        if (y >= 0 && y <= geom.priceH) axisTags.push({ y, price: item.price, color: isPreview ? '#38bdf8' : color });
        if (isPrice && !isPreview) paintTag(3, y, `LVL ${fmt(item.price, geom.dp)}`, 'rgba(34, 211, 238, 0.92)', '#062027');
        return;
      }

      if (item.type === 'vline') {
        const x = timeX(item.p1.t);
        ctx.save();
        if (selected) {
          ctx.shadowColor = 'rgba(255,255,255,0.8)';
          ctx.shadowBlur = 7;
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.4;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, geom.priceH);
        ctx.stroke();
        ctx.restore();
        return;
      }

      if (item.type === 'trendline' || item.type === 'ray') {
        const a = chartCoordToPixel(item.p1, geom);
        const b = chartCoordToPixel(item.p2, geom);
        const end = item.type === 'ray' ? rayEnd(a, b, geom) : b;
        ctx.save();
        if (selected) {
          ctx.shadowColor = 'rgba(255,255,255,0.8)';
          ctx.shadowBlur = 7;
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.8;
        ctx.lineCap = 'round';
        if (isPreview) ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(end.x, end.y);
        ctx.stroke();
        ctx.setLineDash([]);
        paintHandle(a, color);
        paintHandle(b, color);
        ctx.restore();
        return;
      }

      if (item.type === 'channel') {
        const a = chartCoordToPixel(item.p1, geom);
        const b = chartCoordToPixel(item.p2, geom);
        const off = item.p3.price - linePriceAt(item.p1, item.p2, item.p3.t);
        const a2 = { x: a.x, y: priceY(item.p1.price + off) };
        const b2 = { x: b.x, y: priceY(item.p2.price + off) };
        ctx.save();
        if (selected) {
          ctx.shadowColor = 'rgba(255,255,255,0.8)';
          ctx.shadowBlur = 7;
        }
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.lineTo(b2.x, b2.y);
        ctx.lineTo(a2.x, a2.y);
        ctx.closePath();
        ctx.fillStyle = 'rgba(240, 185, 11, 0.08)';
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        if (isPreview) ctx.setLineDash([5, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
        paintHandle(a, color);
        paintHandle(b, color);
        paintHandle(chartCoordToPixel(item.p3, geom), color, 2.8);
        ctx.restore();
        return;
      }

      if (item.type === 'rect') {
        const a = chartCoordToPixel(item.p1, geom);
        const b = chartCoordToPixel(item.p2, geom);
        const rx = Math.min(a.x, b.x);
        const ry = Math.min(a.y, b.y);
        const rw = Math.max(2, Math.abs(b.x - a.x));
        const rh = Math.max(2, Math.abs(b.y - a.y));
        ctx.save();
        if (selected) {
          ctx.shadowColor = 'rgba(255,255,255,0.8)';
          ctx.shadowBlur = 7;
        }
        ctx.fillStyle = isPreview ? 'rgba(240, 185, 11, 0.1)' : 'rgba(240, 185, 11, 0.14)';
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.25;
        if (isPreview) ctx.setLineDash([4, 4]);
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.setLineDash([]);
        paintHandle(a, color, 2.8);
        paintHandle(b, color, 2.8);
        if (rw >= 72 && rh >= 22) {
          const hiP = Math.max(item.p1.price, item.p2.price);
          const loP = Math.min(item.p1.price, item.p2.price);
          ctx.font = '600 9.5px "JetBrains Mono", monospace';
          ctx.fillStyle = '#fcd535';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
          ctx.fillText(`${fmt(loP, geom.dp)} – ${fmt(hiP, geom.dp)}`, rx + 5, ry + 4);
        }
        ctx.restore();
        return;
      }

      if (item.type === 'ellipse') {
        const a = chartCoordToPixel(item.p1, geom);
        const b = chartCoordToPixel(item.p2, geom);
        const cx = (a.x + b.x) / 2;
        const cy = (a.y + b.y) / 2;
        const rx = Math.max(1, Math.abs(b.x - a.x) / 2);
        const ry = Math.max(1, Math.abs(b.y - a.y) / 2);
        ctx.save();
        if (selected) {
          ctx.shadowColor = 'rgba(255,255,255,0.8)';
          ctx.shadowBlur = 7;
        }
        ctx.beginPath();
        ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
        ctx.fillStyle = isPreview ? 'rgba(240, 185, 11, 0.08)' : 'rgba(240, 185, 11, 0.12)';
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.4;
        if (isPreview) ctx.setLineDash([4, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
        paintHandle(a, color, 2.6);
        paintHandle(b, color, 2.6);
        ctx.restore();
        return;
      }

      if (item.type === 'brush') {
        const pts = (item.points || []).map((p) => chartCoordToPixel(p, geom));
        if (pts.length < 2) return;
        ctx.save();
        if (selected) {
          ctx.shadowColor = 'rgba(255,255,255,0.8)';
          ctx.shadowBlur = 7;
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
        ctx.stroke();
        ctx.restore();
        return;
      }

      if (item.type === 'arrow-up' || item.type === 'arrow-down') {
        const p = chartCoordToPixel(item.p1, geom);
        const dir = item.type === 'arrow-up' ? -1 : 1;
        ctx.save();
        if (selected) {
          ctx.shadowColor = 'rgba(255,255,255,0.8)';
          ctx.shadowBlur = 7;
        }
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - dir * 16);
        ctx.lineTo(p.x, p.y + dir * 4);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - dir * 18);
        ctx.lineTo(p.x - 7, p.y - dir * 5);
        ctx.lineTo(p.x + 7, p.y - dir * 5);
        ctx.closePath();
        ctx.fill();
        paintHandle(p, color, 2.6);
        ctx.restore();
        return;
      }

      if (item.type === 'long' || item.type === 'short') {
        const a = chartCoordToPixel(item.p1, geom);
        const b = chartCoordToPixel(item.p2, geom);
        const stopPoint = item.p3 || defaultStop(item.p1, item.p2, item.type);
        const p3 = chartCoordToPixel(stopPoint, geom);
        const x1 = Math.min(a.x, b.x);
        const x2 = Math.max(a.x, b.x);
        ctx.save();
        if (selected) {
          ctx.shadowColor = 'rgba(255,255,255,0.8)';
          ctx.shadowBlur = 7;
        }
        ctx.fillStyle = 'rgba(14, 203, 129, 0.16)';
        ctx.fillRect(x1, Math.min(a.y, b.y), Math.max(2, x2 - x1), Math.abs(b.y - a.y));
        ctx.fillStyle = 'rgba(246, 70, 93, 0.16)';
        ctx.fillRect(x1, Math.min(a.y, p3.y), Math.max(2, x2 - x1), Math.abs(p3.y - a.y));
        ctx.strokeStyle = 'rgba(14, 203, 129, 0.85)';
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(x1, b.y);
        ctx.lineTo(x2, b.y);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(246, 70, 93, 0.85)';
        ctx.beginPath();
        ctx.moveTo(x1, p3.y);
        ctx.lineTo(x2, p3.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(x1, a.y);
        ctx.lineTo(x2, a.y);
        ctx.stroke();
        paintHandle(a, color, 3);
        paintHandle(b, 'rgba(14, 203, 129, 0.9)', 3);
        paintHandle(p3, 'rgba(246, 70, 93, 0.9)', 3);
        const entry = item.p1.price;
        const tgt = item.p2.price;
        const pct = (v) => `${v >= entry ? '+' : ''}${(((v - entry) / entry) * 100).toFixed(2)}%`;
        if (Math.abs(b.y - a.y) >= 14) {
          paintTag(Math.max(x1 + 4, x2 - 92), b.y, `TGT ${pct(tgt)}`, 'rgba(14, 203, 129, 0.92)', '#04120c');
        }
        if (Math.abs(p3.y - a.y) >= 14) {
          paintTag(Math.max(x1 + 4, x2 - 92), p3.y, `SL ${pct(stopPoint.price)}`, 'rgba(246, 70, 93, 0.92)', '#170508');
        }
        paintTag(x1 + 4, a.y, `${item.type === 'long' ? 'LONG' : 'SHORT'} ${fmt(entry, geom.dp)}`, 'rgba(19, 22, 27, 0.92)', '#eaecef');
        ctx.restore();
        return;
      }

      if (item.type === 'fib') {
        const a = chartCoordToPixel(item.p1, geom);
        const b = chartCoordToPixel(item.p2, geom);
        const x1 = Math.max(0, Math.min(a.x, b.x));
        const x2 = Math.min(geom.plotW, Math.max(a.x, b.x));
        ctx.save();
        if (selected) {
          ctx.shadowColor = 'rgba(255,255,255,0.8)';
          ctx.shadowBlur = 7;
        }
        for (let i = 0; i < DRAW_FIB_LEVELS.length - 1; i += 1) {
          const p1 = item.p1.price + (item.p2.price - item.p1.price) * DRAW_FIB_LEVELS[i];
          const p2 = item.p1.price + (item.p2.price - item.p1.price) * DRAW_FIB_LEVELS[i + 1];
          const y1 = priceY(p1);
          const y2 = priceY(p2);
          ctx.fillStyle = i % 2 === 0 ? 'rgba(96, 165, 250, 0.075)' : 'rgba(96, 165, 250, 0.035)';
          ctx.fillRect(x1, Math.min(y1, y2), Math.max(1, x2 - x1), Math.abs(y2 - y1));
        }
        ctx.font = '600 9px "JetBrains Mono", monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        for (const ratio of DRAW_FIB_LEVELS) {
          const price = item.p1.price + (item.p2.price - item.p1.price) * ratio;
          const y = priceY(price);
          if (y < -12 || y > geom.priceH + 12) continue;
          const strong = ratio === 0.382 || ratio === 0.5 || ratio === 0.618;
          ctx.strokeStyle = color;
          ctx.globalAlpha = isPreview ? 0.55 : (strong ? 0.95 : 0.6);
          ctx.lineWidth = strong ? 1.4 : 1;
          if (isPreview) ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(x1, y);
          ctx.lineTo(x2, y);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
          if (!isPreview) {
            const pct = `${Number((ratio * 100).toFixed(1))}%`;
            const label = `${pct}  ${fmt(price, geom.dp)}`;
            ctx.fillStyle = strong ? 'rgba(219, 234, 254, 0.95)' : 'rgba(191, 219, 254, 0.78)';
            const labelY = Math.max(8, Math.min(geom.priceH - 8, y - 5));
            ctx.fillText(label, Math.max(x1 + 48, x2 - 5), labelY);
          }
        }
        ctx.strokeStyle = 'rgba(96, 165, 250, 0.32)';
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        ctx.setLineDash([]);
        paintHandle(a, color, 2.8);
        paintHandle(b, color, 2.8);
        ctx.restore();
        return;
      }

      if (item.type === 'text') {
        const p = chartCoordToPixel(item.p1, geom);
        if (p.x < -160 || p.y < -30 || p.x > geom.plotW + 30 || p.y > geom.priceH + 30) return;
        const text = String(item.text || '');
        ctx.save();
        ctx.font = '600 11px "Cairo", system-ui, sans-serif';
        const tw = Math.max(34, Math.min(geom.plotW - 8, ctx.measureText(text).width + 18));
        const th = 21;
        const tx = Math.max(3, Math.min(p.x, geom.plotW - tw - 3));
        const ty = Math.max(3, Math.min(p.y - th / 2, geom.priceH - th - 3));
        if (selected) {
          ctx.shadowColor = 'rgba(255,255,255,0.85)';
          ctx.shadowBlur = 7;
        }
        ctx.fillStyle = isPreview ? 'rgba(19, 22, 27, 0.82)' : 'rgba(15, 19, 26, 0.93)';
        roundedRect(tx, ty, tw, th, 4);
        ctx.fill();
        ctx.strokeStyle = isPreview ? 'rgba(240, 185, 11, 0.6)' : (selected ? '#ffffff' : color);
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.fillRect(tx + 1, ty + 1, 2.4, th - 2);
        ctx.fillStyle = '#eaecef';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, tx + 8, ty + th / 2 + 0.5, tw - 12);
        ctx.restore();
        return;
      }

      if (item.type === 'measure') {
        const a = chartCoordToPixel(item.p1, geom);
        const b = chartCoordToPixel(item.p2, geom);
        const up = item.p2.price >= item.p1.price;
        const tone = up ? '#0ecb81' : '#f6465d';
        const diff = item.p2.price - item.p1.price;
        const pct = item.p1.price ? (diff / item.p1.price) * 100 : 0;
        const bars = Math.abs(timeToBarFloat(item.p2.t) - timeToBarFloat(item.p1.t));
        ctx.save();
        ctx.strokeStyle = tone;
        ctx.lineWidth = 1.3;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, a.y);
        ctx.moveTo(b.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = up ? 'rgba(14, 203, 129, 0.16)' : 'rgba(246, 70, 93, 0.16)';
        ctx.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(2, Math.abs(b.x - a.x)), Math.max(2, Math.abs(b.y - a.y)));
        paintHandle(a, '#eaecef', 2.6);
        paintHandle(b, tone, 2.6);
        const label = `${fmt(diff, geom.dp)} · ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% · ${Math.max(1, Math.round(bars))} شمعة`;
        ctx.font = '700 10px "JetBrains Mono", monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const tw = ctx.measureText(label).width + 14;
        const lx = Math.max(4, Math.min(b.x + 10, geom.plotW - tw - 4));
        ctx.fillStyle = 'rgba(11, 14, 17, 0.92)';
        roundedRect(lx, b.y - 10, tw, 20, 5);
        ctx.fill();
        ctx.strokeStyle = tone;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = tone;
        ctx.fillText(label, lx + 7, b.y + 0.5);
        ctx.restore();
        return;
      }
    };

    for (const item of saved) paintItem(item, false);
    if (drawDraft) paintItem(drawDraft, true);
    if (measureDraft) paintItem({ ...measureDraft, type: 'measure' }, true);
    if (hasHoverPreview) paintItem({ type: drawTool, price: drawHover.price }, true);

    ctx.restore();

    if (axisTags.length && geom.axisR) {
      ctx.save();
      ctx.font = '600 10px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      for (const tag of axisTags) {
        const ty = Math.max(9, Math.min(geom.priceH - 9, tag.y));
        ctx.fillStyle = tag.color || '#38bdf8';
        ctx.fillRect(geom.plotW, ty - 9, geom.axisR, 18);
        ctx.fillStyle = '#0b0e11';
        ctx.fillText(fmt(tag.price, geom.dp), geom.plotW + 6, ty);
      }
      ctx.restore();
    }
    syncStyleBar();
  }

  // ------------------------------------------------------------
  // تحريك/تحجيم الرسم المحدد مباشرة على الشارت
  // ------------------------------------------------------------
  function drawBeginDrag(event) {
    if (chartMode !== 'local' || drawTool !== 'select' || drawHidden || drawLocked) return false;
    const base = els['tv-canvas'];
    const geom = base && base._chartGeom;
    if (!base || !geom || !candles.length) return false;
    const rect = base.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (x > geom.plotW || y > geom.priceH) return false;
    const rows = currentDrawings();
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const item = rows[i];
      const handle = handleHit(item, x, y, geom);
      if (!handle && !drawingHit(item, x, y, geom)) continue;
      selectedDrawingId = item.id;
      drawMove = {
        id: item.id,
        handle: handle || 'body',
        startCoord: pixelToChartCoord(x, y, geom),
        orig: JSON.parse(JSON.stringify(item)),
        dirty: false,
      };
      try { base.setPointerCapture(event.pointerId); } catch (error) { /* تجاهل */ }
      drawOverlay();
      return true;
    }
    if (selectedDrawingId) {
      selectedDrawingId = null;
      drawOverlay();
    }
    return false;
  }

  function drawMoveUpdate(event) {
    if (!drawMove) return;
    const base = els['tv-canvas'];
    const geom = base && base._chartGeom;
    if (!base || !geom) return;
    const rect = base.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const coord = snapCoord(pixelToChartCoord(x, y, geom), geom);
    const item = currentDrawings().find((row) => row.id === drawMove.id);
    if (!item) {
      drawMove = null;
      return;
    }
    if (drawMove.handle === 'body') {
      shiftDrawing(item, drawMove.orig, coord.t - drawMove.startCoord.t, coord.price - drawMove.startCoord.price);
    } else if (drawMove.handle.indexOf('pt:') === 0) {
      const idx = Number(drawMove.handle.slice(3));
      if (Array.isArray(item.points) && item.points[idx]) item.points[idx] = { ...coord };
    } else if (item[drawMove.handle]) {
      item[drawMove.handle] = { ...coord };
    }
    drawMove.dirty = true;
    drawOverlay();
  }

  function drawEndDrag() {
    if (!drawMove) return;
    const dirty = drawMove.dirty;
    drawMove = null;
    if (dirty) saveAllDrawings();
    // حتى لو نقرة اختيار بدون تحريك: نعيد الرسم عشان شريط الألوان يظهر فوق الرسمة
    drawOverlay();
    syncStyleBar();
  }

  // ------------------------------------------------------------
  // شريط أدوات الرسم: القوائم الفرعية + شريط تنسيق الرسم المحدد
  // ------------------------------------------------------------
  function closeFlyout() {
    if (flyoutNode) flyoutNode.hidden = true;
  }

  function openFlyout(group, btn) {
    if (!flyoutNode || !drawChartNode || !DRAW_MENU[group]) return;
    flyoutNode.innerHTML = `<div class="chart-draw-flyout__title">${DRAW_MENU_TITLE[group] || ''}</div>`
      + DRAW_MENU[group].map(([tool, label]) => `<button type="button" class="chart-draw-flyout__item" data-draw-tool="${tool}">`
        + `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${TOOL_ICON[tool] || ''}</svg>`
        + `<span>${label}</span></button>`).join('');
    flyoutNode.hidden = false;
    const chartRect = drawChartNode.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const barRect = els['tv-draw-toolbar'] ? els['tv-draw-toolbar'].getBoundingClientRect() : null;
    const height = flyoutNode.offsetHeight || 200;
    const top = Math.max(4, Math.min(btnRect.top - chartRect.top, chartRect.height - height - 4));
    const left = barRect ? Math.max(40, barRect.right - chartRect.left + 4) : 44;
    flyoutNode.style.top = `${Math.round(top)}px`;
    flyoutNode.style.left = `${Math.round(left)}px`;
    flyoutNode.querySelectorAll('[data-draw-tool]').forEach((node) => {
      node.addEventListener('click', () => {
        setDrawTool(node.dataset.drawTool);
        closeFlyout();
      });
    });
  }

  function buildStyleBar(chartNode) {
    if (styleBar) return;
    styleBar = document.createElement('div');
    styleBar.className = 'chart-draw-style';
    styleBar.hidden = true;
    styleBar.innerHTML = DRAW_COLORS.map((color) => `<button type="button" class="chart-draw-style__color" data-draw-color="${color}" style="--sw:${color}" aria-label="لون الرسم"></button>`).join('')
      + '<span class="chart-draw-style__sep" aria-hidden="true"></span>'
      + '<button type="button" class="chart-draw-style__del" data-draw-delete aria-label="حذف الرسم">🗑</button>';
    chartNode.appendChild(styleBar);
    styleBar.querySelectorAll('[data-draw-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = currentDrawings().find((row) => row.id === selectedDrawingId);
        if (!item) return;
        item.color = btn.dataset.drawColor;
        saveAllDrawings();
        drawOverlay();
      });
    });
    styleBar.querySelector('[data-draw-delete]').addEventListener('click', () => deleteSelectedDrawing());
  }

  function bindChartDraw(node) {
    const overlay = els['tv-draw-canvas'];
    const base = els['tv-canvas'];
    if (!overlay || !base) return;
    const chartNode = node.querySelector('.tv-chart') || node;
    drawChartNode = chartNode;

    node.querySelectorAll('[data-draw-tool]').forEach((btn) => {
      btn.addEventListener('click', () => setDrawTool(btn.dataset.drawTool));
    });

    if (!flyoutNode) {
      flyoutNode = document.createElement('div');
      flyoutNode.className = 'chart-draw-flyout';
      flyoutNode.id = 'tv-draw-flyout';
      flyoutNode.hidden = true;
      chartNode.appendChild(flyoutNode);
    }
    node.querySelectorAll('[data-draw-group]').forEach((btn) => {
      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        const group = btn.dataset.drawGroup;
        if (!flyoutNode.hidden && flyoutNode.dataset.group === group) {
          closeFlyout();
          return;
        }
        flyoutNode.dataset.group = group;
        openFlyout(group, btn);
      });
    });

    buildStyleBar(chartNode);

    const magnetBtn = els['tv-draw-magnet'];
    if (magnetBtn) {
      magnetBtn.addEventListener('click', () => {
        drawMagnet = !drawMagnet;
        saveDrawSettings();
        syncDrawToolbar();
        toast(drawMagnet ? 'المغناطيس مفعّل — الرسم يلتصق بأسعار الشموع' : 'المغناطيس متوقف', 'info');
      });
    }
    const lockBtn = els['tv-draw-lock'];
    if (lockBtn) {
      lockBtn.addEventListener('click', () => {
        drawLocked = !drawLocked;
        if (drawLocked) selectedDrawingId = null;
        saveDrawSettings();
        syncDrawToolbar();
        drawOverlay();
        toast(drawLocked ? 'تم قفل الرسومات — لا يمكن تحريكها' : 'تم فتح الرسومات', 'info');
      });
    }
    const hideBtn = els['tv-draw-hide'];
    if (hideBtn) {
      hideBtn.addEventListener('click', () => {
        drawHidden = !drawHidden;
        if (drawHidden) selectedDrawingId = null;
        saveDrawSettings();
        syncDrawToolbar();
        drawOverlay();
        toast(drawHidden ? 'تم إخفاء الرسومات من الشارت' : 'تم إظهار الرسومات', 'info');
      });
    }
    const clearBtn = els['tv-draw-clear'];
    if (clearBtn) {
      clearBtn.addEventListener('click', () => clearCurrentDrawings());
    }

    document.addEventListener('pointerdown', (event) => {
      if (flyoutNode && !flyoutNode.hidden
        && !event.target.closest('[data-draw-group]')
        && !event.target.closest('.chart-draw-flyout')) closeFlyout();
    });
    if (window.ResizeObserver) new ResizeObserver(() => closeFlyout()).observe(chartNode);

    syncDrawToolbar();

    let activeDrag = null;

    const getLocalPos = (event) => {
      const rect = overlay.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };

    // تلميح مخصص لأزرار الشريط (اسم الأداة) بدل تلميح المتصفح البطيء
    const tooltip = document.createElement('div');
    tooltip.className = 'chart-draw-tooltip';
    tooltip.hidden = true;
    tooltip.setAttribute('role', 'tooltip');
    chartNode.appendChild(tooltip);
    let tooltipTimer = 0;
    const showTooltip = (btn) => {
      if (!btn || btn.disabled) return;
      const chartRect = chartNode.getBoundingClientRect();
      const btnRect = btn.getBoundingClientRect();
      tooltip.textContent = btn.dataset.tip || btn.getAttribute('aria-label') || '';
      if (!tooltip.textContent) return;
      tooltip.style.top = `${Math.round(btnRect.top - chartRect.top + btnRect.height / 2)}px`;
      tooltip.hidden = false;
      window.clearTimeout(tooltipTimer);
      tooltipTimer = window.setTimeout(() => { tooltip.hidden = true; }, 2400);
    };
    const hideTooltip = () => {
      tooltip.hidden = true;
      window.clearTimeout(tooltipTimer);
    };
    node.querySelectorAll('.chart-draw-btn').forEach((btn) => {
      const tip = btn.getAttribute('title') || btn.getAttribute('aria-label') || '';
      if (tip) {
        btn.dataset.tip = tip;
        btn.setAttribute('aria-label', tip);
        btn.removeAttribute('title');
      }
      btn.addEventListener('mouseenter', () => showTooltip(btn));
      btn.addEventListener('mouseleave', hideTooltip);
      btn.addEventListener('focus', () => showTooltip(btn));
      btn.addEventListener('blur', hideTooltip);
    });
    const toolbarNode = els['tv-draw-toolbar'];
    if (toolbarNode) toolbarNode.addEventListener('scroll', hideTooltip, { passive: true });

    // نافذة إدخال النص فوق الشارت (ماوس أو لمس)
    if (!textPopup) {
      textPopup = document.createElement('div');
      textPopup.className = 'tv-draw-text-pop';
      textPopup.hidden = true;
      textPopup.innerHTML = '<input type="text" maxlength="64" placeholder="اكتب ملاحظة…" aria-label="نص الملاحظة"><button type="button" class="tv-draw-text-pop__ok" aria-label="إضافة">✓</button><button type="button" class="tv-draw-text-pop__cancel" aria-label="إلغاء">✕</button>';
      const input = textPopup.querySelector('input');
      const commit = () => {
        const value = String(input.value || '').trim().slice(0, DRAW_TEXT_MAX);
        if (value && textPopupPoint) {
          addDrawing({ id: newDrawId(), type: 'text', color: defaultColor('text'), p1: textPopupPoint.coord, text: value });
        }
        hideTextPopup();
        drawOverlay();
      };
      textPopup.querySelector('.tv-draw-text-pop__ok').addEventListener('click', commit);
      textPopup.querySelector('.tv-draw-text-pop__cancel').addEventListener('click', () => {
        hideTextPopup();
        drawOverlay();
      });
      input.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (event.key === 'Enter') {
          event.preventDefault();
          commit();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          hideTextPopup();
        }
      });
    }
    if (textPopup.parentNode !== chartNode) chartNode.appendChild(textPopup);

    const openTextPopup = (x, y, coord) => {
      if (!textPopup) return;
      textPopupPoint = { coord };
      const chartRect = chartNode.getBoundingClientRect();
      const overlayRect = overlay.getBoundingClientRect();
      const popWidth = 214;
      const left = Math.max(6, Math.min(overlayRect.left - chartRect.left + x - 10, chartRect.width - popWidth - 6));
      const top = Math.max(6, Math.min(overlayRect.top - chartRect.top + y - 38, chartRect.height - 42));
      textPopup.style.left = `${left}px`;
      textPopup.style.top = `${top}px`;
      textPopup.hidden = false;
      const input = textPopup.querySelector('input');
      input.value = '';
      window.requestAnimationFrame(() => input.focus());
    };

    overlay.addEventListener('pointerdown', (event) => {
      if (!isDrawingTool() || chartMode !== 'local') return;
      if (event.button != null && event.button !== 0) return;
      const geom = base._chartGeom;
      if (!geom || !candles.length) return;
      const pos = getLocalPos(event);
      if (pos.x > geom.plotW || pos.y > geom.priceH) return;
      event.preventDefault();
      event.stopPropagation();

      const coord = snapCoord(pixelToChartCoord(pos.x, pos.y, geom), geom);

      if (drawTool === 'text') {
        openTextPopup(pos.x, pos.y, coord);
        return;
      }

      if (drawTool === 'hline' || drawTool === 'price') {
        addDrawing({ id: newDrawId(), type: drawTool, color: defaultColor(drawTool), price: coord.price });
        return;
      }

      if (drawTool === 'vline' || drawTool === 'arrow-up' || drawTool === 'arrow-down') {
        addDrawing({ id: newDrawId(), type: drawTool, color: defaultColor(drawTool), p1: coord });
        return;
      }

      if (drawTool === 'measure') {
        measureDraft = { p1: coord, p2: coord };
        activeDrag = { x: pos.x, y: pos.y, pointerId: event.pointerId, kind: 'measure' };
        try { overlay.setPointerCapture(event.pointerId); } catch (e) { /* تجاهل */ }
        return;
      }

      if (drawTool === 'brush') {
        drawDraft = { id: newDrawId(), type: 'brush', color: defaultColor('brush'), points: [coord] };
        activeDrag = { x: pos.x, y: pos.y, pointerId: event.pointerId, kind: 'brush' };
        try { overlay.setPointerCapture(event.pointerId); } catch (e) { /* تجاهل */ }
        drawOverlay();
        return;
      }

      if (drawTool === 'channel') {
        if (!drawDraft) {
          drawDraft = { id: newDrawId(), type: 'channel', color: defaultColor('channel'), p1: coord, p2: coord, p3: coord, stage: 0 };
          activeDrag = { x: pos.x, y: pos.y, pointerId: event.pointerId, kind: 'channel' };
          try { overlay.setPointerCapture(event.pointerId); } catch (e) { /* تجاهل */ }
          drawOverlay();
        } else if (drawDraft.stage === 0) {
          drawDraft.p2 = coord;
          drawDraft.p3 = coord;
          drawDraft.stage = 1;
          drawOverlay();
        } else {
          const finished = { id: drawDraft.id, type: 'channel', color: drawDraft.color, p1: drawDraft.p1, p2: drawDraft.p2, p3: coord };
          drawDraft = null;
          activeDrag = null;
          addDrawing(finished);
        }
        return;
      }

      // trendline / ray / fib / rect / ellipse / long / short: نقرة أولى + نقرة ثانية أو سحب مباشر
      if (!drawDraft) {
        drawDraft = { id: newDrawId(), type: drawTool, color: defaultColor(drawTool), p1: coord, p2: coord };
        activeDrag = { x: pos.x, y: pos.y, pointerId: event.pointerId, kind: 'two' };
        try { overlay.setPointerCapture(event.pointerId); } catch (e) { /* تجاهل */ }
        drawOverlay();
      } else {
        const finished = { ...drawDraft, p2: coord };
        drawDraft = null;
        activeDrag = null;
        if (finished.type === 'long' || finished.type === 'short') {
          finished.p3 = defaultStop(finished.p1, finished.p2, finished.type);
        }
        addDrawing(finished);
      }
    });

    overlay.addEventListener('pointermove', (event) => {
      if (!isDrawingTool() || chartMode !== 'local') return;
      const geom = base._chartGeom;
      if (!geom || !candles.length) return;
      const pos = getLocalPos(event);
      const coord = snapCoord(pixelToChartCoord(pos.x, pos.y, geom), geom);

      if (drawTool === 'hline' || drawTool === 'price') {
        drawHover = pos.x <= geom.plotW && pos.y <= geom.priceH ? { x: pos.x, y: pos.y, price: coord.price } : null;
        drawOverlay();
        return;
      }

      if (measureDraft) {
        measureDraft.p2 = coord;
        drawOverlay();
        return;
      }

      if (drawDraft) {
        if (drawDraft.type === 'brush') {
          const pts = drawDraft.points;
          const last = pts[pts.length - 1];
          if (pts.length < 900 && (!last || coord.t !== last.t || coord.price !== last.price)) pts.push(coord);
        } else if (drawDraft.type === 'channel' && drawDraft.stage === 1) {
          drawDraft.p3 = coord;
        } else {
          drawDraft.p2 = coord;
        }
        drawOverlay();
      }
    });

    const finishDragOrIgnore = (event) => {
      if (!activeDrag || activeDrag.pointerId !== event.pointerId) return;
      const pos = getLocalPos(event);
      const dist = Math.hypot(pos.x - activeDrag.x, pos.y - activeDrag.y);
      const kind = activeDrag.kind;
      activeDrag = null;
      try {
        if (overlay.hasPointerCapture(event.pointerId)) overlay.releasePointerCapture(event.pointerId);
      } catch (e) { /* تجاهل */ }

      if (kind === 'measure') return;

      if (kind === 'brush') {
        if (drawDraft && drawDraft.points && drawDraft.points.length >= 2) {
          const finished = { ...drawDraft };
          drawDraft = null;
          addDrawing(finished);
        } else {
          drawDraft = null;
          drawOverlay();
        }
        return;
      }

      if (kind === 'channel') {
        if (drawDraft && drawDraft.stage === 0 && dist > 10) {
          const geom = base._chartGeom;
          drawDraft.p2 = geom ? pixelToChartCoord(pos.x, pos.y, geom) : drawDraft.p2;
          drawDraft.stage = 1;
          drawOverlay();
        }
        return;
      }

      // لو المستخدم سحب مسافة واضحة (> 10px) نُنهي الرسم فوراً، أما النقرة السريعة فتنتظر النقرة الثانية
      if (drawDraft && dist > 10) {
        const geom = base._chartGeom;
        const p2 = geom ? snapCoord(pixelToChartCoord(pos.x, pos.y, geom), geom) : drawDraft.p2;
        const finished = { ...drawDraft, p2 };
        drawDraft = null;
        if (finished.type === 'long' || finished.type === 'short') {
          finished.p3 = defaultStop(finished.p1, finished.p2, finished.type);
        }
        addDrawing(finished);
      }
    };

    overlay.addEventListener('pointerup', finishDragOrIgnore);
    overlay.addEventListener('pointercancel', () => {
      activeDrag = null;
      drawHover = null;
      measureDraft = null;
      drawDraft = null;
      drawOverlay();
    });
    overlay.addEventListener('pointerleave', () => {
      if (drawHover) {
        drawHover = null;
        drawOverlay();
      }
    });

    // تحريك الرسومات بالماوس في وضع الاختيار (يبدأ من bindChartPointer عبر drawBeginDrag)
    base.addEventListener('pointermove', (event) => {
      if (drawMove) {
        event.preventDefault();
        drawMoveUpdate(event);
        return;
      }
      if (chartMode === 'local' && drawTool === 'crosshair') {
        base.style.cursor = 'crosshair';
        return;
      }
      if (chartMode !== 'local' || drawTool !== 'select' || drawHidden || drawLocked) {
        base.style.cursor = '';
        return;
      }
      const geom = base._chartGeom;
      if (!geom || !candles.length) return;
      const rect = base.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      let cursor = '';
      if (x <= geom.plotW && y <= geom.priceH) {
        const rows = currentDrawings();
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (handleHit(rows[i], x, y, geom)) { cursor = 'nwse-resize'; break; }
          if (drawingHit(rows[i], x, y, geom)) { cursor = 'move'; break; }
        }
      }
      base.style.cursor = cursor;
    });
    base.addEventListener('pointerup', drawEndDrag);
    base.addEventListener('pointercancel', drawEndDrag);

    document.addEventListener('keydown', (event) => {
      if (!node || node.hidden) return;
      if (event.key !== 'Delete' && event.key !== 'Backspace') return;
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '');
      if (typing || !selectedDrawingId || drawLocked) return;
      if (deleteSelectedDrawing()) event.preventDefault();
    });

    if (window.ResizeObserver) {
      new ResizeObserver(() => drawOverlay()).observe(overlay);
    }
  }


  function setChartFullscreen(on) {
    const panel = modal.querySelector('.tv-chart-panel');
    if (!panel) return;
    panel.classList.toggle('is-fullscreen', on);
    const btn = els['tv-fullscreen'];
    if (btn) {
      btn.textContent = on ? '✕' : '⛶';
      btn.title = on ? 'إلغاء ملء الشاشة (Esc)' : 'ملء الشاشة (F)';
      btn.classList.toggle('is-active', on);
    }
    // إعادة رسم الشارت بالمقاس الجديد
    window.requestAnimationFrame(() => {
      if (chartMode === 'local') drawChart();
      window.dispatchEvent(new Event('resize'));
    });
  }

  function bindFullscreen() {
    els['tv-fullscreen'].addEventListener('click', () => {
      const panel = modal.querySelector('.tv-chart-panel');
      setChartFullscreen(!panel.classList.contains('is-fullscreen'));
    });
  }

  /* ------------------------------------------------------------
     الشارت: شموع يابانية محلية (Canvas) من Binance / Yahoo
     ------------------------------------------------------------ */
  const TF_API = { '1': '1m', '15': '15m', '30': '30m', '60': '1h', '240': '4h', 'D': '1d', 'W': '1w' };
  const TF_STEP = { '1': 60, '15': 900, '30': 1800, '60': 3600, '240': 14400, 'D': 86400, 'W': 604800 };
  const MIN_BARS = 12;
  const MAX_BARS_TOTAL = 6000;   // سقف الذاكرة عند التمرير التاريخي
  const SYNTH_PAGE = 320;        // شموع الامتداد الاحتياطي لكل صفحة
  const MAX_SYNTH_PAGES = 6;
  let candles = [];
  let candlesFor = '';      // مفتاح الزوج+الفريم المحمّل حالياً
  let chartPointer = null;  // موضع الماوس للكروس هير

  // المساحة المستقبلية على يمين آخر شمعة (نسبة من عرض الشارت، قابلة للسحب)
  const FUTURE_FRAC_MIN = 0.04;
  const FUTURE_FRAC_MAX = 0.25;
  const FUTURE_FRAC_DEFAULT = 0.08;
  let futureFrac = FUTURE_FRAC_DEFAULT;

  function futureBarSlots(n) {
    const frac = Math.max(FUTURE_FRAC_MIN, Math.min(FUTURE_FRAC_MAX, futureFrac));
    return Math.max(2, Math.round((n * frac) / (1 - frac)));
  }
  let chartBusy = false;
  let chartBusyId = '';
  let chartPlotWidth = 0;   // آخر عرض فعلي لمنطقة الرسم (لضبط حدود التكبير)
  let historyBusy = false;
  let historyExhausted = false;
  let historyRemoteDone = false;  // المصدر رفض النطاق الأقدم → نكمل احتياطي
  let synthPages = 0;
  let view = { bars: 110, right: 0 };  // نافذة العرض: عدد الشموع + الشموع المخفية يميناً
  let userMovedView = false;  // المستخدم حرّك/كبّر الشارت — ما نرجّعوش قسرياً عند تحديث البيانات
  // النطاق السعري: تلقائي (يتبع الشموع الظاهرة) أو يدوي بعد سحب/تكبير محور السعر
  let priceView = { manual: false, min: 0, max: 1 };
  const FUTURE_PAN_FRAC = 0.45;   // أقصى مساحة فارغة يمين الشارت عند السحب للمستقبل

  // أقل عدد شموع مسموح عند التكبير — مشتق من عرض اللوحة حتى تبقى الشموع
  // بنسبة جسم/ذيل مريحة زي TradingView بدل ما تتضخم
  function minBars() {
    const width = chartPlotWidth || 640;
    return Math.max(MIN_BARS, Math.min(70, Math.round(width / 26)));
  }

  function clampNum(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  // أقصى إزاحة للمستقبل (right سالب) — نترك جزءاً من الشموع ظاهراً دائماً
  function futurePanLimit(bars) {
    const limit = Math.round(bars * FUTURE_PAN_FRAC);
    // ضمان ظهور حد أدنى من الشموع (لا تختفي عند التقديم)
    return Math.max(0, Math.min(limit, bars - Math.max(2, minBars())));
  }

  // القيمة الفعلية للإزاحة بعد تطبيق حدود التاريخ والمستقبل
  function effectiveRight() {
    const total = candles.length;
    if (!total) return 0;
    const bars = Math.min(Math.max(view.bars, minBars()), total);
    const maxRight = Math.max(0, total - bars);
    return clampNum(view.right, -futurePanLimit(bars), maxRight);
  }

  function resetPriceView() { priceView = { manual: false, min: 0, max: 1 }; }

  function intervalSeconds() {
    return TF_STEP[timeframe] || 900;
  }

  // نافذة الشموع الظاهرة: [start, end) — end قد يتجاوز آخر شمعة عند التمرير للمستقبل
  function windowIdx() {
    const total = candles.length;
    if (!total) return { start: 0, end: 0, bars: minBars(), count: 0, futureExtra: 0 };
    const bars = Math.min(Math.max(view.bars, minBars()), total);
    const right = effectiveRight();
    const start = Math.max(0, total - bars - right);
    const end = total - Math.max(0, right);
    return {
      start,
      end,
      bars,
      count: Math.max(0, end - start),
      futureExtra: Math.max(0, -right),
    };
  }

  function clampView() {
    const total = candles.length;
    if (!total) { view.bars = Math.max(minBars(), 1); view.right = 0; return; }
    const floor = Math.min(minBars(), total);
    view.bars = Math.max(floor, Math.min(view.bars, total));
    view.right = effectiveRight();
  }

  function resetView() {
    view = { bars: Math.min(110, Math.max(minBars(), candles.length)), right: 0 };
    userMovedView = false;
    resetPriceView();
    futureFrac = FUTURE_FRAC_DEFAULT;
    drawChart();
  }

  // تكبير/تصغير أفقي حول نقطة (0 = يسار الشارت، 1 = يمينه) — يدعم المساحة المستقبلية
  function zoomBy(factor, anchorFrac) {
    const total = candles.length;
    if (!total) return;
    userMovedView = true;
    const win = windowIdx();
    const frac = anchorFrac == null ? 0.5 : Math.max(0, Math.min(1, anchorFrac));
    const next = Math.max(minBars(), Math.min(total, Math.round(win.bars * factor)));
    if (next === win.bars) return;
    const right = effectiveRight();
    view.bars = next;
    if (Math.abs(right) < 0.5) {
      // عند أحدث شمعة: التكبير يثبّت الحد الأيمن — ما نخفيش آخر الشموع
      view.right = 0;
    } else if (right < 0) {
      // داخل مساحة المستقبل: نحافظ على نفس نسبة الفراغ يمين الشارت
      view.right = -Math.round((-right / Math.max(1, win.bars)) * next);
    } else {
      // في التاريخ: التكبير حول المؤشر مع بقاء الشموع الظاهرة في مكانها
      const anchor = win.start + frac * win.bars;
      const start = clampNum(Math.round(anchor - frac * next), 0, total - next);
      view.right = total - (start + next);
    }
    clampView();
    drawChart();
    maybeRequestHistory();
  }

  function panBy(bars) {
    if (!candles.length) return;
    userMovedView = true;
    view.right += bars;
    clampView();
    drawChart();
    maybeRequestHistory();
  }

  // توسيع/ضغط النطاق السعري حول سعر مرجعي
  function scalePriceBy(factor, anchorPrice) {
    if (!(factor > 0) || !(priceView.max > priceView.min)) return;
    const span = priceView.max - priceView.min;
    const mid = Number.isFinite(anchorPrice) ? anchorPrice : (priceView.min + priceView.max) / 2;
    const minSpan = Math.max(Math.abs(mid) * 1e-7, 1e-9);
    const nextSpan = Math.max(minSpan, span * clampNum(factor, 0.2, 5));
    const ratio = nextSpan / span;
    priceView.manual = true;
    priceView.min = mid - (mid - priceView.min) * ratio;
    priceView.max = mid + (priceView.max - mid) * ratio;
  }

  // الرجوع لأحدث شمعة: يُستدعى فقط من زر «أحدث» / Home / دبل كليك
  function goLatest() {
    view.right = 0;
    userMovedView = false;
    resetPriceView();
    futureFrac = FUTURE_FRAC_DEFAULT;
    drawChart();
  }

  function updateZoomUi() {
    if (!modal) return;
    const latest = modal.querySelector('[data-zoom="latest"]');
    if (latest) latest.hidden = Math.abs(effectiveRight()) < 0.5 && !priceView.manual;
  }

  function sanitizeCandles(list) {
    return (Array.isArray(list) ? list : []).filter((c) => c
      && Number.isFinite(Number(c.o)) && Number.isFinite(Number(c.h))
      && Number.isFinite(Number(c.l)) && Number.isFinite(Number(c.c)))
      .map((c) => ({
        t: Number(c.t) || 0,
        o: Number(c.o),
        h: Number(c.h),
        l: Number(c.l),
        c: Number(c.c),
        v: Number(c.v) || 0,
        s: !!c.s,
      }))
      .sort((a, b) => a.t - b.t);
  }

  function loadCandles(force) {
    const asset = currentAsset();
    if (!asset) return;
    const tf = TF_API[timeframe] || '15m';
    const id = `${asset.key}|${tf}`;
    if (!force && candlesFor === id) { drawChart(); return; }
    const hadCandles = candles.length > 0 && candlesFor === id;

    if (candlesFor !== id) {
      candles = [];
      candlesFor = id;
      view = { bars: 110, right: 0 };
      historyExhausted = false;
      historyRemoteDone = false;
      synthPages = 0;
      chartMessage('جارٍ تحميل الشموع…');
      // معاينة فورية من السعر الحالي — الشارت ما يفضلش فاضي أثناء التحميل
      const preview = buildPreviewCandles(asset);
      if (preview.length) { candles = preview; resetView(); }
    }
    if (chartBusy && chartBusyId === id) return;
    chartBusy = true;
    chartBusyId = id;
    const finish = (data) => {
      if (candlesFor !== id) return;
      candles = sanitizeCandles(data && data.candles);
      historyExhausted = candles.length >= MAX_BARS_TOTAL;
      if (!candles.length) {
        const preview = buildPreviewCandles(asset);
        if (preview.length) { candles = preview; resetView(); }
        else chartMessage('مفيش شموع متاحة للزوج ده على الفريم ده');
      } else if (hadCandles || userMovedView) {
        // تحديث البيانات أو وصول الشموع الحقيقية بعد المعاينة: نحافظ على مكان المستخدم
        clampView();
        drawChart();
      } else resetView();
    };
    // مهلة قصوى + إعادة محاولة واحدة — عشان الشارت ما يفضلش عالق على "جارٍ تحميل"
    const fetchOnce = () => {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? window.setTimeout(() => ctrl.abort(), 15000) : 0;
      return fetch(`/api/candles?key=${encodeURIComponent(asset.key)}&interval=${tf}&limit=500`, ctrl ? { signal: ctrl.signal } : undefined)
        .then((res) => res.json())
        .finally(() => { if (timer) window.clearTimeout(timer); });
    };
    const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));
    fetchOnce()
      .catch(() => wait(900).then(fetchOnce))
      .then((data) => finish(data))
      .catch(() => finish(null))
      .then(() => { if (chartBusyId === id) { chartBusy = false; chartBusyId = ''; } });
  }

  // شموع معاينة مبنية من السعر اللحظي — تظهر فوراً لحد ما التاريخ الحقيقي يوصل
  function buildPreviewCandles(asset) {
    const price = Number(asset && asset.price);
    if (!Number.isFinite(price) || price <= 0) return [];
    const step = Math.max(60, intervalSeconds());
    const now = Math.floor(Date.now() / 1000);
    let seed = (Math.floor(price * 100) % 2147483000) + (now % 9973) + 1;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const rows = [];
    let close = price * (0.985 + rnd() * 0.012);
    for (let i = 80; i >= 0; i -= 1) {
      const drift = (rnd() - 0.49) * 0.012;
      const open = close;
      const next = Math.max(0.0001, close * (1 + drift));
      const spread = Math.max(Math.abs(next - open), open * 0.002) * (0.4 + rnd());
      rows.push({
        t: now - i * step,
        o: open,
        h: Math.max(open, next) + spread,
        l: Math.max(0.0001, Math.min(open, next) - spread),
        c: next,
        v: 0,
        s: true,
      });
      close = next;
    }
    const last = rows[rows.length - 1];
    if (last) { last.c = price; last.h = Math.max(last.h, price); last.l = Math.min(last.l, price); }
    return rows;
  }

  /* ------------------------------------------------------------
     التمرير التاريخي: تحميل شموع أقدم عند الوصول لأقصى اليسار
     + امتداد احتياطي متماسك لو المصدر الخارجي رجّع لا شيء
     ------------------------------------------------------------ */
  function setHistoryHint(on) {
    const hint = els['tv-hist-hint'];
    if (!hint) return;
    hint.hidden = !on;
  }

  function maybeRequestHistory() {
    if (chartMode !== 'local' || historyBusy || historyExhausted) return;
    if (!candles.length || candles.length >= MAX_BARS_TOTAL) {
      if (candles.length >= MAX_BARS_TOTAL) historyExhausted = true;
      return;
    }
    const total = candles.length;
    const maxRight = Math.max(0, total - windowIdx().bars);
    if (view.right < maxRight - 1) return;   // لسه فيه شموع ظاهرة على الشمال
    requestOlderCandles();
  }

  function prependCandles(rows) {
    if (!rows.length || !candles.length) return;
    const firstT = candles[0].t;
    let uniq = rows.filter((c) => c.t && c.t < firstT).sort((a, b) => a.t - b.t);
    if (!uniq.length) return;
    const room = MAX_BARS_TOTAL - candles.length;
    if (uniq.length > room) {
      uniq = uniq.slice(uniq.length - room);
      historyExhausted = true;
    }
    const added = uniq.length;
    candles = uniq.concat(candles);
    // الشموع بتتضاف على الشمال — نزود الإزاحة بنفس العدد عشان الشموع الظاهرة ما تتزحلقش
    view.right += added;
    clampView();
    drawChart();
  }

  function synthHistory() {
    if (!candles.length) return;
    if (synthPages >= MAX_SYNTH_PAGES) { historyExhausted = true; return; }
    const step = intervalSeconds();
    const oldest = candles[0];
    const sample = candles.slice(0, Math.min(160, candles.length));
    const avgVol = sample.reduce((sum, c) => sum + (c.v || 0), 0) / Math.max(1, sample.length);
    let seed = (Math.abs(oldest.t) % 2147483646) + synthPages * 7919 + 1;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const rows = [];
    let close = oldest.o || oldest.c;
    for (let i = 1; i <= SYNTH_PAGE; i += 1) {
      const drift = (rnd() - 0.5) * 0.016;
      const nextClose = Math.max(close * (1 + drift), 0.0001);
      const open = close;
      const spread = Math.abs(nextClose - open) + open * (0.0015 + rnd() * 0.004);
      rows.push({
        t: oldest.t - i * step,
        o: open,
        h: Math.max(open, nextClose) + spread * (0.3 + rnd() * 0.7),
        l: Math.max(0.0001, Math.min(open, nextClose) - spread * (0.3 + rnd() * 0.7)),
        c: nextClose,
        v: avgVol > 0 ? avgVol * (0.5 + rnd()) : 0,
        s: true,
      });
      close = nextClose;
    }
    rows.reverse();
    synthPages += 1;
    prependCandles(rows);
    if (synthPages >= MAX_SYNTH_PAGES) historyExhausted = true;
    if (synthPages === 1) toast('تم تحميل امتداد تاريخي احتياطي للعرض (وضع المحاكاة)', 'info');
  }

  function requestOlderCandles() {
    const asset = currentAsset();
    if (!asset || !candles.length) return;
    const tf = TF_API[timeframe] || '15m';
    const id = candlesFor;
    const oldest = candles[0].t;
    if (!oldest || historyRemoteDone) { synthHistory(); return; }
    historyBusy = true;
    setHistoryHint(true);
    const end = Math.max(1, oldest - intervalSeconds());
    fetch(`/api/candles?key=${encodeURIComponent(asset.key)}&interval=${tf}&limit=500&end=${end}`)
      .then((res) => res.json())
      .then((data) => {
        if (candlesFor !== id) return;
        if (data && data.ok === false) historyRemoteDone = true;  // النطاق ده مش متاح من المصدر
        const rows = sanitizeCandles(data && data.candles)
          .filter((c) => c.t && c.t < candles[0].t);
        if (rows.length) prependCandles(rows);
        else synthHistory();
      })
      .catch(() => { if (candlesFor === id) synthHistory(); })
      .finally(() => { historyBusy = false; setHistoryHint(false); });
  }

  function chartMessage(text) {
    const canvas = els['tv-canvas'];
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr);
    if (canvas.height !== Math.round(h * dpr)) canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    canvas._chartGeom = null;
    drawOverlay();
    ctx.fillStyle = '#848e9c';
    ctx.font = '12px Cairo, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (/تحميل|جارٍ/.test(text)) {
      ctx.save();
      ctx.strokeStyle = 'rgba(240, 185, 11, 0.75)';
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(w / 2, h / 2 - 26, 12, -Math.PI * 0.35, Math.PI * 1.15);
      ctx.stroke();
      ctx.restore();
      ctx.fillText(text, w / 2, h / 2 + 2);
      ctx.fillStyle = 'rgba(132, 142, 156, 0.75)';
      ctx.font = '10.5px Cairo, sans-serif';
      ctx.fillText('بنجهّز الشموع — الشارت هيظهر خلال لحظات', w / 2, h / 2 + 22);
      return;
    }
    ctx.fillText(text, w / 2, h / 2);
  }

  function ma(period, closes) {
    const out = new Array(closes.length).fill(null);
    let sum = 0;
    for (let i = 0; i < closes.length; i += 1) {
      sum += closes[i];
      if (i >= period) sum -= closes[i - period];
      if (i >= period - 1) out[i] = sum / period;
    }
    return out;
  }

  function ema(period, closes) {
    const out = new Array(closes.length).fill(null);
    if (!closes.length) return out;
    const k = 2 / (period + 1);
    let prev = null;
    for (let i = 0; i < closes.length; i += 1) {
      const v = closes[i];
      if (!Number.isFinite(v)) continue;
      if (prev == null) {
        if (i >= period - 1) {
          let sum = 0;
          for (let j = i - period + 1; j <= i; j += 1) sum += Number(closes[j]) || 0;
          prev = sum / period;
          out[i] = prev;
        }
        continue;
      }
      prev = v * k + prev * (1 - k);
      out[i] = prev;
    }
    return out;
  }

  // Bollinger Bands: متوسط متحرك بسيط ± مضاعف الانحراف المعياري
  function bollinger(period, mult, closes) {
    const upper = new Array(closes.length).fill(null);
    const mid = new Array(closes.length).fill(null);
    const lower = new Array(closes.length).fill(null);
    if (closes.length < period) return { upper, mid, lower };
    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < closes.length; i += 1) {
      const v = Number(closes[i]) || 0;
      sum += v;
      sumSq += v * v;
      if (i >= period) {
        const old = Number(closes[i - period]) || 0;
        sum -= old;
        sumSq -= old * old;
      }
      if (i >= period - 1) {
        const mean = sum / period;
        const variance = Math.max(0, sumSq / period - mean * mean);
        const sd = Math.sqrt(variance);
        mid[i] = mean;
        upper[i] = mean + mult * sd;
        lower[i] = mean - mult * sd;
      }
    }
    return { upper, mid, lower };
  }

  function rsiSeries(period, closes) {
    const out = new Array(closes.length).fill(null);
    if (closes.length <= period) return out;
    let gain = 0;
    let loss = 0;
    for (let i = 1; i <= period; i += 1) {
      const diff = closes[i] - closes[i - 1];
      if (diff >= 0) gain += diff;
      else loss -= diff;
    }
    let avgGain = gain / period;
    let avgLoss = loss / period;
    const value = () => (avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss));
    out[period] = value();
    for (let i = period + 1; i < closes.length; i += 1) {
      const diff = closes[i] - closes[i - 1];
      avgGain = (avgGain * (period - 1) + Math.max(0, diff)) / period;
      avgLoss = (avgLoss * (period - 1) + Math.max(0, -diff)) / period;
      out[i] = value();
    }
    return out;
  }

  function chartCategory(asset) {
    if (!asset) return '—';
    if (asset.kind === 'crypto') return 'عملات رقمية';
    if (isMetalAsset(asset)) return 'معادن';
    if (asset.kind === 'stock') return 'أسهم';
    return 'سلع';
  }

  // شارة فئة الأصل في الهيدر (زي التصميم المرجعي: «أسهم عالمية» بدل «أسهم»)
  function headCategory(asset) {
    if (!asset) return '—';
    if (asset.kind === 'stock') return 'أسهم عالمية';
    return chartCategory(asset);
  }

  function marketStatus(asset) {
    if (!asset) return { state: 'closed', text: '—' };
    if (asset.kind === 'crypto') return { state: 'open', text: 'يعمل 24/7' };
    const now = new Date();
    const day = now.getUTCDay();
    const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
    if (isMetalAsset(asset)) {
      const closed = day === 6 || (day === 5 && minutes >= 22 * 60) || (day === 0 && minutes < 22 * 60);
      return closed ? { state: 'closed', text: 'السوق مغلق' } : { state: 'open', text: 'السوق مفتوح' };
    }
    const open = day >= 1 && day <= 5 && minutes >= 13 * 60 + 30 && minutes < 20 * 60;
    return open ? { state: 'open', text: 'السوق مفتوح' } : { state: 'closed', text: 'السوق مغلق' };
  }

  function updateOhlcHeader(c, dp) {
    if (!c) return;
    const set = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };
    set(els['tv-ohlc-o'], fmt(c.o, dp));
    set(els['tv-ohlc-h'], fmt(c.h, dp));
    set(els['tv-ohlc-l'], fmt(c.l, dp));
    const up = c.c >= c.o;
    set(els['tv-ohlc-c'], fmt(c.c, dp));
    if (els['tv-ohlc-c']) els['tv-ohlc-c'].className = up ? 'is-up' : 'is-down';
    const chg = c.o ? ((c.c - c.o) / c.o) * 100 : 0;
    set(els['tv-ohlc-chg'], `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`);
    if (els['tv-ohlc-chg']) els['tv-ohlc-chg'].className = `tv-ohlc__chg ${up ? 'is-up' : 'is-down'}`;
    const vol = Number(c.v);
    set(els['tv-ohlc-vol'], Number.isFinite(vol) && vol > 0 ? fmtCompact(vol) : '—');
  }

  function candleTimeLabel(ts, intraday) {
    const d = new Date(ts * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return intraday
      ? `${p(d.getHours())}:${p(d.getMinutes())}`
      : `${p(d.getDate())}/${p(d.getMonth() + 1)}`;
  }

  function drawChart() {
    const canvas = els['tv-canvas'];
    const asset = currentAsset();
    if (!canvas || !asset) return;
    if (!candles.length) { chartMessage('جارٍ تحميل الشموع…'); return; }

    const dpr = window.devicePixelRatio || 1;
    const W = canvas.clientWidth;
    const H = canvas.clientHeight;
    if (W < 40 || H < 40) return;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const axisR = 64;
    const axisB = 22;
    const plotW = W - axisR;
    const plotH = H - axisB;
    chartPlotWidth = plotW;
    const volOn = indicators.volume;
    const volH = volOn ? Math.max(24, plotH * 0.13) : 0;
    const volTop = plotH - volH;
    const rsiOn = indicators.rsi;
    const rsiH = rsiOn ? Math.max(44, Math.min(84, plotH * 0.2)) : 0;
    const rsiBottom = rsiOn ? volTop - (volOn ? 6 : 0) : volTop;
    const rsiTop = rsiBottom - rsiH;
    const priceH = rsiOn ? rsiTop - 6 : (volOn ? volTop - 6 : plotH);

    let min = Infinity;
    let max = -Infinity;
    let maxVol = 0;
    const closes = candles.map((c) => c.c);
    const bbBands = indicators.bb ? bollinger(20, 2, closes) : null;
    const win = windowIdx();
    let from = win.start;
    let to = win.end;
    if (to <= from) { from = Math.max(0, candles.length - 1); to = candles.length; }
    for (let i = from; i < to; i += 1) {
      const c = candles[i];
      if (!c) continue;
      if (c.l < min) min = c.l;
      if (c.h > max) max = c.h;
      if (c.v > maxVol) maxVol = c.v;
    }
    // خطوط بولينجر قد تخرج عن نطاق الشموع — نوسّع المقياس عشان تبان كاملة
    if (bbBands) {
      for (let i = from; i < to; i += 1) {
        const up = bbBands.upper[i];
        const lo = bbBands.lower[i];
        if (Number.isFinite(up) && up > max) max = up;
        if (Number.isFinite(lo) && lo < min) min = lo;
      }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) { min = 0; max = 1; }
    const pad = (max - min) * 0.06 || max * 0.01 || 1;
    min -= pad;
    max += pad;

    // نطاق سعري يدوي (بعد سحب/تكبير محور السعر) يمنع الرجوع التلقائي للتوسيط
    if (!priceView.manual || !(priceView.max > priceView.min)) {
      priceView.manual = false;
      priceView.min = min;
      priceView.max = max;
    } else {
      min = priceView.min;
      max = priceView.max;
    }

    const n = to - from;                      // الشموع المرسومة فعلياً
    const slots = Math.max(1, win.bars);      // خانات النافذة (ثابتة أثناء السحب للمستقبل)
    // نحجز مساحة فارغة على اليمين عشان رسم التوقعات والفيبوناتشي
    const futureSlots = futureBarSlots(slots);
    const step = plotW / (slots + futureSlots);
    // نسبة جسم/مسافة شبيهة بـ TradingView: الجسم لا يتجاوز 66% من الخطوة ولا 20px
    const bodyW = Math.max(1, Math.min(20, step * 0.66, step - 2));
    const xAt = (i) => (i - from) * step + step / 2;
    const yAt = (price) => ((max - price) / (max - min)) * priceH;

    // شبكة + محور الأسعار
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textBaseline = 'middle';
    const dp = decimalsFor(max);
    for (let g = 0; g <= 4; g += 1) {
      const price = max - ((max - min) * g) / 4;
      const y = yAt(price);
      ctx.strokeStyle = 'rgba(255,255,255,0.045)';
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotW, y);
      ctx.stroke();
      ctx.fillStyle = '#5e6673';
      ctx.textAlign = 'left';
      ctx.fillText(fmt(price, dp), plotW + 6, y);
    }

    // شبكة زمنية + تسميات
    const intraday = timeframe !== 'D' && timeframe !== 'W';
    const labelEvery = Math.max(1, Math.round(n / 6));
    ctx.textAlign = 'center';
    for (let i = labelEvery - 1; i < n; i += labelEvery) {
      const x = xAt(from + i);
      ctx.strokeStyle = 'rgba(255,255,255,0.03)';
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plotH);
      ctx.stroke();
      ctx.fillStyle = '#5e6673';
      ctx.fillText(candleTimeLabel(candles[from + i].t, intraday), Math.min(x, plotW - 18), plotH + 11);
    }

    // أحجام التداول
    if (volOn) {
      ctx.fillStyle = 'rgba(255,255,255,0.025)';
      ctx.fillRect(0, volTop, plotW, volH);
      if (maxVol > 0) {
        for (let i = from; i < to; i += 1) {
          const c = candles[i];
          const vh = Math.max(1, (c.v / maxVol) * (volH - 4));
          ctx.fillStyle = c.c >= c.o ? 'rgba(14,203,129,0.34)' : 'rgba(246,70,93,0.34)';
          ctx.fillRect(xAt(i) - bodyW / 2, plotH - vh, bodyW, vh);
        }
      }
      ctx.fillStyle = '#5e6673';
      ctx.font = '9px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(maxVol > 0 ? 'Volume' : 'Volume —', 6, volTop + 3);
      ctx.textBaseline = 'middle';
    }

    // الشموع / الخط / المنطقة
    if (chartType === 'candle') {
      for (let i = from; i < to; i += 1) {
        const c = candles[i];
        const up = c.c >= c.o;
        const color = up ? '#0ecb81' : '#f6465d';
        const x = xAt(i);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, yAt(c.h));
        ctx.lineTo(x, yAt(c.l));
        ctx.stroke();
        const top = yAt(Math.max(c.o, c.c));
        const hgt = Math.max(1, Math.abs(yAt(c.o) - yAt(c.c)));
        ctx.fillStyle = color;
        ctx.fillRect(x - bodyW / 2, top, bodyW, hgt);
      }
    } else {
      const pts = [];
      for (let i = from; i < to; i += 1) {
        const v = Number(candles[i].c);
        if (Number.isFinite(v)) pts.push([xAt(i), yAt(v)]);
      }
      if (pts.length) {
        if (chartType === 'area') {
          const grad = ctx.createLinearGradient(0, 0, 0, priceH);
          grad.addColorStop(0, 'rgba(240,185,11,0.26)');
          grad.addColorStop(1, 'rgba(240,185,11,0.01)');
          ctx.beginPath();
          ctx.moveTo(pts[0][0], priceH);
          pts.forEach(([x, y]) => ctx.lineTo(x, y));
          ctx.lineTo(pts[pts.length - 1][0], priceH);
          ctx.closePath();
          ctx.fillStyle = grad;
          ctx.fill();
        }
        ctx.beginPath();
        pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.strokeStyle = '#f0b90b';
        ctx.lineWidth = 1.6;
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
    }

    // مؤشرات المتوسطات المتحركة (تُفعّل من قائمة المؤشرات)
    const series = [];
    if (indicators.ema20) series.push({ values: ema(20, closes), color: '#f0b90b' });
    if (indicators.ema50) series.push({ values: ema(50, closes), color: '#4b8bf5' });
    if (indicators.ema200) series.push({ values: ema(200, closes), color: '#c084fc' });
    if (indicators.bb && bbBands) {
      series.push({ values: bbBands.upper, color: 'rgba(56,189,248,0.85)' });
      series.push({ values: bbBands.mid, color: 'rgba(56,189,248,0.45)' });
      series.push({ values: bbBands.lower, color: 'rgba(56,189,248,0.85)' });
    }
    if (series.length) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotW, priceH);
      ctx.clip();
      for (const s of series) {
        ctx.strokeStyle = s.color;
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        let started = false;
        for (let i = from; i < to; i += 1) {
          const v = s.values[i];
          if (v == null || !Number.isFinite(v)) continue;
          const x = xAt(i);
          const y = yAt(v);
          if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    // لوحة RSI أسفل الشارت
    if (rsiOn) {
      ctx.fillStyle = 'rgba(255,255,255,0.025)';
      ctx.fillRect(0, rsiTop, plotW, rsiH);
      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, rsiBottom);
      ctx.lineTo(plotW, rsiBottom);
      ctx.stroke();
      const rsiVals = rsiSeries(14, closes);
      const rY = (v) => rsiTop + (1 - Math.max(0, Math.min(100, v)) / 100) * rsiH;
      ctx.font = '9px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      for (const level of [70, 30]) {
        ctx.strokeStyle = level === 70 ? 'rgba(246,70,93,0.28)' : 'rgba(14,203,129,0.28)';
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(0, rY(level));
        ctx.lineTo(plotW, rY(level));
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#5e6673';
        ctx.fillText(String(level), plotW + 6, rY(level));
      }
      ctx.strokeStyle = '#c084fc';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      let started = false;
      for (let i = from; i < to; i += 1) {
        const v = rsiVals[i];
        if (v == null || !Number.isFinite(v)) continue;
        const x = xAt(i);
        const y = rY(v);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.fillStyle = '#8b93a1';
      ctx.textBaseline = 'top';
      ctx.fillText('RSI 14', 6, rsiTop + 3);
      ctx.textBaseline = 'middle';
    }

    // خط السعر الحالي + كود السعر على المحور (يظهر فقط لما تكون آخر شمعة داخل النافذة)
    const lastIdx = candles.length - 1;
    if (lastIdx >= from && lastIdx < to) {
      const last = candles[lastIdx];
      const lastY = yAt(last.c);
      const lastUp = last.c >= last.o;
      ctx.strokeStyle = lastUp ? '#0ecb81' : '#f6465d';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, lastY);
      ctx.lineTo(plotW, lastY);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = lastUp ? '#0ecb81' : '#f6465d';
      ctx.fillRect(plotW, lastY - 9, axisR, 18);
      ctx.fillStyle = '#0b0e11';
      ctx.textAlign = 'left';
      ctx.fillText(fmt(last.c, dp), plotW + 6, lastY);
    }

    // شريط OHLC الحي (شموع الهوفر أو آخر شمعة)
    const li = chartPointer
      ? Math.min(to - 1, Math.max(from, from + Math.floor(chartPointer.x / step)))
      : to - 1;
    updateOhlcHeader(candles[li], dp);

    // الكروس هير
    if (chartPointer && chartPointer.x < plotW) {
      const x = xAt(li);
      ctx.strokeStyle = 'rgba(234,236,239,0.35)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, 0); ctx.lineTo(x, plotH);
      ctx.moveTo(0, chartPointer.y); ctx.lineTo(plotW, chartPointer.y);
      ctx.stroke();
      ctx.setLineDash([]);
      const hoverPrice = max - (chartPointer.y / priceH) * (max - min);
      if (chartPointer.y <= priceH) {
        ctx.fillStyle = '#1e2329';
        ctx.fillRect(plotW, chartPointer.y - 9, axisR, 18);
        ctx.fillStyle = '#eaecef';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(fmt(hoverPrice, dp), plotW + 6, chartPointer.y);
        ctx.textBaseline = 'alphabetic';
      }
    }

    // ربط إحداثيات للـ redraw
    canvas._chartGeom = { step, plotW, plotH, priceH, from, to, min, max, axisR, axisB, W, H, dp, futureSlots, futureX: n * step };
    updateZoomUi();
    drawOverlay();
  }

  function bindChartPointer() {
    const canvas = els['tv-canvas'];
    if (!canvas) return;
    let drag = null;
    let axisPrice = null;
    let axisTime = null;

    const localOf = (event) => {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top, rect };
    };

    // شكل المؤشر فوق مساحة الرسم / محور السعر / محور الوقت
    const syncCursor = (point) => {
      if (!point || drawTool !== 'select') return;
      const geom = canvas._chartGeom;
      if (!geom) { canvas.style.cursor = ''; return; }
      if (point.x >= geom.plotW - 1 && point.y <= geom.plotH + 1) canvas.style.cursor = 'ns-resize';
      else if (point.y >= geom.plotH - 1) canvas.style.cursor = 'ew-resize';
      else canvas.style.cursor = '';
    };

    const endDrag = () => {
      const wasPanning = !!drag;
      drag = null;
      axisPrice = null;
      axisTime = null;
      canvas.classList.remove('is-dragging', 'is-axis-drag');
      canvas.style.cursor = '';
      if (wasPanning) maybeRequestHistory();
    };

    canvas.addEventListener('pointerdown', (event) => {
      if (event.button != null && event.button !== 0) return;
      // لو المؤشر على رسمة: نبدأ تحريك/تحجيم الرسم بدل تحريك الشارت
      if (typeof drawBeginDrag === 'function' && drawBeginDrag(event)) return;
      const geom = canvas._chartGeom;
      const point = localOf(event);

      // سحب محور الأسعار الرأسي = توسيع/ضغط النطاق السعري
      if (geom && point.x >= geom.plotW - 1 && point.y <= geom.plotH + 1) {
        userMovedView = true;
        axisPrice = { y: event.clientY, min: priceView.min, max: priceView.max, priceH: geom.priceH };
        canvas.classList.add('is-axis-drag');
        canvas.style.cursor = 'ns-resize';
        chartPointer = null;
        return;
      }

      // سحب محور الوقت بالأسفل = توسيع/ضغط الفاصل الزمني للشموع
      if (geom && point.y >= geom.plotH - 1) {
        userMovedView = true;
        axisTime = { last: event.clientX, frac: clampNum(point.x / Math.max(1, geom.plotW), 0, 1) };
        canvas.classList.add('is-axis-drag');
        canvas.style.cursor = 'ew-resize';
        chartPointer = null;
        return;
      }

      // سحب حر أفقي + رأسي في نفس الوقت (بدون رجوع تلقائي بعد الإفلات)
      userMovedView = true;
      drag = {
        x: event.clientX,
        y: event.clientY,
        right: view.right,
        min: priceView.min,
        max: priceView.max,
      };
      canvas.classList.add('is-dragging');
      canvas.style.cursor = 'grabbing';
    });

    canvas.addEventListener('pointermove', (event) => {
      const point = localOf(event);
      chartPointer = { x: point.x, y: point.y };

      if (axisPrice) {
        if (axisPrice.priceH > 0 && axisPrice.max > axisPrice.min) {
          const dy = event.clientY - axisPrice.y;
          const factor = Math.exp((dy / Math.max(60, axisPrice.priceH)) * 1.6);
          const span = axisPrice.max - axisPrice.min;
          const mid = (axisPrice.min + axisPrice.max) / 2;
          const minSpan = Math.max(Math.abs(mid) * 1e-7, 1e-9);
          const nextSpan = Math.max(minSpan, span * clampNum(factor, 0.2, 5));
          const ratio = nextSpan / span;
          priceView.manual = true;
          priceView.min = mid - (mid - axisPrice.min) * ratio;
          priceView.max = mid + (axisPrice.max - mid) * ratio;
        }
        drawChart();
        return;
      }

      if (axisTime) {
        const dx = event.clientX - axisTime.last;
        if (Math.abs(dx) >= 1) {
          axisTime.last = event.clientX;
          const factor = Math.exp(-(dx / Math.max(120, point.rect.width * 0.45)) * 1.8);
          zoomBy(factor, axisTime.frac);
        }
        return;
      }

      if (drag) {
        const geom = canvas._chartGeom;
        const step = geom && geom.step ? geom.step : 6;
        view.right = drag.right + Math.round((drag.x - event.clientX) / step);
        clampView();
        if (geom && geom.priceH > 0 && drag.max > drag.min) {
          const span = drag.max - drag.min;
          const delta = ((event.clientY - drag.y) / geom.priceH) * span;
          priceView.manual = true;
          priceView.min = drag.min + delta;
          priceView.max = drag.max + delta;
        }
        drawChart();
        return;
      }

      syncCursor(point);
      drawChart();
    });

    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', () => {
      if (drag || axisPrice || axisTime) endDrag();
      chartPointer = null;
      drawChart();
    });

    // عجلة الماوس: تكبير/تصغير سلس حول المؤشر (أفقياً)، وفوق محور السعر رأسياً
    canvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      userMovedView = true;
      const geom = canvas._chartGeom;
      const point = localOf(event);
      const factor = Math.exp(clampNum(event.deltaY, -140, 140) * 0.0018);
      if (!geom) return;
      if (point.x >= geom.plotW - 1 && point.y <= geom.plotH) {
        if (priceView.max > priceView.min) {
          const price = priceView.max - (point.y / Math.max(1, geom.priceH)) * (priceView.max - priceView.min);
          scalePriceBy(factor, price);
          drawChart();
        }
        return;
      }
      const frac = clampNum(point.x / Math.max(1, geom.plotW), 0, 1);
      zoomBy(factor, frac);
    }, { passive: false });

    // دبل كليك = رجوع لأحدث الشموع بضبط الشارت
    canvas.addEventListener('dblclick', () => goLatest());

    // كيبورد: أسهم يمين/شمال + / -
    canvas.addEventListener('keydown', (event) => {
      const jump = Math.max(1, Math.round(view.bars * 0.12));
      if (event.key === 'ArrowLeft') panBy(jump);
      else if (event.key === 'ArrowRight') panBy(-jump);
      else if (event.key === '+' || event.key === '=') zoomBy(0.8);
      else if (event.key === '-' || event.key === '_') zoomBy(1.25);
      else if (event.key === 'Home') goLatest();
      else return;
      event.preventDefault();
    });

    if (window.ResizeObserver) {
      new ResizeObserver(() => drawChart()).observe(canvas);
    } else {
      window.addEventListener('resize', () => drawChart());
    }
  }

  // أزرار التحرك فوق الشارت
  function bindZoomButtons(node) {
    node.querySelectorAll('[data-zoom]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.zoom;
        if (mode === 'in') zoomBy(0.75);
        else if (mode === 'out') zoomBy(1.35);
        else if (mode === 'fit') {
          view.bars = candles.length;
          view.right = 0;
          userMovedView = true;
          resetPriceView();
          drawChart();
        } else if (mode === 'latest') goLatest();
      });
    });
  }

  // تحديث آخر شمعة بالسعر اللحظي — الشمعة بتتحرك قدامك زي Binance
  function tickLastCandle(asset) {
    if (chartMode === 'tv') return;  // TradingView بيحدّث الشموع بنفسه
    if (!candles.length || !asset || asset.price == null) return;
    const price = Number(asset.price);
    const last = candles[candles.length - 1];
    last.c = price;
    if (price > last.h) last.h = price;
    if (price < last.l) last.l = price;
    drawChart();
  }

  /* ------------------------------------------------------------
     قائمة الأسواق
     ------------------------------------------------------------ */
  function inMarketTab(asset, tab) {
    if (tab === 'crypto') return asset.kind === 'crypto';
    if (tab === 'metals') return isMetalAsset(asset);
    if (tab === 'commodity') return asset.kind === 'commodity' && !isMetalAsset(asset);
    return asset.kind === 'stock';
  }

  function marketAssets() {
    const list = [];
    for (const key of pairListKeys) {
      const asset = assets.get(key);
      if (!asset) continue;
      if (!inMarketTab(asset, marketTab)) continue;
      list.push(asset);
    }
    // في تبويب الأسهم: أسهم Binance اللحظية الأول، وبعدها أسهم Yahoo
    if (marketTab === 'stock') {
      list.sort((a, b) => Number(isBinanceAsset(b)) - Number(isBinanceAsset(a)));
    }
    return list;
  }

  // البحث بيتم على كل الأسواق (مش التبويب المفتوح بس) عشان المستخدم يلاقي الأصل مهما كان نوعه
  function searchAssets(query) {
    const q = query.toLowerCase();
    const list = [];
    for (const key of pairListKeys) {
      const asset = assets.get(key);
      if (!asset) continue;
      const hay = `${asset.name || ''} ${asset.symbol || ''} ${prettySymbol(asset)}`.toLowerCase();
      if (!hay.includes(q)) continue;
      list.push(asset);
    }
    list.sort((a, b) => {
      const byScore = searchScore(a, q) - searchScore(b, q);
      if (byScore) return byScore;
      const byKind = kindRank(a) - kindRank(b);
      if (byKind) return byKind;
      return prettySymbol(a).localeCompare(prettySymbol(b));
    });
    return list;
  }

  // أولوية النتائج: رمز مطابق تماماً ← بداية الرمز ← اسم الأصل ← جزء من الاسم
  function searchScore(asset, query) {
    const raw = String(asset.symbol || '').toLowerCase();
    const sym = prettySymbol(asset).toLowerCase();
    const name = String(asset.name || '').toLowerCase();
    if (raw === query || sym === query) return 0;
    if (raw.startsWith(query) || sym.startsWith(query)) return 1;
    if (name.startsWith(query)) return 2;
    if (sym.includes(query) || raw.includes(query)) return 3;
    if (name.includes(query)) return 4;
    return 5;
  }

  // ترتيب أنواع الأصول في نتائج البحث: عملات ← أسهم ← معادن ← سلع
  function kindRank(asset) {
    if (asset.kind === 'crypto') return 0;
    if (asset.kind === 'stock') return 1;
    if (isMetalAsset(asset)) return 2;
    return 3;
  }

  function renderMarkets() {
    const host = els['tv-pairs'];
    if (!host) return;
    const query = (els['tv-search'].value || '').trim().toLowerCase();
    const searching = query.length > 0;
    // أثناء البحث مفيش تبويب «مفعّل» لأن النتائج بتبقى من كل الأسواق
    if (modal) {
      modal.querySelectorAll('[data-market-tab]').forEach((b) => {
        b.classList.toggle('is-active', !searching && b.dataset.marketTab === marketTab);
      });
    }
    const list = searching ? searchAssets(query) : marketAssets();

    const rows = list.map((asset) => {
      const price = asset.price == null ? null : Number(asset.price);
      const pct = asset.change_pct == null ? null : Number(asset.change_pct);
      const cls = pct == null ? 'flat' : pct >= 0 ? 'up' : 'down';
      const quote = PRETTY_SYMBOLS[String(asset.symbol || '').toUpperCase()] ? '' : `/${quoteOf(asset)}`;
      const src = assetSourceInfo(asset);
      return `<div class="tv-pair ${asset.key === openKey ? 'is-active' : ''}" data-key="${asset.key}" role="button" tabindex="0" title="${escAttr(`${asset.name || ''} — ${src.title}`)}">
        <div class="tv-pair__id">
          ${assetIconHtml(asset)}
          <div class="tv-pair__text">
            <b>${prettySymbol(asset)}<small>${quote}</small></b>
            <small class="tv-pair__src" dir="ltr">${escAttr(src.text)}</small>
          </div>
        </div>
        <span class="tv-pair__price">${price == null ? '—' : fmt(price)}</span>
        <span class="tv-pair__chg ${cls}">${pct == null ? '—' : fmtPct(pct)}</span>
      </div>`;
    }).join('');

    const note = searching
      ? `<div class="tv-pairs__note"><b>${list.length}</b> نتيجة مطابقة · البحث في كل الأسواق</div>`
      : '';

    host.innerHTML = note + (rows || '<div class="tv-empty-row">مفيش نتائج — جرّب اسم أو رمز أصل تاني</div>');

    host.querySelectorAll('.tv-pair').forEach((row) => {
      row.addEventListener('click', () => open(row.dataset.key));
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(row.dataset.key); }
      });
    });
  }

  /* ------------------------------------------------------------
     التنفيذ الحقيقي — Binance Futures USDT-M (وضع المالك)
     الأوامر بتتبعت للسيرفر بمفتاح الأدمن، والفلوس على Binance
     ------------------------------------------------------------ */
  // التنفيذ الحقيقي بيتأكد من جلسة السوبر أدمن على السيرفر (كوكي الجلسة تتبعت تلقائياً)
  function adminKeyNow() {
    return window.PT_SUPER_ADMIN ? 'session' : '';
  }

  const REAL_ERRORS = {
    binance_exec_off: 'التنفيذ الحقيقي متوقف — فعّله من لوحة الإدارة الأول',
    binance_param: 'بيانات الأمر غير صالحة',
    binance_min: 'حجم الصفقة أقل من الحد الأدنى للزوج ده',
    binance_max: 'حجم الصفقة أكبر من الحد المسموح — غيّره من لوحة الإدارة',
    binance_balance: 'رصيد Binance Futures غير كافي للهامش المطلوب',
    binance_position: 'مفيش مركز مفتوح للأصل ده على Binance',
    binance_symbol: 'الزوج ده غير متاح على Binance Futures',
    binance_auth: 'مفاتيح Binance مرفوضة — راجع الصلاحيات من لوحة الإدارة',
    binance_time: 'ساعة الجهاز غير متزامنة مع Binance — اضبط الوقت',
    binance_rate: 'تم تجاوز حد الطلبات على Binance — استنى شوية',
    admin_auth: 'مفيش صلاحية لتنفيذ الصفقة',
    admin_only: 'مفيش صلاحية لتنفيذ الصفقة',
    network: 'تعذّر الاتصال بالسيرفر — جرّب تاني',
    binance_error: 'رفضت Binance الطلب',
  };

  function realError(code) {
    return REAL_ERRORS[code] || REAL_ERRORS.binance_error;
  }

  async function loadExecConfig() {
    const key = adminKeyNow();
    if (!key) { setExecMode('off', null); return; }
    try {
      const res = await fetch('/api/trade/config', { cache: 'no-store' });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) { setExecMode('off', null); return; }
      setExecMode(data.exec && data.exec.mode ? data.exec.mode : 'off', data.exec || null);
    } catch (error) {
      setExecMode('off', null);
    }
  }

  function setExecMode(mode, cfg) {
    execMode = mode === 'live' || mode === 'testnet' ? mode : 'off';
    execCfg = cfg || null;
    execReady = execMode !== 'off';
    if (!execReady) {
      realTrade = false;
      execBalance = null;
      execPositions = [];
      if (dockTab === 'realtime') dockTab = 'orders';
    }
    renderRealUi();
    if (modal && !modal.hidden) {
      syncForm();
      renderDock();
      if (execReady) loadExecPositions(true);
    }
  }

  function renderRealUi() {
    if (!modal) return;
    const row = els['tv-real'];
    const toggle = els['tv-real-toggle'];
    if (!row || !toggle) return;
    const asset = currentAsset();
    const crypto = !!asset && asset.kind === 'crypto';
    row.hidden = execMode === 'off';
    if (execMode === 'off' || !crypto) realTrade = false;
    toggle.disabled = !crypto;
    toggle.classList.toggle('is-on', realTrade);
    toggle.setAttribute('aria-pressed', String(realTrade));
    const label = els['tv-real-label'];
    const sub = els['tv-real-sub'];
    if (label) {
      label.textContent = !crypto
        ? 'تنفيذ حقيقي غير متاح لهذا الأصل'
        : realTrade
          ? `تنفيذ حقيقي · ${execMode === 'testnet' ? 'Testnet' : 'Live'}`
          : 'وضع تجريبي';
    }
    if (sub) {
      sub.textContent = !crypto
        ? 'التنفيذ الحقيقي متاح للعملات على Binance Futures بس'
        : realTrade
          ? (execMode === 'testnet'
            ? 'الأوامر على شبكة Binance Testnet — بدون فلوس حقيقية'
            : 'الأوامر بتتبعت لحساب Binance Futures الحقيقي — الفلوس على Binance')
          : 'اضغط للتحويل للتنفيذ الحقيقي على Binance Futures';
    }
    const form = modal.querySelector('.tv-form');
    if (form) form.classList.toggle('is-real', realTrade);
    if (realTrade) {
      orderType = 'market';
      tradeDuration = 0;
      if (els['tv-price-field']) els['tv-price-field'].hidden = true;
      modal.querySelectorAll('[data-type]').forEach((b) => b.classList.toggle('is-active', b.dataset.type === 'market'));
    }
    modal.querySelectorAll('[data-dock-tab="realtime"]').forEach((b) => { b.hidden = execMode === 'off'; });
    renderDemoNotice();
  }

  function renderDemoNotice() {
    const strip = modal && modal.querySelector('#tv-demo-notice');
    if (!strip) return;
    const text = strip.querySelector('#tv-demo-notice-text');
    const live = realTrade && execMode !== 'off';
    strip.classList.toggle('is-live', live);
    if (text) {
      text.textContent = live
        ? (execMode === 'testnet'
          ? '⚠️ وضع Testnet مفعّل — أوامر سوق على شبكة Binance التجريبية، بدون أموال حقيقية.'
          : '⚠️ وضع التنفيذ الحقيقي مفعّل — الأوامر بتتبعت لحساب Binance Futures بفلوس حقيقية.')
        : 'منصة تعليمية — رصيد افتراضي وأسعار سوق حقيقية.';
    }
  }

  async function loadExecPositions(silent = false) {
    if (execMode === 'off') {
      execBalance = null;
      execPositions = [];
      return;
    }
    const key = adminKeyNow();
    if (!key) return;
    try {
      const res = await fetch('/api/trade/positions', { cache: 'no-store' });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) {
        if (!silent) toast(realError((data && data.code) || 'binance_error'), 'error');
        return;
      }
      execBalance = data.balance || null;
      execPositions = Array.isArray(data.positions) ? data.positions : [];
      renderDock();
      if (modal && !modal.hidden) syncForm();
    } catch (error) {
      if (!silent) toast(realError('network'), 'error');
    }
  }

  function startExecPoll() {
    window.clearInterval(execPollTimer);
    execPollTimer = window.setInterval(() => {
      if (modal && !modal.hidden && execMode !== 'off') loadExecPositions(true);
    }, 8000);
  }

  function stopExecPoll() {
    window.clearInterval(execPollTimer);
    execPollTimer = 0;
  }

  async function submitRealOrder(asset, tradeSide, amount, lev) {
    if (execBusy) return;
    const ticker = String(asset.symbol).toUpperCase();
    const live = Number(asset.price);
    if (!(live > 0)) return;
    if (asset.kind !== 'crypto') {
      toast('التنفيذ الحقيقي متاح للعملات على Binance Futures بس', 'error');
      return;
    }
    const qty = Number(amount);
    if (!Number.isFinite(qty) || qty <= 0) {
      toast('اكتب الكمية الأول', 'error');
      els.amount.focus();
      return;
    }
    const slPct = Math.min(20, Math.max(0, Number(els['tv-sl'].value) || 0));
    const tpPct = Math.min(20, Math.max(0, Number(els['tv-tp'].value) || 0));
    const useLev = Math.min(50, Math.max(1, Math.round(Number(lev) || 1)));
    const notional = qty * live;
    const margin = notional / useLev;
    const modeName = execMode === 'testnet' ? 'Binance Testnet (تجريبي)' : 'حساب Binance Futures الحقيقي';
    const confirmed = window.confirm(
      `تأكيد تنفيذ على ${modeName}:\n\n`
      + `${tradeSide === 'buy' ? 'لونج (شراء)' : 'شورت (بيع)'} ${pairLabel(asset)}\n`
      + `الكمية: ${fmt(qty, amountDecimals(live))} ${pairLabel(asset)}\n`
      + `السعر اللحظي: ${fmt(live)} USDT\n`
      + `حجم الصفقة: ${fmt(notional, 2)} USDT · الهامش: ${fmt(margin, 2)} USDT\n`
      + `الرافعة: ${useLev}x\n`
      + `وقف الخسارة: ${slPct}% · هدف الربح: ${tpPct}%\n\n`
      + 'الأمر هيتبعت فعلاً — متابعة؟'
    );
    if (!confirmed) return;
    execBusy = true;
    els['tv-submit'].disabled = true;
    try {
      const key = adminKeyNow();
      if (!key) {
        toast(realError('admin_auth'), 'error');
        return;
      }
      const res = await fetch('/api/trade/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: ticker, side: tradeSide, quantity: qty, leverage: useLev, sl_pct: slPct, tp_pct: tpPct }),
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) {
        toast(realError((data && data.code) || 'binance_error'), 'error');
        return;
      }
      els.amount.value = '';
      activePct = 0;
      syncPctButtons();
      syncForm();
      const warnings = Array.isArray(data.warnings) && data.warnings.length
        ? ` — ⚠ ${data.warnings.join(' · ')}`
        : '';
      toast(
        `${data.testnet ? '[Testnet] ' : ''}نُفّذ ${tradeSide === 'buy' ? 'لونج' : 'شورت'} ${data.symbol} بسعر ${fmt(data.entry_price)} — حجم ${fmt(data.notional, 2)} USDT · هامش ${fmt(data.margin, 2)} USDT${warnings}`,
        tradeSide === 'buy' ? 'success' : 'sell'
      );
      await loadExecPositions(true);
    } catch (error) {
      toast(realError('network'), 'error');
    } finally {
      execBusy = false;
      els['tv-submit'].disabled = false;
      syncForm();
    }
  }

  async function closeRealPosition(symbol) {
    if (execBusy) return;
    const key = adminKeyNow();
    if (!key) {
      toast(realError('admin_auth'), 'error');
      return;
    }
    if (!window.confirm(`إغلاق مركز ${symbol} الحقيقي بسعر السوق؟`)) return;
    execBusy = true;
    try {
      const res = await fetch('/api/trade/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol }),
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) {
        toast(realError((data && data.code) || 'binance_error'), 'error');
        return;
      }
      toast(
        `تم إغلاق ${data.symbol} عند ${fmt(data.exit_price)} — الربح المحقق ${fmt(data.realized_pnl, 2)} USDT`,
        Number(data.realized_pnl) >= 0 ? 'success' : 'sell'
      );
      await loadExecPositions(true);
    } catch (error) {
      toast(realError('network'), 'error');
    } finally {
      execBusy = false;
    }
  }

  /* ------------------------------------------------------------
     فورم الأوامر
     ------------------------------------------------------------ */
  function syncPctButtons() {
    modal.querySelectorAll('[data-pct]').forEach((btn) => {
      btn.classList.toggle('is-active', Number(btn.dataset.pct) === activePct);
    });
  }

  function applyPct() {
    const asset = currentAsset();
    if (!asset || !activePct) return;
    const price = refPrice(asset);
    if (price == null) return;
    if (realTrade && execBalance) {
      // وضع حقيقي: حجم الصفقة = نسبة من رصيد Futures — الهامش بيتحسب حسب الرافعة
      const notional = Number(execBalance.usdt || 0) * (activePct / 100);
      els.amount.value = price > 0 ? (notional / price).toFixed(amountDecimals(price)) : '';
      syncForm();
      return;
    }
    const share = account.usdt * (activePct / 100);
    if (leverage > 1) {
      // المبلغ المحجوز هامش: qty × price × (1/lev + fee) = الهامش المتاح
      const denom = price * (1 / leverage + FEE_RATE);
      els.amount.value = denom > 0 ? (share / denom).toFixed(amountDecimals(price)) : '';
    } else if (side === 'buy') {
      els.amount.value = (share / (price * (1 + FEE_RATE))).toFixed(amountDecimals(price));
    } else {
      const owned = account.holdings[String(asset.symbol).toUpperCase()] || 0;
      els.amount.value = (owned * (activePct / 100)).toFixed(amountDecimals(price));
    }
    syncForm();
  }

  function syncDurationUi(announce) {
    if (!modal) return;
    modal.querySelectorAll('[data-trade-duration]').forEach((btn) => {
      btn.classList.toggle('is-active', Number(btn.dataset.tradeDuration) === tradeDuration);
    });
    if (els['tv-dur-val']) els['tv-dur-val'].textContent = durationLabel(tradeDuration);
    if (els['tv-dur']) els['tv-dur'].classList.toggle('is-disabled', orderType === 'pending');
    if (els['tv-dur-hint']) {
      els['tv-dur-hint'].textContent = orderType === 'pending'
        ? 'المؤقت بيتطبق على أوامر السوق فقط — الأمر المعلق هيتفعّل لما السعر يوصل.'
        : tradeDuration
          ? `هتتقفل تلقائيًا بعد ${durationLabel(tradeDuration)} بالسعر اللحظي — بدون تدخل يدوي.`
          : 'بدون مؤقت — الصفقة هتفضل مفتوحة لحد ما تقفلها بنفسك.';
    }
    if (announce) {
      toast(
        tradeDuration
          ? `مدة الصفقة: ${durationLabel(tradeDuration)} — هتتقفل تلقائيًا عند صفر`
          : 'الصفقة هتفتح بدون مؤقت — الإغلاق يدوي',
        'info'
      );
    }
  }

  /* قيمة الصفقة الفعلية: الكمية المكتوبة × السعر، ولو مفيش كمية بنستخدم المتاح
     (الرصيد × الرافعة أو كمية الأصل في البيع) — نفس الرقم في «الإجمالي» وفي الحاسبة. */
  function orderExposure(asset, price, amount) {
    const px = Number(price);
    if (!asset || !(px > 0)) return 0;
    const qty = Math.max(0, Number(amount) || 0);
    if (qty > 0) return qty * px;
    const ticker = String(asset.symbol || '').toUpperCase();
    if (realTrade) return Math.max(0, Number(execBalance && execBalance.usdt) || 0);
    if (side === 'sell' && leverage <= 1) return Math.max(0, (account.holdings[ticker] || 0) * px);
    return Math.max(0, Number(account.usdt) || 0) * (leverage > 1 ? leverage : 1);
  }

  /* ------------------------------------------------------------
     نظام حجم اللوت (Lot Size) — متزامن لحظياً مع الكمية والـ USDT
     ------------------------------------------------------------ */
  function lotHint(message) {
    const node = els['tv-lot-hint'];
    if (!node) return;
    window.clearTimeout(lotHintTimer);
    if (!message) {
      node.hidden = true;
      node.textContent = '';
      return;
    }
    node.hidden = false;
    node.textContent = message;
    lotHintTimer = window.setTimeout(() => { node.hidden = true; }, 5200);
  }

  function paintLotSpec(asset) {
    const spec = specFor(asset);
    const tag = els['tv-lot-spec'];
    if (tag) {
      tag.textContent = `${spec.label} · حجم العقد ${spec.contract} · أقل ${spec.minLot} · أقصى ${spec.maxLot} · خطوة ${spec.step}`;
    }
    const input = els['tv-lot'];
    if (input) {
      input.min = String(spec.minLot);
      input.max = String(spec.maxLot);
      input.step = String(spec.step);
    }
    paintSpecCard(asset, spec);
  }

  // بطاقة مواصفات الأصل والعقد — تظهر قبل التنفيذ الفوري أو المعلق
  function paintSpecCard(asset, spec) {
    const s = spec || specFor(asset);
    const rawSym = String(asset && (asset.symbol || '')).toUpperCase().replace(/USDT$|USD$/, '');
    const base = String((typeof prettySymbol === 'function' ? prettySymbol(asset) : rawSym) || rawSym).split('/')[0];
    const set = (id, value) => { const node = els[id]; if (node) node.textContent = value; };
    set('tv-spec-label', s.label || '—');
    set('tv-spec-contract', `${fmt(s.contract, 0)} ${base || 'وحدة'}`);
    set('tv-spec-minlot', String(s.minLot));
    set('tv-spec-maxlot', String(s.maxLot));
    set('tv-spec-step', String(s.step));
    set('tv-spec-lev', `1x – ${MAX_LEVERAGE}x`);
    set('tv-spec-fee', `${(FEE_RATE * 100).toFixed(2)}% / تنفيذ`);
  }

  // الكمية ← اللوت (بتحترم حدود الأصل) — بتستخدم لما المستخدم يكتب الكمية أو يختار نسبة
  function syncLotFromQty(asset, force) {
    const input = els['tv-lot'];
    if (!input) return;
    if (!force && document.activeElement === input) return;
    const spec = specFor(asset);
    const qty = qtyRound(Number(els.amount.value) || 0);
    input.value = qty > 0 ? snapLot(qty / spec.contract, spec).toFixed(2) : '';
  }

  // اللوت ← الكمية والفورم كله (قيمة الصفقة/الهامش/العمولة/الحاسبة)
  function applyLot(value, opts) {
    const asset = currentAsset();
    if (!asset) return null;
    const spec = specFor(asset);
    const raw = Number(value);
    const input = els['tv-lot'];
    let lot = null;
    if (Number.isFinite(raw) && raw > 0) {
      lot = snapLot(raw, spec);
      if (raw < spec.minLot) {
        lotHint(`أقل حجم لوت مسموح لـ${spec.label} هو ${spec.minLot} — تم ضبطه تلقائياً`);
      } else if (raw > spec.maxLot) {
        lotHint(`أقصى حجم لوت مسموح لـ${spec.label} هو ${spec.maxLot} — تم ضبطه تلقائياً`);
      } else if (Math.abs(lot - raw) > 1e-9) {
        lotHint(`حجم اللوت بيتحرك بخطوة ${spec.step} — تم ضبطه على ${lot.toFixed(2)}`);
      } else {
        lotHint('');
      }
    }
    if (input && !(opts && opts.keepInput)) input.value = lot == null ? '' : lot.toFixed(2);
    els.amount.value = lot == null ? '' : String(qtyFromLot(lot, spec));
    activePct = 0;
    syncPctButtons();
    syncForm();
    return lot;
  }

  function setSizeMode(mode, opts) {
    sizeMode = mode === 'lot' ? 'lot' : 'value';
    savePrefs({ sizeMode });
    if (!modal) return;
    const box = els['tv-sizemode'];
    if (box) box.dataset.mode = sizeMode;
    modal.querySelectorAll('[data-size-mode]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.sizeMode === sizeMode);
    });
    if (els['tv-lot-field']) els['tv-lot-field'].hidden = sizeMode !== 'lot';
    if (sizeMode === 'lot') {
      syncLotFromQty(currentAsset(), true);
      if (els['tv-lot'] && !(opts && opts.silent)) els['tv-lot'].focus();
    } else {
      lotHint('');
    }
    syncForm();
  }

  // عرض اللوت في الجداول (مع الحفاظ على حجم العقد اللي اتنفذت بيه)
  function lotCell(row) {
    const contract = Number(row && row.contract) > 0 ? Number(row.contract) : 1;
    const lot = row && row.lot != null ? Number(row.lot) : Number(row && row.qty) / contract;
    if (!Number.isFinite(lot) || lot <= 0) return '—';
    return `${lot.toFixed(2)}<span class="tv-dock-sub"> LOT</span>`;
  }

  // الرصيد اللي بتُحسب عليه القوة الشرائية (التجريبي أو الحقيقي)
  function leverageBalance() {
    if (realTrade) return Math.max(0, Number(execBalance && execBalance.usdt) || 0);
    return Math.max(0, Number(account.usdt) || 0);
  }

  // الرافعة: النص العلوي + موضع السلايدر + شريط الامتلاء + القوة الشرائية — كلهم من قيمة واحدة
  function paintLeverage() {
    const lev = Math.min(MAX_LEVERAGE, Math.max(1, Math.round(Number(leverage) || 1)));
    if (lev !== leverage) leverage = lev;
    const input = els['tv-lev'];
    if (input) {
      if (Number(input.value) !== lev) input.value = String(lev);
      input.style.setProperty('--lev-pct', `${((lev - 1) / (MAX_LEVERAGE - 1)) * 100}%`);
      input.setAttribute('aria-valuetext', lev > 1 ? `${lev}x رافعة مالية` : '1x Spot');
    }
    const label = els['tv-lev-val'];
    if (label) label.textContent = lev > 1 ? `${lev}x · رافعة مالية` : '1x · Spot';
    const bal = leverageBalance();
    const powerRow = els['tv-power-row'];
    const power = els['tv-power'];
    if (powerRow) powerRow.hidden = !(lev > 1 && bal > 0);
    if (power) power.textContent = `${fmt(bal * lev, 2)} USDT`;
  }

  function syncForm() {
    const asset = currentAsset();
    if (!asset) return;
    const ticker = String(asset.symbol).toUpperCase();
    const pairQuote = quoteOf(asset);
    const assetLabel = pairLabel(asset);
    paintLotSpec(asset);
    syncLotFromQty(asset);

    els['tv-amount-unit'].textContent = assetLabel;
    els['tv-price-unit'].textContent = pairQuote;
    paintLeverage();

    // المتاح والإجمالي والعمولة كلها من محفظة USDT الواحدة
    const quote = 'USDT';

    const submit = els['tv-submit'];
    submit.className = `tv-submit tv-submit--${side}`;
    const durTag = orderType === 'market' && tradeDuration ? ` · ${durationLabel(tradeDuration)}` : '';
    submit.textContent = asset.price == null
      ? 'السعر غير متاح'
      : realTrade
        ? `${side === 'buy' ? 'لونج' : 'شورت'} ${assetLabel} · ${leverage}x · ${execMode === 'testnet' ? 'Testnet' : 'حقيقي'}`
        : leverage > 1
          ? `${side === 'buy' ? 'لونج' : 'شورت'} ${assetLabel} · ${leverage}x${durTag}`
          : `${side === 'buy' ? 'شراء' : 'بيع'} ${assetLabel}${durTag}`;
    syncDurationUi(false);

    // المتاح
    if (realTrade) {
      els['tv-avail'].textContent = execBalance && Number.isFinite(Number(execBalance.usdt))
        ? `${fmt(Number(execBalance.usdt), 2)} ${quote}`
        : `— ${quote}`;
    } else if (side === 'buy' || leverage > 1) {
      els['tv-avail'].textContent = `${fmt(account.usdt, 2)} ${quote}`;
    } else {
      els['tv-avail'].textContent = `${fmt(account.holdings[ticker] || 0, amountDecimals(Number(asset.price) || 1))} ${ticker}`;
    }

    // الإجمالي (حجم المركز) والهامش والعمولة
    const price = refPrice(asset);
    const amount = qtyRound(els.amount.value);
    const exposure = orderExposure(asset, price, amount);
    if (price != null && exposure > 0) {
      const margin = exposure / leverage;
      const fee = money(exposure * FEE_RATE);
      els['tv-total'].textContent = `${fmt(exposure, 2)} ${quote}`;
      els['tv-fee'].textContent = `${fmt(fee, 2)} ${quote}`;
      if (els['tv-margin']) els['tv-margin'].textContent = `${fmt(margin, 2)} ${quote}`;
      if (els['tv-margin-row']) els['tv-margin-row'].hidden = leverage <= 1 && !realTrade;
      if (els['tv-total-label']) els['tv-total-label'].textContent = (leverage > 1 || realTrade) ? 'حجم المركز' : 'الإجمالي';
    } else {
      els['tv-total'].textContent = `0.00 ${quote}`;
      els['tv-fee'].textContent = `0.00 ${quote}`;
      if (els['tv-margin']) els['tv-margin'].textContent = `0.00 ${quote}`;
      if (els['tv-margin-row']) els['tv-margin-row'].hidden = leverage <= 1 && !realTrade;
      if (els['tv-total-label']) els['tv-total-label'].textContent = (leverage > 1 || realTrade) ? 'حجم المركز' : 'الإجمالي';
    }
    renderCalc();
    paintRisk();
  }

  // حاسبة مصغّرة: الربح/الخسارة المتوقعة من السعر الحالي والكمية قبل تأكيد الصفقة
  function renderCalc() {
    const asset = currentAsset();
    const price = asset ? refPrice(asset) : null;
    const typed = Number(els.amount.value) || 0;
    const tp = Math.max(0, Number(els['tv-tp'].value) || 0);
    const sl = Math.max(0, Number(els['tv-sl'].value) || 0);
    const quote = 'USDT';
    const rr = els['tv-calc-rr'];
    const total = tp + sl;

    rr.textContent = sl > 0 ? `R:R ${(tp / sl).toFixed(2)}` : 'R:R —';
    rr.classList.toggle('is-good', sl > 0 && tp / sl >= 1.5);
    els['tv-calc-reward'].style.width = total > 0 ? `${(tp / total) * 100}%` : '50%';
    els['tv-calc-risk'].style.width = total > 0 ? `${(sl / total) * 100}%` : '50%';

    // «قيمة الصفقة» من نفس دالة فورم التداول (الكمية × السعر، أو المتاح لما الكمية فاضية)
    // عشان الحاسبة تعرض أرقام حقيقية فورًا من غير ما يحتاج يكتب كمية يدوي.
    const exposure = orderExposure(asset, price, typed);

    if (exposure <= 0 || total === 0) {
      els['tv-calc-profit'].textContent = '—';
      els['tv-calc-loss'].textContent = '—';
      if (els['tv-calc-riskline']) {
        els['tv-calc-riskline'].hidden = true;
        els['tv-calc-riskline'].textContent = '';
      }
      return;
    }
    const margin = exposure / leverage;
    const roundFee = exposure * FEE_RATE * 2; // عمولة الدخول والخروج
    const profit = Math.max(0, exposure * (tp / 100) - roundFee);
    const loss = exposure * (sl / 100) + roundFee;
    const roi = (v) => (leverage > 1 && margin > 0 ? ` · ROI ${v >= 0 ? '+' : '−'}${Math.abs(v / margin * 100).toFixed(2)}%` : '');
    els['tv-calc-profit'].textContent = `+${fmt(profit, 2)} ${quote} · ${tp}%${roi(profit)}`;
    els['tv-calc-loss'].textContent = `−${fmt(loss, 2)} ${quote} · ${sl}%${roi(-loss)}`;

    // مؤشر مخاطرة هادئ داخل الحاسبة: نسبة الخسارة المحتملة من إجمالي الرصيد
    const amount = price > 0 ? exposure / price : 0;
    const risk = positionRisk({ asset, price, amount, lev: leverage, side });
    const line = els['tv-calc-riskline'];
    if (line) {
      if (risk) {
        line.hidden = false;
        line.className = `tv-calc__riskline is-${risk.level}`;
        line.textContent = `${risk.label} · خسارة محتملة ${fmt(risk.riskPct, 1)}% من الرصيد (${fmt(risk.lossAmount, 2)} USDT)`;
      } else {
        line.hidden = true;
        line.textContent = '';
      }
    }
  }

  /* ------------------------------------------------------------
     حاسبة اللوت حسب نسبة المخاطرة (Smart Risk Lot)
     - نسبة مخاطرة من الرصيد + وقف خسارة بنسبة أو بسعر
     - اللوت بيحترم أقل/أقصى/خطوة الأصل ومابيتجاوزش المخاطرة المحددة
     ------------------------------------------------------------ */
  function riskBalance() {
    if (realTrade) return Math.max(0, Number(execBalance && execBalance.usdt) || 0);
    return Math.max(0, Number(account.usdt) || 0);
  }

  function riskStopDistance(price) {
    const px = Number(price) || 0;
    if (!(px > 0)) return 0;
    if (riskSlMode === 'price') {
      const sl = Math.max(0, Number(riskSlPrice) || 0);
      return sl > 0 ? Math.abs(px - sl) : 0;
    }
    return px * (Math.max(0, Number(riskSlPct) || 0) / 100);
  }

  // وقف افتراضي عند فتح أصل جديد: نسبة تحت/فوق السعر حسب اتجاه الصفقة
  // استعادة تفضيلات المتداول على الواجهة (وضع الحجم · الرافعة · فريم الشارت)
  function applyPrefsUi() {
    if (!modal) return;
    modal.querySelectorAll('[data-tf]').forEach((b) => b.classList.toggle('is-active', b.dataset.tf === timeframe));
    setSizeMode(sizeMode, { silent: true });
    paintLeverage();
  }

  function seedRiskStop(reset) {
    const asset = currentAsset();
    const price = asset ? Number(asset.price) : 0;
    if (!(price > 0)) return;
    if (reset || !(riskSlPrice > 0)) {
      const dir = side === 'sell' ? -1 : 1;
      riskSlPrice = Number((price * (1 - dir * (Math.max(0.1, Number(riskSlPct) || 1.5) / 100))).toPrecision(10));
    }
  }

  function riskCalc() {
    const asset = currentAsset();
    const price = asset ? refPrice(asset) : null;
    if (!asset || !(price > 0)) return null;
    const spec = specFor(asset);
    const balance = riskBalance();
    const pct = Math.min(50, Math.max(0, Number(riskPct) || 0));
    const riskAmount = money(balance * pct / 100);
    const dist = riskStopDistance(price);
    const stopPct = dist > 0 ? (dist / price) * 100 : 0;
    const tpPct = Math.max(0, Number(els['tv-tp'] ? els['tv-tp'].value : 0) || 0);
    const targetDist = price * tpPct / 100;
    const rr = dist > 0 ? targetDist / dist : 0;
    // العمولة (دخول + خروج) داخلة في الحساب عشان الخسارة الكلية ماتعدّيش نسبة المخاطرة
    const feePerUnit = price * FEE_RATE * 2;
    const rawQty = dist + feePerUnit > 0 ? riskAmount / (dist + feePerUnit) : 0;
    const rawLot = rawQty / spec.contract;
    const step = Number(spec.step) > 0 ? Number(spec.step) : 0.01;
    let lot = 0;
    let note = '';
    if (!(riskAmount > 0)) {
      note = 'حدّد نسبة مخاطرة أكبر من صفر.';
    } else if (!(dist > 0)) {
      note = riskSlMode === 'price' ? 'حدّد سعر وقف خسارة مختلف عن سعر الدخول.' : 'حدّد نسبة وقف خسارة أكبر من صفر.';
    } else if (riskSlMode === 'price') {
      const sl = Number(riskSlPrice) || 0;
      const wrongSide = side === 'buy' ? sl >= price : sl <= price;
      if (wrongSide) note = 'وقف الخسارة في الاتجاه الغلط — لازم يكون تحت سعر الشراء أو فوق سعر البيع.';
    }
    if (rawLot > 0) {
      const floored = Math.floor((rawLot + 1e-9) / step) * step;
      lot = lotFixed(Math.min(spec.maxLot, Math.max(0, floored)));
      if (rawLot < spec.minLot) {
        lot = spec.minLot;
        if (!note) note = `المخاطرة المحددة أصغر من أقل لوت (${spec.minLot}) — الخسارة الفعلية هتكون ${fmt(spec.minLot * spec.contract * dist, 2)} USDT.`;
      } else if (rawLot > spec.maxLot) {
        lot = spec.maxLot;
        if (!note) note = `الحد الأقصى للوت ${spec.maxLot} — المخاطرة الفعلية هتزيد عن ${fmt(pct, 2)}%.`;
      } else if (rawLot - floored > 1e-9 && !note) {
        note = `اتقرّب لأسفل لخطوة اللوت (${spec.step}) عشان الخسارة ماتعدّيش ${fmt(pct, 2)}% من الرصيد.`;
      }
    }
    const qty = qtyRound(lot * spec.contract);
    const exposure = money(qty * price);
    const margin = money(exposure / Math.max(1, leverage));
    const fees = money(exposure * FEE_RATE * 2);
    const lossAtStop = money(qty * dist + fees);
    return { asset, spec, price, balance, pct, riskAmount, dist, stopPct, tpPct, rr, rawLot, lot, qty, exposure, margin, fees, lossAtStop, note };
  }

  function paintRisk() {
    if (!modal || !els['tv-risk-lot']) return;
    const tag = els['tv-risk-tag'];
    if (tag) {
      const pctText = fmt(Math.max(0, Number(riskPct) || 0), Number(riskPct) % 1 ? 1 : 0);
      const slText = riskSlMode === 'price'
        ? `وقف ${fmt(riskSlPrice)}`
        : `وقف ${fmt(Math.max(0, Number(riskSlPct) || 0), 2)}%`;
      tag.textContent = `${pctText}% · ${slText}`;
    }
    modal.querySelectorAll('[data-risk-pct]').forEach((btn) => {
      btn.classList.toggle('is-active', Math.abs(Number(btn.dataset.riskPct) - Number(riskPct)) < 1e-9);
    });
    modal.querySelectorAll('[data-risk-sl]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.riskSl === riskSlMode);
    });
    if (els['tv-risk-slpct-field']) els['tv-risk-slpct-field'].hidden = riskSlMode !== 'pct';
    if (els['tv-risk-slprice-field']) els['tv-risk-slprice-field'].hidden = riskSlMode !== 'price';
    if (els['tv-risk-pct'] && document.activeElement !== els['tv-risk-pct']) els['tv-risk-pct'].value = String(Number(riskPct) || 0);
    if (els['tv-risk-slpct'] && document.activeElement !== els['tv-risk-slpct']) els['tv-risk-slpct'].value = String(Number(riskSlPct) || 0);
    if (els['tv-risk-slprice'] && document.activeElement !== els['tv-risk-slprice']) {
      els['tv-risk-slprice'].value = riskSlPrice > 0 ? String(Number(riskSlPrice.toFixed(8))) : '';
    }

    const r = riskCalc();
    const setText = (id, text) => { if (els[id]) els[id].textContent = text; };
    riskLot = r && r.lot > 0 && r.dist > 0 ? r.lot : null;
    if (!r) {
      ['tv-risk-lot', 'tv-risk-loss', 'tv-risk-value', 'tv-risk-margin', 'tv-risk-fee', 'tv-risk-rr'].forEach((id) => setText(id, '—'));
    } else {
      setText('tv-risk-lot', r.lot > 0 ? `${r.lot.toFixed(2)} LOT` : '—');
      setText('tv-risk-loss', r.lot > 0 ? `${fmt(r.lossAtStop, 2)} USDT · ${fmt(r.stopPct, 2)}%` : '—');
      setText('tv-risk-value', r.exposure > 0 ? `${fmt(r.exposure, 2)} USDT` : '—');
      setText('tv-risk-margin', r.margin > 0 ? `${fmt(r.margin, 2)} USDT` : '—');
      setText('tv-risk-fee', r.fees > 0 ? `${fmt(r.fees, 2)} USDT` : '—');
      setText('tv-risk-rr', r.rr > 0 ? `1 : ${r.rr.toFixed(2)}` : '—');
      if (els['tv-risk-rr']) els['tv-risk-rr'].classList.toggle('is-good', r.rr >= 1.5);
    }
    if (els['tv-risk-note']) {
      els['tv-risk-note'].hidden = !(r && r.note);
      els['tv-risk-note'].textContent = r && r.note ? r.note : '';
    }
    if (els['tv-risk-apply']) els['tv-risk-apply'].disabled = !(riskLot > 0);
  }

  function bindRisk(node) {
    node.querySelectorAll('[data-risk-pct]').forEach((btn) => {
      btn.addEventListener('click', () => {
        riskPct = Number(btn.dataset.riskPct) || 0;
        paintRisk();
      });
    });
    if (els['tv-risk-pct']) els['tv-risk-pct'].addEventListener('input', () => {
      const v = Number(els['tv-risk-pct'].value);
      riskPct = Number.isFinite(v) ? Math.min(50, Math.max(0, v)) : 0;
      paintRisk();
    });
    node.querySelectorAll('[data-risk-sl]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.riskSl === 'price' ? 'price' : 'pct';
        if (next === riskSlMode) return;
        riskSlMode = next;
        if (riskSlMode === 'price') {
          const asset = currentAsset();
          const price = asset ? refPrice(asset) : null;
          if (price > 0) {
            const dir = side === 'sell' ? -1 : 1;
            riskSlPrice = Number((price * (1 - dir * (Math.max(0.1, Number(riskSlPct) || 1.5) / 100))).toPrecision(10));
          }
        }
        paintRisk();
      });
    });
    if (els['tv-risk-slpct']) els['tv-risk-slpct'].addEventListener('input', () => {
      const v = Number(els['tv-risk-slpct'].value);
      riskSlPct = Number.isFinite(v) ? Math.max(0, v) : 0;
      paintRisk();
    });
    if (els['tv-risk-slprice']) els['tv-risk-slprice'].addEventListener('input', () => {
      const v = Number(els['tv-risk-slprice'].value);
      riskSlPrice = Number.isFinite(v) ? Math.max(0, v) : 0;
      paintRisk();
    });
    if (els['tv-risk-apply']) els['tv-risk-apply'].addEventListener('click', () => {
      if (!(riskLot > 0)) { toast('حدّد نسبة المخاطرة ووقف الخسارة الأول', 'error'); return; }
      const lot = riskLot;
      applyLot(lot);
      toast(`تم تطبيق اللوت ${lot.toFixed(2)} على الصفقة — تقدر تعدّله يدويًا بعد كده`, 'success');
    });
  }

  /* ------------------------------------------------------------
     تنبيهات السعر (Price Alerts)
     - تنبيه لكل أصل بسعر مستهدف واتجاه (أعلى من / أقل من)
     - بيتفحص مع كل تحديث سعر: توست ذهبي + صوت خفيف قابل للكتم
     ------------------------------------------------------------ */
  const ALERTS_KEY = 'pulselive.pricealerts.v1';
  const ALERT_SOUND_KEY = 'pulselive.pricealerts.sound.v1';
  let priceAlerts = [];
  let alertsMuted = false;
  let alertDir = 'above';
  let alertsOpen = false;

  function loadPriceAlerts() {
    try {
      const raw = JSON.parse(localStorage.getItem(ALERTS_KEY) || '[]');
      if (!Array.isArray(raw)) return [];
      return raw.filter((a) => a && a.key && Number(a.price) > 0).map((a, i) => ({
        id: String(a.id || `alert-${i}`),
        key: String(a.key),
        symbol: String(a.symbol || a.key).toUpperCase(),
        dir: a.dir === 'below' ? 'below' : 'above',
        price: Number(a.price),
        active: a.active !== false,
        createdAt: Number(a.createdAt) || Date.now(),
        triggeredAt: Number(a.triggeredAt) || 0,
        hitPrice: Number(a.hitPrice) || 0,
      }));
    } catch (error) { return []; }
  }
  priceAlerts = loadPriceAlerts();
  try { alertsMuted = localStorage.getItem(ALERT_SOUND_KEY) === 'off'; } catch (error) { /* تجاهل */ }

  function savePriceAlerts() {
    try { localStorage.setItem(ALERTS_KEY, JSON.stringify(priceAlerts)); } catch (error) { /* تجاهل */ }
  }

  function alertsBadge() {
    const node = els['tv-alerts-count'];
    const btn = els['tv-alerts-btn'];
    if (!node) return;
    const active = priceAlerts.filter((a) => a.active && !a.triggeredAt).length;
    node.hidden = active === 0;
    node.textContent = active > 9 ? '9+' : String(active);
    if (btn) btn.classList.toggle('has-alerts', active > 0);
  }

  function closeAlerts() {
    alertsOpen = false;
    if (els['tv-alerts']) els['tv-alerts'].hidden = true;
    if (els['tv-alerts-btn']) els['tv-alerts-btn'].setAttribute('aria-expanded', 'false');
  }

  function openAlerts() {
    if (!modal) return;
    alertsOpen = true;
    if (els['tv-alerts']) els['tv-alerts'].hidden = false;
    if (els['tv-alerts-btn']) els['tv-alerts-btn'].setAttribute('aria-expanded', 'true');
    const asset = currentAsset();
    if (asset && els['tv-alerts-price'] && asset.price != null) {
      els['tv-alerts-price'].value = String(Number(Number(asset.price).toFixed(10)));
    }
    renderAlerts();
    if (els['tv-alerts-price']) {
      els['tv-alerts-price'].focus();
      if (els['tv-alerts-price'].select) els['tv-alerts-price'].select();
    }
  }

  function firePriceAlert(alert, price) {
    const label = `${tickerLabel(alert.symbol)} · ${alert.dir === 'above' ? 'اخترق' : 'كسر'} ${fmt(alert.price)} (الحالي ${fmt(price)})`;
    toast(`تنبيه سعر — ${label}`, 'alert', { silent: true });
    if (!alertsMuted && window.PulseSound) window.PulseSound.play('alert');
  }

  function checkPriceAlerts() {
    if (!priceAlerts.length) return;
    let fired = 0;
    for (const a of priceAlerts) {
      if (!a.active || a.triggeredAt) continue;
      const live = assets.get(a.key);
      if (!live || live.price == null) continue;
      const price = Number(live.price);
      if (!(price > 0)) continue;
      const hit = a.dir === 'above' ? price >= a.price : price <= a.price;
      if (!hit) continue;
      a.triggeredAt = Date.now();
      a.hitPrice = price;
      fired += 1;
      firePriceAlert(a, price);
    }
    if (fired) {
      savePriceAlerts();
      if (modal && alertsOpen) renderAlerts();
      alertsBadge();
    }
  }

  function renderAlerts() {
    if (!modal) return;
    const host = els['tv-alerts-list'];
    const asset = currentAsset();
    if (els['tv-alerts-pair']) {
      els['tv-alerts-pair'].textContent = asset
        ? `${pairLabel(asset)} · ${asset.price == null ? 'السعر غير متاح' : `${fmt(Number(asset.price))} USDT`}`
        : 'افتح أصل من قائمة الأسواق الأول';
    }
    if (els['tv-alerts-sound']) {
      els['tv-alerts-sound'].classList.toggle('is-muted', alertsMuted);
      els['tv-alerts-sound'].setAttribute('aria-pressed', String(alertsMuted));
      els['tv-alerts-sound'].title = alertsMuted ? 'تشغيل صوت التنبيهات' : 'كتم صوت التنبيهات';
      els['tv-alerts-sound'].textContent = alertsMuted ? '🔕' : '🔔';
    }
    if (!host) return;
    if (!priceAlerts.length) {
      host.innerHTML = '<p class="tv-alerts__empty">مفيش تنبيهات لسه — اختار سعر واتجاه واضغط «إضافة تنبيه».</p>';
      alertsBadge();
      return;
    }
    host.innerHTML = priceAlerts.map((a) => {
      const live = assets.get(a.key);
      const cur = live && live.price != null ? Number(live.price) : null;
      const done = !!a.triggeredAt;
      const dist = cur > 0 ? ((a.price - cur) / cur) * 100 : null;
      const dirText = a.dir === 'above' ? 'أعلى من' : 'أقل من';
      return `<div class="tv-alert${a.active ? '' : ' is-off'}${done ? ' is-done' : ''}">
        <div class="tv-alert__row">
          <b>${tickerLabel(a.symbol)}</b>
          <span class="tv-alert__dir">${dirText} ${fmt(a.price)}</span>
        </div>
        <div class="tv-alert__meta">
          <span>الحالي ${cur == null ? '—' : fmt(cur)}</span>
          ${dist == null ? '' : `<span class="tv-alert__dist">يبعد ${Math.abs(dist).toFixed(2)}%</span>`}
          ${done ? `<span class="tv-alert__hit">تحقق ${clockTime(a.triggeredAt)}</span>` : ''}
        </div>
        <div class="tv-alert__actions">
          <button type="button" data-alert-toggle="${a.id}">${a.active ? 'إيقاف' : 'تفعيل'}</button>
          <button type="button" class="tv-alert__del" data-alert-del="${a.id}">حذف</button>
        </div>
      </div>`;
    }).join('');
    host.querySelectorAll('[data-alert-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const a = priceAlerts.find((x) => x.id === btn.dataset.alertToggle);
        if (!a) return;
        a.active = !a.active;
        a.triggeredAt = 0;
        savePriceAlerts();
        renderAlerts();
      });
    });
    host.querySelectorAll('[data-alert-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        priceAlerts = priceAlerts.filter((x) => x.id !== btn.dataset.alertDel);
        savePriceAlerts();
        renderAlerts();
      });
    });
    alertsBadge();
  }

  function addPriceAlert() {
    const asset = currentAsset();
    if (!asset) { toast('افتح أصل من قائمة الأسواق الأول', 'error'); return; }
    const price = Number(els['tv-alerts-price'] ? els['tv-alerts-price'].value : 0);
    if (!(price > 0)) { toast('اكتب سعر مستهدف صحيح للتنبيه', 'error'); return; }
    const live = Number(asset.price) || 0;
    if (live > 0) {
      const wrong = alertDir === 'above' ? price <= live : price >= live;
      if (wrong) {
        toast(alertDir === 'above' ? 'تنبيه «أعلى من» لازم يكون فوق السعر الحالي' : 'تنبيه «أقل من» لازم يكون تحت السعر الحالي', 'error');
        return;
      }
    }
    priceAlerts.unshift({
      id: `alert-${Date.now()}-${Math.round(Math.random() * 999)}`,
      key: String(asset.key),
      symbol: String(asset.symbol || asset.key).toUpperCase(),
      dir: alertDir,
      price,
      active: true,
      createdAt: Date.now(),
      triggeredAt: 0,
      hitPrice: 0,
    });
    savePriceAlerts();
    renderAlerts();
    checkPriceAlerts();
    toast(`تم إضافة تنبيه ${alertDir === 'above' ? 'أعلى من' : 'أقل من'} ${fmt(price)} لـ ${pairLabel(asset)}`, 'info');
  }

  function bindAlerts(node) {
    if (els['tv-alerts-btn']) {
      els['tv-alerts-btn'].addEventListener('click', () => {
        if (alertsOpen) closeAlerts();
        else openAlerts();
      });
    }
    node.querySelectorAll('[data-alerts-close]').forEach((btn) => {
      btn.addEventListener('click', closeAlerts);
    });
    if (els['tv-alerts-sound']) {
      els['tv-alerts-sound'].addEventListener('click', () => {
        alertsMuted = !alertsMuted;
        try { localStorage.setItem(ALERT_SOUND_KEY, alertsMuted ? 'off' : 'on'); } catch (error) { /* تجاهل */ }
        renderAlerts();
      });
    }
    node.querySelectorAll('[data-alert-dir]').forEach((btn) => {
      btn.addEventListener('click', () => {
        alertDir = btn.dataset.alertDir === 'below' ? 'below' : 'above';
        node.querySelectorAll('[data-alert-dir]').forEach((b) => b.classList.toggle('is-active', b === btn));
      });
    });
    node.querySelectorAll('[data-alert-quick]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const asset = currentAsset();
        const base = asset && asset.price != null ? Number(asset.price) : 0;
        if (!(base > 0)) { toast('سعر الأصل غير متاح دلوقتي', 'error'); return; }
        const kind = btn.dataset.alertQuick;
        const shift = kind === '1' ? 1 : kind === '2' ? 2 : kind === '-1' ? -1 : 0;
        const target = base * (1 + shift / 100);
        if (kind === '-1') alertDir = 'below';
        else if (kind !== 'now') alertDir = 'above';
        node.querySelectorAll('[data-alert-dir]').forEach((b) => b.classList.toggle('is-active', b.dataset.alertDir === alertDir));
        if (els['tv-alerts-price']) {
          els['tv-alerts-price'].value = String(Number(target.toFixed(10)));
          els['tv-alerts-price'].focus();
        }
      });
    });
    if (els['tv-alerts-add']) els['tv-alerts-add'].addEventListener('click', addPriceAlert);
    if (els['tv-alerts-price']) {
      els['tv-alerts-price'].addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); addPriceAlert(); }
      });
    }
  }

  /* ------------------------------------------------------------
     دفتر الأداء (Trader Performance Journal)
     - إحصائيات الصفقات المغلقة: العدد · نسبة الربح · صافي PnL
     - متوسط الربح/الخسارة وأفضل/أضعف أصل
     ------------------------------------------------------------ */
  /* ------------------------------------------------------------
     أداء المتداول — داخل تبويب الشريط السفلي فقط (مصدر واحد للإحصائيات)
     ------------------------------------------------------------ */
  function compactNum(value, digits = 2) {
    const v = Number(value) || 0;
    const abs = Math.abs(v);
    const sign = v < 0 ? '−' : '';
    if (abs >= 1e9) return `${sign}${fmt(abs / 1e9, 2)}B`;
    if (abs >= 1e6) return `${sign}${fmt(abs / 1e6, 2)}M`;
    if (abs >= 1e4) return `${sign}${fmt(abs / 1e3, 1)}K`;
    return `${sign}${fmt(abs, digits)}`;
  }

  function journalStats() {
    const trades = closedTrades();
    let wins = 0;
    let losses = 0;
    let profit = 0;
    let loss = 0;
    let bestWin = 0;
    let worstLoss = 0;
    const bySymbol = new Map();
    for (const t of trades) {
      const pnl = Number(t.pnl) || 0;
      const sym = String(t.symbol || '—').toUpperCase();
      const rec = bySymbol.get(sym) || { pnl: 0, count: 0 };
      rec.pnl += pnl;
      rec.count += 1;
      bySymbol.set(sym, rec);
      if (pnl > 1e-9) {
        wins += 1;
        profit += pnl;
        if (pnl > bestWin) bestWin = pnl;
      } else if (pnl < -1e-9) {
        losses += 1;
        loss += Math.abs(pnl);
        if (pnl < worstLoss) worstLoss = pnl;
      }
    }
    let best = null;
    let worst = null;
    bySymbol.forEach((value, sym) => {
      if (!best || value.pnl > best.pnl) best = { sym, pnl: value.pnl, count: value.count };
      if (!worst || value.pnl < worst.pnl) worst = { sym, pnl: value.pnl, count: value.count };
    });
    return {
      total: trades.length,
      wins,
      losses,
      // أفضل/أضعف أصل بس لو فيه ربح/خسارة فعلية
      bestReal: best && best.pnl > 0 ? best : null,
      worstReal: worst && worst.pnl < 0 ? worst : null,
      winRate: trades.length ? Math.round((wins / trades.length) * 100) : 0,
      profit: money(profit),
      loss: money(loss),
      net: money(profit - loss),
      avgWin: wins ? money(profit / wins) : 0,
      avgLoss: losses ? money(loss / losses) : 0,
      bestWin: money(bestWin),
      worstLoss: money(worstLoss),
      best,
      worst,
      fills: Array.isArray(account.fills) ? account.fills.length : 0,
    };
  }

  function renderJournal(hostEl) {
    const host = hostEl || els['tv-dock-body'];
    if (!host) return;
    const s = journalStats();
    const netCls = s.net > 0 ? 'up' : s.net < 0 ? 'down' : 'flat';
    const signed = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${compactNum(Math.abs(v), 2)}`;
    host.innerHTML = `<div class="tv-journal">
      <div class="tv-journal__head">
        <span>أداء المتداول</span>
        <small>كل الصفقات المغلقة · بعد خصم العمولة</small>
      </div>
      <div class="tv-journal__kpis">
        <div class="tv-kpi"><span>صفقات مغلقة</span><b>${s.total}</b><small>${s.fills} عملية منفذة</small></div>
        <div class="tv-kpi"><span>نسبة الصفقات الرابحة</span><b>${s.total ? `${s.winRate}%` : '—'}</b><small>${s.wins} ربح · ${s.losses} خسارة</small></div>
        <div class="tv-kpi tv-kpi--${netCls}"><span>صافي الربح / الخسارة</span><b title="${fmt(s.net, 2)} USDT">${signed(s.net)}</b><small>USDT بعد العمولة</small></div>
        <div class="tv-kpi"><span>متوسط الصفقة</span><b class="tv-kpi__win" title="+${fmt(s.avgWin, 2)}">+${compactNum(s.avgWin, 2)}</b><small>متوسط الخسارة −${compactNum(s.avgLoss, 2)}</small></div>
        <div class="tv-kpi"><span>أفضل أصل</span><b>${s.bestReal ? tickerLabel(s.bestReal.sym) : '—'}</b><small>${s.bestReal ? `${signed(s.bestReal.pnl)} USDT · ${s.bestReal.count} صفقة` : 'مفيش صفقات رابحة'}</small></div>
        <div class="tv-kpi"><span>أضعف أصل</span><b>${s.worstReal ? tickerLabel(s.worstReal.sym) : '—'}</b><small>${s.worstReal ? `${signed(s.worstReal.pnl)} USDT · ${s.worstReal.count} صفقة` : 'مفيش صفقات خاسرة'}</small></div>
      </div>
    </div>`;
  }

  /* ------------------------------------------------------------
     نظام التحذير الذكي من المخاطر (AI Risk & Danger Warning)
     - بيفحص أي صفقة قبل التنفيذ، ولو المخاطر عالية بيعرض نافذة حمراء
     - بيراقب المراكز المفتوحة كل 5 ثواني وبيعرض بانر عائم لو ظهر خطر انعكاس
     ------------------------------------------------------------ */
  const RISK_IGNORE_MS = 120000; // مدة تجاهل نفس التحذير
  const RISK_MONITOR_MS = 5000;  // فحص المراكز المفتوحة
  const riskIgnored = new Map(); // مفتاح التحذير → وقت التجاهل
  let riskPending = null;        // صفقة مستنية قرار المستخدم
  let riskBannerSymbol = null;   // المركز المعروض في البانر

  const riskIgnoredRecently = (key) => Date.now() - (riskIgnored.get(key) || 0) < RISK_IGNORE_MS;

  function assessRisk(symbol, tradeSide) {
    if (!window.PulseRisk || typeof window.PulseRisk.assess !== 'function') return null;
    try { return window.PulseRisk.assess(String(symbol).toUpperCase(), tradeSide); } catch (error) { return null; }
  }

  /* ------------------------------------------------------------
     مخاطرة الصفقة الحقيقية: الخسارة المتوقعة عند وقف الخسارة
     مقارنة برصيد الحساب — مش درجة إشارة السوق.
     المستويات: منخفضة ≤ 2% · متوسطة 2–5% · عالية > 5% أو بدون وقف.
     ------------------------------------------------------------ */
  const POSITION_RISK_LOW = 2;      // % من الرصيد
  const POSITION_RISK_HIGH = 5;     // % من الرصيد
  const POSITION_MARGIN_HIGH = 100; // % من الرصيد

  function positionRisk(ctx) {
    const asset = ctx && ctx.asset;
    const price = Number(ctx && ctx.price) || 0;
    const amount = Number(ctx && ctx.amount) || 0;
    const leverage = Math.max(1, Math.round(Number(ctx && ctx.lev) || 1));
    const tradeSide = ctx && ctx.side === 'sell' ? 'sell' : 'buy';
    if (!asset || !(price > 0) || !(amount > 0)) return null;

    // بيع من المحفظة (Spot بدون رافعة) = تقليل مركز مش فتح مخاطرة جديدة
    if (tradeSide === 'sell' && leverage <= 1) return null;

    const equity = realTrade
      ? Math.max(0, Number(execBalance && (execBalance.wallet || execBalance.usdt)) || 0)
      : Math.max(0, Number(account.usdt) || 0) + holdingsValue() + openPositionsValue();
    if (!(equity > 0)) return null;

    const slPct = Math.max(0, Math.min(100, Number(els['tv-sl'] && els['tv-sl'].value) || 0));
    const exposure = amount * price;
    const margin = exposure / leverage;
    const roundFee = exposure * FEE_RATE * 2;
    const hasStop = slPct > 0;
    const lossAmount = hasStop ? exposure * (slPct / 100) + roundFee : exposure + roundFee;
    const riskPct = (lossAmount / equity) * 100;
    const exposurePct = (exposure / equity) * 100;
    const marginPct = (margin / equity) * 100;

    const reasons = [];
    let level = 'low';
    if (!hasStop) {
      level = 'high';
      reasons.push('مفيش وقف خسارة محدد');
    }
    if (riskPct > POSITION_RISK_HIGH) {
      level = 'high';
      reasons.push(`الخسارة المتوقعة ${riskPct.toFixed(1)}% من الرصيد`);
    } else if (riskPct > POSITION_RISK_LOW && level !== 'high') {
      level = 'medium';
      reasons.push(`الخسارة المتوقعة ${riskPct.toFixed(1)}% من الرصيد`);
    }
    if (marginPct > POSITION_MARGIN_HIGH) {
      level = 'high';
      reasons.push(`الهامش المحجوز ${marginPct.toFixed(0)}% من الرصيد`);
    }
    if (hasStop && leverage > 1 && lossAmount >= margin * 0.9) {
      level = 'high';
      reasons.push('وقف الخسارة قريب من تصفية الهامش');
    }

    const label = level === 'high' ? 'مخاطرة عالية' : level === 'medium' ? 'مخاطرة متوسطة' : 'مخاطرة منخفضة';
    return {
      level,
      label,
      riskPct: Number(riskPct.toFixed(2)),
      lossAmount: money(lossAmount),
      exposure: money(exposure),
      margin: money(margin),
      exposurePct: Number(exposurePct.toFixed(1)),
      marginPct: Number(marginPct.toFixed(1)),
      slPct,
      hasStop,
      leverage,
      equity: money(equity),
      reasons: reasons.slice(0, 3),
    };
  }

  function positionRiskSummary(risk) {
    if (!risk) return '';
    const stop = risk.hasStop ? `وقف ${fmt(risk.slPct, 1)}%` : 'بدون وقف خسارة';
    return `${risk.label}: خسارة محتملة ${fmt(risk.riskPct, 1)}% من الرصيد (${fmt(risk.lossAmount, 2)} USDT) · ${stop}`;
  }

  /* ------------------------------------------------------------
     مراجعة «مساعد BallourTrade» قبل الصفقات عالية المخاطرة (محاكاة)
     - الصفقات المتوسطة/المنخفضة بتتنفذ مباشرة (معلومة هادئة في الحاسبة)
     - الصفقات عالية المخاطرة بتتبعت لبوابة المخاطر /api/agent/risk-check
     - بنعرض رأي المساعد + السبب، والقرار النهائي للمستخدم
     - لو المساعد/مصدر البيانات مش متاح، بنسمح بالتنفيذ على المسؤولية
     ------------------------------------------------------------ */
  const REVIEW_TIMEOUT_MS = 20000;
  let reviewExec = null;      // سياق الصفقة المراجَعة
  let reviewToken = 0;        // لمنع ردود قديمة تعبث بمراجعة جديدة

  function assistantIntent(ctx) {
    const sl = Math.max(0.1, Math.min(100, Number(els['tv-sl'] && els['tv-sl'].value) || 3));
    const tp = Math.max(0.1, Math.min(100, Number(els['tv-tp'] && els['tv-tp'].value) || 5));
    return {
      symbol: String(ctx.asset.symbol).toUpperCase(),
      kind: ctx.asset.kind,
      side: ctx.side === 'sell' ? 'sell' : 'buy',
      price: Number(ctx.price) || null,
      notional: Number((ctx.amount * ctx.price).toFixed(2)),
      quantity: Number(ctx.amount),
      sl_pct: sl,
      tp_pct: tp,
      leverage: Math.max(1, Math.round(Number(ctx.lev) || 1)),
      source: 'manual',
    };
  }

  async function fetchAssistantVerdict(intent) {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), REVIEW_TIMEOUT_MS);
    try {
      const res = await fetch('/api/agent/risk-check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(intent),
        signal: ctrl.signal,
        cache: 'no-store',
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      window.clearTimeout(timer);
      return { data, network: false };
    } catch (error) {
      window.clearTimeout(timer);
      return { data: null, network: true };
    }
  }

  function verdictUnavailable(data, network) {
    if (network || !data || data.ok !== true) return true;
    return /مش متاح|تعذّر تشغيل|غير متاح/.test(String(data.reason || ''));
  }

  function reviewChips(local, data, ctx) {
    const chips = [];
    const position = ctx && ctx.positionRisk;
    if (position) {
      chips.push({ text: `خسارة متوقعة ${fmt(position.riskPct, 1)}% من الرصيد`, bad: position.level === 'high' });
      if (!position.hasStop) chips.push({ text: 'بدون وقف خسارة', bad: true });
      if (position.leverage > 1) chips.push({ text: `هامش ${fmt(position.marginPct, 0)}% من الرصيد`, bad: position.marginPct > POSITION_MARGIN_HIGH });
    }
    const score = data && Number.isFinite(Number(data.risk_score))
      ? Math.round(Number(data.risk_score))
      : (local && Number.isFinite(local.score) ? Math.round(local.score) : null);
    if (score != null) chips.push({ text: `مخاطرة السوق ${score}/100`, bad: score >= 70 });
    if (local) {
      if (local.rsi != null) chips.push({ text: `RSI ${Math.round(local.rsi)}`, bad: ctx && ctx.side === 'sell' ? local.rsi < 30 : local.rsi > 70 });
      if (local.trendUp != null) chips.push({ text: local.trendUp ? 'اتجاه صاعد' : 'اتجاه هابط', bad: !!local.counterTrend });
      if (local.vol != null) chips.push({ text: `تقلب ${fmt(local.vol, 2)}%`, bad: local.vol > 2.2 });
    }
    return chips;
  }

  function setReviewTone(panel, tone) {
    if (!panel) return;
    panel.classList.remove('is-ok', 'is-warn', 'is-off', 'is-loading');
    panel.classList.add(tone);
  }

  function showTradeReview(ctx) {
    const box = $('risk-modal');
    if (!box) return;
    const panel = box.querySelector('.modal__panel--risk');

    const risk = ctx.positionRisk;
    const high = !!risk && risk.level === 'high';
    setReviewTone(panel, high ? 'is-warn' : 'is-loading');

    const title = $('risk-title');
    if (title) title.textContent = high
      ? 'تحذير مخاطرة عالية قبل التنفيذ'
      : 'مساعد BallourTrade · مراجعة الصفقة';
    const sub = $('risk-sub');
    if (sub) sub.textContent = 'BallourTrade AI · PRE-TRADE REVIEW';
    const headIcon = $('risk-head-icon');
    if (headIcon) headIcon.textContent = high ? '⚠️' : '🛡️';

    const note = $('risk-agent-note');
    if (note) note.textContent = high && risk
      ? `${risk.label}: ${risk.reasons.join(' و') || 'حجم المركز كبير بالنسبة للرصيد'}.`
      : 'بيراجع الأصل والسوق دلوقتي…';
    const level = $('risk-level');
    if (level) level.textContent = high ? (risk ? risk.label : 'مخاطرة عالية') : 'بيراجع…';

    const label = $('risk-gauge-label');
    if (label) label.textContent = 'الخسارة المحتملة من الرصيد';
    const fill = $('risk-gauge-fill');
    if (fill) fill.style.width = risk ? `${Math.max(0, Math.min(100, risk.riskPct * 20))}%` : '0%';
    const pct = $('risk-pct');
    if (pct) pct.textContent = risk ? `${fmt(risk.riskPct, 1)}%` : '—';

    const ticker = String(ctx.asset.symbol).toUpperCase();
    const msg = $('risk-msg');
    if (msg) msg.textContent = risk
      ? `صفقة ${ctx.side === 'buy' ? 'شراء' : 'بيع'} ${ticker} بقيمة ≈ ${fmt(risk.exposure, 2)} USDT — ${positionRiskSummary(risk)}.`
      : `صفقة ${ctx.side === 'buy' ? 'شراء' : 'بيع'} ${ticker} بقيمة ≈ ${fmt(ctx.amount * ctx.price, 2)} USDT — المساعد بيراجعها قبل التنفيذ التجريبي.`;
    const metrics = $('risk-metrics');
    if (metrics) metrics.innerHTML = '<span class="risk-chip">جارٍ التقييم…</span>';
    const advice = $('risk-advice');
    if (advice) advice.textContent = high
      ? 'خفّض حجم العقد أو قرّب وقف الخسارة عشان تقلل الخسارة المحتملة، أو ألغِ الصفقة.'
      : '';

    const cancel = $('risk-cancel');
    if (cancel) { cancel.textContent = 'إلغاء'; cancel.disabled = false; }
    const go = $('risk-ignore');
    if (go) { go.textContent = high ? (ctx.mode === 'pending' ? 'حفظ الأمر رغم المخاطرة العالية' : 'تنفيذ رغم المخاطرة العالية') : (ctx.mode === 'pending' ? 'تأكيد حفظ الأمر' : 'تنفيذ الصفقة التجريبية'); go.disabled = false; }

    reviewExec = ctx;
    riskPending = ctx; // يوقف مراقب المراكز وهو شغّال
    box.hidden = false;
    if (cancel) cancel.focus();
  }

  function renderTradeReview(ctx, result) {
    if (reviewExec !== ctx) return;
    const box = $('risk-modal');
    if (!box) return;
    const panel = box.querySelector('.modal__panel--risk');
    const data = result && result.data;
    const local = ctx.local;
    const risk = ctx.positionRisk;
    const high = !!risk && risk.level === 'high';
    const unavailable = verdictUnavailable(data, result && result.network);
    const approved = !unavailable && data && data.approved === true;
    const score = data && Number.isFinite(Number(data.risk_score))
      ? Math.round(Number(data.risk_score))
      : (local && Number.isFinite(local.score) ? Math.round(local.score) : null);

    const level = $('risk-level');
    const note = $('risk-agent-note');
    const msg = $('risk-msg');
    const advice = $('risk-advice');
    const go = $('risk-ignore');
    const fill = $('risk-gauge-fill');
    const pct = $('risk-pct');
    const headIcon = $('risk-head-icon');
    const ticker = String(ctx.asset.symbol).toUpperCase();

    if (high) {
      setReviewTone(panel, 'is-warn');
      if (headIcon) headIcon.textContent = '⚠️';
      if (level) level.textContent = risk.label;
      if (note) note.textContent = `خسارة محتملة ${fmt(risk.riskPct, 1)}% من الرصيد (${fmt(risk.lossAmount, 2)} USDT)${risk.hasStop ? ` عند وقف ${fmt(risk.slPct, 1)}%` : ' — مفيش وقف خسارة'}.`;
      const serverReason = String((data && data.reason) || '').trim();
      if (msg) {
        msg.textContent = serverReason
          ? `تحذير مخاطرة عالية: ${serverReason}`
          : `الصفقة دي بتعرّض ${fmt(risk.riskPct, 1)}% من رصيدك للخسارة${risk.hasStop ? ' لو وصل وقف الخسارة' : ' لعدم وجود وقف خسارة'}.`;
      }
      if (advice) advice.textContent = 'خفّض حجم العقد أو قرّب وقف الخسارة، أو ألغِ الصفقة. التنفيذ رغم التحذير قرارك التعليمي.';
      if (go) { go.textContent = ctx.mode === 'pending' ? 'حفظ الأمر رغم المخاطرة العالية' : 'تنفيذ رغم المخاطرة العالية'; go.disabled = false; }
    } else if (unavailable) {
      setReviewTone(panel, 'is-off');
      if (headIcon) headIcon.textContent = '🛡️';
      if (level) level.textContent = 'غير متاح';
      if (note) note.textContent = 'المساعد مش متاح دلوقتي — القرار ليك: تنفّذ على مسؤوليتك أو تلغي.';
      if (msg) msg.textContent = 'تعذّر الوصول لتقييم المساعد الذكي حالياً (مصدر البيانات أو البوابة متأخر). مفيش صفقة هتتنفذ لوحدها.';
      if (advice) advice.textContent = `الأصل ${ticker} · محاكاة تعليمية بالرصيد الوهمي.`;
      if (go) { go.textContent = ctx.mode === 'pending' ? 'حفظ الأمر على مسؤوليتي' : 'تنفيذ على مسؤوليتي'; go.disabled = false; }
    } else if (approved) {
      setReviewTone(panel, 'is-ok');
      if (headIcon) headIcon.textContent = '✅';
      if (level) level.textContent = 'موافقة';
      if (note) note.textContent = 'المساعد شايف الصفقة متوازنة — التنفيذ قرارك التعليمي.';
      if (msg) msg.textContent = String(data.reason || `مساعد BallourTrade شايف إن ${ticker} مناسب للصفقة دي من ناحية المخاطر.`);
      if (advice) advice.textContent = `درجة مخاطرة السوق ${score == null ? '—' : score + '/100'}. دي محاكاة تعليمية مش نصيحة استثمارية.`;
      if (go) { go.textContent = ctx.mode === 'pending' ? 'تأكيد حفظ الأمر' : 'تنفيذ الصفقة التجريبية'; go.disabled = false; }
    } else {
      setReviewTone(panel, 'is-warn');
      if (headIcon) headIcon.textContent = '⚠️';
      if (level) level.textContent = 'رفض';
      if (note) note.textContent = 'المساعد رفض الصفقة لارتفاع المخاطر.';
      const reason = String((data && data.reason) || (local && local.message) || '').trim();
      if (msg) msg.textContent = `تم رفض الصفقة بواسطة مساعد BallourTrade لارتفاع المخاطر${reason ? ' — ' + reason : ''}`;
      if (advice) advice.textContent = 'لو عايز تكملها كتجربة تعليمية، تقدر تنفّذ رغم التحذير — القرار النهائي ليك.';
      if (go) { go.textContent = ctx.mode === 'pending' ? 'حفظ الأمر رغم التحذير' : 'تنفيذ رغم التحذير'; go.disabled = false; }
    }

    if (fill) {
      const width = risk
        ? Math.max(0, Math.min(100, risk.riskPct * 20))
        : Math.max(0, Math.min(100, score == null ? 0 : score));
      fill.style.width = `${width}%`;
    }
    if (pct) pct.textContent = risk ? `${fmt(risk.riskPct, 1)}%` : (score == null ? '—' : `${score}/100`);

    const metrics = $('risk-metrics');
    if (metrics) {
      metrics.innerHTML = '';
      reviewChips(local, data, ctx).forEach((chip) => {
        const node = document.createElement('span');
        node.className = `risk-chip${chip.bad ? ' risk-chip--bad' : ''}`;
        node.textContent = chip.text;
        metrics.appendChild(node);
      });
      const lev = document.createElement('span');
      lev.className = 'risk-chip';
      lev.textContent = ctx.lev > 1 ? `رافعة ${ctx.lev}x` : 'Spot 1x';
      metrics.appendChild(lev);
    }
  }

  function beginTradeReview(ctx) {
    ctx.local = assessRisk(String(ctx.asset.symbol).toUpperCase(), ctx.side);
    reviewToken += 1;
    const token = reviewToken;
    showTradeReview(ctx);
    fetchAssistantVerdict(assistantIntent(ctx)).then((result) => {
      if (token !== reviewToken) return; // بدأ المستخدم مراجعة تانية — اتجاهل الرد القديم
      renderTradeReview(ctx, result);
    });
  }

  function hideRiskModal() {
    const box = $('risk-modal');
    if (box) box.hidden = true;
  }

  function cancelRiskTrade() {
    reviewToken += 1;
    const had = !!reviewExec;
    reviewExec = null;
    riskPending = null;
    hideRiskModal();
    if (had) toast('تم إلغاء الصفقة — مفيش حاجة اتنفذت.', 'info');
  }

  function executeTradeNow(ctx) {
    if (!ctx) return;
    if (ctx.mode === 'pending') {
      const ticker = String(ctx.asset.symbol).toUpperCase();
      const kind = ctx.kind || `${ctx.side === 'sell' ? 'sell' : 'buy'}_limit`;
      account.orders.push({
        id: Date.now(),
        key: ctx.asset.key,
        symbol: ticker,
        side: ctx.side,
        price: ctx.limitPrice,
        amount: ctx.amount,
        lot: ctx.lot,
        contract: ctx.contract,
        lev: Math.min(MAX_LEVERAGE, Math.max(1, Math.round(Number(ctx.lev) || 1))),
        kind,
        trigger: kind.endsWith('_stop') ? 'stop' : 'limit',
        note: noteText(ctx.note),
        ts: Date.now(),
      });
      saveAccount();
      renderDock();
      drawOverlay();
      toast(`أمر ${ORDER_KIND_LABEL[kind] || 'Pending'} محفوظ على ${ticker} — هيتنفذ لما السعر يوصل ${fmt(ctx.limitPrice)}`, 'info');
      els.amount.value = '';
      activePct = 0;
      syncPctButtons();
      syncForm();
      return;
    }

    const lotMeta = { lot: ctx.lot, contract: ctx.contract };
    const filled = ctx.type === 'market' && ctx.duration > 0
      ? openTimed(ctx.asset, ctx.side, ctx.amount, ctx.price, ctx.lev, ctx.type, ctx.duration, lotMeta)
      : ctx.lev > 1
        ? openLeveraged(ctx.asset, ctx.side, ctx.amount, ctx.price, ctx.lev, ctx.type, lotMeta)
        : executeFill(ctx.asset, ctx.side, ctx.amount, ctx.price, ctx.type, false, lotMeta);
    if (filled) {
      els.amount.value = '';
      activePct = 0;
      syncPctButtons();
      syncForm();
    }
  }

  function ignoreRiskTrade() {
    const ctx = reviewExec;
    if (!ctx) return;
    reviewToken += 1;
    reviewExec = null;
    riskPending = null;
    hideRiskModal();
    executeTradeNow(ctx);
  }

  function hideRiskBanner() {
    const banner = $('risk-banner');
    if (!banner) return;
    banner.hidden = true;
    riskBannerSymbol = null;
  }

  function monitorOpenRisk() {
    const banner = $('risk-banner');
    if (!banner) return;
    // مش بنعارض نافذة التحذير وهي مفتوحة أصلًا
    if (riskPending) return;

    let worst = null;
    Object.entries(account.entries).forEach(([symbol, entry]) => {
      if (!entry || !(entry.qty > 1e-12)) return;
      const asset = findAssetByTicker(symbol);
      const live = asset && Number(asset.price);
      const avg = Number(entry.cost) / Number(entry.qty);
      if (!(live > 0) || !(avg > 0)) return;
      const drawdown = ((live - avg) / avg) * 100;
      // البانر يظهر بس لو المركز خاسر فعلاً + إشارة انعكاس قوية
      if (drawdown > -2) return;
      const risk = assessRisk(symbol, 'buy');
      if (!risk) return;
      if (!(risk.level === 'high' && risk.reversalPct >= 75)) return;
      if (riskIgnoredRecently(`banner:${risk.symbol}`)) return;
      if (!worst || risk.reversalPct > worst.reversalPct) worst = { ...risk, drawdown };
    });

    if (!worst) {
      hideRiskBanner();
      return;
    }

    const title = $('risk-banner-title');
    if (title) title.textContent = `${worst.symbol}: المركز خاسر ${fmt(Math.abs(worst.drawdown), 1)}% · احتمال انعكاس ${worst.reversalPct}%`;
    const msg = $('risk-banner-msg');
    if (msg) msg.textContent = worst.short;

    riskBannerSymbol = worst.symbol;
    if (banner.hidden) banner.hidden = false;
  }

  function bindRiskUi() {
    const box = $('risk-modal');
    if (box) {
      box.querySelectorAll('[data-risk-close]').forEach((node) => {
        node.addEventListener('click', cancelRiskTrade);
      });
    }
    const cancel = $('risk-cancel');
    if (cancel) cancel.addEventListener('click', cancelRiskTrade);
    const ignore = $('risk-ignore');
    if (ignore) ignore.addEventListener('click', ignoreRiskTrade);

    const dismiss = $('risk-banner-dismiss');
    if (dismiss) {
      dismiss.addEventListener('click', () => {
        if (riskBannerSymbol) riskIgnored.set(`banner:${riskBannerSymbol}`, Date.now());
        hideRiskBanner();
      });
    }

    const closePos = $('risk-banner-close');
    if (closePos) {
      closePos.addEventListener('click', () => {
        const symbol = riskBannerSymbol;
        hideRiskBanner();
        if (!symbol) return;
        if (window.PulseTrade && window.PulseTrade.closePosition(symbol)) {
          toast(`تم إغلاق مركز ${symbol} لحماية رأس المال — رصيدك الآن ${fmt(account.usdt, 2)} USDT`, 'success');
        } else {
          toast(`مش قادرين نغلق ${symbol} دلوقتي — جرّب تاني`, 'error');
        }
      });
    }

    // Escape يقفل نافذة التحذير قبل ما يقفل شاشة التداول
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && riskPending) {
        event.preventDefault();
        event.stopPropagation();
        cancelRiskTrade();
      }
    }, true);

    window.setInterval(monitorOpenRisk, RISK_MONITOR_MS);
    monitorOpenRisk();
  }

  // توجيه الصفقة حسب مخاطرة المركز الحقيقية:
  // عالية → مراجعة/تحذير قبل التنفيذ · متوسطة/منخفضة → تنفيذ مباشر
  // (المخاطرة المتوسطة بتظهر كمعلومة هادئة في حاسبة الصفقة، مش كتحذير)
  function routeOrderByRisk(ctx) {
    const risk = positionRisk(ctx);
    ctx.positionRisk = risk;
    if (risk && risk.level === 'high') {
      beginTradeReview(ctx);
      return;
    }
    executeTradeNow(ctx);
  }

  const ORDER_KIND_LABEL = { buy_limit: 'Buy Limit', sell_limit: 'Sell Limit', buy_stop: 'Buy Stop', sell_stop: 'Sell Stop' };

  function orderKindOf(order) {
    if (!order) return 'buy_limit';
    if (order.kind && ORDER_KIND_LABEL[order.kind]) return order.kind;
    return `${order.side === 'sell' ? 'sell' : 'buy'}_${order.trigger === 'stop' ? 'stop' : 'limit'}`;
  }

  function orderLabel(order) {
    return ORDER_KIND_LABEL[orderKindOf(order)] || 'Pending';
  }

  function syncPendingHint() {
    const note = els['tv-pend-note'];
    const grp = els['tv-pend'];
    if (grp) grp.hidden = orderType !== 'pending';
    if (!note) return;
    note.hidden = orderType !== 'pending';
    if (orderType !== 'pending') return;
    const side = (els['tv-side'] && els['tv-side'].dataset.active) === 'sell' ? 'sell' : 'buy';
    const isStop = pendingTrigger === 'stop';
    const kind = `${side === 'buy' ? 'Buy' : 'Sell'} ${isStop ? 'Stop' : 'Limit'}`;
    const rule = side === 'buy'
      ? (isStop ? 'يتفعّل لما السعر يطلع فوق سعر التفعيل' : 'يتفعّل لما السعر ينزل تحت سعر التفعيل')
      : (isStop ? 'يتفعّل لما السعر ينزل تحت سعر التفعيل' : 'يتفعّل لما السعر يطلع فوق سعر التفعيل');
    note.textContent = `${kind} — ${rule} · ${isStop ? 'التنفيذ بسعر السوق لحظة التفعيل' : 'التنفيذ بسعر الأمر'}`;
  }

  function submitOrder() {
    const asset = currentAsset();
    if (!asset || asset.price == null) {
      toast('مفيش سعر متاح للأصل ده حالياً', 'error');
      return;
    }
    const ticker = String(asset.symbol).toUpperCase();
    const live = Number(asset.price);
    let amount = Number(els.amount.value);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast('اكتب الكمية الأول', 'error');
      els.amount.focus();
      return;
    }

    // حدود اللوت وقواعد العقد حسب نوع الأصل — مفيش تنفيذ خارج النطاق المسموح
    const spec = specFor(asset);
    const rawLot = qtyRound(amount) / spec.contract;
    if (rawLot < spec.minLot - 1e-9) {
      toast(`أقل حجم لوت مسموح لـ${spec.label} هو ${spec.minLot} لوت (≈ ${fmt(qtyFromLot(spec.minLot, spec), amountDecimals(live))} ${ticker})`, 'error');
      if (sizeMode === 'lot' && els['tv-lot']) els['tv-lot'].focus();
      else els.amount.focus();
      return;
    }
    if (rawLot > spec.maxLot + 1e-9) {
      toast(`أقصى حجم لوت مسموح لـ${spec.label} هو ${spec.maxLot} لوت — قلّل حجم الصفقة`, 'error');
      if (sizeMode === 'lot' && els['tv-lot']) els['tv-lot'].focus();
      return;
    }
    // نثبّت الحجم على شبكة اللوت المنفّذة — المعادلة موحدة 100%
    const lot = snapLot(rawLot, spec);
    amount = qtyFromLot(lot, spec);
    if (Math.abs(amount - Number(els.amount.value)) > 1e-9) els.amount.value = String(amount);
    const note = noteText(els['tv-note'] ? els['tv-note'].value : '');
    const lotMeta = { lot, contract: spec.contract, note };

    const isPending = orderType === 'pending';
    const pendingPrice = isPending ? Number(els.price.value) : null;
    if (isPending && (!Number.isFinite(pendingPrice) || pendingPrice <= 0)) {
      toast('اكتب سعر التفعيل للأمر المعلق', 'error');
      els.price.focus();
      return;
    }
    if (isPending) {
      const wrongSide = pendingTrigger === 'limit'
        ? (side === 'buy' ? pendingPrice >= live : pendingPrice <= live)
        : (side === 'buy' ? pendingPrice <= live : pendingPrice >= live);
      if (wrongSide) {
        toast(
          pendingTrigger === 'limit'
            ? (side === 'buy' ? 'Buy Limit لازم يكون أقل من السعر الحالي' : 'Sell Limit لازم يكون أعلى من السعر الحالي')
            : (side === 'buy' ? 'Buy Stop لازم يكون أعلى من السعر الحالي' : 'Sell Stop لازم يكون أقل من السعر الحالي'),
          'error'
        );
        els.price.focus();
        return;
      }
      const ownLev = Math.min(MAX_LEVERAGE, Math.max(1, Math.round(Number(leverage) || 1)));
      const pendingNeed = (amount * pendingPrice) / ownLev;
      if (side === 'buy' && pendingNeed * (1 + FEE_RATE) > account.usdt) {
        toast('الهامش المطلوب أكبر من رصيدك المتاح — قلّل الحجم أو زوّد الرافعة', 'error');
        return;
      }
      if (side === 'sell' && ownLev <= 1 && amount > (account.holdings[ticker] || 0)) {
        toast(`مفيش عندك ${ticker} كفاية للبيع — أو استخدم رافعة لفتح شورت`, 'error');
        return;
      }
      const kind = `${side === 'buy' ? 'buy' : 'sell'}_${pendingTrigger}`;
      routeOrderByRisk({ mode: 'pending', asset, side, amount, price: pendingPrice, limitPrice: pendingPrice, lev: leverage, kind, ...lotMeta });
      return;
    }

    // الوضع الحقيقي: أوامر سوق مباشرة على Binance Futures (مسار منفصل عن المحاكاة)
    if (realTrade) {
      submitRealOrder(asset, side, amount, leverage);
      return;
    }

    // تنفيذ فوري (سوقي) — التحذير يظهر فقط لو مخاطرة المركز عالية
    routeOrderByRisk({
      mode: 'fill',
      asset,
      side,
      amount,
      price: live,
      lev: leverage,
      type: 'market',
      duration: tradeDuration,
      ...lotMeta,
    });
  }

  function executeFill(asset, fillSide, amount, price, type, silentToast, lotMeta) {
    const ticker = String(asset.symbol).toUpperCase();
    const qty = qtyRound(amount);
    const execPrice = Number(price);
    const tradeSpec = specFor(asset);
    const tradeLot = lotMeta && lotMeta.lot != null ? Number(lotMeta.lot) : lotFixed(qty / tradeSpec.contract);
    const tradeContract = lotMeta && Number(lotMeta.contract) > 0 ? Number(lotMeta.contract) : tradeSpec.contract;
    if (!(qty > 0) || !(execPrice > 0)) {
      toast('بيانات الصفقة غير صالحة', 'error');
      return false;
    }
    const gross = qty * execPrice;
    const fee = money(gross * FEE_RATE);
    const cost = money(gross + fee);

    if (fillSide === 'buy') {
      if (cost > account.usdt + 1e-9) {
        toast('الرصيد التجريبي مش كافي — جرّب كمية أقل', 'error');
        return false;
      }
      account.usdt = money(account.usdt - cost);
      account.holdings[ticker] = qtyRound((account.holdings[ticker] || 0) + qty);
      const e = account.entries[ticker] || { qty: 0, cost: 0 };
      e.qty = qtyRound(e.qty + qty);
      e.cost = money(e.cost + cost);
      account.entries[ticker] = e;
    } else {
      if (qty > (account.holdings[ticker] || 0) + 1e-9) {
        toast(`مفيش عندك ${ticker} كفاية للبيع`, 'error');
        return false;
      }
      account.usdt = money(account.usdt + gross - fee);
      account.holdings[ticker] = qtyRound(Math.max(0, (account.holdings[ticker] || 0) - qty));
      const e = account.entries[ticker];
      if (e && e.qty > 0) {
        const avg = e.cost / e.qty;
        const sold = Math.min(qty, e.qty);
        e.qty = qtyRound(e.qty - sold);
        e.cost = money(Math.max(0, e.cost - avg * sold));
        if (e.qty < 1e-12) delete account.entries[ticker];
      }
      if (account.holdings[ticker] < 1e-12) delete account.holdings[ticker];
    }

    account.fills.unshift({
      symbol: ticker,
      side: fillSide,
      type,
      price: execPrice,
      amount: qty,
      lot: tradeLot,
      contract: tradeContract,
      total: money(gross),
      fee,
      note: noteText(lotMeta && lotMeta.note),
      ts: Date.now(),
    });
    if (account.fills.length > 60) account.fills.pop();

    saveAccount();
    renderWallet();
    renderDock();
    if (!silentToast) {
      // المحفظة التجريبية واحدة بالدولار الافتراضي USDT، فتفاصيل الرصيد دايمًا بـ USDT
      const quote = 'USDT';
      const label = pairLabel(asset);
      toast(
        fillSide === 'buy'
          ? `تم شراء ${fmt(qty, amountDecimals(execPrice))} ${label} — اتحسب عليك ${fmt(cost, 2)} ${quote} (شامل العمولة) · رصيدك الآن ${fmt(account.usdt, 2)} ${quote}`
          : `تم بيع ${fmt(qty, amountDecimals(execPrice))} ${label} — وصل لك ${fmt(money(gross - fee), 2)} ${quote} (بعد العمولة) · رصيدك الآن ${fmt(account.usdt, 2)} ${quote}`,
        fillSide === 'buy' ? 'success' : 'sell'
      );
    }
    return true;
  }

  /* ------------------------------------------------------------
     المراكز ذات الرافعة (Long / Short)
     - الهامش المحجوز = حجم المركز ÷ الرافعة
     - الربح = اتجاه × (الخروج − الدخول) × الكمية
     - عند الإغلاق: الرصيد += الهامش + الربح الإجمالي − عمولة الخروج
     ------------------------------------------------------------ */
  function openLeveraged(asset, tradeSide, amount, price, lev, type, lotMeta) {
    const ticker = String(asset.symbol).toUpperCase();
    const tradeSpec = specFor(asset);
    const tradeLot = lotMeta && lotMeta.lot != null ? Number(lotMeta.lot) : lotFixed(qtyRound(amount) / tradeSpec.contract);
    const qty = qtyRound(amount);
    const execPrice = Number(price);
    const useLev = Math.min(MAX_LEVERAGE, Math.max(1, Math.round(Number(lev) || 1)));
    if (!(qty > 0) || !(execPrice > 0)) return false;
    const m = pnlMath({ side: tradeSide, entry: execPrice, exit: execPrice, qty, leverage: useLev });
    const need = money(m.margin + m.feeOpen);
    if (need <= 0) return false;
    if (need > account.usdt + 1e-9) {
      toast(`الهامش المطلوب ${fmt(need, 2)} USDT أكبر من رصيدك المتاح`, 'error');
      return false;
    }
    if (!Array.isArray(account.leveraged)) account.leveraged = [];
    account.usdt = money(account.usdt - need);
    account.leveraged.push({
      id: 'p' + Date.now() + Math.floor(Math.random() * 1e3),
      key: asset.key,
      symbol: ticker,
      side: tradeSide === 'sell' ? 'sell' : 'buy',
      qty,
      lot: tradeLot,
      contract: tradeSpec.contract,
      entry: execPrice,
      leverage: useLev,
      margin: money(m.margin),
      feeOpen: money(m.feeOpen),
      type: type || 'market',
      note: noteText(lotMeta && lotMeta.note),
      ts: Date.now(),
    });
    saveAccount();
    renderWallet();
    renderDock();
    toast(
      `فتحت ${tradeSide === 'sell' ? 'شورت' : 'لونج'} ${pairLabel(asset)} برافعة ${useLev}x — حجم ${tradeLot.toFixed(2)} لوت · هامش محجوز ${fmt(need, 2)} USDT · تعرّض ${fmt(m.exposure, 2)} USDT`,
      'success'
    );
    return true;
  }

  function closeLeveraged(id, exitPrice, silentToast, reason) {
    if (!Array.isArray(account.leveraged)) return false;
    const idx = account.leveraged.findIndex((p) => p.id === id);
    if (idx < 0) return false;
    const p = account.leveraged[idx];
    const exit = Number(exitPrice) > 0 ? Number(exitPrice) : Number(p.entry);
    const m = pnlMath({ side: p.side, entry: p.entry, exit, qty: p.qty, leverage: p.leverage });
    const margin = money(p.margin);
    const feeOpen = money(p.feeOpen);
    let credit = money(margin + m.gross - m.feeClose);
    let net = money(m.gross - feeOpen - m.feeClose);
    let liquidated = false;
    if (margin + m.gross - m.feeClose < 0) {
      // تصفية: الخسارة أكبر من الهامش — يتحمّل الهامش + عمولة الدخول فقط
      credit = 0;
      net = money(-(margin + feeOpen));
      liquidated = true;
    }
    account.usdt = money(account.usdt + credit);
    account.leveraged.splice(idx, 1);
    pushClosed({
      symbol: p.symbol,
      side: p.side,
      amount: p.qty,
      entry: p.entry,
      exit,
      pnl: net,
      pct: liquidated ? -100 : margin > 0 ? pctRound((net / margin) * 100) : 0,
      leverage: p.leverage,
      margin,
      fees: money(feeOpen + m.feeClose),
      source: 'manual',
      note: noteText(p.note),
      ts: Date.now(),
    });
    saveAccount();
    renderWallet();
    renderDock();
    if (!silentToast) {
      const up = net >= 0;
      const roi = liquidated ? -100 : margin > 0 ? pctRound((net / margin) * 100) : 0;
      toast(
        `${reason === 'sl' ? 'ضرب وقف الخسارة · ' : reason === 'tp' ? 'تحقق الهدف · ' : ''}أغلقت ${p.side === 'sell' ? 'شورت' : 'لونج'} ${tickerLabel(p.symbol)}${liquidated ? ' (تصفية كاملة)' : ''} — ${up ? 'ربح' : 'خسارة'} ${up ? '+' : '−'}${fmt(Math.abs(net), 2)} USDT (${roi > 0 ? '+' : roi < 0 ? '−' : ''}${Math.abs(roi).toFixed(2)}% على الهامش) · رصيدك ${fmt(account.usdt, 2)} USDT`,
        up ? 'success' : 'sell'
      );
    }
    return true;
  }

  /* ------------------------------------------------------------
     الصفقات المؤقتة — إغلاق تلقائي بالوقت (Timed Trade Execution)
     - المؤقت بيبدأ لحظة التنفيذ، والعداد ظاهر على الصفقة النشطة
     - عند وصول العداد لصفر: إغلاق فوري بسعر السوق + تحديث الرصيد
     ------------------------------------------------------------ */
  function livePriceFor(p) {
    const asset = assets.get(p.key) || findAssetByTicker(p.symbol);
    const price = asset && asset.price != null ? Number(asset.price) : null;
    return price != null && Number.isFinite(price) && price > 0 ? price : null;
  }

  function selectDockTab(tab) {
    if (!modal) return;
    dockTab = tab;
    modal.querySelectorAll('[data-dock-tab]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.dockTab === tab);
    });
  }

  function openTimed(asset, tradeSide, amount, price, lev, type, durationMs, extras) {
    const ticker = String(asset.symbol).toUpperCase();
    const qty = qtyRound(amount);
    const execPrice = Number(price);
    const useLev = Math.min(MAX_LEVERAGE, Math.max(1, Math.round(Number(lev) || 1)));
    const dur = Math.max(5000, Math.min(300000, Math.round(Number(durationMs) || tradeDuration)));
    if (!(qty > 0) || !(execPrice > 0) || !(dur > 0)) return false;

    const m = pnlMath({ side: tradeSide, entry: execPrice, exit: execPrice, qty, leverage: useLev });
    const need = money(m.margin + m.feeOpen);
    if (need <= 0) return false;
    if (need > account.usdt + 1e-9) {
      toast(`الهامش المطلوب ${fmt(need, 2)} USDT أكبر من رصيدك المتاح`, 'error');
      return false;
    }

    const now = Date.now();
    const id = 't' + now + Math.floor(Math.random() * 1e3);
    account.usdt = money(account.usdt - need);
    if (!Array.isArray(account.timed)) account.timed = [];
    const pos = {
      id,
      key: asset.key,
      symbol: ticker,
      side: tradeSide === 'sell' ? 'sell' : 'buy',
      qty,
      entry: execPrice,
      leverage: useLev,
      margin: money(m.margin),
      feeOpen: money(m.feeOpen),
      type: type || 'market',
      duration: dur,
      endsAt: now + dur,
      ts: now,
    };
    if (extras && typeof extras === 'object') Object.assign(pos, extras);
    // اللوت محفوظ مع الصفقة حتى لو جت من مسار تاني (نسخ/مساعد)
    if (pos.lot == null) pos.lot = lotFixed(qty / specFor(asset).contract);
    if (!(Number(pos.contract) > 0)) pos.contract = specFor(asset).contract;
    pos.note = noteText(pos.note);
    account.timed.push(pos);

    saveAccount();
    renderWallet();
    selectDockTab('assets');
    renderDock();
    renderTimersBar();
    ensureTimedWatch();
    toast(
      `فتحت ${tradeSide === 'sell' ? 'شورت' : 'لونج'} ${pairLabel(asset)}${useLev > 1 ? ` ${useLev}x` : ''} بمدة ${durationLabel(dur)} — هامش ${fmt(need, 2)} USDT · هتتقفل تلقائيًا عند صفر`,
      'success'
    );
    return true;
  }

  function closeTimed(id, exitPrice, auto, reason) {
    if (!Array.isArray(account.timed)) return false;
    const idx = account.timed.findIndex((p) => p.id === id);
    if (idx < 0) return false;
    const p = account.timed[idx];
    const exit = Number(exitPrice) > 0 ? Number(exitPrice) : Number(p.entry);
    const m = pnlMath({ side: p.side, entry: p.entry, exit, qty: p.qty, leverage: p.leverage });
    const margin = money(p.margin);
    const feeOpen = money(p.feeOpen);
    let credit = money(margin + m.gross - m.feeClose);
    let net = money(m.gross - feeOpen - m.feeClose);
    let liquidated = false;
    if (margin + m.gross - m.feeClose < 0) {
      // تصفية: الخسارة أكبر من الهامش — يتحمّل الهامش + عمولة الدخول فقط
      credit = 0;
      net = money(-(margin + feeOpen));
      liquidated = true;
    }
    account.usdt = money(account.usdt + credit);
    account.timed.splice(idx, 1);
    const closeCode = reason === 'sl' ? 'sl' : reason === 'tp' ? 'tp' : auto ? 'time' : 'manual';
    pushClosed({
      symbol: p.symbol,
      side: p.side,
      amount: p.qty,
      entry: p.entry,
      exit,
      pnl: net,
      pct: liquidated ? -100 : margin > 0 ? pctRound((net / margin) * 100) : 0,
      leverage: p.leverage,
      margin,
      fees: money(feeOpen + m.feeClose),
      source: p.source === 'assistant' ? 'assistant' : 'manual',
      timed: true,
      reason: closeCode,
      note: noteText(p.note),
      ts: Date.now(),
    });
    saveAccount();
    renderWallet();
    renderDock();
    renderTimersBar();

    const roi = liquidated ? -100 : margin > 0 ? pctRound((net / margin) * 100) : 0;
    const up = net >= 0;
    const result = `${up ? 'ربح' : 'خسارة'} ${up ? '+' : '−'}${fmt(Math.abs(net), 2)} USDT (${roi > 0 ? '+' : roi < 0 ? '−' : ''}${Math.abs(roi).toFixed(2)}% على الهامش)${liquidated ? ' · تصفية كاملة' : ''}`;
    const title = closeCode === 'sl'
      ? `ضرب وقف الخسارة على ${tickerLabel(p.symbol)}`
      : closeCode === 'tp'
        ? `تحقق هدف ${tickerLabel(p.symbol)}`
        : auto
          ? `انتهى وقت صفقة ${tickerLabel(p.symbol)} (${durationLabel(p.duration)})`
          : `إغلاق مبكر لصفقة ${tickerLabel(p.symbol)}`;
    toast(
      `${title}${auto ? ' — إغلاق تلقائي' : ''}: ${result} · رصيدك ${fmt(account.usdt, 2)} USDT`,
      up ? 'success' : 'sell'
    );
    return true;
  }

  const fmtCountdown = (ms) => {
    const total = Math.max(0, Math.ceil(Number(ms) / 1000));
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  };

  function ensureTimedWatch() {
    if (timedWatchTimer) return;
    timedWatchTimer = window.setInterval(tickTimedTrades, 200);
  }

  function tickTimedTrades() {
    const rows = Array.isArray(account.timed) ? account.timed : [];
    const now = Date.now();
    for (const p of [...rows]) {
      const price = livePriceFor(p);
      if (price != null) {
        const dir = p.side === 'sell' ? -1 : 1;
        const sl = Number(p.slPrice) > 0 ? Number(p.slPrice) : 0;
        const tp = Number(p.tpPrice) > 0 ? Number(p.tpPrice) : 0;
        const hitSL = sl > 0 && (dir > 0 ? price <= sl : price >= sl);
        const hitTP = tp > 0 && (dir > 0 ? price >= tp : price <= tp);
        if (hitSL || hitTP) {
          closeTimed(p.id, price, true, hitSL ? 'sl' : 'tp');
          continue;
        }
      }
      if (now < Number(p.endsAt)) continue;
      // لو لسه مفيش سعر لحظي، نستنى لحظات قبل الرجوع لسعر الدخول
      if (price == null && now - Number(p.endsAt) < 5000) continue;
      closeTimed(p.id, price == null ? Number(p.entry) : price, true);
    }
    paintTimedCountdowns(now);
    if (!account.timed.length) {
      window.clearInterval(timedWatchTimer);
      timedWatchTimer = 0;
    }
  }

  function renderTimersBar() {
    const host = els['tv-timers'];
    if (!host) return;
    const rows = (Array.isArray(account.timed) ? account.timed : [])
      .slice()
      .sort((a, b) => Number(a.endsAt) - Number(b.endsAt));
    if (!rows.length) {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }
    host.hidden = false;
    host.innerHTML = rows.map((p) => `
      <span class="tv-timer" data-timer-id="${p.id}">
        <b>${p.symbol}</b>
        <span class="tv-timer__side ${p.side === 'sell' ? 'sell' : 'buy'}">${p.side === 'sell' ? 'شورت' : 'لونج'}${p.leverage > 1 ? ` ${p.leverage}x` : ''}</span>
        <span class="tv-timer__clock" data-timer-clock>--:--</span>
        <i class="tv-timer__bar"><span data-timer-bar></span></i>
      </span>`).join('');
    paintTimedCountdowns();
  }

  function paintTimedCountdowns(now = Date.now()) {
    if (!modal || modal.hidden) return;
    const rows = Array.isArray(account.timed) ? account.timed : [];
    const byId = new Map(rows.map((p) => [p.id, p]));

    modal.querySelectorAll('.tv-timer').forEach((node) => {
      const p = byId.get(node.dataset.timerId);
      if (!p) return;
      const total = Math.max(1, Number(p.duration) || 1);
      const left = Math.max(0, Number(p.endsAt) - now);
      const clock = node.querySelector('[data-timer-clock]');
      const bar = node.querySelector('[data-timer-bar]');
      if (clock) clock.textContent = fmtCountdown(left);
      if (bar) bar.style.width = `${Math.max(0, Math.min(100, (left / total) * 100))}%`;
      node.classList.toggle('is-critical', left <= 5000);
    });

    modal.querySelectorAll('[data-countdown]').forEach((node) => {
      const p = byId.get(node.dataset.countdown);
      if (!p) return;
      const total = Math.max(1, Number(p.duration) || 1);
      const left = Math.max(0, Number(p.endsAt) - now);
      const clock = node.querySelector('b');
      const bar = node.querySelector('i span');
      if (clock) clock.textContent = fmtCountdown(left);
      if (bar) bar.style.width = `${Math.max(0, Math.min(100, (left / total) * 100))}%`;
      node.classList.toggle('is-critical', left <= 5000);
    });
  }

  /* ------------------------------------------------------------
     تنفيذ الأوامر المعلقة عند تحرك السعر
     ------------------------------------------------------------ */
  function matchOpenOrders() {
    if (!account.orders.length) return;
    const remaining = [];
    let changed = false;
    for (const order of account.orders) {
      const asset = assets.get(order.key) || findAssetByTicker(order.symbol);
      const live = asset ? Number(asset.price) : null;
      const stop = orderKindOf(order).endsWith('_stop');
      const crossed = live != null && Number.isFinite(live) && (stop
        ? (order.side === 'buy' ? live >= Number(order.price) : live <= Number(order.price))
        : (order.side === 'buy' ? live <= Number(order.price) : live >= Number(order.price)));
      if (crossed && asset) {
        const fillAt = stop ? live : Number(order.price);
        const lev = Math.min(MAX_LEVERAGE, Math.max(1, Math.round(Number(order.lev) || 1)));
        const meta = { lot: order.lot, contract: order.contract, note: noteText(order.note) };
        const ok = lev > 1
          ? openLeveraged(asset, order.side, order.amount, fillAt, lev, 'market', meta)
          : executeFill(asset, order.side, order.amount, fillAt, 'market', false, meta);
        if (ok) {
          changed = true;
          toast(`✦ نُفّذ ${orderLabel(order)} على ${order.symbol} بسعر ${fmt(fillAt)}`, 'success');
          continue;
        }
      }
      remaining.push(order);
    }
    if (changed || remaining.length !== account.orders.length) {
      account.orders = remaining;
      saveAccount();
      renderDock();
      const count = $('tv-orders-count');
      if (count) count.textContent = String(account.orders.length);
    }
  }

  /* ------------------------------------------------------------
     الشريط السفلي
     ------------------------------------------------------------ */
  /* ------------------------------------------------------------
     التبديل السريع للأصول (Quick Asset Switcher · Ctrl+K)
     ------------------------------------------------------------ */
  let switchOpen = false;
  let switchIndex = 0;

  function switchRows(query) {
    const q = String(query || '').trim().toLowerCase();
    const rows = [];
    assets.forEach((a) => {
      if (!a || !a.key) return;
      const name = String(a.name || '').toLowerCase();
      const sym = String(a.symbol || a.key).toLowerCase();
      if (q && name.indexOf(q) === -1 && sym.indexOf(q) === -1) return;
      rows.push(a);
    });
    // ترتيب القائمة: الأصل المعروض أولاً ثم ترتيب السوق الأصلي (بدل الأبجدي)
    const order = new Map();
    let idx = 0;
    assets.forEach((a) => order.set(a.key, idx++));
    rows.sort((a, b) => {
      if (a.key === openKey && b.key !== openKey) return -1;
      if (b.key === openKey && a.key !== openKey) return 1;
      return (order.get(a.key) || 0) - (order.get(b.key) || 0);
    });
    return rows.slice(0, 60);
  }

  function renderSwitcher() {
    const host = els['tv-switch-list'];
    if (!host) return;
    const input = els['tv-switch-input'];
    const rows = switchRows(input ? input.value : '');
    if (!rows.length) {
      host.innerHTML = '<p class="tv-switch__empty">مفيش أصل مطابق للبحث</p>';
      return;
    }
    if (switchIndex > rows.length - 1) switchIndex = rows.length - 1;
    if (switchIndex < 0) switchIndex = 0;
    host.innerHTML = rows.map((a, i) => {
      const price = a.price == null ? null : Number(a.price);
      const pct = a.change_pct == null ? null : Number(a.change_pct);
      const cls = pct == null ? 'flat' : pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat';
      return `<button type="button" class="tv-switch__row${i === switchIndex ? ' is-active' : ''}${a.key === openKey ? ' is-current' : ''}" data-switch-key="${escAttr(a.key)}">
        <span class="tv-switch__pair"><b>${escAttr(pairLabel(a))}</b><small>${escAttr(a.name || String(a.symbol || ''))}</small></span>
        <span class="tv-switch__price">${price == null ? '—' : fmt(price)}</span>
        <span class="tv-switch__chg is-${cls}">${pct == null ? '—' : fmtPct(pct)}</span>
      </button>`;
    }).join('');
    host.querySelectorAll('[data-switch-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.switchKey;
        if (!key || !assets.has(key)) return;
        closeSwitcher();
        open(key);
        toast(`اتبدّل إلى ${pairLabel(assets.get(key))}`, 'info');
      });
    });
  }

  function openSwitcher() {
    if (!modal) return;
    switchOpen = true;
    switchIndex = 0;
    if (els['tv-switch']) els['tv-switch'].hidden = false;
    if (els['tv-switch-btn']) els['tv-switch-btn'].setAttribute('aria-expanded', 'true');
    if (els['tv-switch-input']) {
      els['tv-switch-input'].value = '';
      els['tv-switch-input'].focus();
    }
    renderSwitcher();
  }

  function closeSwitcher() {
    switchOpen = false;
    if (els['tv-switch']) els['tv-switch'].hidden = true;
    if (els['tv-switch-btn']) els['tv-switch-btn'].setAttribute('aria-expanded', 'false');
  }

  function bindSwitcher(node) {
    if (els['tv-switch-btn']) {
      els['tv-switch-btn'].addEventListener('click', () => {
        if (switchOpen) closeSwitcher();
        else openSwitcher();
      });
    }
    node.querySelectorAll('[data-switch-close]').forEach((b) => b.addEventListener('click', closeSwitcher));
    if (els['tv-switch-input']) {
      els['tv-switch-input'].addEventListener('input', () => {
        switchIndex = 0;
        renderSwitcher();
      });
    }
    document.addEventListener('keydown', (event) => {
      if (!modal || modal.hidden) return;
      const key = String(event.key || '').toLowerCase();
      if ((event.ctrlKey || event.metaKey) && key === 'k') {
        event.preventDefault();
        if (switchOpen) closeSwitcher();
        else openSwitcher();
        return;
      }
      if (!switchOpen) return;
      if (key === 'escape') {
        event.preventDefault();
        closeSwitcher();
      } else if (key === 'arrowdown' || key === 'arrowup') {
        event.preventDefault();
        switchIndex = Math.max(0, switchIndex + (key === 'arrowdown' ? 1 : -1));
        renderSwitcher();
      } else if (key === 'enter') {
        const active = els['tv-switch-list'] && els['tv-switch-list'].querySelector('.tv-switch__row.is-active');
        if (active) {
          event.preventDefault();
          active.click();
        }
      }
    });
  }

  /* ------------------------------------------------------------
     الإغلاق السريع للمراكز (Bulk Close)
     - إغلاق الرابحة فقط أو جميع الصفقات، مع تأكيد ضغطتين
     ------------------------------------------------------------ */
  let bulkArmed = { mode: '', at: 0 };

  function openPositionsWithPnl() {
    const list = [];
    Object.entries(account.holdings).forEach(([ticker, qty]) => {
      if (!(Number(qty) > 1e-12)) return;
      const asset = findAssetByTicker(ticker);
      const price = asset && asset.price != null ? Number(asset.price) : null;
      const entry = account.entries[ticker];
      const avg = entry && entry.qty > 0 ? entry.cost / entry.qty : null;
      const pnl = price != null && avg != null ? money((price - avg) * qty) : null;
      list.push({ kind: 'spot', ticker, qty, price, pnl });
    });
    (Array.isArray(account.leveraged) ? account.leveraged : []).forEach((p) => {
      const asset = assets.get(p.key) || findAssetByTicker(p.symbol);
      const price = asset && asset.price != null ? Number(asset.price) : Number(p.entry);
      const m = pnlMath({ side: p.side, entry: p.entry, exit: price, qty: p.qty, leverage: p.leverage });
      list.push({ kind: 'lev', id: p.id, ticker: p.symbol, price, pnl: money(m.gross - Number(p.feeOpen) - m.feeClose) });
    });
    (Array.isArray(account.timed) ? account.timed : []).forEach((p) => {
      const live = livePriceFor(p);
      const price = live == null ? Number(p.entry) : live;
      const m = pnlMath({ side: p.side, entry: p.entry, exit: price, qty: p.qty, leverage: p.leverage });
      list.push({ kind: 'timed', id: p.id, ticker: p.symbol, price, pnl: money(m.gross - Number(p.feeOpen) - m.feeClose) });
    });
    return list;
  }

  function bulkClose(mode) {
    const rows = openPositionsWithPnl();
    const target = rows.filter((r) => (mode === 'all' ? true : Number(r.pnl) > 0));
    if (!target.length) {
      toast(
        mode === 'all'
          ? 'مفيش صفقات مفتوحة تقفلها دلوقتي'
          : 'مفيش صفقات رابحة دلوقتي — استخدم «إغلاق جميع الصفقات» لو عايز تقفل الكل',
        'info'
      );
      return;
    }
    let closed = 0;
    target.forEach((row) => {
      if (row.kind === 'spot') {
        const asset = findAssetByTicker(row.ticker);
        const price = Number(row.price) || (asset ? Number(asset.price) : 0);
        if (price > 0 && executeFill(asset || { symbol: row.ticker }, 'sell', row.qty, price, 'market', true)) closed += 1;
      } else if (row.kind === 'lev') {
        if (closeLeveraged(row.id, row.price, true)) closed += 1;
      } else if (row.kind === 'timed') {
        if (closeTimed(row.id, row.price, false)) closed += 1;
      }
    });
    renderWallet();
    renderDock();
    renderTimersBar();
    if (modal) syncForm();
    toast(
      closed
        ? `تم إغلاق ${closed} ${closed === 1 ? 'صفقة' : 'صفقات'} — الرصيد والهامش والـ Equity اتحدثوا فورًا`
        : 'ماحصلش إغلاق — راجع الصفقات المفتوحة',
      closed ? 'success' : 'info'
    );
  }

  /* ------------------------------------------------------------
     شريط الهامش المؤسسي (Balance · Equity · Margin · Free · Level)
     ------------------------------------------------------------ */
  function marginMetrics() {
    const lev = Array.isArray(account.leveraged) ? account.leveraged : [];
    const timed = Array.isArray(account.timed) ? account.timed : [];
    let margin = 0;
    let floating = 0;
    [...lev, ...timed].forEach((p) => {
      margin += Number(p.margin) || 0;
      const price = livePriceFor(p);
      if (price == null) return;
      const m = pnlMath({ side: p.side, entry: p.entry, exit: price, qty: p.qty, leverage: p.leverage });
      floating += m.gross - Number(p.feeOpen) - m.feeClose;
    });
    Object.entries(account.holdings).forEach(([ticker, qty]) => {
      if (!(Number(qty) > 0)) return;
      const asset = findAssetByTicker(ticker);
      if (!asset || asset.price == null) return;
      const entry = account.entries[ticker];
      const avg = entry && entry.qty > 0 ? entry.cost / entry.qty : Number(asset.price);
      floating += (Number(asset.price) - avg) * Number(qty);
    });
    const marginUsed = money(margin);
    const floatingPnl = money(floating);
    const equity = money(account.usdt + marginUsed + floatingPnl);
    const free = money(equity - marginUsed);
    const level = marginUsed > 0 ? (equity / marginUsed) * 100 : null;
    return { balance: money(account.usdt), margin: marginUsed, floating: floatingPnl, equity, free, level };
  }

  // أقرب مركز للتصفية التقريبية (تحرك عكس الاتجاه بمقدار 1/الرافعة)
  function nearestToLiquidation() {
    const rows = [
      ...(Array.isArray(account.leveraged) ? account.leveraged : []),
      ...(Array.isArray(account.timed) ? account.timed : []),
    ];
    let best = null;
    rows.forEach((p) => {
      const price = livePriceFor(p);
      const entry = Number(p.entry) || 0;
      if (price == null || !entry) return;
      const lev = Math.max(1, Number(p.leverage) || 1);
      const dir = p.side === 'sell' ? -1 : 1;
      const liq = entry * (1 - dir / lev);
      const dist = Math.abs((price - liq) / price) * 100;
      if (!Number.isFinite(dist)) return;
      if (!best || dist < best.dist) {
        best = { symbol: tickerLabel(p.symbol), margin: Number(p.margin) || 0, dist };
      }
    });
    return best;
  }

  function updateMarginStrip() {
    const m = marginMetrics();
    const set = (id, text) => { const node = els[id]; if (node) node.textContent = text; };
    set('tv-strip-margin', `${fmt(m.margin, 2)}`);
    set('tv-strip-free', `${fmt(m.free, 2)}`);
    set('tv-strip-level', m.level == null ? '—' : `${fmt(m.level, 1)}%`);
    const levelNode = els['tv-strip-level'];
    if (levelNode) {
      levelNode.classList.toggle('is-warn', m.level != null && m.level < 200 && m.level >= 120);
      levelNode.classList.toggle('is-danger', m.level != null && m.level < 120);
    }
    const eqNode = els['tv-equity'];
    if (eqNode) {
      eqNode.classList.toggle('is-up', m.floating > 0);
      eqNode.classList.toggle('is-down', m.floating < 0);
    }

    // تنبيه مستوى الهامش: يظهر تلقائياً عند الوصول لمستويات حرجة
    const alertNode = els['tv-margin-alert'];
    if (alertNode) {
      const level = m.level;
      const danger = level != null && level < 120;
      const warn = level != null && level < 200 && !danger;
      if (!danger && !warn) {
        alertNode.hidden = true;
        alertNode.className = 'tv-margin-alert';
        alertNode.textContent = '';
      } else {
        const near = nearestToLiquidation();
        alertNode.hidden = false;
        alertNode.className = `tv-margin-alert ${danger ? 'is-danger' : 'is-warn'}`;
        alertNode.innerHTML = `<b>${danger ? '⚠ مستوى هامش حرج' : 'تنبيه مستوى الهامش'}</b>
          <span>المستوى <b>${fmt(level, 1)}%</b> · المحجوز <b>${fmt(m.margin, 2)}</b> · المتاح <b>${fmt(m.free, 2)}</b> USDT${near ? ` · أقرب مركز للتصفية: <b>${near.symbol}</b> (هامش ${fmt(near.margin, 2)} · مسافة ${near.dist.toFixed(2)}%)` : ''} — ${danger ? 'قلّل التعرض أو اقفل أضعف الصفقات قبل زيادة التراجع.' : 'راقب المراكز وخلّي الهامش المتاح آمن قبل زيادة التعرض.'}</span>`;
      }
    }
  }

  /* ------------------------------------------------------------
     حماية الصفقة: تأمين الدخول + الوقف المتحرك + SL/TP
     ------------------------------------------------------------ */
  function findPosition(kind, id) {
    const list = kind === 'timed' ? account.timed : account.leveraged;
    return (Array.isArray(list) ? list : []).find((p) => String(p.id) === String(id)) || null;
  }

  function openPnlOf(p, price) {
    const exit = price == null ? Number(p.entry) : price;
    const m = pnlMath({ side: p.side, entry: p.entry, exit, qty: p.qty, leverage: p.leverage });
    return money(m.gross - Number(p.feeOpen) - m.feeClose);
  }

  function armBreakEven(kind, id) {
    const p = findPosition(kind, id);
    if (!p) return;
    const price = livePriceFor(p);
    const entry = Number(p.entry);
    if (price == null) {
      toast('مفيش سعر لحظي دلوقتي — استنى تحديث السعر', 'info');
      return;
    }
    const dir = p.side === 'sell' ? -1 : 1;
    if (dir > 0 ? price <= entry : price >= entry) {
      toast('تأمين الدخول متاح لما الصفقة تكون في الربح — الوقف بيتحرك لصالحك فقط', 'info');
      return;
    }
    p.slPrice = money(entry);
    p.be = true;
    saveAccount();
    renderDock();
    drawOverlay();
    toast(`تم تأمين الدخول على ${tickerLabel(p.symbol)} — الوقف اتحول لسعر الدخول ${fmt(entry)}`, 'success');
  }

  function setTrailing(kind, id, pct) {
    const p = findPosition(kind, id);
    if (!p) return;
    p.trailPct = Math.max(0, Math.min(10, Number(pct) || 0));
    if (!(p.trailPct > 0)) p.bestPrice = 0;
    else if (!(Number(p.bestPrice) > 0)) p.bestPrice = Number(p.entry);
    saveAccount();
    renderDock();
    toast(
      p.trailPct > 0
        ? `الوقف المتحرك اتفعّل على ${tickerLabel(p.symbol)} بمسافة ${p.trailPct}% — بيتحرك مع الربح ويحجز الأرباح`
        : `الوقف المتحرك اتوقف على ${tickerLabel(p.symbol)}`,
      'info'
    );
  }

  function applyTrailing(p, price) {
    const pct = Number(p.trailPct) || 0;
    if (!(pct > 0) || price == null) return false;
    const dir = p.side === 'sell' ? -1 : 1;
    const entry = Number(p.entry) || 0;
    const best = Number(p.bestPrice) > 0 ? Number(p.bestPrice) : entry;
    let changed = false;
    if (dir > 0 && price > best) { p.bestPrice = price; changed = true; }
    if (dir < 0 && price < best) { p.bestPrice = price; changed = true; }
    const anchor = dir > 0 ? Math.max(Number(p.bestPrice) || entry, price) : Math.min(Number(p.bestPrice) || entry, price);
    const dist = (anchor * pct) / 100;
    const want = dir > 0 ? anchor - dist : anchor + dist;
    const cur = Number(p.slPrice) > 0 ? Number(p.slPrice) : 0;
    const better = dir > 0 ? want > cur : (cur === 0 || want < cur);
    if (better) {
      p.slPrice = money(want);
      p.trail = pct;
      changed = true;
    }
    return changed;
  }

  function guardPositions() {
    if (!modal || modal.hidden) return;
    let touched = false;
    const levRows = Array.isArray(account.leveraged) ? [...account.leveraged] : [];
    for (const p of levRows) {
      const price = livePriceFor(p);
      if (price == null) continue;
      if (applyTrailing(p, price)) touched = true;
      const dir = p.side === 'sell' ? -1 : 1;
      const sl = Number(p.slPrice) > 0 ? Number(p.slPrice) : 0;
      const tp = Number(p.tpPrice) > 0 ? Number(p.tpPrice) : 0;
      const hitSL = sl > 0 && (dir > 0 ? price <= sl : price >= sl);
      const hitTP = tp > 0 && (dir > 0 ? price >= tp : price <= tp);
      if (hitSL || hitTP) {
        closeLeveraged(p.id, price, false, hitSL ? 'sl' : 'tp');
        touched = true;
      }
    }
    const timedRows = Array.isArray(account.timed) ? account.timed : [];
    for (const p of timedRows) {
      const price = livePriceFor(p);
      if (price != null && applyTrailing(p, price)) touched = true;
    }
    if (touched) {
      saveAccount();
      renderDock();
      updateMarginStrip();
      drawOverlay();
    }
  }

  function applyLevelInputs(kind, id, slRaw, tpRaw) {
    const p = findPosition(kind, id);
    if (!p) return;
    const sl = slRaw === '' ? 0 : Number(slRaw);
    const tp = tpRaw === '' ? 0 : Number(tpRaw);
    if (slRaw !== '' && !(sl > 0)) { toast('سعر وقف الخسارة غير صالح', 'error'); return; }
    if (tpRaw !== '' && !(tp > 0)) { toast('سعر الهدف غير صالح', 'error'); return; }
    const live = livePriceFor(p);
    const dir = p.side === 'sell' ? -1 : 1;
    if (sl > 0 && live != null && (dir > 0 ? sl >= live : sl <= live)) {
      toast('وقف الخسارة لازم يكون في اتجاه المخاطرة (تحت السعر للشراء، فوقه للبيع)', 'error');
      return;
    }
    if (tp > 0 && live != null && (dir > 0 ? tp <= live : tp >= live)) {
      toast('الهدف لازم يكون في اتجاه الربح', 'error');
      return;
    }
    p.slPrice = sl > 0 ? money(sl) : 0;
    p.tpPrice = tp > 0 ? money(tp) : 0;
    saveAccount();
    renderDock();
    drawOverlay();
    updateMarginStrip();
    toast(`تم تحديث مستويات ${tickerLabel(p.symbol)} — الوقف والهدف اترسموا على الشارت`, 'success');
  }

  function setPositionLevel(kind, id, levelKind, price) {
    const p = findPosition(kind, id);
    if (!p) return;
    const live = livePriceFor(p);
    const dir = p.side === 'sell' ? -1 : 1;
    const level = money(Math.max(0, Number(price) || 0));
    if (!(level > 0)) return;
    if (live != null) {
      if (levelKind === 'sl' && (dir > 0 ? level >= live : level <= live)) {
        toast('وقف الخسارة لازم يكون تحت السعر للشراء / فوقه للبيع', 'error');
        return;
      }
      if (levelKind === 'tp' && (dir > 0 ? level <= live : level >= live)) {
        toast('الهدف لازم يكون في اتجاه الربح', 'error');
        return;
      }
    }
    p[levelKind === 'sl' ? 'slPrice' : 'tpPrice'] = level;
    saveAccount();
    renderDock();
    updateMarginStrip();
    drawOverlay();
    toast(`${levelKind === 'sl' ? 'وقف الخسارة' : 'الهدف'} على ${tickerLabel(p.symbol)} اتحفظ عند ${fmt(level)}`, 'success');
  }

  function trailSelectHtml(kind, p) {
    const val = Number(p.trailPct) || 0;
    const opts = [[0, 'تريلينج'], [0.5, '0.5%'], [1, '1%'], [2, '2%'], [3, '3%']];
    return `<select class="tv-trail" data-trail="${kind}:${p.id}" title="الوقف المتحرك — يتحرك مع الربح بمسافة ثابتة" aria-label="مسافة الوقف المتحرك">
      ${opts.map(([v, label]) => `<option value="${v}"${Math.abs(val - v) < 1e-9 ? ' selected' : ''}>${label}</option>`).join('')}
    </select>`;
  }

  function levelsRowHtml(kind, p, cols) {
    const sl = Number(p.slPrice) > 0 ? Number(p.slPrice) : null;
    const tp = Number(p.tpPrice) > 0 ? Number(p.tpPrice) : null;
    const dp = decimalsFor(Number(p.entry) || 1);
    const dir = p.side === 'sell' ? -1 : 1;
    const live = livePriceFor(p);
    const slTag = sl == null ? 'غير محدّد' : `${fmt(sl, dp)} · ${openPnlOf(p, sl) >= 0 ? '+' : '−'}${fmt(Math.abs(openPnlOf(p, sl)), 2)}`;
    const tpTag = tp == null ? 'غير محدّد' : `${fmt(tp, dp)} · ${openPnlOf(p, tp) >= 0 ? '+' : '−'}${fmt(Math.abs(openPnlOf(p, tp)), 2)}`;
    return `<tr class="tv-levels-row">
      <td colspan="${cols}">
        <span class="tv-lvl"><i>SL</i><input type="number" step="any" min="0" inputmode="decimal" data-sl="${kind}:${p.id}" value="${sl == null ? '' : sl.toFixed(dp)}" placeholder="وقف"></span>
        <span class="tv-lvl"><i>TP</i><input type="number" step="any" min="0" inputmode="decimal" data-tp="${kind}:${p.id}" value="${tp == null ? '' : tp.toFixed(dp)}" placeholder="هدف"></span>
        <button class="tv-lvl__apply" type="button" data-apply-levels="${kind}:${p.id}">تطبيق</button>
        <span class="tv-lvl__hint">${dir > 0 ? 'لونج' : 'شورت'}${live == null ? '' : ` · السعر ${fmt(live, dp)}`} · الوقف ${slTag} · الهدف ${tpTag}</span>
      </td>
    </tr>`;
  }

  function bindProtect(host) {
    host.querySelectorAll('[data-be]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [kind, id] = String(btn.dataset.be).split(':');
        armBreakEven(kind, id);
      });
    });
    host.querySelectorAll('[data-trail]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const [kind, id] = String(sel.dataset.trail).split(':');
        setTrailing(kind, id, Number(sel.value) || 0);
      });
    });
    host.querySelectorAll('[data-apply-levels]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [kind, id] = String(btn.dataset.applyLevels).split(':');
        const row = btn.closest('tr');
        if (!row) return;
        const slInput = row.querySelector(`[data-sl="${kind}:${id}"]`);
        const tpInput = row.querySelector(`[data-tp="${kind}:${id}"]`);
        applyLevelInputs(kind, id, slInput ? slInput.value.trim() : '', tpInput ? tpInput.value.trim() : '');
      });
    });
  }

  /* ------------------------------------------------------------
     خطوط الصفقات والأوامر على الشارت (Entry · SL · TP · Pending)
     ------------------------------------------------------------ */
  function tradeLinesForCurrent() {
    if (!openKey) return [];
    const out = [];
    const priceFor = (type, id, kind, fallback) => (
      levelDrag && String(levelDrag.type) === type && String(levelDrag.id) === String(id) && levelDrag.kind === kind
        ? levelDrag.price
        : fallback
    );
    const pushPos = (type, p) => {
      if (!p || p.key !== openKey) return;
      out.push({ type, kind: 'entry', pos: p, price: Number(p.entry) });
      const sl = Number(p.slPrice);
      const tp = Number(p.tpPrice);
      if (sl > 0) out.push({ type, kind: 'sl', pos: p, price: priceFor(type, p.id, 'sl', sl) });
      if (tp > 0) out.push({ type, kind: 'tp', pos: p, price: priceFor(type, p.id, 'tp', tp) });
    };
    (Array.isArray(account.leveraged) ? account.leveraged : []).forEach((p) => pushPos('lev', p));
    (Array.isArray(account.timed) ? account.timed : []).forEach((p) => pushPos('timed', p));
    (Array.isArray(account.orders) ? account.orders : []).forEach((o) => {
      if (o.key !== openKey) return;
      out.push({ type: 'order', kind: 'order', pos: o, price: Number(o.price), side: o.side, stop: orderKindOf(o).endsWith('_stop') });
    });
    return out;
  }

  function bindTradeLevelDrag() {
    const overlay = els['tv-draw-canvas'];
    const base = els['tv-canvas'];
    if (!overlay || !base || overlay.dataset.levelDrag === '1') return;
    overlay.dataset.levelDrag = '1';
    const geomNow = () => base._chartGeom;
    const yOf = (geom, price) => ((geom.max - price) / (geom.max - geom.min)) * geom.priceH;
    const localPos = (event) => {
      const rect = overlay.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    let drag = null;
    document.addEventListener('pointerdown', (event) => {
      if (chartMode !== 'local' || drawTool !== 'select' || !candles.length) return;
      if (event.target !== overlay) return;
      const geom = geomNow();
      if (!geom) return;
      const pos = localPos(event);
      if (pos.x > geom.plotW || pos.y > geom.priceH || pos.y < 0) return;
      const rows = tradeLinesForCurrent()
        .filter((l) => l.type !== 'order' && l.kind !== 'entry')
        .map((l) => ({ line: l, y: yOf(geom, l.price) }))
        .filter((row) => Math.abs(row.y - pos.y) <= 7)
        .sort((a, b) => Math.abs(a.y - pos.y) - Math.abs(b.y - pos.y));
      if (!rows.length) return;
      const line = rows[0].line;
      drag = { line, price: line.price };
      levelDrag = { type: line.type, id: line.pos.id, kind: line.kind, price: line.price };
      try { overlay.setPointerCapture(event.pointerId); } catch (e) { /* تجاهل */ }
      overlay.style.cursor = 'ns-resize';
      event.preventDefault();
      event.stopPropagation();
      drawOverlay();
    }, true);
    document.addEventListener('pointermove', (event) => {
      if (!drag) {
        if (chartMode === 'local' && drawTool === 'select' && event.target === overlay) {
          const geom = geomNow();
          if (!geom) return;
          const pos = localPos(event);
          const near = tradeLinesForCurrent()
            .filter((l) => l.type !== 'order' && l.kind !== 'entry')
            .some((l) => Math.abs(yOf(geom, l.price) - pos.y) <= 7);
          overlay.style.cursor = near ? 'ns-resize' : '';
        }
        return;
      }
      const geom = geomNow();
      if (!geom) return;
      const pos = localPos(event);
      const clamped = Math.max(0, Math.min(geom.priceH, pos.y));
      drag.price = geom.max - (clamped / geom.priceH) * (geom.max - geom.min);
      levelDrag.price = drag.price;
      event.preventDefault();
      drawOverlay();
    }, true);
    document.addEventListener('pointerup', () => {
      if (!drag) return;
      const done = drag;
      drag = null;
      levelDrag = null;
      overlay.style.cursor = '';
      setPositionLevel(done.line.type, done.line.pos.id, done.line.kind, done.price);
    }, true);
  }

  function renderDock() {
    const host = els['tv-dock-body'];
    if (!host) return;
    const count = $('tv-orders-count');
    if (count) count.textContent = String(account.orders.length);
    const realCount = $('tv-real-count');
    if (realCount) realCount.textContent = String(execPositions.length);

    if (dockTab === 'realtime') {
      const balHtml = execBalance && Number.isFinite(Number(execBalance.usdt))
        ? `<div class="tv-dock-head"><span>الرصيد المتاح (${execMode === 'testnet' ? 'Testnet' : 'حقيقي'})</span><b>${fmt(Number(execBalance.usdt), 2)} USDT</b></div>`
        : '';
      if (!execPositions.length) {
        host.innerHTML = balHtml + emptyDock(
          execMode === 'testnet'
            ? 'مفيش مراكز على Testnet — نفّذ أمر من الفورم وهيظهر هنا'
            : 'مفيش مراكز مفتوحة على Binance Futures حالياً'
        );
        return;
      }
      host.innerHTML = balHtml + `<div class="tv-dock-head"><span>مراكز Binance Futures</span><b>${execPositions.length} مفتوح</b></div>
        <table class="tv-table tv-table--lev"><thead><tr>
          <th>المركز</th><th>الكمية</th><th>الدخول</th><th>السعر الحالي</th><th>الرافعة</th><th>PnL</th><th></th>
        </tr></thead><tbody>${execPositions.map((p) => {
          const pnl = Number(p.pnl) || 0;
          const cls = pnl > 0 ? 'up' : pnl < 0 ? 'down' : 'flat';
          const base = String(p.symbol || '').replace(/USDT$/i, '');
          return `<tr>
            <td><b>${p.symbol}</b>
              <span class="tv-tag tv-tag--${p.side}">${p.side === 'sell' ? 'شورت' : 'لونج'}</span></td>
            <td>${fmt(p.qty, amountDecimals(p.entry || 1))}</td>
            <td>${fmt(p.entry)}</td>
            <td>${fmt(p.mark || p.entry)}</td>
            <td>${p.leverage}x</td>
            <td class="tv-pnl tv-pnl--${cls}">${pnl > 0 ? '+' : pnl < 0 ? '−' : ''}${fmt(Math.abs(pnl), 2)}</td>
            <td><button class="tv-cancel tv-cancel--close" type="button" data-close-real="${escAttr(base)}">إغلاق</button></td>
          </tr>`;
        }).join('')}</tbody></table>`;
      host.querySelectorAll('[data-close-real]').forEach((btn) => {
        btn.addEventListener('click', () => closeRealPosition(btn.dataset.closeReal));
      });
      return;
    }

    if (dockTab === 'orders') {
      if (!account.orders.length) {
        host.innerHTML = emptyDock('مفيش أوامر معلقة — اختر «أمر معلق» في فورم التنفيذ (Buy/Sell Limit أو Stop)');
        return;
      }
      host.innerHTML = `<table class="tv-table tv-table--orders"><thead><tr>
        <th>الوقت</th><th>الزوج</th><th>النوع</th><th>سعر التفعيل</th><th>الكمية</th><th>اللوت</th><th>الإجمالي</th><th></th>
      </tr></thead><tbody>${account.orders.map((o) => {
        const editing = orderEditId != null && Number(orderEditId) === Number(o.id);
        const kind = orderKindOf(o);
        const isStop = kind.endsWith('_stop');
        return `<tr${editing ? ' class="is-editing"' : ''}>
          <td>${clockTime(o.ts)}</td>
          <td><b>${tickerLabel(o.symbol)}</b>${noteTag(o.note)}</td>
          <td><span class="tv-tag tv-tag--${o.side}">${o.side === 'buy' ? 'شراء' : 'بيع'}</span> <span class="tv-tag ${isStop ? 'tv-tag--stop' : 'tv-tag--limit'}">${ORDER_KIND_LABEL[kind] || 'Limit'}</span>${Number(o.lev) > 1 ? ` <span class="tv-tag tv-tag--lev">${Number(o.lev)}x</span>` : ''}</td>
          <td>${editing
            ? `<input class="tv-order-edit" data-edit-price="${o.id}" type="number" step="any" min="0" value="${escAttr(String(o.price))}" aria-label="سعر التفعيل الجديد">`
            : fmt(o.price)}</td>
          <td>${fmt(o.amount, amountDecimals(o.price))}</td>
          <td>${lotCell(o)}</td>
          <td>${fmt(o.price * o.amount, 2)}</td>
          <td class="tv-order-actions">${editing
            ? `<button class="tv-cancel tv-cancel--save" type="button" data-save-order="${o.id}">حفظ</button><button class="tv-cancel" type="button" data-edit-cancel="1">رجوع</button>`
            : `<button class="tv-cancel" type="button" data-edit="${o.id}">تعديل</button><button class="tv-cancel" type="button" data-cancel="${o.id}">إلغاء</button>`}</td>
        </tr>`;
      }).join('')}</tbody></table>`;
      host.querySelectorAll('[data-cancel]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = Number(btn.dataset.cancel);
          account.orders = account.orders.filter((o) => Number(o.id) !== id);
          if (Number(orderEditId) === id) orderEditId = null;
          saveAccount();
          renderDock();
          drawOverlay();
          toast('تم إلغاء الأمر المعلق', 'info');
        });
      });
      host.querySelectorAll('[data-edit]').forEach((btn) => {
        btn.addEventListener('click', () => {
          orderEditId = Number(btn.dataset.edit);
          renderDock();
          const input = host.querySelector('[data-edit-price]');
          if (input) { input.focus(); input.select(); }
        });
      });
      host.querySelectorAll('[data-edit-cancel]').forEach((btn) => {
        btn.addEventListener('click', () => {
          orderEditId = null;
          renderDock();
        });
      });
      host.querySelectorAll('[data-save-order]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const order = account.orders.find((o) => Number(o.id) === Number(btn.dataset.saveOrder));
          const input = host.querySelector('[data-edit-price]');
          if (!order || !input) return;
          const price = Number(input.value);
          if (!(price > 0)) {
            toast('اكتب سعر تفعيل صحيح', 'error');
            input.focus();
            return;
          }
          const asset = assets.get(order.key) || findAssetByTicker(order.symbol);
          const live = asset ? Number(asset.price) : NaN;
          const stop = orderKindOf(order).endsWith('_stop');
          const bad = Number.isFinite(live) && (stop
            ? (order.side === 'buy' ? price <= live : price >= live)
            : (order.side === 'buy' ? price >= live : price <= live));
          if (bad) {
            toast(stop
              ? (order.side === 'buy' ? 'Buy Stop لازم يكون أعلى من السعر الحالي' : 'Sell Stop لازم يكون أقل من السعر الحالي')
              : (order.side === 'buy' ? 'Buy Limit لازم يكون أقل من السعر الحالي' : 'Sell Limit لازم يكون أعلى من السعر الحالي'), 'error');
            input.focus();
            return;
          }
          order.price = price;
          orderEditId = null;
          saveAccount();
          renderDock();
          drawOverlay();
          toast(`تم تعديل سعر التفعيل إلى ${fmt(price)}`, 'success');
        });
      });
      return;
    }

    if (dockTab === 'assets') {
      const rows = Object.entries(account.holdings).filter(([, qty]) => qty > 0);
      const levRows = Array.isArray(account.leveraged) ? account.leveraged : [];
      const timedRows = Array.isArray(account.timed) ? account.timed : [];
      if (!rows.length && !levRows.length && !timedRows.length) {
        host.innerHTML = emptyDock('محفظتك فاضية — نفّذ أول صفقة شراء من الفورم');
        renderTimersBar();
        return;
      }
      const spotHtml = rows.length ? `<table class="tv-table"><thead><tr>
        <th>الأصل</th><th>الكمية</th><th>سعر الدخول</th><th>السعر الحالي</th><th>القيمة (USDT)</th><th>الربح / الخسارة</th>
      </tr></thead><tbody>${rows.map(([ticker, qty]) => {
        const asset = findAssetByTicker(ticker);
        const price = asset && asset.price != null ? Number(asset.price) : null;
        const entry = account.entries[ticker];
        const avg = entry && entry.qty > 0 ? entry.cost / entry.qty : null;
        const value = price == null ? null : qty * price;
        const pnl = value == null || avg == null ? null : money(value - avg * qty);
        const pnlPct = pnl == null || !avg ? null : pctRound((pnl / (avg * qty)) * 100);
        const cls = pnl == null ? 'flat' : pnl > 0 ? 'up' : pnl < 0 ? 'down' : 'flat';
        return `<tr>
          <td><b>${ticker}</b>${asset ? ` <span class="tv-dock-name">${asset.name || ''}</span>` : ''}</td>
          <td>${fmt(qty, amountDecimals(price || 1))}</td>
          <td>${avg == null ? '—' : fmt(avg)}</td>
          <td>${price == null ? '—' : fmt(price)}</td>
          <td>${value == null ? '—' : fmt(value, 2)}</td>
          <td class="tv-pnl tv-pnl--${cls}">${pnl == null ? '—' : `${pnl > 0 ? '+' : pnl < 0 ? '−' : ''}${fmt(Math.abs(pnl), 2)} (${pnlPct > 0 ? '+' : pnlPct < 0 ? '−' : ''}${Math.abs(pnlPct).toFixed(2)}%)`}</td>
        </tr>`;
      }).join('')}</tbody></table>` : '';

      const levHtml = levRows.length ? `
        <div class="tv-dock-head"><span>مراكز الرافعة المالية</span><b>${levRows.length} مفتوح</b></div>
        <table class="tv-table tv-table--lev"><thead><tr>
          <th>المركز</th><th>الكمية</th><th>اللوت</th><th>الدخول</th><th>السعر الحالي</th><th>الهامش</th><th>PnL / ROI</th><th></th>
        </tr></thead><tbody>${levRows.map((p) => {
          const asset = assets.get(p.key);
          const price = asset && asset.price != null ? Number(asset.price) : null;
          const exit = price == null ? Number(p.entry) : price;
          const m = pnlMath({ side: p.side, entry: p.entry, exit, qty: p.qty, leverage: p.leverage });
          const margin = money(p.margin);
          const feeOpen = money(p.feeOpen);
          let net = money(m.gross - feeOpen - m.feeClose);
          let roi = margin > 0 ? (net / margin) * 100 : 0;
          if (margin + m.gross - m.feeClose < 0) {
            net = money(-(margin + feeOpen));
            roi = -100;
          }
          roi = pctRound(roi);
          const cls = net > 0 ? 'up' : net < 0 ? 'down' : 'flat';
          return `<tr>
            <td><b>${tickerLabel(p.symbol)}</b>
              <span class="tv-tag tv-tag--${p.side}">${p.side === 'sell' ? 'شورت' : 'لونج'}</span>
              <span class="tv-tag tv-tag--lev">${p.leverage}x</span>${noteTag(p.note)}</td>
            <td>${fmt(p.qty, amountDecimals(p.entry))}</td>
            <td>${lotCell(p)}</td>
            <td>${fmt(p.entry)}</td>
            <td>${price == null ? '—' : fmt(price)}</td>
            <td>${fmt(p.margin, 2)}</td>
            <td class="tv-pnl tv-pnl--${cls}">${net > 0 ? '+' : net < 0 ? '−' : ''}${fmt(Math.abs(net), 2)} <span class="tv-dock-sub">(${roi > 0 ? '+' : roi < 0 ? '−' : ''}${Math.abs(roi).toFixed(2)}%)</span></td>
            <td class="tv-protect">
              <button class="tv-be" type="button" data-be="lev:${p.id}" title="تأمين الدخول: نقل الوقف لسعر الدخول">تأمين</button>
              ${trailSelectHtml('lev', p)}
              <button class="tv-cancel tv-cancel--close" type="button" data-close-lev="${p.id}">إغلاق</button>
            </td>
          </tr>
          ${levelsRowHtml('lev', p, 8)}`;
        }).join('')}</tbody></table>` : '';

      const timedHtml = timedRows.length ? `
        <div class="tv-dock-head"><span>صفقات مؤقتة · إغلاق تلقائي</span><b>${timedRows.length} نشطة</b></div>
        <table class="tv-table tv-table--lev tv-table--timed"><thead><tr>
          <th>الصفقة</th><th>الكمية</th><th>اللوت</th><th>الدخول</th><th>السعر الحالي</th><th>الهامش</th><th>PnL / ROI</th><th>العداد</th><th></th>
        </tr></thead><tbody>${timedRows.map((p) => {
          const asset = assets.get(p.key) || findAssetByTicker(p.symbol);
          const price = livePriceFor(p);
          const exit = price == null ? Number(p.entry) : price;
          const m = pnlMath({ side: p.side, entry: p.entry, exit, qty: p.qty, leverage: p.leverage });
          const margin = money(p.margin);
          const feeOpen = money(p.feeOpen);
          let net = money(m.gross - feeOpen - m.feeClose);
          let roi = margin > 0 ? (net / margin) * 100 : 0;
          if (margin + m.gross - m.feeClose < 0) {
            net = money(-(margin + feeOpen));
            roi = -100;
          }
          roi = pctRound(roi);
          const cls = net > 0 ? 'up' : net < 0 ? 'down' : 'flat';
          const total = Math.max(1, Number(p.duration) || 1);
          const left = Math.max(0, Number(p.endsAt) - Date.now());
          return `<tr>
            <td><b>${tickerLabel(p.symbol)}</b>
              <span class="tv-tag tv-tag--${p.side}">${p.side === 'sell' ? 'شورت' : 'لونج'}</span>
              ${p.leverage > 1 ? `<span class="tv-tag tv-tag--lev">${p.leverage}x</span>` : ''}
              <span class="tv-tag tv-tag--timed">${durationLabel(p.duration)}</span>${noteTag(p.note)}</td>
            <td>${fmt(p.qty, amountDecimals(p.entry))}</td>
            <td>${lotCell(p)}</td>
            <td>${fmt(p.entry)}</td>
            <td>${price == null ? '—' : fmt(price)}</td>
            <td>${fmt(margin, 2)}</td>
            <td class="tv-pnl tv-pnl--${cls}">${net > 0 ? '+' : net < 0 ? '−' : ''}${fmt(Math.abs(net), 2)} <span class="tv-dock-sub">(${roi > 0 ? '+' : roi < 0 ? '−' : ''}${Math.abs(roi).toFixed(2)}%)</span></td>
            <td><span class="tv-countdown" data-countdown="${p.id}"><b>${fmtCountdown(left)}</b><i><span style="width:${(left / total) * 100}%"></span></i></span></td>
            <td class="tv-protect">
              <button class="tv-be" type="button" data-be="timed:${p.id}" title="تأمين الدخول: نقل الوقف لسعر الدخول">تأمين</button>
              ${trailSelectHtml('timed', p)}
              <button class="tv-cancel tv-cancel--close" type="button" data-close-timed="${p.id}">إغلاق</button>
            </td>
          </tr>
          ${levelsRowHtml('timed', p, 9)}`;
        }).join('')}</tbody></table>` : '';

      const bulk = openPositionsWithPnl();
      const winners = bulk.filter((p) => Number(p.pnl) > 0).length;
      const bulkHtml = bulk.length
        ? `<div class="tv-bulk">
            <span class="tv-bulk__label">إغلاق سريع</span>
            <button type="button" class="tv-bulk__btn" data-bulk="profit" data-bulk-label="إغلاق الرابحة فقط">إغلاق الرابحة فقط</button>
            <button type="button" class="tv-bulk__btn tv-bulk__btn--all" data-bulk="all" data-bulk-label="إغلاق جميع الصفقات">إغلاق جميع الصفقات</button>
            <span class="tv-bulk__hint">${winners} رابحة من ${bulk.length}</span>
          </div>`
        : '';
      host.innerHTML = bulkHtml + spotHtml + levHtml + timedHtml;
      host.querySelectorAll('[data-bulk]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const mode = btn.dataset.bulk === 'all' ? 'all' : 'profit';
          const now = Date.now();
          const armed = bulkArmed.mode === mode && now - bulkArmed.at < 4500;
          if (!armed) {
            bulkArmed = { mode, at: now };
            btn.classList.add('is-armed');
            btn.textContent = mode === 'all' ? 'متأكد؟ اضغط تاني لإغلاق الكل' : 'متأكد؟ اضغط تاني';
            window.setTimeout(() => {
              if (btn.isConnected) {
                btn.classList.remove('is-armed');
                btn.textContent = btn.dataset.bulkLabel || '';
              }
            }, 4500);
            return;
          }
          bulkArmed = { mode: '', at: 0 };
          bulkClose(mode);
        });
      });
      host.querySelectorAll('[data-close-lev]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.closeLev;
          const p = (account.leveraged || []).find((row) => row.id === id);
          if (!p) return;
          const asset = assets.get(p.key);
          const price = asset && asset.price != null ? Number(asset.price) : Number(p.entry);
          closeLeveraged(id, price);
        });
      });
      host.querySelectorAll('[data-close-timed]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.closeTimed;
          const p = (account.timed || []).find((row) => row.id === id);
          if (!p) return;
          const price = livePriceFor(p);
          closeTimed(id, price == null ? Number(p.entry) : price, false);
        });
      });
      bindProtect(host);
      renderTimersBar();
      paintTimedCountdowns();
      return;
    }

    if (dockTab === 'journal') {
      renderJournal();
      return;
    }

    // سجل الصفقات: نتائج الصفقات المغلقة (دخول/خروج/عمولة/صافي) + آخر العمليات المنفذة
    const closedLog = closedTrades().slice(-12).reverse();
    const fills = account.fills.slice(0, 20);
    if (!closedLog.length && !fills.length) {
      host.innerHTML = emptyDock('لسه مفيش صفقات منفذة');
      return;
    }
    const closedHtml = closedLog.length
      ? `<div class="tv-dock-head"><span>نتائج الصفقات المغلقة</span><b>${closedLog.length} صفقة</b></div>
        <table class="tv-table tv-table--closed"><thead><tr>
          <th>الوقت</th><th>الزوج</th><th>الدخول</th><th>الخروج</th><th>الكمية</th><th>العمولة</th><th>الصافي</th>
        </tr></thead><tbody>${closedLog.map((t) => {
          const net = Number(t.pnl) || 0;
          const cls = net > 0 ? 'up' : net < 0 ? 'down' : 'flat';
          const fees = Number(t.fees) || 0;
          return `<tr>
            <td>${clockTime(t.ts)}</td>
            <td><b>${tickerLabel(t.symbol)}</b> <span class="tv-tag tv-tag--${t.side}">${t.side === 'sell' ? 'بيع' : 'شراء'}</span>${noteTag(t.note)}</td>
            <td>${fmt(t.entry)}</td>
            <td>${fmt(t.exit)}</td>
            <td>${fmt(t.amount, amountDecimals(t.entry || 1))}</td>
            <td>${fees > 0 ? fmt(fees, 2) : '—'}</td>
            <td class="tv-pnl tv-pnl--${cls}">${net > 0 ? '+' : net < 0 ? '−' : ''}${fmt(Math.abs(net), 2)}</td>
          </tr>`;
        }).join('')}</tbody></table>`
      : '';
    const fillsHtml = fills.length
      ? `<div class="tv-dock-head"><span>آخر العمليات المنفذة</span><b>${account.fills.length} عملية</b></div>
        <table class="tv-table"><thead><tr>
          <th>الوقت</th><th>الزوج</th><th>النوع</th><th>السعر</th><th>الكمية</th><th>اللوت</th><th>الإجمالي</th><th>العمولة</th>
        </tr></thead><tbody>${fills.map((f) => `
          <tr>
            <td>${clockTime(f.ts)}</td>
            <td><b>${tickerLabel(f.symbol)}</b>${noteTag(f.note)}</td>
            <td><span class="tv-tag tv-tag--${f.side}">${f.side === 'buy' ? 'شراء' : 'بيع'}</span> <span class="tv-tag tv-tag--${f.type}">${f.type === 'market' ? 'Market' : 'Limit'}</span></td>
            <td>${fmt(f.price)}</td>
            <td>${fmt(f.amount, amountDecimals(f.price))}</td>
            <td>${lotCell(f)}</td>
            <td>${fmt(f.total, 2)}</td>
            <td>${fmt(f.fee, 2)}</td>
          </tr>`).join('')}</tbody></table>`
      : '';
    host.innerHTML = closedHtml + fillsHtml;
  }

  function emptyDock(message) {
    return `<div class="tv-empty-row">${message}</div>`;
  }

  /* ------------------------------------------------------------
     استقبال التحديثات اللحظية من الصفحة الرئيسية
     ------------------------------------------------------------ */
  function ingestSnapshot(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.assets)) return;

    const nextKeys = [];
    assets = new Map();
    snapshot.assets.forEach((asset) => {
      if (!asset || !asset.key) return;
      assets.set(asset.key, asset);
      nextKeys.push(asset.key);
    });

    const orderChanged = nextKeys.join('|') !== pairListKeys.join('|');
    pairListKeys = nextKeys;
    // فحص التنبيهات عمره ما يوقف تحديث الأسعار لو حصل خطأ غير متوقع
    try { checkPriceAlerts(); } catch (error) { /* تجاهل */ }

    if (!modal || modal.hidden) return;

    renderHead();
    renderWallet();
    if (orderChanged) renderMarkets();
    else updateMarketPrices();

    tickLastCandle(assets.get(openKey));
    syncForm();
    matchOpenOrders();
    // جدول «أصولي» بيتحدث لحظياً (القيمة والربح/الخسارة مع كل سعر جديد)
    if (dockTab === 'assets') renderDock();
    // شريط الهامش وخطوط الصفقة يتحدثوا مع كل سعر جديد
    if (modal && !modal.hidden) {
      updateMarginStrip();
      if (chartMode === 'local') drawOverlay();
    }
  }

  function updateMarketPrices() {
    const host = els['tv-pairs'];
    if (!host) return;
    host.querySelectorAll('.tv-pair').forEach((row) => {
      const asset = assets.get(row.dataset.key);
      if (!asset) return;
      const priceNode = row.querySelector('.tv-pair__price');
      const chgNode = row.querySelector('.tv-pair__chg');
      const price = asset.price == null ? null : Number(asset.price);
      const pct = asset.change_pct == null ? null : Number(asset.change_pct);
      if (priceNode) priceNode.textContent = price == null ? '—' : fmt(price);
      if (chgNode) {
        chgNode.textContent = pct == null ? '—' : fmtPct(pct);
        chgNode.className = `tv-pair__chg ${pct == null ? 'flat' : pct >= 0 ? 'up' : 'down'}`;
      }
    });
  }

  window.addEventListener('pulse:snapshot', (event) => ingestSnapshot(event.detail));
  bindRiskUi();
  // صفقات مؤقتة محفوظة من جلسة سابقة: نكمّل عدّادها ونقفلها في وقتها
  if (Array.isArray(account.timed) && account.timed.length) ensureTimedWatch();
  // المتصفح بيبطّئ المؤقتات في الخلفية — عند الرجوع نقفل اللي وقته خلص فورًا
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Array.isArray(account.timed) && account.timed.length) tickTimedTrades();
  });

  // شارة المحفظة في الشريط العلوي — تتفعّل أول ما الصفحة تجهز
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { initWalletChip(); initWalletModal(); });
  } else {
    initWalletChip();
    initWalletModal();
  }

  /* ------------------------------------------------------------
     الواجهة العامة
     ------------------------------------------------------------ */
  window.PulseTrade = {
    open,
    close,
    openWallet: openWalletModal,
    ingest: ingestSnapshot,
    // ضبط اتجاه الصفقة (شراء/بيع) من برّه — يستخدمه زر "جرّب الفكرة على الشارت"
    setSide(side) {
      if (!modal) return false;
      const host = els && els['tv-side'];
      if (!host) return false;
      const wanted = side === 'sell' ? 'sell' : 'buy';
      const btn = host.querySelector(`button[data-side="${wanted}"]`);
      if (!btn) return false;
      btn.click();
      return true;
    },
    // وضع التنفيذ الحقيقي — بتضبطه لوحة الإدارة (app.js)
    setExecMode,
    isRealTrade: () => realTrade,
    getExecBalance: () => execBalance,
    getExecPositions: () => execPositions,
    refreshExecPositions: (silent) => loadExecPositions(silent !== false),
    // واجهة المحفظة المشتركة — يستخدمها بوت التداول الآلي من غير ما يلمس الحالة مباشرة
    getUsdt: () => account.usdt,
    spendUsdt(amount) {
      const amt = money(amount);
      if (!(amt > 0) || amt > account.usdt + 1e-9) return false;
      account.usdt = money(account.usdt - amt);
      saveAccount();
      if (modal) renderWallet();
      return true;
    },
    addUsdt(amount) {
      const amt = money(amount);
      if (!(amt > 0)) return false;
      account.usdt = money(account.usdt + amt);
      saveAccount();
      if (modal) renderWallet();
      return true;
    },
    // مزامنة رصيد المحفظة التجريبية مع رصيد حقيقي (وضع المالك)
    setUsdt(amount) {
      const amt = money(amount);
      if (!Number.isFinite(amt) || amt < 0) return false;
      account.usdt = amt;
      saveAccount();
      if (modal) renderWallet();
      return true;
    },
    // إعادة ضبط الحساب التجريبي بالكامل إلى 10,000 USDT ومسح الصفقات
    resetDemo() {
      account = freshAccount(START_USDT, account.uid);
      saveAccount();
      if (modal) { renderWallet(); renderDock(); renderTimersBar(); syncForm(); }
      return { usdt: account.usdt };
    },
    // تسجيل صفقة منتهية أُغلقت خارج دفتر الـ fills (بوت / نسخ / إغلاق تلقائي)
    recordClosedTrade(trade) {
      if (!trade) return false;
      const entry = Number(trade.entry);
      const exit = Number(trade.exit);
      const pnl = Number(trade.pnl);
      if (!(entry > 0) || !(exit > 0) || !Number.isFinite(pnl)) return false;
      pushClosed({
        symbol: trade.symbol,
        side: trade.side,
        amount: trade.amount,
        entry,
        exit,
        pnl,
        pct: Number.isFinite(Number(trade.pct)) ? Number(trade.pct) : (trade.side === 'sell' ? -1 : 1) * (exit - entry) / entry * 100,
        leverage: trade.leverage,
        margin: trade.margin,
        source: trade.source,
        ts: trade.ts,
      });
      saveAccount();
      return true;
    },
    // تنفيذ خطة من المساعد الذكي: صفقة سوق مؤقتة بهدف ووقف خسارة على محفظة الحساب
    executeAIPlan(plan) {
      if (!plan || (!plan.symbol && !plan.key)) return { ok: false, reason: 'invalid', message: 'خطة الصفقة غير مكتملة.' };
      const asset = (plan.key && assets.get(String(plan.key))) || findAssetByTicker(plan.symbol);
      if (!asset) return { ok: false, reason: 'asset', message: 'الأصل مش موجود في بيانات السوق دلوقتي.' };
      const price = Number(asset.price);
      if (!(price > 0)) return { ok: false, reason: 'asset', message: 'مفيش سعر لحظي للأصل ده دلوقتي.' };
      const balance = Number(account.usdt);
      if (!(balance >= 10)) {
        return { ok: false, reason: 'balance', message: `الرصيد المتاح ${fmt(balance, 2)} USDT — محتاج 10 USDT على الأقل.` };
      }
      const side = plan.side === 'sell' ? 'sell' : 'buy';
      const dir = side === 'buy' ? 1 : -1;
      const useLev = Math.min(MAX_LEVERAGE, Math.max(1, Math.round(Number(plan.leverage) || 1)));
      const slPct = Math.min(6, Math.max(0.2, Number(plan.slPct) || 1.8));
      const tpPct = Math.min(12, Math.max(0.4, Number(plan.tpPct) || slPct * 1.8));
      const planSl = Number(plan.slPrice) || 0;
      const planTp = Number(plan.tpPrice) || 0;
      if (planSl > 0 && (dir > 0 ? price <= planSl : price >= planSl)) {
        return { ok: false, reason: 'stale', message: 'السعر وصل منطقة وقف الخسارة بعد التحليل — اطلب تحليل جديد بدل ما تدخل متأخر.' };
      }
      if (planTp > 0 && (dir > 0 ? price >= planTp : price <= planTp)) {
        return { ok: false, reason: 'stale', message: 'السعر وصل هدف التحليل بالفعل — فرصة الدخول دي اتأخرت.' };
      }
      const riskPct = Math.min(2, Math.max(0.2, Number(plan.riskPct) || 1));
      let notional = Number(plan.notional) > 0 ? Number(plan.notional) : (balance * riskPct / 100) / (slPct / 100);
      notional = money(Math.min(notional, balance * 0.9, balance - 5));
      if (!(notional >= 10)) {
        return { ok: false, reason: 'balance', message: 'حجم الصفقة المقترح صغير جدًا بالنسبة للرصيد الحالي.' };
      }
      const qty = qtyRound(notional / price);
      if (!(qty > 0)) return { ok: false, reason: 'size', message: 'تعذّر حساب كمية الصفقة.' };
      const duration = Math.max(5000, Math.min(300000, Math.round(Number(plan.duration) || 60000)));
      const slPrice = Number((price * (1 - dir * slPct / 100)).toPrecision(10));
      const tpPrice = Number((price * (1 + dir * tpPct / 100)).toPrecision(10));
      const filled = openTimed(asset, side, qty, price, useLev, 'market', duration, {
        slPct,
        tpPct,
        slPrice,
        tpPrice,
        source: 'assistant',
        riskPct,
        planId: plan.id || null,
      });
      if (!filled) {
        return { ok: false, reason: 'engine', message: 'محرك التداول رفض الأمر — راجع الرصيد أو الكمية.' };
      }
      renderTimersBar();
      renderDock();
      return {
        ok: true,
        symbol: plan.symbol,
        side,
        sideText: side === 'sell' ? 'بيع' : 'شراء',
        price,
        priceText: fmt(price),
        qty,
        notional: money(qty * price),
        slPrice,
        slText: fmt(slPrice),
        tpPrice,
        tpText: fmt(tpPrice),
        duration,
        durationText: durationLabel(duration),
      };
    },
    getPositions() {
      return Object.entries(account.entries)
        .filter(([, e]) => e && e.qty > 1e-12)
        .map(([symbol, e]) => ({ symbol, side: 'buy', qty: e.qty, entry: e.cost / e.qty, source: 'user' }));
    },
    // إحصائيات جاهزة لملف المتداول ونظام الإنجازات
    getStats() {
      const trades = closedTrades();
      let wins = 0;
      let losses = 0;
      let profit = 0;
      let loss = 0;
      let streak = 0;
      let bestWin = 0;
      for (const t of trades) {
        if (t.pnl > 1e-9) {
          wins += 1;
          profit += t.pnl;
          streak += 1;
          if (t.pnl > bestWin) bestWin = t.pnl;
        } else if (t.pnl < -1e-9) {
          losses += 1;
          loss += Math.abs(t.pnl);
          streak = 0;
        }
      }
      return {
        closed: trades.length,
        wins,
        losses,
        profit: money(profit),
        loss: money(loss),
        net: money(profit - loss),
        bestWin: money(bestWin),
        streak,
        usdt: money(account.usdt),
        positions: Object.values(account.holdings).filter((q) => q > 1e-12).length
          + (Array.isArray(account.leveraged) ? account.leveraged.length : 0)
          + (Array.isArray(account.timed) ? account.timed.length : 0),
        leveraged: Array.isArray(account.leveraged) ? account.leveraged.length : 0,
        timed: Array.isArray(account.timed) ? account.timed.length : 0,
        fills: Array.isArray(account.fills) ? account.fills.length : 0,
      };
    },
    closePosition(symbol) {
      const ticker = String(symbol).toUpperCase();
      const qty = account.holdings[ticker] || 0;
      if (!(qty > 1e-12)) return false;
      const asset = findAssetByTicker(ticker);
      const price = asset && Number(asset.price) > 0 ? Number(asset.price) : (account.entries[ticker] ? account.entries[ticker].cost / account.entries[ticker].qty : 0);
      if (!(price > 0)) return false;
      return executeFill(asset || { symbol: ticker }, 'sell', qty, price, 'market', true);
    },
  };
})();
