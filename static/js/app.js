/* ============================================================
   BallourTrade — الواجهة التفاعلية
   تحديث لحظي عبر SSE + تحديث دوري احتياطي
   ============================================================ */
(() => {
  'use strict';

  const BOOT = window.__BOOT__ || { assets: [], interval: 20, version: 0 };
  const $ = (selector, root = document) => root.querySelector(selector);

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const state = {
    assets: new Map(),
    cards: new Map(),
    order: [],
    filter: 'all',
    query: '',
    sort: 'default',
    interval: Number(BOOT.interval) || 5,
    cryptoInterval: Number(BOOT.crypto_interval) || 2,
    updatedTs: BOOT.updated_ts || null,
    stocksUpdatedTs: BOOT.stocks_updated_ts || null,
    cryptoUpdatedTs: BOOT.crypto_updated_ts || null,
    version: BOOT.version || 0,
    refreshing: false,
    tickerSignature: null,
    tickerRefs: new Map(),
    gbarBuilt: false,
    view: 'markets',
    connection: 'connecting',
  };

  /* ------------------------------------------------------------
     أدوات التنسيق
     ------------------------------------------------------------ */
  const numFormatters = new Map();
  function nf(digits) {
    if (!numFormatters.has(digits)) {
      numFormatters.set(
        digits,
        new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
      );
    }
    return numFormatters.get(digits);
  }

  function decimalsFor(value) {
    const abs = Math.abs(value);
    if (abs >= 1) return 2;
    if (abs >= 0.01) return 4;
    if (abs >= 0.0001) return 6;
    return 8;
  }

  function fmtNum(value, digits) {
    if (value == null || !Number.isFinite(Number(value))) return '—';
    return nf(digits == null ? decimalsFor(value) : digits).format(Number(value));
  }

  function fmtPct(value) {
    if (value == null || !Number.isFinite(Number(value))) return '—';
    return `${Number(value) >= 0 ? '+' : '−'}${Math.abs(Number(value)).toFixed(2)}%`;
  }

  function direction(value) {
    if (value == null || !Number.isFinite(Number(value)) || Number(value) === 0) return 'flat';
    return Number(value) > 0 ? 'up' : 'down';
  }

  const esc = (value) =>
    String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

  /* ------------------------------------------------------------
     محرك الصوت — نغمات خفيفة عند تنفيذ الأوامر والتنبيهات
     حالة الكتم محفوظة في localStorage (مفعّل افتراضياً)
     ------------------------------------------------------------ */
  const PulseSound = (() => {
    const KEY = 'pulselive.sound.v1';
    let enabled = true;
    try { enabled = localStorage.getItem(KEY) !== 'off'; } catch (error) { /* تجاهل */ }
    let ctx = null;
    const listeners = new Set();

    function ensureCtx() {
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        try { ctx = new AC(); } catch (error) { return null; }
      }
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    }

    function tone(freq, start, dur, type = 'sine', peak = 0.16) {
      const c = ensureCtx();
      if (!c) return;
      const t = c.currentTime + start;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(peak, t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(gain).connect(c.destination);
      osc.start(t);
      osc.stop(t + dur + 0.05);
    }

    function play(kind) {
      if (!enabled) return;
      if (kind === 'success') {        // شراء: نغمة صاعدة
        tone(659.25, 0, 0.18); tone(987.77, 0.09, 0.24);
      } else if (kind === 'sell') {    // بيع: نغمة هابطة
        tone(587.33, 0, 0.18); tone(440.0, 0.09, 0.26);
      } else if (kind === 'alert') {   // تنبيه سعر: نغمة ذهبية قصيرة
        tone(880.0, 0, 0.14, 'sine', 0.12); tone(1174.66, 0.12, 0.22, 'sine', 0.1);
      } else if (kind === 'error') {   // خطأ: نغمة منخفضة قصيرة
        tone(196.0, 0, 0.2, 'triangle', 0.12); tone(146.83, 0.1, 0.26, 'triangle', 0.1);
      } else {                         // معلومة: نقرة خفيفة
        tone(880.0, 0, 0.12, 'sine', 0.09);
      }
    }

    function set(on) {
      enabled = !!on;
      try { localStorage.setItem(KEY, enabled ? 'on' : 'off'); } catch (error) { /* تجاهل */ }
      if (enabled) ensureCtx();
      listeners.forEach((fn) => fn(enabled));
    }

    return {
      play,
      set,
      toggle: () => set(!enabled),
      isOn: () => enabled,
      onChange(fn) { listeners.add(fn); fn(enabled); return () => listeners.delete(fn); },
    };
  })();
  window.PulseSound = PulseSound;

  function timeAgo(ts) {
    if (!ts) return '—';
    const seconds = Math.max(0, Math.round((Date.now() - ts * 1000) / 1000));
    if (seconds < 4) return 'الآن';
    if (seconds < 60) return `قبل ${seconds} ث`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `قبل ${minutes} د`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `قبل ${hours} س`;
    return `قبل ${Math.floor(hours / 24)} يوم`;
  }

  /* ------------------------------------------------------------
     رسم المنحنى (Sparkline)
     ------------------------------------------------------------ */
  function smoothPath(points) {
    if (!points.length) return '';
    if (points.length < 3) {
      return points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(' ');
    }
    let path = `M ${points[0][0].toFixed(2)} ${points[0][1].toFixed(2)}`;
    for (let i = 0; i < points.length - 1; i += 1) {
      const p0 = points[i - 1] || points[i];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[i + 2] || p2;
      const c1x = p1[0] + (p2[0] - p0[0]) / 6;
      const c1y = p1[1] + (p2[1] - p0[1]) / 6;
      const c2x = p2[0] - (p3[0] - p1[0]) / 6;
      const c2y = p2[1] - (p3[1] - p1[1]) / 6;
      path += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p2[0].toFixed(2)} ${p2[1].toFixed(2)}`;
    }
    return path;
  }

  function renderSpark(container, values, trend) {
    const series = Array.isArray(values) ? values.filter((v) => Number.isFinite(Number(v))) : [];
    const signature =
      series.length >= 2 ? `${series.length}|${series[0]}|${series[series.length - 1]}` : 'empty';
    if (container.dataset.sig === signature) return;
    container.dataset.sig = signature;

    if (series.length < 2) {
      container.innerHTML = '<div class="spark__empty">لا يوجد رسم بياني</div>';
      return;
    }

    const W = 300;
    const H = 64;
    const padY = 7;
    const min = Math.min(...series);
    const max = Math.max(...series);
    const span = max - min || Math.abs(max) || 1;
    const points = series.map((value, index) => [
      (index / (series.length - 1)) * W,
      padY + (1 - (value - min) / span) * (H - padY * 2),
    ]);

    const line = smoothPath(points);
    const area = `${line} L ${W} ${H} L 0 ${H} Z`;
    const color = trend === 'down' ? '#f6465d' : '#0ecb81';
    const gid = `spark-${String(container.dataset.gid || 'x')}`;
    const last = points[points.length - 1];

    container.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${color}" stop-opacity="0.32" />
            <stop offset="100%" stop-color="${color}" stop-opacity="0" />
          </linearGradient>
        </defs>
        <path d="${area}" fill="url(#${gid})" />
        <path d="${line}" fill="none" stroke="${color}" stroke-width="2"
              stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
        <circle cx="${last[0].toFixed(2)}" cy="${last[1].toFixed(2)}" r="2.6" fill="${color}" />
      </svg>`;
  }

  /* ------------------------------------------------------------
     البطاقات
     ------------------------------------------------------------ */
  const CARD_TEMPLATE = `
    <div class="card__glow"></div>
    <div class="card__head">
      <div class="avatar" data-ref="avatar"></div>
      <div class="card__ident">
        <h3 class="card__name" data-ref="name">—</h3>
        <p class="card__sub">
          <span class="sym" data-ref="symbol">—</span>
          <span class="sep">·</span>
          <span class="ex" data-ref="exchange"></span>
        </p>
      </div>
      <button class="card__remove" type="button" data-ref="remove" aria-label="إزالة من المتابعة" title="إزالة من المتابعة">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      </button>
    </div>
    <div class="card__price">
      <span class="price" data-ref="price">—</span>
      <span class="currency" data-ref="currency">USD</span>
    </div>
    <div class="card__delta">
      <span class="chip chip--flat" data-ref="chip">—</span>
      <span class="delta-abs" data-ref="abs"></span>
    </div>
    <div class="spark" data-ref="spark"></div>
    <div class="range" data-ref="range" hidden>
      <div class="range__bar"><span class="range__marker" data-ref="marker"></span></div>
      <div class="range__labels">
        <small data-ref="low"></small>
        <small data-ref="high"></small>
      </div>
    </div>
    <footer class="card__foot">
      <span class="card__time" data-ref="time">—</span>
      <span class="badge badge--pending" data-ref="state">جارٍ التحميل</span>
    </footer>`;

  function createCard(asset) {
    const el = document.createElement('article');
    el.className = 'card';
    el.dataset.key = asset.key;
    el.dataset.kind = asset.kind;
    el.innerHTML = CARD_TEMPLATE;

    const refs = {};
    el.querySelectorAll('[data-ref]').forEach((node) => {
      refs[node.dataset.ref] = node;
    });
    refs.spark.dataset.gid = String(asset.key).replace(/[^a-z0-9]/gi, '') || 'card';
    refs.remove.addEventListener('click', (event) => {
      event.stopPropagation();
      removeAsset(asset.key);
    });
    // فتح شاشة التداول عند الضغط على الكارت
    el.addEventListener('click', () => {
      if (window.PulseTrade) PulseTrade.open(asset.key);
    });

    const card = { el, refs, lastPrice: null, raf: 0, flashTimer: 0, lastFlashAt: 0 };
    el.style.animationDelay = `${Math.min(state.cards.size * 45, 450)}ms`;
    return card;
  }

  // لوجوهات الأصول الحقيقية من غير أي حروف مختصرة: العملات (CoinGecko ← CoinCap ← CryptoIcons)،
  // الأسهم (لوجو الشركة من FMP)، والسلع إيموجي مميز. لو كل المصادر فشلت تظهر أيقونة محايدة.
  const AVATAR_COMMODITY_ICONS = {
    'GC=F': '🥇', 'SI=F': '🥈', 'CL=F': '🛢️', 'NG=F': '🔥', 'BZ=F': '🛢️',
    'HG=F': '🟠', 'PL=F': '⚪', 'PA=F': '🔘', 'HO=F': '🛢️', 'RB=F': '⛽',
    'ZC=F': '🌽', 'ZW=F': '🌾', 'ZS=F': '🫘', 'KC=F': '☕', 'SB=F': '🍬',
    'CT=F': '☁️', 'CC=F': '🍫', 'LE=F': '🐄', 'HE=F': '🐖',
  };
  const AVATAR_GLYPH = `<svg class="avatar__glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 16.5l5-5 4 3 7-8.5"/><path d="M16 6h4v4"/></svg>`;
  // شارة اللوجو الرسمية لأي أصل من غير شعار حقيقي: حروف الأصل على تدرج ذهبي متناسق مع الثيم
  function avatarBadge(sym) {
    const letters = String(sym || '').replace(/[^A-Z0-9]/g, '').slice(0, 3) || '?';
    return `<span class="avatar__badge" dir="ltr">${esc(letters)}</span>`;
  }

  // المعادن الرئيسية الخمسة بتظهر كقسم مستقل، وباقي السلع (طاقة) في قسم السلع
  const METALS = new Set(['GC=F', 'SI=F', 'PL=F', 'PA=F', 'HG=F']);
  // أسماء تداول مفهومة للمعادن بدل رموز عقود Yahoo
  const PRETTY_SYMBOLS = {
    'GC=F': 'XAU/USD', 'SI=F': 'XAG/USD', 'PL=F': 'XPT/USD', 'PA=F': 'XPD/USD',
    'HG=F': 'HG/USD', 'CL=F': 'WTI/USD', 'NG=F': 'NG/USD', 'RB=F': 'RBOB/USD',
  };
  function displaySymbol(asset) {
    const sym = String(asset && asset.symbol ? asset.symbol : '').toUpperCase();
    return PRETTY_SYMBOLS[sym] || sym;
  }
  function isMetal(asset) {
    return !!asset && asset.kind === 'commodity' && METALS.has(String(asset.symbol || '').toUpperCase());
  }
  function matchesFilter(asset, filter) {
    if (!asset) return false;
    if (filter === 'all') return true;
    if (filter === 'metals') return isMetal(asset);
    return asset.kind === filter;
  }

  function avatarSources(asset, sym) {
    if (asset.kind === 'crypto') {
      const t = encodeURIComponent(sym.toLowerCase());
      const urls = [];
      if (asset.image) urls.push(asset.image);
      urls.push(`https://assets.coincap.io/assets/icons/${t}@2x.png`);
      urls.push(`https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/128/color/${t}.png`);
      return urls;
    }
    if (asset.kind === 'stock') {
      const ticker = asset.source === 'binance' && sym.endsWith('B') ? sym.slice(0, -1) : sym;
      return [`https://financialmodelingprep.com/image-stock/${encodeURIComponent(ticker)}.png`];
    }
    return [];
  }

  function renderAvatar(node, asset) {
    const sym = String(asset.symbol || '').toUpperCase();
    const emoji = AVATAR_COMMODITY_ICONS[sym];
    const urls = avatarSources(asset, sym);
    // ما نعيدش بناء الأيقونة مع كل تحديث سعر — بس لو المصدر نفسه اتغيّر
    const sig = `${asset.kind}|${sym}|${urls.join('|')}|${emoji || ''}`;
    if (node.dataset.sig === sig) return;
    node.dataset.sig = sig;
    node.dataset.fallback = '';
    node.classList.toggle('avatar--stock', asset.kind === 'stock' && urls.length > 0);
    node.classList.toggle('avatar--emoji', !!emoji && urls.length === 0);

    if (urls.length === 0) {
      node.innerHTML = emoji ? `<span class="avatar__emoji">${emoji}</span>` : avatarBadge(sym);
      return;
    }
    node.innerHTML = `<img src="${esc(urls[0])}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
    const img = node.querySelector('img');
    let i = 0;
    img.addEventListener('error', function onErr() {
      i += 1;
      if (i < urls.length) {
        img.src = urls[i];
      } else {
        img.removeEventListener('error', onErr);
        node.innerHTML = emoji ? `<span class="avatar__emoji">${emoji}</span>` : avatarBadge(sym);
        node.dataset.fallback = '1';
      }
    });
  }

  function flashCard(card, trend) {
    card.el.classList.remove('is-up', 'is-down');
    // إعادة تشغيل حركة التوهج
    void card.el.offsetWidth;
    card.el.classList.add(trend === 'down' ? 'is-down' : 'is-up');
    window.clearTimeout(card.flashTimer);
    card.flashTimer = window.setTimeout(() => card.el.classList.remove('is-up', 'is-down'), 1300);
  }

  function animatePrice(card, from, to) {
    const el = card.refs.price;
    cancelAnimationFrame(card.raf);
    if (reducedMotion || !Number.isFinite(from) || !Number.isFinite(to) || from === to) {
      el.textContent = fmtNum(to);
      return;
    }
    const start = performance.now();
    const duration = 620;
    const step = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - (1 - t) ** 3;
      el.textContent = fmtNum(from + (to - from) * eased);
      if (t < 1) {
        card.raf = requestAnimationFrame(step);
      } else {
        el.textContent = fmtNum(to);
      }
    };
    card.raf = requestAnimationFrame(step);
  }

  function updateCard(asset, previous) {
    const card = state.cards.get(asset.key);
    if (!card) return;
    const { refs, el } = card;

    el.dataset.kind = asset.kind;
    refs.name.textContent = asset.name || asset.symbol || '—';
    refs.symbol.textContent = displaySymbol(asset);
    refs.exchange.textContent = asset.exchange || (asset.kind === 'crypto' ? 'CRYPTO' : '');
    renderAvatar(refs.avatar, asset);

    const price = asset.price == null ? null : Number(asset.price);
    const pct = asset.change_pct == null ? null : Number(asset.change_pct);
    const change = asset.change == null ? null : Number(asset.change);
    const trend = direction(pct != null ? pct : change);

    if (price == null || !Number.isFinite(price)) {
      refs.price.textContent = '—';
      refs.price.classList.add('price--pending');
      refs.currency.textContent = asset.currency || 'USD';
      refs.chip.className = 'chip chip--flat';
      refs.chip.textContent = 'بانتظار البيانات';
      refs.abs.textContent = '';
      refs.range.hidden = true;
      refs.spark.innerHTML = '<div class="spark__empty">…</div>';
      refs.time.textContent = asset.error ? 'فشل التحديث' : '—';
      refs.state.className = 'badge badge--pending';
      refs.state.textContent = asset.error ? 'خطأ' : 'جارٍ التحميل';
      return;
    }

    refs.price.classList.remove('price--pending');
    refs.currency.textContent = String(asset.currency || 'USD').toUpperCase();

    if (card.lastPrice != null && Number(card.lastPrice) !== price) {
      const previous = Number(card.lastPrice);
      const relative = Math.abs(price - previous) / (Math.abs(previous) || 1);
      if (relative > 0.00002) {
        animatePrice(card, previous, price);
        const now = Date.now();
        if (!card.lastFlashAt || now - card.lastFlashAt > 1200) {
          card.lastFlashAt = now;
          flashCard(card, trend);
        }
      } else {
        refs.price.textContent = fmtNum(price);
      }
    } else {
      refs.price.textContent = fmtNum(price);
    }
    card.lastPrice = price;

    refs.chip.className = `chip chip--${trend === 'flat' ? 'flat' : trend}`;
    refs.chip.innerHTML = `<span class="chip__arrow">${trend === 'up' ? '▲' : trend === 'down' ? '▼' : '•'}</span>${esc(
      pct == null ? '—' : `${Math.abs(pct).toFixed(2)}%`
    )}`;
    refs.abs.textContent =
      change == null || !Number.isFinite(change)
        ? ''
        : `${change > 0 ? '+' : change < 0 ? '−' : ''}${fmtNum(Math.abs(change))}`;

    renderSpark(refs.spark, asset.spark, trend);

    const low = asset.low == null ? null : Number(asset.low);
    const high = asset.high == null ? null : Number(asset.high);
    if (low != null && high != null && Number.isFinite(low) && Number.isFinite(high) && high > low) {
      refs.range.hidden = false;
      const pos = Math.max(0, Math.min(1, (price - low) / (high - low))) * 100;
      refs.marker.style.left = `${pos.toFixed(2)}%`;
      refs.low.textContent = fmtNum(low);
      refs.high.textContent = fmtNum(high);
    } else {
      refs.range.hidden = true;
    }

    refs.time.textContent = asset.updated_ts ? timeAgo(asset.updated_ts) : '—';
    if (asset.stale) {
      refs.state.className = 'badge badge--stale';
      refs.state.textContent = 'بيانات قديمة';
      refs.state.title = asset.error || '';
    } else if (asset.kind === 'crypto') {
      // طالما السعر اتجاب بنجاح خلال فترة السماح (السيرفر بيحدد stale) — يبقى مباشر
      const src = asset.source === 'okx' ? 'OKX' : asset.source === 'bybit' ? 'Bybit' : asset.source === 'coingecko' ? 'CoinGecko' : 'Binance';
      const realtime = asset.source === 'binance' || asset.source === 'okx' || asset.source === 'bybit';
      refs.state.className = realtime ? 'badge badge--live badge--pulse' : 'badge badge--live';
      refs.state.textContent = 'مباشر';
      refs.state.title = `سعر لحظي · ${src}`;
    } else {
      refs.state.className = 'badge badge--live';
      refs.state.textContent = 'مباشر';
      refs.state.title = '';
    }
  }

  /* ------------------------------------------------------------
     شريط الأسعار
     ------------------------------------------------------------ */
  function tickerItem(asset) {
    const pct = asset.change_pct == null ? null : Number(asset.change_pct);
    const trend = direction(pct);
    return `<span class="ticker__item" data-key="${esc(asset.key)}">
      <span class="ticker__sym">${esc(displaySymbol(asset))}</span>
      <b>${asset.price == null ? '—' : esc(fmtNum(asset.price))}</b>
      <span class="ticker__chg ${trend}">${pct == null ? '' : esc(fmtPct(pct))}</span>
    </span>`;
  }

  function tickerList() {
    const all = state.order.map((key) => state.assets.get(key)).filter(Boolean);
    const filtered = state.filter === 'all' ? all : all.filter((asset) => matchesFilter(asset, state.filter));
    if (filtered.length <= 24) return filtered;

    // عيّنة موزّعة على كل الأقسام بدل ما الشريط يبقى طويل جداً
    const step = Math.max(1, Math.ceil(filtered.length / 24));
    const picked = [];
    for (let index = 0; index < filtered.length && picked.length < 24; index += step) {
      picked.push(filtered[index]);
    }
    return picked;
  }

  function renderTicker() {
    const track = $('#ticker');
    if (!track) return;
    const assets = tickerList();
    const signature = assets.map((a) => a.key).join('|');

    if (signature !== state.tickerSignature) {
      const html = assets.map(tickerItem).join('');
      track.innerHTML = html + html;
      track.style.animationDuration = `${Math.max(45, assets.length * 4)}s`;
      state.tickerSignature = signature;
      state.tickerRefs = new Map();
      track.querySelectorAll('.ticker__item').forEach((node) => {
        const key = node.dataset.key;
        if (!state.tickerRefs.has(key)) state.tickerRefs.set(key, []);
        state.tickerRefs.get(key).push(node);
      });
      return;
    }

    assets.forEach((asset) => {
      const nodes = state.tickerRefs.get(asset.key) || [];
      const pct = asset.change_pct == null ? null : Number(asset.change_pct);
      const trend = direction(pct);
      nodes.forEach((node) => {
        const priceNode = node.querySelector('b');
        const changeNode = node.querySelector('.ticker__chg');
        if (priceNode) priceNode.textContent = asset.price == null ? '—' : fmtNum(asset.price);
        if (changeNode) {
          changeNode.className = `ticker__chg ${trend}`;
          changeNode.textContent = pct == null ? '' : fmtPct(pct);
        }
      });
    });
  }

  /* ------------------------------------------------------------
     الملخص
     ------------------------------------------------------------ */
  function renderStats() {
    const assets = [...state.assets.values()].filter((a) => a.price != null && a.change_pct != null);
    const withPct = assets.map((a) => ({ asset: a, pct: Number(a.change_pct) })).filter((x) => Number.isFinite(x.pct));
    const assetTitle = (asset) => {
      const sym = String(asset.symbol || '').toUpperCase();
      const name = String(asset.name || '').trim();
      return name ? `${name} · ${sym}` : sym || '—';
    };
    const assetKind = (asset) => {
      if (isMetal(asset)) return 'معدن';
      if (asset.kind === 'stock') return 'سهم';
      if (asset.kind === 'crypto') return 'عملة رقمية';
      return 'سلعة';
    };
    const fillStat = (asset, nameEl, tagEl) => {
      if (!asset) {
        nameEl.textContent = '—';
        tagEl.hidden = true;
        return;
      }
      nameEl.textContent = assetTitle(asset);
      nameEl.title = assetTitle(asset);
      tagEl.textContent = assetKind(asset);
      tagEl.hidden = false;
    };

    const gain = withPct.filter((x) => x.pct > 0).sort((a, b) => b.pct - a.pct)[0];
    const loss = withPct.filter((x) => x.pct < 0).sort((a, b) => a.pct - b.pct)[0];
    const avg = withPct.length ? withPct.reduce((sum, x) => sum + x.pct, 0) / withPct.length : null;

    const gainValue = $('#stat-gain-value');
    const gainName = $('#stat-gain-name');
    gainValue.textContent = gain ? fmtPct(gain.pct) : '—';
    gainValue.className = `stat__value ${gain ? 'up' : ''}`;
    fillStat(gain ? gain.asset : null, gainName, $('#stat-gain-tag'));
    if (!gain) gainName.textContent = 'لا يوجد صعود حتى الآن';

    const lossValue = $('#stat-loss-value');
    const lossName = $('#stat-loss-name');
    lossValue.textContent = loss ? fmtPct(loss.pct) : '—';
    lossValue.className = `stat__value ${loss ? 'down' : ''}`;
    fillStat(loss ? loss.asset : null, lossName, $('#stat-loss-tag'));
    if (!loss) lossName.textContent = 'لا يوجد هبوط حتى الآن';

    const avgValue = $('#stat-avg-value');
    avgValue.textContent = avg == null ? '—' : fmtPct(avg);
    avgValue.className = `stat__value ${avg == null ? '' : avg > 0 ? 'up' : avg < 0 ? 'down' : ''}`;
    $('#stat-avg-name').textContent = `من ${withPct.length} أصل`;

    $('#stat-count-value').textContent = String(state.assets.size);
  }

  /* ------------------------------------------------------------
     كروت أقسام السوق: أسهم · عملات رقمية · معادن
     ------------------------------------------------------------ */
  const MCAT_DEFS = [
    { id: 'stock', match: (a) => a.kind === 'stock', pref: ['AAPL', 'MSFT', 'NVDA', 'TSLA', 'AMZN', 'GOOGL', 'META'] },
    { id: 'crypto', match: (a) => a.kind === 'crypto', pref: ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE'] },
    { id: 'metals', match: (a) => isMetal(a), pref: ['GC=F', 'SI=F', 'PL=F', 'PA=F', 'HG=F'] },
  ];

  function catPicks(def) {
    const pref = def.pref || [];
    const rank = (a) => {
      const index = pref.indexOf(String(a.symbol || '').toUpperCase());
      return index === -1 ? pref.length : index;
    };
    const turnover = (a) => (Number(a.volume) || 0) * (Number(a.price) || 0);
    return [...state.assets.values()]
      .filter(def.match)
      .filter((a) => a.price != null)
      .sort((a, b) => rank(a) - rank(b) || turnover(b) - turnover(a))
      .slice(0, 3);
  }

  function syncHeroSummary() {
    const bal = $('#hero-balance');
    const chip = $('#demo-wallet-value');
    if (bal && chip && chip.textContent) bal.textContent = chip.textContent.trim();
    const count = $('#hero-assets');
    if (count && state.assets.size) count.textContent = String(state.assets.size);
  }

  function renderMarketCats() {
    if (!$('#market-cats')) return;
    MCAT_DEFS.forEach((def) => {
      const count = document.querySelector(`[data-mcat-count="${def.id}"]`);
      if (count) count.textContent = String([...state.assets.values()].filter(def.match).length);
      const list = document.getElementById(`mcat-${def.id}`);
      if (!list) return;
      const picks = catPicks(def);
      if (!picks.length) {
        list.innerHTML = '<p class="mcat__empty">جارٍ تحميل الأسعار…</p>';
        return;
      }
      list.innerHTML = picks.map((asset) => {
        const pct = Number(asset.change_pct);
        const trend = !Number.isFinite(pct) ? '' : pct > 0 ? 'up' : pct < 0 ? 'down' : '';
        const sym = displaySymbol(asset);
        const name = String(asset.name || sym);
        return `<button class="mcat-row" type="button" data-key="${esc(asset.key)}">
          <span class="mcat-row__sym">${esc(sym)}</span>
          <span class="mcat-row__name">${esc(name)}</span>
          <span class="mcat-row__price">${asset.price == null ? '—' : fmtNum(asset.price)}</span>
          <span class="mcat-row__chg ${trend}">${Number.isFinite(pct) ? fmtPct(pct) : '—'}</span>
        </button>`;
      }).join('');
    });
    syncHeroSummary();
  }

  function startHeroSimulation() {
    const key = state.assets.has('crypto:bitcoin') ? 'crypto:bitcoin' : state.order[0];
    if (key && window.PulseTrade) window.PulseTrade.open(key);
    else if ($('#market-cats')) $('#market-cats').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ------------------------------------------------------------
     معاينة الموبايل في الهيرو: أسعار {BTC · AAPL · الذهب} + شارت البيتكوين
     ------------------------------------------------------------ */
  function renderPhonePreview() {
    const rows = document.querySelectorAll('[data-phone-key]');
    if (!rows.length) return;
    rows.forEach((row) => {
      const asset = state.assets.get(row.dataset.phoneKey);
      if (!asset) return;
      const price = row.querySelector('.phone-row__price');
      const chg = row.querySelector('.phone-row__chg');
      if (price) price.textContent = asset.price == null ? '—' : fmtNum(asset.price);
      if (chg) {
        const pct = Number(asset.change_pct);
        chg.textContent = Number.isFinite(pct) ? fmtPct(pct) : '—';
        chg.classList.toggle('up', Number.isFinite(pct) && pct > 0);
        chg.classList.toggle('down', Number.isFinite(pct) && pct < 0);
      }
    });

    const btc = state.assets.get('crypto:bitcoin');
    if (!btc) return;
    const priceNode = $('#phone-chart-price');
    const chgNode = $('#phone-chart-chg');
    if (priceNode && btc.price != null) priceNode.textContent = fmtNum(btc.price);
    if (chgNode) {
      const pct = Number(btc.change_pct);
      chgNode.textContent = Number.isFinite(pct) ? fmtPct(pct) : '—';
      chgNode.classList.toggle('up', Number.isFinite(pct) && pct > 0);
      chgNode.classList.toggle('down', Number.isFinite(pct) && pct < 0);
    }
  }

  function bindHeroAndCats() {
    const start = $('#hero-start');
    if (start) start.addEventListener('click', startHeroSimulation);
    const account = $('#hero-account');
    if (account) account.addEventListener('click', () => {
      const opener = $('#account-open');
      if (opener) opener.click();
    });
    const cats = $('#market-cats');
    if (cats) {
      cats.addEventListener('click', (event) => {
        const row = event.target.closest('.mcat-row');
        if (row) {
          if (window.PulseTrade) window.PulseTrade.open(row.dataset.key);
          return;
        }
        const all = event.target.closest('.mcat__all');
        if (!all) return;
        const tab = document.querySelector(`#tabs [data-filter="${all.dataset.cat}"]`);
        if (tab) tab.click();
        const grid = $('#grid');
        if (grid) grid.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }

    // تبويبات معاينة الموبايل + تدوير تلقائي يتوقف عند أول تفاعل
    const phone = $('#hero-phone');
    if (phone) {
      const tabs = [...phone.querySelectorAll('[data-phone-tab]')];
      const views = [...phone.querySelectorAll('[data-phone-view]')];
      let autoTimer = null;
      const activate = (name) => {
        tabs.forEach((tab) => {
          const on = tab.dataset.phoneTab === name;
          tab.classList.toggle('is-active', on);
          tab.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        views.forEach((view) => {
          const on = view.dataset.phoneView === name;
          view.classList.toggle('is-active', on);
          view.hidden = !on;
        });
      };
      const stopAuto = () => { if (autoTimer) { clearInterval(autoTimer); autoTimer = null; } };
      tabs.forEach((tab) => tab.addEventListener('click', () => {
        stopAuto();
        activate(tab.dataset.phoneTab);
      }));
      const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!reduced && tabs.length) {
        let index = Math.max(0, tabs.findIndex((tab) => tab.classList.contains('is-active')));
        autoTimer = setInterval(() => {
          index = (index + 1) % tabs.length;
          activate(tabs[index].dataset.phoneTab);
        }, 6000);
      }
    }
    const aiCta = $('#phone-ai-cta');
    if (aiCta) aiCta.addEventListener('click', startHeroSimulation);
  }

  /* ------------------------------------------------------------
     شريط مؤشرات السوق العالمية (حجم التداول · الأصول النشطة · المعنويات)
     ------------------------------------------------------------ */
  function fmtCompact(value) {
    if (value == null || !Number.isFinite(Number(value))) return '—';
    const v = Number(value);
    const abs = Math.abs(v);
    if (abs >= 1e12) return `${(v / 1e12).toFixed(2)}T`;
    if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${(v / 1e3).toFixed(2)}K`;
    return v.toFixed(2);
  }

  const GBAR_ICON = {
    volume: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18"/></svg>',
    active: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h6l-1 8 9-12h-6l1-8z"/></svg>',
    sentiment: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l2.5-7 4 14 2.5-7h5"/></svg>',
    up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7"/><path d="M9 7h8v8"/></svg>',
    down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 7l10 10"/><path d="M17 9v8H9"/></svg>',
  };

  function gbarItems() {
    return `
      <span class="gbar__item gbar__item--volume">
        <span class="gbar__icon">${GBAR_ICON.volume}</span>
        <span class="gbar__label">حجم التداول 24س</span>
        <b class="gbar__val" data-g="volume">—</b>
      </span>
      <span class="gbar__item gbar__item--active">
        <span class="gbar__icon">${GBAR_ICON.active}</span>
        <span class="gbar__label">الأصول النشطة</span>
        <b class="gbar__val" data-g="active">—</b>
      </span>
      <span class="gbar__item gbar__item--sentiment">
        <span class="gbar__icon">${GBAR_ICON.sentiment}</span>
        <span class="gbar__label">معنويات السوق</span>
        <span class="gbar__gauge"><i data-g="bull-bar"></i></span>
        <b class="gbar__val gbar__sent" data-g="sentiment">—</b>
      </span>
      <span class="gbar__item">
        <span class="gbar__sym">BTC</span>
        <b class="gbar__val" data-g="btc-price">—</b>
        <span class="gbar__chg" data-g="btc-chg"></span>
      </span>
      <span class="gbar__item">
        <span class="gbar__sym">ETH</span>
        <b class="gbar__val" data-g="eth-price">—</b>
        <span class="gbar__chg" data-g="eth-chg"></span>
      </span>
      <span class="gbar__item gbar__item--gain">
        <span class="gbar__icon">${GBAR_ICON.up}</span>
        <span class="gbar__label">أفضل صعود</span>
        <b class="gbar__val" data-g="gain-sym">—</b>
        <span class="gbar__chg up" data-g="gain-pct"></span>
      </span>
      <span class="gbar__item gbar__item--loss">
        <span class="gbar__icon">${GBAR_ICON.down}</span>
        <span class="gbar__label">أكبر هبوط</span>
        <b class="gbar__val" data-g="loss-sym">—</b>
        <span class="gbar__chg down" data-g="loss-pct"></span>
      </span>`;
  }

  function renderGlobalBar() {
    const track = $('#gbar-track');
    if (!track) return;
    if (!state.gbarBuilt) {
      const html = gbarItems();
      track.innerHTML = html + html; // نسختين عشان اللفّة تبقى سلسة
      state.gbarBuilt = true;
    }

    const all = [...state.assets.values()];
    const priced = all.filter((a) => a.price != null);
    let volume = 0;
    priced.forEach((a) => { const qv = Number(a.quote_volume); if (Number.isFinite(qv)) volume += qv; });
    const withPct = priced
      .filter((a) => a.change_pct != null)
      .map((a) => ({ asset: a, pct: Number(a.change_pct) }))
      .filter((x) => Number.isFinite(x.pct));
    const adv = withPct.filter((x) => x.pct > 0).length;
    const dec = withPct.filter((x) => x.pct < 0).length;
    const bull = adv + dec ? Math.round((adv / (adv + dec)) * 100) : 50;
    const sentiment = bull > 55 ? 'صعودي' : bull < 45 ? 'هبوطي' : 'محايد';
    const sentCls = bull > 55 ? 'up' : bull < 45 ? 'down' : 'flat';
    const btc = state.assets.get('crypto:bitcoin');
    const eth = state.assets.get('crypto:ethereum');
    const gain = withPct.filter((x) => x.pct > 0).sort((a, b) => b.pct - a.pct)[0];
    const loss = withPct.filter((x) => x.pct < 0).sort((a, b) => a.pct - b.pct)[0];
    const sym = (a) => String(a ? a.symbol : '').toUpperCase();

    const text = (key, value) => track.querySelectorAll(`[data-g="${key}"]`).forEach((n) => { n.textContent = value; });
    const klass = (key, value) => track.querySelectorAll(`[data-g="${key}"]`).forEach((n) => { n.className = value; });
    const coin = (prefix, asset) => {
      text(`${prefix}-price`, asset && asset.price != null ? fmtNum(asset.price) : '—');
      const pct = asset && asset.change_pct != null ? Number(asset.change_pct) : null;
      text(`${prefix}-chg`, pct == null ? '' : fmtPct(pct));
      klass(`${prefix}-chg`, `gbar__chg ${direction(pct)}`);
    };

    text('volume', `$${fmtCompact(volume)}`);
    text('active', `${priced.length} / ${all.length}`);
    text('sentiment', `${sentiment} · ${bull}%`);
    klass('sentiment', `gbar__val gbar__sent ${sentCls}`);
    track.querySelectorAll('[data-g="bull-bar"]').forEach((n) => { n.style.width = `${bull}%`; });
    coin('btc', btc);
    coin('eth', eth);
    text('gain-sym', gain ? sym(gain.asset) : '—');
    text('gain-pct', gain ? fmtPct(gain.pct) : '');
    text('loss-sym', loss ? sym(loss.asset) : '—');
    text('loss-pct', loss ? fmtPct(loss.pct) : '');
  }

  /* ------------------------------------------------------------
     الترتيب والتصفية
     ------------------------------------------------------------ */
  function sortedKeys() {
    const keys = state.order.filter((key) => {
      const asset = state.assets.get(key);
      if (!asset) return false;
      if (!matchesFilter(asset, state.filter)) return false;
      if (state.query) {
        const haystack = `${asset.name || ''} ${asset.symbol || ''} ${displaySymbol(asset)} ${asset.id || ''} ${asset.exchange || ''}`.toLowerCase();
        if (!haystack.includes(state.query)) return false;
      }
      return true;
    });

    const value = (key) => state.assets.get(key) || {};
    const numeric = (v) => (v == null || !Number.isFinite(Number(v)) ? -Infinity : Number(v));

    switch (state.sort) {
      case 'change-desc':
        return keys.sort((a, b) => numeric(value(b).change_pct) - numeric(value(a).change_pct));
      case 'change-asc':
        return keys.sort((a, b) => numeric(value(a).change_pct) - numeric(value(b).change_pct));
      case 'price-desc':
        return keys.sort((a, b) => numeric(value(b).price) - numeric(value(a).price));
      case 'price-asc':
        return keys.sort((a, b) => numeric(value(a).price) - numeric(value(b).price));
      case 'name':
        return keys.sort((a, b) => String(value(a).name || '').localeCompare(String(value(b).name || ''), 'en'));
      default:
        return keys;
    }
  }

  function layout() {
    const visible = sortedKeys();
    const visibleSet = new Set(visible);

    state.order.forEach((key) => {
      const card = state.cards.get(key);
      if (!card) return;
      card.el.hidden = !visibleSet.has(key);
    });

    visible.forEach((key, index) => {
      const card = state.cards.get(key);
      if (card) card.el.style.order = String(index);
    });

    const empty = $('#empty');
    if (empty) {
      empty.hidden = visible.length > 0;
      const title = empty.querySelector('h3');
      const text = empty.querySelector('p');
      if (state.assets.size === 0) {
        if (title) title.textContent = 'قائمة المتابعة فاضية';
        if (text) text.textContent = 'اضغط «إضافة أصل» عشان تتابع أول سهم أو عملة رقمية.';
      } else {
        if (title) title.textContent = 'مفيش نتائج مطابقة';
        if (text) text.textContent = 'جرّب كلمة بحث تانية، أو اضغط «إضافة أصل» لمتابعة سهم/عملة جديدة.';
      }
    }

    const counts = { all: 0, metals: 0 };
    state.assets.forEach((asset) => {
      counts.all += 1;
      counts[asset.kind] = (counts[asset.kind] || 0) + 1;
      if (isMetal(asset)) counts.metals += 1;
    });
    document.querySelectorAll('[data-count]').forEach((node) => {
      node.textContent = String(counts[node.dataset.count] ?? 0);
    });
  }

  /* ------------------------------------------------------------
     تطبيق البيانات
     ------------------------------------------------------------ */
  function applySnapshot(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.assets)) return;

    if (snapshot.interval) state.interval = Number(snapshot.interval);
    if (snapshot.crypto_interval) state.cryptoInterval = Number(snapshot.crypto_interval);
    state.updatedTs = snapshot.updated_ts || null;
    state.stocksUpdatedTs = snapshot.stocks_updated_ts || null;
    state.cryptoUpdatedTs = snapshot.crypto_updated_ts || null;
    state.version = snapshot.version || state.version;

    const grid = $('#grid');
    const nextKeys = [];
    const seen = new Set();

    snapshot.assets.forEach((asset) => {
      if (!asset || !asset.key) return;
      const previous = state.assets.get(asset.key);
      if (!Array.isArray(asset.spark) && previous && Array.isArray(previous.spark)) {
        asset.spark = previous.spark; // البث بيوفّر إرسال الرسم لو ما اتغيرش
      }
      state.assets.set(asset.key, asset);
      nextKeys.push(asset.key);

      let card = state.cards.get(asset.key);
      if (!card) {
        card = createCard(asset);
        state.cards.set(asset.key, card);
        grid.appendChild(card.el);
      }
      updateCard(asset, previous);
    });

    state.cards.forEach((card, key) => {
      if (nextKeys.includes(key)) return;
      card.el.remove();
      state.cards.delete(key);
      state.assets.delete(key);
    });

    state.order = nextKeys;
    syncIntervalSelect();
    renderTicker();
    renderStats();
    renderGlobalBar();
    renderMarketCats();
    renderPhonePreview();
    layout();
    updateFooter();
    updateProgress();

    // تمرير نسخة الأسعار لنافذة التداول (trade.js تسمع الحدث ده)
    window.dispatchEvent(new CustomEvent('pulse:snapshot', { detail: snapshot }));
  }

  /* ------------------------------------------------------------
     الاتصال اللحظي
     ------------------------------------------------------------ */
  let source = null;
  let pollTimer = null;
  let reconnectTimer = null;
  let lastEventAt = Date.now();

  function setStatus(mode) {
    state.connection = mode;
    const node = $('#status');
    const label = $('#status-label');
    if (!node || !label) return;
    node.dataset.state = mode;
    if (mode === 'live') label.textContent = 'مباشر · متصل';
    else if (mode === 'polling') label.textContent = 'تحديث دوري';
    else if (mode === 'offline') label.textContent = 'انقطع الاتصال';
    else label.textContent = 'جارٍ الاتصال…';
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = window.setInterval(fetchPrices, Math.max(5, state.interval) * 1000);
  }

  function stopPolling() {
    if (!pollTimer) return;
    window.clearInterval(pollTimer);
    pollTimer = null;
  }

  async function fetchPrices() {
    try {
      const response = await fetch('/api/prices', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      applySnapshot(await response.json());
      if (!source || source.readyState !== window.EventSource.OPEN) setStatus('polling');
    } catch (error) {
      setStatus('offline');
    }
  }

  function connectStream() {
    if (!('EventSource' in window)) {
      startPolling();
      setStatus('polling');
      return;
    }
    if (source) {
      try {
        source.close();
      } catch (error) {
        /* ignore */
      }
    }

    try {
      source = new EventSource('/api/stream');
    } catch (error) {
      startPolling();
      setStatus('polling');
      return;
    }

    source.addEventListener('open', () => {
      setStatus('live');
      stopPolling();
      lastEventAt = Date.now();
    });

    source.addEventListener('prices', (event) => {
      lastEventAt = Date.now();
      setStatus('live');
      try {
        applySnapshot(JSON.parse(event.data));
      } catch (error) {
        console.error('بيانات غير صالحة من البث:', error);
      }
    });

    source.addEventListener('error', () => {
      setStatus('offline');
      startPolling();
      if (source && source.readyState === EventSource.CLOSED) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = window.setTimeout(connectStream, 4000);
      }
    });
  }

  /* ------------------------------------------------------------
     الإجراءات
     ------------------------------------------------------------ */
  const TOAST_LIMIT = 2;
  const TOAST_MS = 2800;
  function toast(message, kind = 'success', action = null) {
    const wrap = $('#toasts');
    if (!wrap) return;
    // حد أقصى رسالتين على الشاشة — الأقدم بتتلاشى أولاً
    const live = wrap.querySelectorAll('.toast:not(.toast--out)');
    if (live.length >= TOAST_LIMIT) {
      for (let i = 0; i <= live.length - TOAST_LIMIT; i += 1) dismissToast(live[i]);
    }
    const node = document.createElement('div');
    node.className = `toast toast--${kind}`;
    node.innerHTML = `<span class="toast__icon">${kind === 'error' ? '!' : kind === 'info' ? 'i' : '✓'}</span><span class="toast__text">${esc(message)}</span>`;

    if (action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'icon-btn';
      button.textContent = action.label;
      button.style.width = 'auto';
      button.style.padding = '0 10px';
      button.style.fontSize = '11px';
      button.addEventListener('click', () => {
        action.onClick();
        dismissToast(node);
      });
      node.appendChild(button);
    }

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'toast__close';
    close.setAttribute('aria-label', 'إغلاق التنبيه');
    close.textContent = '×';
    close.addEventListener('click', () => dismissToast(node));
    node.appendChild(close);

    wrap.appendChild(node);
    window.setTimeout(() => dismissToast(node), TOAST_MS);
  }

  function dismissToast(node) {
    if (!node || !node.parentNode) return;
    node.classList.add('toast--out');
    window.setTimeout(() => node.remove(), 240);
  }

  async function removeAsset(key) {
    const asset = state.assets.get(key);
    if (!asset) return;
    const label = asset.name || asset.symbol;
    try {
      const response = await fetch(`/api/watchlist/${asset.kind}/${encodeURIComponent(asset.id)}`, {
        method: 'DELETE',
        headers: { Accept: 'application/json' },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.error || 'تعذّرت الإزالة');
      applySnapshot(data.snapshot);
      toast(`تمت إزالة ${label} من المتابعة`, 'info', {
        label: 'تراجع',
        onClick: async () => {
          try {
            const undo = await fetch('/api/watchlist', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ kind: asset.kind, symbol: asset.id }),
            });
            const payload = await undo.json();
            if (!undo.ok || !payload.ok) throw new Error(payload.error || 'فشل التراجع');
            applySnapshot(payload.snapshot);
            toast(`رجّعنا ${label} للمتابعة`, 'success');
          } catch (error) {
            toast(error.message, 'error');
          }
        },
      });
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function manualRefresh() {
    const button = $('#refresh');
    if (state.refreshing) return;
    state.refreshing = true;
    button.classList.add('is-busy');
    button.disabled = true;
    try {
      const response = await fetch('/api/refresh', { method: 'POST', headers: { Accept: 'application/json' } });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || 'فشل التحديث');
      applySnapshot(data.snapshot);
      toast('تم تحديث الأسعار الآن', 'success');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      state.refreshing = false;
      button.classList.remove('is-busy');
      button.disabled = false;
    }
  }

  function syncIntervalSelect() {
    const select = $('#interval');
    if (!select) return;
    const value = String(Math.round(state.interval));
    if (![...select.options].some((option) => option.value === value)) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = `${value} ث`;
      select.appendChild(option);
    }
    select.value = value;
  }

  async function changeInterval(value) {
    try {
      const response = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interval: Number(value) }),
      });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || 'تعذّر تغيير الفاصل');
      applySnapshot(data.snapshot);
      toast(`التحديث بقى كل ${Math.round(data.snapshot.interval)} ثانية`, 'info');
    } catch (error) {
      toast(error.message, 'error');
      syncIntervalSelect();
    }
  }

  /* ------------------------------------------------------------
     نافذة الإضافة
     ------------------------------------------------------------ */
  const EXAMPLES = {
    stock: ['AAPL', 'NVDA', 'TSLA', 'MSFT', 'AMZN', 'GOOGL', 'META', 'NFLX', 'AMD', 'SPY'],
    commodity: ['GC=F', 'SI=F', 'PL=F', 'PA=F', 'HG=F', 'CL=F', 'NG=F'],
    crypto: ['bitcoin', 'ethereum', 'solana', 'ton', 'xrp', 'doge', 'avax', 'sui', 'pepe', 'cardano'],
  };

  function currentKind() {
    const checked = document.querySelector('input[name="kind"]:checked');
    return checked ? checked.value : 'stock';
  }

  function renderModalHints() {
    const kind = currentKind();
    const hint = $('#modal-hint');
    const input = $('#modal-input');
    const chips = $('#modal-chips');
    if (!hint || !input || !chips) return;
    if (kind === 'stock') {
      hint.textContent = 'رمز السهم (مثال: NVDA)';
      input.placeholder = 'AAPL';
    } else if (kind === 'commodity') {
      hint.textContent = 'رمز السلعة على Yahoo (مثال: GC=F للذهب)';
      input.placeholder = 'GC=F';
    } else {
      hint.textContent = 'اسم العملة أو رمزها (مثال: bitcoin أو BTC)';
      input.placeholder = 'bitcoin';
    }
    chips.innerHTML = '';
    EXAMPLES[kind].forEach((example) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip-example';
      chip.textContent = example;
      chip.addEventListener('click', () => {
        input.value = example;
        input.focus();
      });
      chips.appendChild(chip);
    });
    document.querySelectorAll('.choice__item').forEach((item) => {
      const radio = item.querySelector('input');
      item.classList.toggle('is-active', radio.checked);
    });
  }

  function openModal() {
    const modal = $('#modal');
    if (!modal) return;
    modal.hidden = false;
    $('#modal-error').hidden = true;
    const input = $('#modal-input');
    input.value = '';
    renderModalHints();
    window.setTimeout(() => input.focus(), 60);
  }

  function closeModal() {
    const modal = $('#modal');
    if (modal) modal.hidden = true;
  }

  function showModalError(message) {
    const node = $('#modal-error');
    if (!node) return;
    node.textContent = message;
    node.hidden = false;
  }

  async function submitAdd(event) {
    event.preventDefault();
    const input = $('#modal-input');
    const symbol = input.value.trim();
    const kind = currentKind();
    if (!symbol) {
      showModalError('اكتب رمز السهم أو اسم العملة الأول');
      input.focus();
      return;
    }

    const submit = $('#modal-submit');
    const label = submit.querySelector('.btn__label');
    submit.disabled = true;
    label.textContent = 'جارٍ التحقق…';
    $('#modal-error').hidden = true;

    try {
      const response = await fetch('/api/watchlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, symbol }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.error || 'تعذّرت إضافة الأصل');
      applySnapshot(data.snapshot);
      closeModal();
      toast(`تمت إضافة ${symbol.toUpperCase()} للمتابعة`, 'success');
    } catch (error) {
      showModalError(error.message);
    } finally {
      submit.disabled = false;
      label.textContent = 'إضافة للمتابعة';
    }
  }

  /* ------------------------------------------------------------
     الساعة والتحديثات الدورية للعرض
     ------------------------------------------------------------ */
  const clockFormat = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  function tickUi() {
    const clock = $('#clock');
    if (clock) clock.textContent = clockFormat.format(new Date());

    state.cards.forEach((card, key) => {
      const asset = state.assets.get(key);
      if (!asset) return;
      if (asset.updated_ts) card.refs.time.textContent = timeAgo(asset.updated_ts);
    });
    syncHeroSummary();
    updateProgress();
  }

  function updateProgress() {
    const bar = $('#progress');
    if (!bar) return;
    if (!state.stocksUpdatedTs) {
      bar.style.width = '0%';
      return;
    }
    const elapsed = Date.now() - state.stocksUpdatedTs * 1000;
    const total = Math.max(3, state.interval) * 1000;
    bar.style.width = `${Math.max(0, Math.min(100, (elapsed / total) * 100)).toFixed(1)}%`;
  }

  function updateFooter() {
    const node = $('#last-update');
    if (!node) return;
    node.textContent = state.updatedTs ? timeAgo(state.updatedTs) : '—';
    node.title = state.updatedTs ? new Date(state.updatedTs * 1000).toLocaleString('ar-EG-u-nu-latn') : '';
  }

  /* ------------------------------------------------------------
     ربط الأحداث
     ------------------------------------------------------------ */
  function bindEvents() {
    $('#add').addEventListener('click', openModal);
    $('#refresh').addEventListener('click', manualRefresh);

    const soundBtn = $('#sound-toggle');
    if (soundBtn) {
      PulseSound.onChange((on) => {
        soundBtn.classList.toggle('is-muted', !on);
        soundBtn.setAttribute('aria-pressed', String(!on));
        soundBtn.title = on ? 'كتم أصوات التداول' : 'تفعيل أصوات التداول';
        const label = soundBtn.querySelector('.sound-toggle__label');
        if (label) label.textContent = on ? 'الصوت' : 'صامت';
      });
      soundBtn.addEventListener('click', () => PulseSound.toggle());
    }

    document.querySelectorAll('[data-close]').forEach((node) => {
      node.addEventListener('click', closeModal);
    });

    $('#add-form').addEventListener('submit', submitAdd);
    document.querySelectorAll('input[name="kind"]').forEach((radio) => {
      radio.addEventListener('change', renderModalHints);
    });

    $('#tabs').addEventListener('click', (event) => {
      const button = event.target.closest('[data-filter]');
      if (!button) return;
      state.filter = button.dataset.filter;
      document.querySelectorAll('[data-filter]').forEach((node) => {
        const active = node === button;
        node.classList.toggle('is-active', active);
        node.setAttribute('aria-selected', String(active));
      });
      renderTicker();
      layout();
    });

    let searchTimer = 0;
    $('#search').addEventListener('input', (event) => {
      const value = event.target.value.trim().toLowerCase();
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => {
        state.query = value;
        layout();
      }, 110);
    });

    $('#sort').addEventListener('change', (event) => {
      state.sort = event.target.value;
      layout();
    });

    $('#interval').addEventListener('change', (event) => {
      changeInterval(event.target.value);
    });

    document.addEventListener('keydown', (event) => {
      const tag = (event.target && event.target.tagName) || '';
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target.isContentEditable;

      if (event.key === 'Escape') closeModal();
      if (typing) return;

      if (event.key === '/') {
        event.preventDefault();
        $('#search').focus();
      } else if (event.key === 'r' || event.key === 'R') {
        event.preventDefault();
        manualRefresh();
      } else if (event.key === 'n' || event.key === 'N') {
        event.preventDefault();
        openModal();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && source && source.readyState === window.EventSource.CLOSED) {
        connectStream();
      }
    });
  }

  /* ============================================================
     الاشتراكات + بوت التداول الآلي الذكي (AI Smart Trading Bot)
     البوت بيقرأ الأسعار الحية ويفتح/يقفل صفقات تجريبية على حركة السعر
     ============================================================ */
  const PLAN_KEY = 'pulselive.plan.v1';
  const BOT_KEY = 'pulselive.bot.v2';
  const SMART_KEY = 'pulselive.smartcopy.v1';
  // باقات المنصة بالجنيه المصري — التفعيل بعد تأكيد الدفع أو مراجعة الإدارة
  const PLAN_LEGACY = { pro: 'monthly', master: 'yearly' };
  const PLANS = [
    { id: 'free', name: 'بدون باقة', price: 0, period: '', days: 0, hue: 210, icon: '🆓',
      tagline: 'متابعة وتداول تجريبي أساسي', ai: false, cap: 0, smart: 0, deep: false, threshold: 58,
      features: ['متابعة لحظية لكل الأسواق', 'تداول تجريبي غير محدود', 'شارت احترافي + مؤشرات', 'تنبيهات صوتية'] },
    { id: 'weekly', name: 'اشتراك أسبوعي', price: 200, period: 'أسبوع', days: 7, hue: 160, icon: '⚡',
      tagline: 'جرّب كل أدوات المنصة 7 أيام', ai: true, cap: 2, smart: 1, deep: false, threshold: 58,
      features: ['بوت تداول آلي (مركزين)', 'تحليل فني آلي للحظة', 'نسخ استراتيجية واحدة', 'إغلاق تلقائي وحماية رأس المال'] },
    { id: 'monthly', name: 'اشتراك شهري', price: 500, period: 'شهر', days: 30, hue: 210, icon: '📈',
      tagline: 'الأفضل للمتداول المنتظم', ai: true, popular: true, cap: 4, smart: 2, deep: false, threshold: 56,
      features: ['حتى 4 مراكز للبوت', 'نسخ استراتيجيتين', 'تحليل فني وسيولة أعمق', 'أولوية تنفيذ الأوامر'] },
    { id: 'yearly', name: 'اشتراك سنوي', price: 2000, period: 'سنة', days: 365, hue: 280, icon: '🧠',
      tagline: 'أوفر قيمة — سنة كاملة', ai: true, cap: 6, smart: 3, deep: true, threshold: 54,
      features: ['حتى 6 مراكز للبوت', 'نسخ حتى 3 استراتيجيات', 'تفصيل المؤشرات الخارق Super Analysis', 'دعم أولوية 24/7'] },
  ];
  const planById = (id) => {
    const key = PLAN_LEGACY[id] || id;
    return PLANS.find((p) => p.id === key) || PLANS[0];
  };
  const PAID_PLANS = PLANS.filter((p) => p.id !== 'free');
  const RISK = {
    low: { tp: 2, sl: 1, base: 100 },
    med: { tp: 3.5, sl: 1.8, base: 250 },
    high: { tp: 6, sl: 3, base: 500 },
  };
  // نسبة المخاطرة لكل صفقة من إجمالي الرصيد (1% – 2%) + سقف إجمالي للمخاطرة المفتوحة
  const RISK_PCTS = [1, 1.5, 2];
  const MAX_TOTAL_RISK_PCT = 6;
  const clampRiskPct = (value) => {
    const n = Number(value);
    return RISK_PCTS.includes(n) ? n : 1.5;
  };
  const AGGRO = {
    calm: { threshold: 0.10, cooldown: 12000 },
    normal: { threshold: 0.045, cooldown: 6000 },
    fast: { threshold: 0.02, cooldown: 3000 },
  };
  // مدد الصفقات الخاطفة (بالمللي ثانية) — البوت بيقفل الصفقة تلقائياً عند انتهاء العداد
  const SCALP_DURATIONS = [5000, 10000, 15000, 30000, 60000];
  const durationLabel = (ms) => (ms >= 60000 ? `${Math.round(ms / 60000)}m` : `${Math.round(ms / 1000)}s`);

  // فئات أصول البوت: عملات رقمية + معادن (ذهب/فضة/نحاس) + أسهم عالمية
  const ASSET_TABS = ['crypto', 'commodity', 'stock'];
  const ASSET_PICKS = {
    crypto: [
      { sym: 'BTC', label: 'BTC', name: 'بيتكوين' },
      { sym: 'ETH', label: 'ETH', name: 'إيثريوم' },
      { sym: 'SOL', label: 'SOL', name: 'سولانا' },
      { sym: 'BNB', label: 'BNB', name: 'BNB' },
      { sym: 'XRP', label: 'XRP', name: 'XRP' },
      { sym: 'DOGE', label: 'DOGE', name: 'دوجكوين' },
    ],
    commodity: [
      { sym: 'GC=F', label: 'XAU/USD', name: 'الذهب' },
      { sym: 'SI=F', label: 'XAG/USD', name: 'الفضة' },
      { sym: 'PL=F', label: 'XPT/USD', name: 'البلاتين' },
      { sym: 'PA=F', label: 'XPD/USD', name: 'البلاديوم' },
      { sym: 'HG=F', label: 'HG/USD', name: 'النحاس' },
      { sym: 'CL=F', label: 'WTI/USD', name: 'النفط الخام' },
      { sym: 'NG=F', label: 'NG/USD', name: 'الغاز الطبيعي' },
    ],
    stock: [
      { sym: 'AAPL', label: 'AAPL', name: 'Apple' },
      { sym: 'TSLA', label: 'TSLA', name: 'Tesla' },
      { sym: 'NVDA', label: 'NVDA', name: 'NVIDIA' },
      { sym: 'MSFT', label: 'MSFT', name: 'Microsoft' },
      { sym: 'AMZN', label: 'AMZN', name: 'Amazon' },
      { sym: 'GOOGL', label: 'GOOGL', name: 'Alphabet' },
      { sym: 'META', label: 'META', name: 'Meta' },
      { sym: 'NFLX', label: 'NFLX', name: 'Netflix' },
    ],
  };
  function assetPickMeta(sym) {
    for (const list of Object.values(ASSET_PICKS)) {
      const item = list.find((p) => p.sym === sym);
      if (item) return item;
    }
    return { sym, label: sym, name: sym };
  }

  function loadPlan() {
    try {
      const raw = String(localStorage.getItem(PLAN_KEY) || 'free');
      const key = PLAN_LEGACY[raw] || raw;
      return planById(key).id;
    } catch (error) { return 'free'; }
  }
  let currentPlan = loadPlan();
  let currentPlanExpires = '';
  // Super Admin / المالك: وصول كامل لكل الأدوات والـ AI Bot من غير باقة
  let fullAccess = false;
  const savePlan = () => { try { localStorage.setItem(PLAN_KEY, currentPlan); } catch (error) { /* تجاهل */ } };
  const planLabel = (id) => {
    const p = planById(id);
    return p.id === 'free' ? 'بدون باقة' : p.name.replace('اشتراك ', '');
  };

  function symbolAssetMap() {
    const map = new Map();
    state.assets.forEach((a) => { if (a.price != null) map.set(String(a.symbol || '').toUpperCase(), a); });
    return map;
  }

  function loadBot() {
    try {
      const raw = JSON.parse(localStorage.getItem(BOT_KEY) || 'null');
      if (raw && raw.stats && Array.isArray(raw.positions) && Array.isArray(raw.history)) {
        raw.protection = raw.protection !== false;
        raw.evaluations = Array.isArray(raw.evaluations) ? raw.evaluations : [];
        raw.duration = SCALP_DURATIONS.includes(Number(raw.duration)) ? Number(raw.duration) : 60000;
        raw.assetTab = ASSET_TABS.includes(raw.assetTab) ? raw.assetTab : 'crypto';
        raw.assets = Array.isArray(raw.assets) && raw.assets.length ? raw.assets : ['BTC', 'ETH', 'SOL'];
        raw.riskPct = clampRiskPct(raw.riskPct);
        raw.closed = Array.isArray(raw.closed) ? raw.closed : [];
        raw.stats = { trades: 0, wins: 0, losses: 0, profit: 0, slHits: 0, tpHits: 0, timeCloses: 0, ...raw.stats };
        // مراكز قديمة من نسخة سابقة: نفرض عليها وقف خسارة إجباري وهيكل المخاطرة الجديد
        for (const p of raw.positions) {
          const profile = RISK[raw.risk] || RISK.med;
          if (!(Number(p.slPct) > 0)) p.slPct = profile.sl;
          if (!(Number(p.tpPct) > 0)) p.tpPct = profile.tp;
          if (!(Number(p.slPrice) > 0) && Number(p.entry) > 0) {
            const dir = p.side === 'buy' ? 1 : -1;
            p.slPrice = Math.round(p.entry * (1 - dir * Number(p.slPct) / 100) * 100) / 100;
          }
          if (!(Number(p.riskAmount) > 0)) p.riskAmount = Math.round(Number(p.notional) * Number(p.slPct)) / 100;
        }
        return raw;
      }
    } catch (error) { /* تجاهل */ }
    return {
      enabled: false, risk: 'med', riskPct: 1.5, strategy: 'momentum', aggro: 'normal',
      assets: ['BTC', 'ETH', 'SOL'], assetTab: 'crypto', maxPositions: 3, protection: true,
      duration: 60000,
      stats: { trades: 0, wins: 0, losses: 0, profit: 0, slHits: 0, tpHits: 0, timeCloses: 0 },
      positions: [],
      evaluations: [],
      history: [],
      closed: [],
    };
  }
  let botState = loadBot();
  const saveBot = () => { try { localStorage.setItem(BOT_KEY, JSON.stringify(botState)); } catch (error) { /* تجاهل */ } };
  const planAllowsAI = () => fullAccess || planById(currentPlan).ai;
  const accessPlan = () => planById(fullAccess ? 'yearly' : currentPlan);
  const planCap = () => Number(accessPlan().cap) || 0;
  const effectiveCap = () => Math.min(botState.maxPositions, planCap());
  const filterThreshold = () => Number(accessPlan().threshold) || 58;
  const deepAnalysis = () => !!accessPlan().deep;
  const smartCap = () => Number(accessPlan().smart) || 0;

  function loadSmart() {
    try {
      const raw = JSON.parse(localStorage.getItem(SMART_KEY) || 'null');
      if (raw && Array.isArray(raw.allocations)) return raw;
    } catch (error) { /* تجاهل */ }
    return { allocations: [] };
  }
  let smartState = loadSmart();
  const saveSmart = () => { try { localStorage.setItem(SMART_KEY, JSON.stringify(smartState)); } catch (error) { /* تجاهل */ } };

  function updatePlanBadges() {
    const p = planById(currentPlan);
    const tier = fullAccess ? 'owner' : p.id;
    const label = $('#plan-btn-label');
    if (label) label.textContent = fullAccess ? 'Super Admin' : (currentPlan === 'free' ? 'ترقية' : planLabel(currentPlan));
    const btn = $('#plan-btn');
    if (btn) {
      btn.dataset.tier = tier;
      btn.title = fullAccess
        ? 'حساب Super Admin — كل الأدوات والـ AI Bot مفتوحة بدون باقة'
        : `باقتك الحالية: ${p.id === 'free' ? 'بدون باقة' : p.name}${currentPlanExpires ? ` — حتى ${authStamp(currentPlanExpires)}` : ''} — اضغط للتغيير`;
    }
    const nav = $('#agent-nav-plan');
    if (nav) { nav.textContent = fullAccess ? 'OWNER' : (p.id === 'free' ? 'FREE' : p.id.toUpperCase()); nav.dataset.tier = tier; }
    const chip = $('#agent-plan-chip');
    if (chip) {
      chip.textContent = fullAccess ? 'Super Admin — وصول كامل' : (currentPlanExpires ? `${p.name} — حتى ${authStamp(currentPlanExpires)}` : p.name);
      chip.dataset.tier = tier;
    }
  }

  // ---------- الاشتراكات ----------
  const PLAN_MATRIX = [
    { label: 'أسعار لحظية + PnL لحظي لكل مركز', free: '✓', weekly: '✓', monthly: '✓', yearly: '✓' },
    { label: 'بوت التداول الآلي الذكي', free: '✕', weekly: '✓', monthly: '✓', yearly: '✓' },
    { label: 'محرك تقييم الصفقات AI (RSI · EMA 9/21 · سيولة)', free: '✕', weekly: '✓', monthly: '✓', yearly: '✓' },
    { label: 'حماية رأس المال وإغلاق المراكز تلقائياً', free: '✕', weekly: '✓', monthly: '✓', yearly: '✓' },
    { label: 'النسخ الذكي للاستراتيجيات', free: '✕', weekly: 'استراتيجية واحدة', monthly: 'حتى 2', yearly: 'حتى 3' },
    { label: 'تفصيل المؤشرات الخارق Super Analysis', free: '✕', weekly: '✕', monthly: '✕', yearly: '✓' },
    { label: 'حد المراكز المتزامنة', free: '0', weekly: '2', monthly: '4', yearly: '6' },
    { label: 'مدة الباقة', free: '—', weekly: '7 أيام', monthly: '30 يوماً', yearly: '365 يوماً' },
  ];
  function renderPlans() {
    const grid = $('#plans-grid');
    if (!grid) return;
    grid.innerHTML = PAID_PLANS.map((p) => {
      const isCurrent = p.id === currentPlan;
      const btnTxt = isCurrent ? 'باقتك الحالية ✓' : `اشترك الآن — ${p.price} ج.م`;
      return `<article class="plan-card ${p.popular ? 'plan-card--popular' : ''} ${isCurrent ? 'is-current' : ''}" style="--h:${p.hue}">
        ${p.popular ? '<span class="plan-card__flag">الأكثر اختياراً</span>' : ''}
        <div class="plan-card__top"><span class="plan-card__icon">${p.icon}</span><div><b>${esc(p.name)}</b><small>${esc(p.tagline)}</small></div><span class="plan-card__vip">${p.days} يوم</span></div>
        <div class="plan-card__price"><b>${p.price.toLocaleString('en-US')} ج.م</b><span>/${p.period}</span></div>
        <ul class="plan-card__features">${p.features.map((f) => `<li><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7"/></svg>${esc(f)}</li>`).join('')}</ul>
        <button class="plan-card__btn" type="button" data-plan="${p.id}" ${isCurrent ? 'disabled' : ''}>${btnTxt}</button>
      </article>`;
    }).join('');
    const matrix = $('#plans-matrix');
    if (matrix) {
      matrix.innerHTML = `<div class="matrix__head"><span>الميزة</span><span>بدون باقة</span><span>أسبوعي</span><span>شهري</span><span>سنوي</span></div>` +
        PLAN_MATRIX.map((r) => `<div class="matrix__row"><span>${esc(r.label)}</span>${['free', 'weekly', 'monthly', 'yearly'].map((k) => {
          const v = r[k];
          const cls = v === '✓' ? 'yes' : v === '✕' ? 'no' : 'txt';
          return `<span class="matrix__cell ${cls}">${esc(v)}</span>`;
        }).join('')}</div>`).join('');
    }
  }
  // ---------- إقفال الفترة التجريبية (48 ساعة) ----------
  let trialLocked = false;
  let trialLockSuspended = false; // متوقف مؤقتًا لحد ما المستخدم يفتح شاشة الباقات/الدفع
  function isAccessLocked(user) {
    if (!user) return false;
    if (user.full_access || user.is_admin || user.role === 'super_admin') return false;
    return user.access_locked === true;
  }
  function fillTrialLock(user) {
    const dateEl = $('#trial-lock-date');
    if (!dateEl) return;
    let txt = '—';
    const iso = user && user.trial_expires_at;
    if (iso) {
      const d = new Date(iso);
      if (!isNaN(d.getTime())) {
        try {
          txt = d.toLocaleString('ar-EG', { dateStyle: 'medium', timeStyle: 'short' });
        } catch (error) {
          txt = d.toLocaleString();
        }
      }
    }
    dateEl.textContent = txt;
  }
  function showTrialLockNow(user) {
    const el = $('#trial-lock');
    if (!el) return;
    fillTrialLock(user || currentUser);
    el.hidden = false;
    document.body.style.overflow = 'hidden';
  }
  function showTrialLock(user) {
    trialLocked = true;
    if (!trialLockSuspended) showTrialLockNow(user);
  }
  function clearTrialLock() {
    trialLocked = false;
    trialLockSuspended = false;
    const el = $('#trial-lock');
    if (el) el.hidden = true;
  }
  function suspendTrialLock() {
    if (!trialLocked) return false;
    trialLockSuspended = true;
    const el = $('#trial-lock');
    if (el) el.hidden = true;
    return true;
  }
  function maybeLockAccess(user) {
    if (isAccessLocked(user)) {
      showTrialLock(user);
    } else {
      const wasHidden = !trialLocked;
      clearTrialLock();
      if (!wasHidden) document.body.style.overflow = '';
    }
  }

  function openPlans() {
    renderPlans();
    const m = $('#plans-modal');
    if (m) {
      m.hidden = false;
      const panel = m.querySelector('.modal__panel');
      if (panel) panel.scrollTop = 0;
    }
    document.body.style.overflow = 'hidden';
  }
  function closePlans() {
    const m = $('#plans-modal');
    if (m) m.hidden = true;
    if (trialLocked) {
      trialLockSuspended = false;
      showTrialLockNow();
    } else {
      document.body.style.overflow = '';
    }
  }
  function activatePlan(id) {
    const key = planById(id).id;
    if (key === currentPlan && key !== 'free') return;
    currentPlan = key;
    if (key === 'free') currentPlanExpires = '';
    savePlan();
    if (!planAllowsAI() && smartState.allocations.length) {
      const prices = symbolAssetMap();
      for (const a of smartState.allocations) {
        for (const p of a.positions) {
          const asset = prices.get(p.symbol);
          settleCopyPosition(a, p, asset ? Number(asset.price) : p.entry);
        }
        a.positions = [];
        if (window.PulseTrade) window.PulseTrade.addUsdt(Math.max(0, a.equity));
      }
      smartState.allocations = [];
      saveSmart();
      saveBot();
      toast('تم إيقاف النسخ الذكي واسترداد رأس ماله — الخدمة متاحة في الباقات المدفوعة', 'info');
    }
    renderPlans();
    updatePlanBadges();
    if (state.view === 'agent') renderAgent();
  }

  // ---------- الاشتراك التجريبي (Trial Payment Flow) ----------
  let pendingCheckoutPlan = null;
  let checkoutBusy = false;
  let lastSubscriptionRequest = null;
  let checkoutInfo = null;
  let checkoutQuote = null;
  let checkoutMethod = 'instapay';
  let paypalSdkPromise = null;

  const checkoutMoney = (n) => Number(n || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const PAY_METHOD_LABELS = {
    instapay: 'إنستاباي',
    bank: 'تحويل بنكي',
    wallet: 'محفظة إلكترونية',
    paypal: 'PayPal',
    manual: 'تحويل يدوي',
  };

  function checkoutError(msg) {
    const el = $('#checkout-error');
    if (!el) return;
    el.hidden = !msg;
    el.textContent = msg || '';
  }
  function showCheckoutStep(step) {
    const body = $('#checkout-body');
    const ok = $('#checkout-success');
    if (body) body.hidden = step !== 'form';
    if (ok) ok.hidden = step !== 'success';
  }

  function renderPayFields(method, fields) {
    const box = $(`#pay-${method}-fields`);
    if (!box) return;
    box.innerHTML = (fields || []).map((f) => `
      <div class="pay-account__row">
        <span>${esc(f.label)}</span>
        <b ${f.ltr ? 'dir="ltr"' : ''}>${esc(f.value || '—')}</b>
        ${f.copy ? `<button type="button" class="pay-copy" data-copy="${esc(f.value)}">نسخ</button>` : ''}
      </div>`).join('');
    box.querySelectorAll('[data-copy]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const value = btn.getAttribute('data-copy') || '';
        if (!value) return;
        let ok = false;
        try { await navigator.clipboard.writeText(value); ok = true; } catch (error) { ok = false; }
        toast(ok ? 'تم نسخ البيانات' : `انسخ يدويًا: ${value}`, ok ? 'success' : 'info');
      });
    });
  }

  function renderPaymentMethods(info) {
    ['instapay', 'bank', 'wallet', 'paypal'].forEach((id) => {
      const method = info && info.methods && info.methods[id];
      const btn = document.querySelector(`[data-pay-method="${id}"]`);
      if (btn) {
        const enabled = !!(method && method.enabled);
        btn.disabled = !enabled;
        btn.classList.toggle('is-disabled', !enabled);
        btn.title = enabled ? '' : `${method ? method.label : id} غير مفعّل من السيرفر`;
      }
      if (method) renderPayFields(id, method.fields);
    });
  }

  function loadPayPalSdk(clientId, currency) {
    if (window.paypal && window.paypal.Buttons) return Promise.resolve(window.paypal);
    if (paypalSdkPromise) return paypalSdkPromise;
    paypalSdkPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://www.paypal.com/sdk/js?client-id=' + encodeURIComponent(clientId)
        + '&currency=' + encodeURIComponent(currency || 'USD') + '&intent=capture&components=buttons';
      script.async = true;
      script.onload = () => (window.paypal && window.paypal.Buttons ? resolve(window.paypal) : reject(new Error('paypal')));
      script.onerror = () => reject(new Error('paypal'));
      document.head.appendChild(script);
    }).catch((error) => { paypalSdkPromise = null; throw error; });
    return paypalSdkPromise;
  }

  async function initPayPal() {
    const pp = checkoutInfo && checkoutInfo.paypal;
    const box = $('#paypal-button-container');
    const note = $('#paypal-note');
    if (!box) return;
    box.innerHTML = '';
    if (!pp || !pp.enabled) {
      if (note) note.textContent = 'PayPal غير مفعّل على السيرفر حاليًا — اختار إنستاباي أو تحويل بنكي أو محفظة.';
      return;
    }
    if (note) note.textContent = 'هيتم تفعيل الباقة تلقائيًا فور تأكيد الدفع من PayPal.';
    try {
      const sdk = await loadPayPalSdk(pp.client_id, pp.currency);
      box.innerHTML = '';
      sdk.Buttons({
        style: { layout: 'vertical', color: 'gold', shape: 'pill', label: 'paypal', height: 44 },
        createOrder: async () => {
          checkoutError(null);
          const p = planById(pendingCheckoutPlan);
          if (!p || p.id === 'free') throw new Error('plan');
          const res = await fetch('/api/subscriptions/paypal/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ plan: p.id }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            checkoutError(data.error || 'تعذّر إنشاء طلب PayPal — جرّب تاني');
            throw new Error('paypal_create');
          }
          return data.id;
        },
        onApprove: async (data) => {
          checkoutError(null);
          const res = await fetch('/api/subscriptions/paypal/capture', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ order_id: data.orderID }),
          });
          const out = await res.json().catch(() => ({}));
          if (!res.ok || !out.ok) {
            checkoutError(out.error || 'تعذّر تأكيد الدفع — جرّب تاني أو تواصل مع الدعم');
            return;
          }
          lastSubscriptionRequest = out.request || null;
          showPaypalSuccess(out, planById(pendingCheckoutPlan));
          if (window.PulseSound) window.PulseSound.play('success');
          syncSubscription(true);
        },
        onCancel: () => toast('اتلغى الدفع من PayPal — تقدر تجرّب تاني', 'info'),
        onError: () => checkoutError('تعذّر إتمام الدفع عبر PayPal — جرّب تاني أو استخدم الدفع اليدوي'),
      }).render('#paypal-button-container');
    } catch (error) {
      if (note) note.textContent = 'تعذّر تحميل PayPal — جرّب تحديث الصفحة أو استخدم الدفع اليدوي.';
    }
  }

  function setPaymentMethod(method) {
    const info = checkoutInfo && checkoutInfo.methods && checkoutInfo.methods[method];
    if (!info || !info.enabled) return;
    checkoutMethod = method;
    document.querySelectorAll('[data-pay-method]').forEach((btn) => {
      const active = btn.getAttribute('data-pay-method') === method;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-pay-panel]').forEach((panel) => {
      panel.hidden = panel.getAttribute('data-pay-panel') !== method;
    });
    const isPaypal = method === 'paypal';
    const refField = $('#co-reference-field');
    const noteField = $('#co-note-field');
    const submit = $('#checkout-submit');
    if (refField) refField.hidden = isPaypal;
    if (noteField) noteField.hidden = isPaypal;
    if (submit) submit.hidden = isPaypal;
    const txt = $('#checkout-submit-txt');
    if (txt && !isPaypal) txt.textContent = `إرسال طلب التفعيل — ${info.label}`;
    checkoutError(null);
    if (isPaypal) initPayPal();
    else { const f = $('#co-reference'); if (f) f.focus(); }
  }
  async function openCheckout(id) {
    const p = planById(id);
    if (!p || p.id === 'free') return;
    const account = currentUser || readAccount();
    if (!account || !account.id) {
      closePlans();
      toast('سجّل حسابك الأول (مجاناً) وبعدها ابعت طلب الاشتراك', 'info');
      openAccount();
      return;
    }
    pendingCheckoutPlan = p.id;
    checkoutBusy = false;
    checkoutInfo = null;
    checkoutQuote = null;
    checkoutMethod = 'instapay';
    paypalSdkPromise = null;
    closePlans();
    const form = $('#checkout-form');
    if (form) form.reset();
    const sp = document.querySelector('.checkout__spinner');
    if (sp) sp.hidden = true;
    const btn = $('#checkout-submit');
    if (btn) { btn.disabled = false; btn.hidden = false; }
    const txt = $('#checkout-submit-txt');
    if (txt) txt.textContent = 'إرسال طلب التفعيل';
    checkoutError(null);
    showCheckoutStep('form');
    const set = (sel, val) => { const n = $(sel); if (n) n.textContent = val; };
    set('#checkout-plan-icon', p.icon);
    set('#checkout-plan-name', p.name);
    set('#checkout-plan-tag', `${p.tagline} — ${p.days} يوم`);
    set('#checkout-price', `${p.price.toLocaleString('en-US')} ج.م`);
    set('#checkout-period', `/${p.period}`);
    set('#checkout-title', 'إتمام الاشتراك');
    set('#checkout-amount', '…');
    const benefits = $('#checkout-benefits');
    if (benefits) benefits.innerHTML = p.features.slice(0, 4).map((f) => `<li>${esc(f)}</li>`).join('');
    const paypalBox = $('#paypal-button-container');
    if (paypalBox) paypalBox.innerHTML = '';
    const modal = $('#checkout-modal');
    if (modal) {
      modal.hidden = false;
      const panel = modal.querySelector('.modal__panel');
      if (panel) panel.scrollTop = 0;
    }
    document.body.style.overflow = 'hidden';
    try {
      const [quoteRes, infoRes] = await Promise.all([
        fetch('/api/subscriptions/quote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: p.id }),
        }),
        fetch('/api/subscriptions/checkout-info', {
          headers: { Accept: 'application/json' },
          cache: 'no-store',
        }),
      ]);
      const quote = await quoteRes.json().catch(() => ({}));
      const info = await infoRes.json().catch(() => ({}));
      if (quoteRes.status === 401) {
        closeCheckout();
        openAccount();
        return;
      }
      if (!quoteRes.ok || !quote.ok) throw new Error((quote && quote.error) || 'quote');
      if (!infoRes.ok || !info.ok) throw new Error((info && info.error) || 'info');
      checkoutInfo = info;
      checkoutQuote = quote;
      set('#checkout-amount', `${checkoutMoney(quote.amount)} ج.م`);
      renderPaymentMethods(info);
      const first = ['instapay', 'bank', 'wallet', 'paypal'].find((key) => info.methods && info.methods[key] && info.methods[key].enabled) || 'instapay';
      setPaymentMethod(first);
    } catch (error) {
      checkoutError('تعذّر جلب بيانات الدفع — اقفل النافذة وجرّب تاني.');
    }
  }
  function closeCheckout() {
    if (checkoutBusy) return;
    const modal = $('#checkout-modal');
    if (modal) modal.hidden = true;
    pendingCheckoutPlan = null;
    checkoutInfo = null;
    checkoutQuote = null;
    checkoutMethod = 'instapay';
    const form = $('#checkout-form');
    if (form) form.reset();
    const paypalBox = $('#paypal-button-container');
    if (paypalBox) paypalBox.innerHTML = '';
    checkoutError(null);
    if (trialLocked) {
      trialLockSuspended = false;
      showTrialLockNow();
    } else {
      document.body.style.overflow = '';
    }
  }
  async function submitCheckout(e) {
    if (e) e.preventDefault();
    if (checkoutBusy) return;
    const p = planById(pendingCheckoutPlan);
    if (!p || p.id === 'free') { closeCheckout(); return; }
    if (checkoutMethod === 'paypal') return;
    const account = currentUser || readAccount();
    if (!account || !account.id) {
      checkoutError('لازم تسجّل حساب أولاً قبل إرسال طلب الاشتراك');
      return;
    }
    if (!checkoutInfo || !checkoutQuote) {
      checkoutError('بيانات الدفع لسه بتحمّل — استنى ثانية وجرّب تاني.');
      return;
    }
    const reference = fieldValue('#co-reference').trim();
    const note = fieldValue('#co-note').trim();
    if (reference.length < 4) {
      checkoutError('رقم العملية المرجعي إلزامي — اكتب رقم التحويل من تطبيق الدفع.');
      const ref = $('#co-reference');
      if (ref) ref.focus();
      return;
    }
    checkoutError(null);
    checkoutBusy = true;
    const btn = $('#checkout-submit');
    const txt = $('#checkout-submit-txt');
    const sp = document.querySelector('.checkout__spinner');
    if (btn) btn.disabled = true;
    if (sp) sp.hidden = false;
    if (txt) txt.textContent = 'جارٍ تسجيل طلب الاشتراك…';
    try {
      const res = await fetch('/api/subscriptions/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: p.id, method: checkoutMethod, reference, note }),
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) {
        checkoutError((data && data.error) || 'تعذّر تسجيل الطلب — جرّب تاني');
        if (window.PulseSound) window.PulseSound.play('error');
        return;
      }
      lastSubscriptionRequest = data.request || null;
      showRequestSuccess(data.request, p, reference);
      if (window.PulseSound) window.PulseSound.play('success');
    } catch (error) {
      checkoutError(ACCOUNT_ERRORS.network);
    } finally {
      checkoutBusy = false;
      if (sp) sp.hidden = true;
      if (btn) btn.disabled = false;
    }
  }
  function showRequestSuccess(request, p, reference) {
    document.body.style.overflow = 'hidden';
    const amount = request && request.amount != null ? request.amount : ((checkoutQuote && checkoutQuote.amount) || p.price);
    const method = (request && request.method) || checkoutMethod;
    const methodLabel = (request && request.method_label) || PAY_METHOD_LABELS[method] || method;
    const set = (sel, val) => { const n = $(sel); if (n) n.textContent = val; };
    set('#checkout-title', 'تم تسجيل الطلب');
    set('#checkout-success-title', 'طلب التفعيل اتسجّل — بانتظار مراجعة الإدارة');
    set('#checkout-success-sub', `تم تسجيل طلب ${p.name} بمبلغ ${checkoutMoney(amount)} ج.م عبر ${methodLabel} — الإدارة هتراجع رقم العملية وتفعّل الباقة.`);
    const list = $('#checkout-success-list');
    if (list) {
      const rows = [
        `الباقة: ${p.name} — ${p.days} يوم`,
        `المبلغ المطلوب: ${checkoutMoney(amount)} ج.م`,
        `وسيلة الدفع: ${methodLabel}`,
        `حالة الطلب: Pending — قيد المراجعة`,
      ];
      if (reference) rows.push(`رقم العملية: ${reference}`);
      if (request && request.id) rows.push(`رقم الطلب: #${request.id}`);
      list.innerHTML = rows.map((r) => `<li>${esc(r)}</li>`).join('');
    }
    showCheckoutStep('success');
  }

  function showPaypalSuccess(out, p) {
    document.body.style.overflow = 'hidden';
    const request = (out && out.request) || {};
    const amount = request.amount != null ? request.amount : ((checkoutQuote && checkoutQuote.amount) || (p && p.price) || 0);
    const set = (sel, val) => { const n = $(sel); if (n) n.textContent = val; };
    set('#checkout-title', 'تم الدفع بنجاح');
    set('#checkout-success-title', `تم تفعيل ${p ? p.name : 'الباقة'} تلقائيًا`);
    set('#checkout-success-sub', `تم الدفع عبر PayPal وتفعيل الباقة فورًا — ابدأ التداول دلوقتي.`);
    const list = $('#checkout-success-list');
    if (list) {
      const rows = [
        `الباقة: ${p ? `${p.name} — ${p.days} يوم` : '—'}`,
        `المبلغ: ${checkoutMoney(amount)} ج.م`,
        'وسيلة الدفع: PayPal',
        'الحالة: مفعّلة ✓',
      ];
      if (request.id) rows.push(`رقم الطلب: #${request.id}`);
      list.innerHTML = rows.map((r) => `<li>${esc(r)}</li>`).join('');
    }
    showCheckoutStep('success');
  }
  function finishCheckout() {
    closeCheckout();
    setView('agent');
    const pending = lastSubscriptionRequest && lastSubscriptionRequest.status === 'pending';
    toast(pending ? 'طلبك قيد المراجعة — هيتفعّل بعد موافقة الأدمن' : 'تم تسجيل الطلب — تقدر تتابع حالته من لوحة الاشتراك', 'info');
  }

  // مزامنة الباقة الفعلية من السيرفر (بعد موافقة الأدمن أو عند فتح المنصة)
  let lastSyncAt = 0;
  const renderAgentSafe = () => { if (state.view === 'agent') renderAgent(); };
  // فحص موحّد للوصول: باقة نشطة (weekly/monthly/yearly) + تاريخ صلاحية سليم، أو حساب Super Admin
  function hasPremiumAccess(user) {
    if (!user) return false;
    if (user.full_access || user.is_admin || user.role === 'super_admin') return true;
    return !!user.plan_active && ['weekly', 'monthly', 'yearly'].includes(String(user.plan || '').toLowerCase());
  }
  function handleSessionLoss() {
    if (!currentUser) return;
    currentUser = null;
    profileSubscription = null;
    setAdminAccess(null);
    try { localStorage.removeItem(ACCOUNT_KEY); } catch (error) { /* تجاهل */ }
    updateAccountButton();
    applyAuthGate(null);
    toast('انتهت الجلسة — سجّل دخول تاني', 'info');
  }

  async function syncSubscription(force = false) {
    const nowMs = Date.now();
    if (!force && nowMs - lastSyncAt < 8000) return;
    lastSyncAt = nowMs;
    if (!currentUser) {
      const hadAccess = fullAccess || currentPlan !== 'free';
      fullAccess = false;
      if (currentPlan !== 'free') activatePlan('free');
      if (hadAccess) { currentPlanExpires = ''; updatePlanBadges(); renderAgentSafe(); }
      return;
    }
    try {
      const res = await fetch('/api/subscriptions/status', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (res.status === 401) { handleSessionLoss(); return; }
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.ok || !data.user) return;
      lastSubscriptionRequest = data.request || null;
      const user = data.user;
      profileSubscription = data.subscription || null;
      currentUser = Object.assign({}, currentUser, user);
      saveAccount(currentUser);
      syncWalletFromServer(currentUser);
      renderProfileAccount();
      maybeShowOnboarding(currentUser);
      const wasFull = fullAccess;
      const prevPlan = currentPlan;
      fullAccess = !!(user.full_access || user.is_admin || user.role === 'super_admin');
      if (fullAccess) {
        currentPlanExpires = '';
        if (currentPlan !== 'yearly') { currentPlan = 'yearly'; savePlan(); }
        renderPlans();
        updatePlanBadges();
        renderAgentSafe();
        maybeLockAccess(currentUser);
        if (!wasFull) toast('حساب Super Admin — كل الأدوات والـ AI Bot مفتوحة تلقائياً', 'success');
        return;
      }
      const serverPlan = planById(user.plan).id;
      if (hasPremiumAccess(user) && serverPlan !== 'free') {
        currentPlanExpires = user.plan_expires_at || '';
        if (wasFull || serverPlan !== currentPlan) {
          activatePlan(serverPlan);
          if (serverPlan !== prevPlan) toast(`باقتك ${planLabel(serverPlan)} مفعّلة — ميزات الذكاء الاصطناعي اتفتحت`, 'success');
        }
        updatePlanBadges();
        renderAgentSafe();
        maybeLockAccess(currentUser);
      } else {
        if (wasFull || currentPlan !== 'free') activatePlan('free');
        currentPlanExpires = '';
        updatePlanBadges();
        renderAgentSafe();
        maybeLockAccess(currentUser);
      }
    } catch (error) { /* السيرفر غير متاح — نحتفظ بالحالة المحلية */ }
  }

  // ربط رصيد المحفظة المعروض بالرصيد الفعلي في قاعدة البيانات.
  // بنطبّق رصيد السيرفر لما يتغيّر (أول دخول أو تعديل من الإدارة) من غير ما نمسح تقدم التداول المحلي كل مرة.
  const SERVER_BALANCE_KEY = 'pulselive.demo.serverbalance.v1';
  function syncWalletFromServer(user) {
    if (!user || !window.PulseTrade || typeof window.PulseTrade.setUsdt !== 'function') return;
    const value = Number(user.balance);
    if (!Number.isFinite(value)) return;
    const server = Math.max(0, Math.round(value * 100) / 100);
    // الرصيد المحلي الحالي في المحفظة التجريبية — ده اللي فورم التداول بيعرضه
    const local = typeof window.PulseTrade.getUsdt === 'function'
      ? Number(window.PulseTrade.getUsdt())
      : null;
    let last = null;
    try {
      const raw = localStorage.getItem(SERVER_BALANCE_KEY);
      if (raw != null) last = Number(raw);
    } catch (error) { /* تجاهل */ }
    // نزامن لو: أول مرة (مفيش قيمة سابقة)، أو رصيد السيرفر اتغيّر (تعديل من الإدارة)،
    // أو المحفظة المحلية فاضية/قيمة غير صالحة بينما السيرفر فيه رصيد
    // (ده اللي كان بيسيب الفورم يعرض «0.00 USDT» رغم وجود رصيد متاح).
    const serverChanged = last === null || Math.abs(last - server) > 1e-9;
    const localBroken = server > 0 && (local == null || !Number.isFinite(local) || local <= 0);
    if (serverChanged || localBroken) {
      window.PulseTrade.setUsdt(server);
      try { localStorage.setItem(SERVER_BALANCE_KEY, String(server)); } catch (error) { /* تجاهل */ }
    }
  }

  // ---------- إشارات السعر اللحظية ----------
  const priceTrail = new Map();
  let lastOpenTs = 0;
  function trackPrices(prices) {
    prices.forEach((a, sym) => {
      const arr = priceTrail.get(sym) || [];
      arr.push(Number(a.price));
      if (arr.length > 8) arr.shift();
      priceTrail.set(sym, arr);
    });
  }
  function momentum(sym) {
    const arr = priceTrail.get(sym);
    if (!arr || arr.length < 3) return 0;
    const first = arr[0];
    const last = arr[arr.length - 1];
    return first ? (last - first) / first * 100 : 0;
  }
  function signalFor(sym, asset) {
    const mom = momentum(sym);
    const day = Number(asset.change_pct) || 0;
    const series = seriesFor(sym, asset);
    const trend = series.length >= 2 && series[0] ? (series[series.length - 1] - series[0]) / series[0] * 100 : day;
    if (botState.strategy === 'meanrev') return -(mom * 0.8) + day * 0.1;
    return mom * 0.7 + trend * 0.2 + day * 0.1;
  }
  const money = (value) => {
    const n = Math.round((Number(value) + Number.EPSILON) * 100) / 100;
    return Object.is(n, -0) ? 0 : n;
  };
  const pctRound = (value) => {
    const n = Math.round((Number(value) + Number.EPSILON) * 100) / 100;
    return Object.is(n, -0) ? 0 : n;
  };
  function posLeverage(p) {
    return Math.min(50, Math.max(1, Math.round(Number(p.leverage) || 1)));
  }
  function posPnl(p, cur) {
    if (cur == null || !p.entry) return 0;
    const dir = p.side === 'buy' ? 1 : -1;
    const qty = Number(p.qty) || 0;
    return money(dir * (Number(cur) - Number(p.entry)) * qty * posLeverage(p));
  }
  // PnL مقصوص عند التصفية: الخسارة لا تتجاوز الهامش المحجوز
  function cappedPnl(p, cur) {
    const margin = Number(p.notional) || 0;
    const pnl = posPnl(p, cur);
    return pnl < -margin ? money(-margin) : pnl;
  }

  /* ---------- المؤشرات الفنية للحظية (RSI · المتوسطات · السيولة · التقلب) ---------- */
  function seriesFor(sym, asset) {
    const out = Array.isArray(asset.spark) ? asset.spark.map(Number).filter(Number.isFinite) : [];
    const trail = priceTrail.get(sym) || [];
    for (const v of trail) {
      if (!out.length || Math.abs(out[out.length - 1] - v) > 1e-12) out.push(v);
    }
    return out;
  }
  function rsiOf(series, period) {
    const n = period || 14;
    if (!series || series.length < n + 1) return null;
    let gains = 0;
    let losses = 0;
    for (let i = series.length - n; i < series.length; i++) {
      const d = series[i] - series[i - 1];
      if (d >= 0) gains += d; else losses -= d;
    }
    if (losses === 0) return 100;
    return 100 - 100 / (1 + gains / losses);
  }
  // EMA — المتوسط المتحرك الأسي (أدق من SMA في التقاط الانعكاس المبكر)
  function emaSeries(series, period) {
    if (!Array.isArray(series) || series.length < period || period < 2) return [];
    const k = 2 / (period + 1);
    const out = [];
    let prev = null;
    for (let i = 0; i < series.length; i++) {
      if (i === period - 1) {
        let sum = 0;
        for (let j = 0; j < period; j++) sum += Number(series[j]) || 0;
        prev = sum / period;
        out.push(prev);
      } else if (i >= period) {
        prev = (Number(series[i]) || 0) * k + prev * (1 - k);
        out.push(prev);
      }
    }
    return out;
  }
  function emaOf(series, period) {
    const arr = emaSeries(series, period);
    return arr.length ? arr[arr.length - 1] : null;
  }
  const EMA_FAST = 9;
  const EMA_SLOW = 21;
  const CONFLUENCE_MIN = 66;

  // تقاطع EMA 9/21 + فلتر RSI — إشارة الدخول لازم تكون متوافقة في الاتجاه والزخم
  function confluenceFor(sym, asset, side) {
    const series = seriesFor(sym, asset);
    const dir = side === 'buy' ? 1 : -1;
    const rsi = rsiOf(series, 14);
    const fastSeries = emaSeries(series, EMA_FAST);
    const slowSeries = emaSeries(series, EMA_SLOW);
    const fast = fastSeries.length ? fastSeries[fastSeries.length - 1] : null;
    const slow = slowSeries.length ? slowSeries[slowSeries.length - 1] : null;
    const prevFast = fastSeries.length > 1 ? fastSeries[fastSeries.length - 2] : null;
    const prevSlow = slowSeries.length > 1 ? slowSeries[slowSeries.length - 2] : null;
    if (fast == null || slow == null || !slow) {
      return { ok: false, rsi, fast, slow, crossed: false, gapPct: 0, strength: 0, reasons: ['بيانات غير كافية لحساب المتوسطات'] };
    }
    const gapPct = (fast - slow) / slow * 100;
    const aligned = gapPct * dir > 0;
    const crossed = prevFast != null && prevSlow != null
      && (dir > 0 ? prevFast <= prevSlow && fast > slow : prevFast >= prevSlow && fast < slow);
    const rsiOk = rsi != null && (dir > 0 ? rsi >= 40 && rsi <= 70 : rsi >= 30 && rsi <= 62);
    const extreme = rsi != null && (dir > 0 ? rsi >= 76 : rsi <= 24);
    const vol = volatilityOf(series);
    const mom = momentum(sym) * dir;
    const reasons = [];
    let strength = 0;
    if (aligned) strength += 38;
    if (crossed) strength += 22;
    else if (aligned && Math.abs(gapPct) > 0.05) strength += 14;
    if (rsiOk) strength += 25;
    if (mom > 0.02) strength += 10 * Math.min(1, Math.abs(mom) / 0.15);
    if (vol > 2.4) {
      strength -= 12;
      reasons.push('تقلب مرتفع يقلل جودة الإشارة');
    }
    strength = Math.max(0, Math.min(100, Math.round(strength)));
    if (!aligned) reasons.push(dir > 0 ? 'EMA 9 تحت EMA 21 — اتجاه هابط' : 'EMA 9 فوق EMA 21 — اتجاه صاعد');
    else if (crossed) reasons.push(dir > 0 ? 'تقاطع صاعد جديد EMA 9×21' : 'تقاطع هابط جديد EMA 9×21');
    if (rsi != null && !rsiOk) {
      reasons.push(dir > 0
        ? (rsi > 70 ? 'RSI تشبع شرائي — الدخول متأخر' : 'RSI ضعيف تحت 40')
        : (rsi < 30 ? 'RSI تشبع بيعي — الدخول متأخر' : 'RSI قوي فوق 62'));
    }
    const ok = aligned && rsiOk && !extreme && strength >= CONFLUENCE_MIN;
    return { ok, rsi, fast, slow, crossed, gapPct, strength, reasons };
  }
  function volatilityOf(series) {
    if (!series || series.length < 4) return 0;
    const rets = [];
    for (let i = 1; i < series.length; i++) if (series[i - 1]) rets.push((series[i] - series[i - 1]) / series[i - 1] * 100);
    if (rets.length < 2) return 0;
    const mean = rets.reduce((s, v) => s + v, 0) / rets.length;
    return Math.sqrt(rets.reduce((s, v) => s + (v - mean) ** 2, 0) / rets.length);
  }
  const STABLE_SYMBOLS = new Set(['USDT', 'USDC', 'BUSD', 'DAI', 'TUSD', 'FDUSD', 'USDD']);
  function liquidityOf(asset) {
    if (STABLE_SYMBOLS.has(String(asset.symbol || '').toUpperCase())) return 0.2;
    const vol = Number(asset.quote_volume);
    if (!Number.isFinite(vol) || vol <= 0) return 0.45;
    return Math.max(0.1, Math.min(1, Math.log10(vol) / 9));
  }

  /* ---------- محرك تقييم الصفقات (AI Deal Evaluator) ---------- */
  const VERDICT_LABEL = { excellent: 'ممتازة', good: 'جيدة', risky: 'مخاطرة', bad: 'سيئة' };
  function evaluateTrade(sym, asset, side) {
    const series = seriesFor(sym, asset);
    const conf = confluenceFor(sym, asset, side);
    const rsi = conf.rsi;
    const fast = conf.fast;
    const slow = conf.slow;
    const vol = volatilityOf(series);
    const liq = liquidityOf(asset);
    const mom = momentum(sym);
    const dir = side === 'buy' ? 1 : -1;
    let score = 50;
    const reasons = [];

    // بوابة التوافق: EMA + RSI لازم يتفقوا مع اتجاه الصفقة
    if (conf.ok) {
      score += 12;
      reasons.push(dir > 0 ? 'EMA 9/21 صاعد' : 'EMA 9/21 هابط');
    } else if (conf.reasons.length) {
      score -= 10;
    }
    if (conf.crossed && conf.ok) { score += 5; reasons.push(dir > 0 ? 'تقاطع صاعد جديد' : 'تقاطع هابط جديد'); }
    if (rsi != null) {
      if (dir > 0) {
        if (rsi >= 40 && rsi <= 70) { score += 7; reasons.push('RSI في نطاق صحي'); }
        else if (rsi < 32) { score += 4; reasons.push('RSI تشبع بيعي'); }
        else if (rsi <= 72) { score -= 5; reasons.push('RSI قريب من التشبع'); }
        else { score -= 15; reasons.push('RSI تشبع شرائي — خطر انعكاس'); }
      } else {
        if (rsi >= 30 && rsi <= 62) { score += 7; reasons.push('RSI في نطاق صحي'); }
        else if (rsi > 68) { score += 4; reasons.push('RSI تشبع شرائي'); }
        else if (rsi >= 28) { score -= 5; reasons.push('RSI قريب من التشبع'); }
        else { score -= 15; reasons.push('RSI تشبع بيعي — خطر ارتداد'); }
      }
    }
    if (fast != null && slow != null && slow) {
      const gap = conf.gapPct * dir;
      if (gap > 0) score += Math.min(10, gap * 4 + 4);
      else score += Math.max(-12, gap * 5);
    }
    if (mom * dir > 0.02) score += Math.min(8, Math.abs(mom) * 2);
    else if (mom * dir < -0.02) score -= Math.min(10, Math.abs(mom) * 2);
    if (vol > 2.2) { score -= 8; reasons.push('تقلب مرتفع'); }
    else if (vol > 0.2 && vol < 1.4) score += 3;
    score += (liq - 0.5) * 18;
    if (liq < 0.3) reasons.push('سيولة ضعيفة');
    else if (liq > 0.7) reasons.push('سيولة قوية');
    for (const reason of conf.reasons) if (reasons.length < 3 && !reasons.includes(reason)) reasons.push(reason);

    score = Math.max(4, Math.min(97, Math.round(score)));
    const verdict = score >= 78 ? 'excellent' : score >= 62 ? 'good' : score >= 45 ? 'risky' : 'bad';
    const reversal = !conf.ok
      || (dir > 0 && (rsi != null && rsi > 72 || mom < -0.08))
      || (dir < 0 && (rsi != null && rsi < 28 || mom > 0.08));
    return {
      symbol: sym, side, score, verdict, reversal, rsi, fast, slow, vol, liq,
      emaFast: fast, emaSlow: slow, cross: conf.crossed, confOk: conf.ok, strength: conf.strength,
      reasons: reasons.slice(0, 3), ts: Date.now(),
    };
  }
  function pushEvaluation(ev, action, meta) {
    if (!Array.isArray(botState.evaluations)) botState.evaluations = [];
    const last = botState.evaluations[0];
    if (last && last.symbol === ev.symbol && last.side === ev.side && last.action === action && ev.ts - last.ts < 12000) return;
    botState.evaluations.unshift({ ...ev, action, meta: meta || null });
    if (botState.evaluations.length > 14) botState.evaluations.length = 14;
  }

  /* ---------- واجهة فحص المخاطر العامة (تُستخدم من شاشة التداول) ---------- */
  function riskProfile(sym, side) {
    const key = String(sym || '').toUpperCase();
    const asset = symbolAssetMap().get(key);
    if (!asset || !(Number(asset.price) > 0)) return null;
    const ev = evaluateTrade(key, asset, side);
    const series = seriesFor(key, asset);
    const fast = emaOf(series, EMA_FAST);
    const slow = emaOf(series, EMA_SLOW);
    const mom = momentum(key);
    const day = Number(asset.change_pct) || 0;
    const trendUp = fast != null && slow != null ? fast >= slow : day >= 0;
    const counterTrend = side === 'buy' ? !trendUp : trendUp;
    const buy = side === 'buy';
    let pct = 100 - ev.score;
    if (counterTrend) pct += 8;
    if (ev.reversal) pct += 10;
    if (ev.rsi != null) {
      const stretch = buy ? (ev.rsi - 60) * 0.4 : (40 - ev.rsi) * 0.4;
      pct += Math.max(-6, Math.min(8, stretch));
    }
    if (ev.liq < 0.35) pct += 5;
    if (ev.vol > 2.2) pct += 5;
    pct = Math.max(12, Math.min(95, Math.round(pct)));
    const level = pct >= 65 || ev.score < 45 || (ev.vol > 2.6 && counterTrend) ? 'high' : pct >= 50 ? 'medium' : 'low';
    const pressure = buy
      ? (!trendUp ? 'ضغط بيعي عالي' : ev.rsi != null && ev.rsi > 70 ? 'تشبع شرائي' : '')
      : (trendUp ? 'ضغط شرائي عالي' : ev.rsi != null && ev.rsi < 30 ? 'تشبع بيعي' : '');
    const flavor = ev.vol > 2.2 ? 'تذبذب عالي' : ev.liq < 0.35 ? 'سيولة ضعيفة' : '';
    const issues = [pressure, flavor].filter(Boolean);
    const cause = issues.length ? issues.join(' و') : 'مؤشرات غير مستقرة';
    const reasons = ev.reasons.slice();
    if (counterTrend) reasons.push('دخول عكس الاتجاه العام');
    if (ev.vol > 2.2) reasons.push('تقلب مرتفع');
    if (mom * (buy ? 1 : -1) < -0.05) reasons.push('زخم لحظي ضد الصفقة');
    return {
      symbol: key, side, level, reversalPct: pct, score: ev.score,
      rsi: ev.rsi, vol: ev.vol, liq: ev.liq, trendUp, counterTrend,
      reasons: reasons.slice(0, 4),
      message: `صفقة ${buy ? 'الشراء' : 'البيع'} على ${key} تواجه ${cause}، نسبة الانعكاس المحتملة ${pct}%، ننصح بتجنب الدخول أو تقليل حجم العقد.`,
      short: `${key}: ${cause} · احتمال انعكاس ${pct}%`,
      suggestedPct: level === 'high' ? 50 : 100,
      ts: Date.now(),
    };
  }
  window.PulseRisk = { assess: riskProfile };

  /* ---------- المساعد الذكي المستقل: تحليل + خطة تنفيذ ----------
     طبقة منفصلة تماماً عن botState. بتقرأ نفس بيانات السوق اللحظية،
     بتبني الخطة من EMA 9/21 + RSI + الزخم، والتنفيذ بيمر على محفظة الحساب. */
  const AI_PROFILE = {
    conservative: { label: 'محافظ', sl: 1.2, tp: 2.4, riskPct: 0.5, cap: 0.2 },
    balanced: { label: 'متوازن', sl: 1.8, tp: 3.5, riskPct: 1, cap: 0.3 },
    aggressive: { label: 'جريء', sl: 3, tp: 6, riskPct: 2, cap: 0.5 },
  };
  const AI_STRONG_SCORE = 62;
  const AI_VERDICT = { excellent: 'ممتازة', good: 'جيدة', risky: 'مخاطرة', bad: 'ضعيفة' };
  const AI_ALIASES = {
    'بيتكوين': 'BTC', 'بتكوين': 'BTC', 'bitcoin': 'BTC', 'btc': 'BTC',
    'ايثريوم': 'ETH', 'ايثيريوم': 'ETH', 'ethereum': 'ETH', 'eth': 'ETH',
    'سولانا': 'SOL', 'solana': 'SOL', 'sol': 'SOL',
    'بينانس': 'BNB', 'bnb': 'BNB',
    'ريبل': 'XRP', 'ripple': 'XRP', 'xrp': 'XRP',
    'دوجكوين': 'DOGE', 'دوج': 'DOGE', 'dogecoin': 'DOGE', 'doge': 'DOGE',
    'كاردانو': 'ADA', 'ada': 'ADA',
    'افالانش': 'AVAX', 'avax': 'AVAX',
    'ذهب': 'GC=F', 'الذهب': 'GC=F', 'gold': 'GC=F', 'xau': 'GC=F', 'xauusd': 'GC=F', 'xau/usd': 'GC=F',
    'فضه': 'SI=F', 'الفضه': 'SI=F', 'silver': 'SI=F', 'xag': 'SI=F', 'xagusd': 'SI=F', 'xag/usd': 'SI=F',
    'بلاتين': 'PL=F', 'البلاتين': 'PL=F', 'platinum': 'PL=F', 'xpt': 'PL=F', 'xptusd': 'PL=F', 'xpt/usd': 'PL=F',
    'بلاديوم': 'PA=F', 'البلاديوم': 'PA=F', 'palladium': 'PA=F', 'xpd': 'PA=F', 'xpdusd': 'PA=F', 'xpd/usd': 'PA=F',
    'نحاس': 'HG=F', 'copper': 'HG=F',
    'نفط': 'CL=F', 'الزيت': 'CL=F', 'خام': 'CL=F', 'oil': 'CL=F', 'crude': 'CL=F', 'wti': 'CL=F',
    'غاز': 'NG=F', 'الغاز': 'NG=F', 'natural gas': 'NG=F',
    'ابل': 'AAPL', 'apple': 'AAPL', 'aapl': 'AAPL',
    'تسلا': 'TSLA', 'tesla': 'TSLA', 'tsla': 'TSLA',
    'نفيديا': 'NVDA', 'انفيديا': 'NVDA', 'nvidia': 'NVDA', 'nvda': 'NVDA',
    'مايكروسوفت': 'MSFT', 'microsoft': 'MSFT', 'msft': 'MSFT',
    'امازون': 'AMZN', 'amazon': 'AMZN', 'amzn': 'AMZN',
    'جوجل': 'GOOGL', 'الفابت': 'GOOGL', 'google': 'GOOGL', 'alphabet': 'GOOGL', 'googl': 'GOOGL',
    'ميتا': 'META', 'meta': 'META', 'فيسبوك': 'META',
    'نتفليكس': 'NFLX', 'netflix': 'NFLX', 'nflx': 'NFLX',
  };
  const AI_BUY_WORDS = /(شراء|اشتري|اشتريه|buy|long|لونج|صعود|طلوع|هيصعد)/;
  const AI_SELL_WORDS = /(بيع|بيعه|sell|short|شورت|هبوط|نزول|هينزل)/;
  const AI_BEST_WORDS = /(افضل|احسن|اقوي|فرصه|توصيه|best|top|recommend)/;

  function aiNorm(value) {
    return String(value == null ? '' : value).toLowerCase()
      .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
      .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
      .replace(/ؤ/g, 'و').replace(/ئ/g, 'ي').replace(/\s+/g, ' ').trim();
  }
  function aiHas(text, needle) {
    const t = aiNorm(text);
    const n = aiNorm(needle);
    if (!n || n.length < 2) return false;
    if (/^[a-z0-9]+$/.test(n)) return new RegExp(`(^|[^a-z0-9])${n}([^a-z0-9]|$)`).test(t);
    return t.includes(n);
  }
  function aiAssetBySymbol(symbol) {
    const wanted = String(symbol || '').toUpperCase();
    const map = symbolAssetMap();
    if (map.has(wanted)) return map.get(wanted);
    for (const asset of map.values()) {
      if (displaySymbol(asset).toUpperCase() === wanted) return asset;
    }
    return null;
  }
  function aiFindAsset(text) {
    for (const [alias, symbol] of Object.entries(AI_ALIASES)) {
      if (aiHas(text, alias)) {
        const asset = aiAssetBySymbol(symbol);
        if (asset) return asset;
      }
    }
    for (const asset of state.assets.values()) {
      if (!(Number(asset.price) > 0)) continue;
      const sym = String(asset.symbol || '').toUpperCase();
      if (aiHas(text, sym) || aiHas(text, displaySymbol(asset))) return asset;
      const words = aiNorm(asset.name || '').split(/[^a-z0-9\u0600-\u06FF]+/).filter((w) => w.length >= 4);
      if (words.some((word) => aiHas(text, word))) return asset;
    }
    return null;
  }
  function aiWantedSide(text) {
    const q = aiNorm(text);
    const buy = AI_BUY_WORDS.test(q);
    const sell = AI_SELL_WORDS.test(q);
    return buy === sell ? null : buy ? 'buy' : 'sell';
  }
  function aiPrice(value) {
    const n = Number(value);
    return Number.isFinite(n) ? Number(n.toPrecision(10)) : 0;
  }
  function aiPlanFor(asset, wantedSide, profileKey) {
    const sym = String(asset.symbol || '').toUpperCase();
    const price = Number(asset.price);
    const cfg = AI_PROFILE[profileKey] || AI_PROFILE.balanced;
    const buyEv = evaluateTrade(sym, asset, 'buy');
    const sellEv = evaluateTrade(sym, asset, 'sell');
    let side = wantedSide;
    if (!side) {
      if (buyEv.confOk && !sellEv.confOk) side = 'buy';
      else if (sellEv.confOk && !buyEv.confOk) side = 'sell';
      else side = buyEv.score >= sellEv.score ? 'buy' : 'sell';
    }
    const ev = side === 'buy' ? buyEv : sellEv;
    const dir = side === 'buy' ? 1 : -1;
    const vol = Number(ev.vol) || 0;
    const slPct = Math.round(Math.max(cfg.sl, Math.min(4, vol * 1.15 + 0.3)) * 100) / 100;
    const tpPct = Math.round(Math.max(cfg.tp, slPct * 1.8) * 100) / 100;
    const balance = window.PulseTrade ? Number(window.PulseTrade.getUsdt()) || 0 : 0;
    const riskBudget = balance * cfg.riskPct / 100;
    const notional = Math.min(balance * cfg.cap, Math.max(10, riskBudget / (slPct / 100)));
    const slPrice = aiPrice(price * (1 - dir * slPct / 100));
    const tpPrice = aiPrice(price * (1 + dir * tpPct / 100));
    const duration = asset.kind === 'stock' ? 300000 : 60000;
    const strong = !!ev.confOk && ev.score >= AI_STRONG_SCORE && price > 0 && notional >= 10;
    return {
      id: `ai-${sym}-${Date.now()}`,
      symbol: sym, name: asset.name || sym, pretty: displaySymbol(asset), kind: asset.kind || '',
      side, score: ev.score, verdict: ev.verdict, verdictText: AI_VERDICT[ev.verdict] || ev.verdict,
      strong, confOk: !!ev.confOk, strength: ev.strength,
      entry: price, entryText: fmtNum(price),
      slPct, tpPct, slPrice, slText: fmtNum(slPrice), tpPrice, tpText: fmtNum(tpPrice),
      duration, durationText: durationLabel(duration), leverage: 1, leverageText: '1x',
      riskPct: cfg.riskPct, profileLabel: cfg.label,
      notional: money(notional), sizeText: `${fmtNum(notional, 2)} USDT`,
      qty: price > 0 ? notional / price : 0,
      rsi: ev.rsi, rsiText: ev.rsi == null ? '—' : Number(ev.rsi).toFixed(1),
      emaUp: ev.fast != null && ev.slow != null ? ev.fast >= ev.slow : null,
      chgPct: Number(asset.change_pct), changeText: fmtPct(asset.change_pct),
      reasons: Array.isArray(ev.reasons) ? ev.reasons.slice(0, 3) : [],
      ts: Date.now(),
    };
  }
  function aiBestPlan(profileKey) {
    let best = null;
    state.assets.forEach((asset) => {
      if (!(Number(asset.price) > 0)) return;
      const sym = String(asset.symbol || '').toUpperCase();
      for (const side of ['buy', 'sell']) {
        const ev = evaluateTrade(sym, asset, side);
        if (!ev.confOk || ev.score < AI_STRONG_SCORE) continue;
        if (!best || ev.score > best.ev.score) best = { asset, side, ev };
      }
    });
    return best ? aiPlanFor(best.asset, best.side, profileKey) : null;
  }
  function aiMarketBrief() {
    const rows = [];
    state.assets.forEach((asset) => {
      if (asset.change_pct != null && Number.isFinite(Number(asset.change_pct))) rows.push(asset);
    });
    if (!rows.length) return 'لسه بستلم بيانات السوق… استنى لحظة وجرّب تاني.';
    const avg = rows.reduce((sum, a) => sum + Number(a.change_pct), 0) / rows.length;
    const up = rows.filter((a) => Number(a.change_pct) > 0).length;
    const breadth = Math.round(up / rows.length * 100);
    const mood = breadth >= 60 ? 'صاعد' : breadth <= 40 ? 'هابط' : 'متذبذب';
    const sorted = rows.slice().sort((a, b) => Number(b.change_pct) - Number(a.change_pct));
    const top = sorted[0];
    const worst = sorted[sorted.length - 1];
    return [
      `📊 السوق الآن: ${mood} — ${breadth}% من الأصول في الأخضر، ومتوسط التغير ${avg >= 0 ? '+' : '−'}${Math.abs(avg).toFixed(2)}%.`,
      `• الأقوى اليوم: ${displaySymbol(top)} ${fmtPct(top.change_pct)}`,
      `• الأضعف اليوم: ${displaySymbol(worst)} ${fmtPct(worst.change_pct)}`,
      'اسألني عن أصل معين («حلل لي الذهب» أو «BTC شراء ولا بيع؟») أو اطلب «أفضل صفقة الآن».',
      '⚠️ تحليل آلي من بيانات لحظية، مش نصيحة استثمارية — القرار قرارك.',
    ].join('\n');
  }
  function aiEmaText(plan) {
    if (plan.emaUp == null) return 'بيانات المتوسطات غير كافية';
    return plan.emaUp ? 'EMA 9 فوق EMA 21 — اتجاه صاعد' : 'EMA 9 تحت EMA 21 — اتجاه هابط';
  }
  function aiReplyFor(plan) {
    const dirText = plan.side === 'buy' ? 'شراء (Long)' : 'بيع (Short)';
    const why = plan.reasons.length ? `• ${plan.reasons.join(' · ')}` : '';
    if (!plan.strong) {
      return [
        `🔍 ${plan.name} (${plan.pretty}) — مفيش إشارة تنفيذ قوية دلوقتي (${plan.score}/100 · ${plan.verdictText}).`,
        `• السعر ${plan.entryText} · تغير اليوم ${plan.changeText} · RSI ${plan.rsiText}`,
        `• ${aiEmaText(plan)} · قوة الإشارة ${plan.strength}/100`,
        why,
        `عشان أفعّل زر التنفيذ محتاج إشارة ≥ ${AI_STRONG_SCORE}/100 باتفاق EMA 9/21 وRSI. جرّب أصل تاني أو اسألني «أفضل صفقة الآن؟».`,
        '⚠️ تحليل آلي من بيانات لحظية، مش نصيحة استثمارية — القرار قرارك.',
      ].filter(Boolean).join('\n');
    }
    return [
      `🤖 توصية فنية قوية على ${plan.pretty}: ${dirText} — قوة ${plan.score}/100 (${plan.verdictText}).`,
      `• السعر ${plan.entryText} · تغير اليوم ${plan.changeText} · RSI ${plan.rsiText}`,
      `• ${aiEmaText(plan)} · قوة الإشارة ${plan.strength}/100`,
      why,
      `الخطة جاهزة تحت (وقف ${plan.slText} / هدف ${plan.tpText} / ${plan.durationText}) — راجعها قبل التنفيذ.`,
      '⚠️ تحليل آلي من بيانات لحظية، مش نصيحة استثمارية — القرار قرارك.',
    ].filter(Boolean).join('\n');
  }
  function aiBestReply(plan) {
    return [
      `🎯 أقوى إشارة لاقيتها دلوقتي: ${plan.pretty} — ${plan.side === 'buy' ? 'شراء (Long)' : 'بيع (Short)'} بقوة ${plan.score}/100.`,
      `• السعر ${plan.entryText} · RSI ${plan.rsiText} · ${aiEmaText(plan)}`,
      plan.reasons.length ? `• ${plan.reasons.join(' · ')}` : '',
      'الخطة تحت جاهزة للتنفيذ على المحفظة مباشرة.',
      '⚠️ تحليل آلي من بيانات لحظية، مش نصيحة استثمارية — القرار قرارك.',
    ].filter(Boolean).join('\n');
  }
  function aiAnalyze(text, profile) {
    const profileKey = AI_PROFILE[profile] ? profile : 'balanced';
    const asset = aiFindAsset(text);
    if (asset) {
      const plan = aiPlanFor(asset, aiWantedSide(text), profileKey);
      return { handled: true, plan: plan.strong ? plan : null, reply: aiReplyFor(plan), profile: profileKey };
    }
    if (AI_BEST_WORDS.test(aiNorm(text))) {
      const plan = aiBestPlan(profileKey);
      if (plan) return { handled: true, plan, reply: aiBestReply(plan), profile: profileKey };
      return {
        handled: true,
        plan: null,
        profile: profileKey,
        reply: `🔍 فحصت ${state.assets.size} أصل: مفيش إشارة قوية مطابقة (EMA 9/21 + RSI) دلوقتي. أحسن حاجة نستنى أو نسأل عن أصل معين.\n\n⚠️ تحليل آلي من بيانات لحظية، مش نصيحة استثمارية — القرار قرارك.`,
      };
    }
    return { handled: false, plan: null, reply: aiMarketBrief(), profile: profileKey };
  }
  window.PulseAIChat = {
    analyze: aiAnalyze,
    marketBrief: aiMarketBrief,
    execute(plan) {
      if (!window.PulseTrade || typeof window.PulseTrade.executeAIPlan !== 'function') {
        return { ok: false, reason: 'engine', message: 'محرك التداول لسه بيحمّل — استنى ثانية وجرّب تاني.' };
      }
      return window.PulseTrade.executeAIPlan(plan);
    },
  };

  /* ---------- الاستراتيجيات الآلية للنسخ الذكي ---------- */
  const STRATS = [
    { id: 'momentum-alpha', name: 'Momentum Alpha', icon: '🚀', tagline: 'مطاردة الزخم القوي', hue: 160, risk: 'med', strategy: 'momentum', maxPos: 2,
      universe: ['BTC', 'ETH', 'SOL', 'BNB'], backtest: { roi: 186.4, winRate: 71, pf: 2.3 },
      desc: 'تدخل مع اتجاه الزخم لما المتوسط القصير يخترق الطويل، وتقفل عند انعكاس الإشارة.' },
    { id: 'meanrev-pro', name: 'Mean Reversion Pro', icon: '🌊', tagline: 'الارتداد من التطرف', hue: 200, risk: 'low', strategy: 'meanrev', maxPos: 2,
      universe: ['ETH', 'SOL', 'XRP', 'DOGE'], backtest: { roi: 124.8, winRate: 68, pf: 1.9 },
      desc: 'تدخل عكس التطرف لما RSI يبقى في مناطق التشبع، بهدف ارتداد سريع.' },
    { id: 'breakout-x', name: 'Volatility Breakout', icon: '⚡', tagline: 'اختراق التقلبات', hue: 280, risk: 'high', strategy: 'breakout', maxPos: 3,
      universe: ['BTC', 'SOL', 'DOGE', 'AVAX'], backtest: { roi: 268.2, winRate: 64, pf: 2.6 },
      desc: 'تشتغل على اختراقات التقلب مع فلتر سيولة صارم من محرك AI قبل أي دخول.' },
    { id: 'trend-follow', name: 'Trend Follower', icon: '📈', tagline: 'متابعة الاتجاه اليومي', hue: 45, risk: 'med', strategy: 'trend', maxPos: 2,
      universe: ['BTC', 'ETH', 'BNB'], backtest: { roi: 152.7, winRate: 74, pf: 2.1 },
      desc: 'تمسك الاتجاه العام وتتجنب الدخول عكس الترند اليومي أو ضد تقاطع المتوسطات.' },
  ];
  const stratById = (id) => STRATS.find((s) => s.id === id);
  const STRAT_RISK_LABEL = { low: 'مخاطرة منخفضة', med: 'مخاطرة متوسطة', high: 'مخاطرة عالية' };
  let pendingStratId = null;

  function strategySignal(kind, sym, asset) {
    const mom = momentum(sym);
    const day = Number(asset.change_pct) || 0;
    const series = seriesFor(sym, asset);
    if (kind === 'meanrev') {
      const rsi = rsiOf(series, 14);
      return rsi == null ? 0 : (50 - rsi) * 0.06;
    }
    if (kind === 'breakout') {
      const vol = volatilityOf(series);
      return mom * (vol > 1 ? 1.4 : 0.9) + day * 0.15;
    }
    if (kind === 'trend') {
      const fast = emaOf(series, EMA_FAST);
      const slow = emaOf(series, EMA_SLOW);
      if (fast == null || slow == null || !slow) return day * 0.1;
      return (fast - slow) / slow * 100 * 0.6 + day * 0.25;
    }
    return mom * 0.7 + day * 0.2;
  }

  /* ---------- فتح / إغلاق مراكز البوت ---------- */
  const CLOSE_REASON = {
    sl: { label: 'وقف خسارة', short: 'SL', kind: 'error' },
    tp: { label: 'جني أرباح', short: 'TP', kind: 'success' },
    time: { label: 'إغلاق زمني', short: 'TIME', kind: 'info' },
    protect: { label: 'حماية رأس المال', short: 'AI', kind: 'info' },
    manual: { label: 'إغلاق يدوي', short: 'MAN', kind: 'info' },
  };
  function slPriceFor(side, entry, slPct) {
    const dir = side === 'buy' ? 1 : -1;
    return money(Number(entry) * (1 - dir * Number(slPct) / 100));
  }
  function tpPriceFor(side, entry, tpPct) {
    const dir = side === 'buy' ? 1 : -1;
    return money(Number(entry) * (1 + dir * Number(tpPct) / 100));
  }
  function botOpenRisk() {
    return botState.positions.reduce((sum, p) => {
      const risk = Number(p.riskAmount);
      return sum + (risk > 0 ? risk : (Number(p.notional) || 0) * (Number(p.slPct) || 0) / 100);
    }, 0);
  }
  function stopState(p, cur) {
    const dir = p.side === 'buy' ? 1 : -1;
    const sl = Number(p.slPrice) > 0 ? Number(p.slPrice) : slPriceFor(p.side, p.entry, p.slPct);
    const tp = Number(p.tpPrice) > 0 ? Number(p.tpPrice) : tpPriceFor(p.side, p.entry, p.tpPct);
    const hitSL = dir > 0 ? cur <= sl : cur >= sl;
    const hitTP = dir > 0 ? cur >= tp : cur <= tp;
    return hitSL ? 'sl' : hitTP ? 'tp' : null;
  }

  /* ---------- بوابة مخاطر «مساعد BallourTrade» — إلزامية قبل أي صفقة ---------- */
  const AI_GATE_URL = '/api/agent/risk-check';
  const RISK_REJECT_TEXT = 'تم رفض الصفقة بواسطة مساعد BallourTrade لارتفاع المخاطر';
  const aiGateCache = new Map();
  const aiRejectToastTs = new Map();

  // بتسأل السيرفر قبل فتح أي مركز — ولو الشبكة أو المساعد وقعوا بنرفض احتياطياً.
  // الموافقات مش بتتخزن: كل صفقة جديدة لازم تقييم جديد على أحدث سعر.
  async function aiTradeGate(intent) {
    const key = `${String(intent.symbol || '').toUpperCase()}:${intent.side}`;
    const now = Date.now();
    const cached = aiGateCache.get(key);
    // نعيد استخدام الرفض فقط، وبعمر قصير — الموافقة بتتقيّم من جديد كل مرة
    if (cached && !cached.approved && now - cached.ts < (cached.network ? 8000 : 15000)) return cached;

    const verdict = { approved: false, pass: null, risk: 0, reason: '', message: RISK_REJECT_TEXT, ts: now, network: false, symbol: String(intent.symbol || '').toUpperCase() };
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000);
      let res;
      try {
        res = await fetch(AI_GATE_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(intent),
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      const data = await res.json().catch(() => ({}));
      const approved = res.ok && data && data.approved === true && !!data.approval_id;
      verdict.approved = approved;
      verdict.pass = approved ? data.approval_id : null;
      verdict.risk = Number(data && data.risk_score) || 0;
      verdict.reason = (data && (data.reason || data.error)) || '';
      verdict.message = approved ? '' : ((data && data.message) || RISK_REJECT_TEXT);
      verdict.ts = Date.now();
    } catch (error) {
      verdict.network = true;
      verdict.ts = Date.now();
    }
    aiGateCache.set(key, verdict);
    return verdict;
  }

  // متاحة للمساعد المحلي في الواجهة عشان حتى توصياته تعدي على نفس البوابة
  window.PulseAIGate = { check: aiTradeGate, rejectText: RISK_REJECT_TEXT };

  function aiRejectToast(gate) {
    const symbol = gate && gate.symbol ? String(gate.symbol).toUpperCase() : 'AI';
    const now = Date.now();
    if (now - (aiRejectToastTs.get(symbol) || 0) < 60000) return;
    aiRejectToastTs.set(symbol, now);
    const detail = gate && gate.reason ? ` — ${gate.reason}` : '';
    toast(`${RISK_REJECT_TEXT}${detail}`, 'error');
    if (window.PulseSound) window.PulseSound.play('error');
  }

  function botSizing() {
    const balance = window.PulseTrade ? window.PulseTrade.getUsdt() : 0;
    const profile = RISK[botState.risk] || RISK.med;
    const riskPct = clampRiskPct(botState.riskPct);
    // حجم المركز من المخاطرة: خسارة وقف الخسارة = نسبة المخاطرة من رصيد الحساب
    const perTrade = balance * riskPct / 100;
    const remaining = balance * MAX_TOTAL_RISK_PCT / 100 - botOpenRisk();
    const targetRisk = Math.min(perTrade, remaining);
    const notional = targetRisk > 0.01 ? money(Math.min(targetRisk / (profile.sl / 100), balance * 0.95)) : 0;
    return { balance, profile, riskPct, targetRisk, notional };
  }

  function openBotPosition(sym, asset, side, gate) {
    // مفيش مركز من غير موافقة بوابة مخاطر المساعد الذكي
    if (!gate || !gate.approved || !gate.pass) return { ok: false, reason: 'ai_gate' };
    const price = Number(asset.price);
    if (!(price > 0)) return { ok: false, reason: 'invalid' };
    const { balance, profile, riskPct, targetRisk, notional } = botSizing();
    if (!(balance > 0)) return { ok: false, reason: 'balance' };
    if (!(targetRisk > 0.01)) return { ok: false, reason: 'riskcap' };
    if (notional < 10) return { ok: false, reason: 'balance' };
    if (!window.PulseTrade || !window.PulseTrade.spendUsdt(notional)) return { ok: false, reason: 'balance' };
    const duration = SCALP_DURATIONS.includes(Number(botState.duration)) ? Number(botState.duration) : 60000;
    const riskAmount = money(notional * profile.sl / 100);
    botState.positions.push({
      id: 'b' + Date.now() + Math.floor(Math.random() * 1e3),
      symbol: sym, side, entry: price, notional, qty: notional / price, leverage: 1,
      tpPct: profile.tp, slPct: profile.sl,
      slPrice: slPriceFor(side, price, profile.sl),
      tpPrice: tpPriceFor(side, price, profile.tp),
      riskAmount, riskPct, approvalId: gate.pass, aiRisk: gate.risk,
      openedTs: Date.now(), duration, source: 'bot',
    });
    botState.history.unshift({ kind: 'open', symbol: sym, side, ts: Date.now(), dur: duration, riskAmount, ai: true });
    if (botState.history.length > 40) botState.history.length = 40;
    saveBot();
    return { ok: true };
  }

  function settleBotPosition(p, cur, reason) {
    const code = CLOSE_REASON[reason] ? reason : 'time';
    const info = CLOSE_REASON[code];
    const pnl = cappedPnl(p, cur);
    const margin = Number(p.notional) || 0;
    const pct = margin > 0 ? pctRound((pnl / margin) * 100) : 0;
    if (window.PulseTrade) {
      window.PulseTrade.addUsdt(money(Math.max(0, margin + pnl)));
      if (window.PulseTrade.recordClosedTrade) {
        window.PulseTrade.recordClosedTrade({
          symbol: p.symbol,
          side: p.side,
          amount: p.qty,
          entry: p.entry,
          exit: cur,
          pnl,
          pct,
          leverage: posLeverage(p),
          margin: money(margin),
          source: 'bot',
          ts: Date.now(),
        });
      }
    }
    const win = pnl > 0;
    botState.stats.trades += 1;
    if (win) botState.stats.wins += 1;
    else if (pnl < 0) botState.stats.losses += 1;
    botState.stats.profit = money((Number(botState.stats.profit) || 0) + pnl);
    if (code === 'sl') botState.stats.slHits = (Number(botState.stats.slHits) || 0) + 1;
    else if (code === 'tp') botState.stats.tpHits = (Number(botState.stats.tpHits) || 0) + 1;
    else if (code === 'time') botState.stats.timeCloses = (Number(botState.stats.timeCloses) || 0) + 1;
    if (!Array.isArray(botState.closed)) botState.closed = [];
    botState.closed.unshift({
      symbol: p.symbol, side: p.side, entry: money(p.entry), exit: money(cur),
      pnl, pct, reason: code, riskAmount: money(Number(p.riskAmount) || 0), ts: Date.now(),
    });
    if (botState.closed.length > 60) botState.closed.length = 60;
    botState.history.unshift({
      kind: win ? 'win' : 'loss', symbol: p.symbol, side: p.side, pnl, ts: Date.now(),
      note: `إغلاق ${info.label}`, reason: code, entry: money(p.entry), exit: money(cur),
    });
    if (botState.history.length > 40) botState.history.length = 40;
    toast(
      `${p.symbol} · ${p.side === 'buy' ? 'شراء' : 'بيع'} — ${info.label} عند ${fmtNum(cur)} · ${pnl >= 0 ? '+' : '−'}${fmtNum(Math.abs(pnl), 2)} USDT (${fmtPct(pct)})`,
      info.kind
    );
    if (window.PulseSound) window.PulseSound.play(win ? 'success' : 'error');
  }

  function closeBotPositionById(id) {
    const idx = botState.positions.findIndex((p) => p.id === id);
    if (idx < 0) return;
    const p = botState.positions[idx];
    const asset = symbolAssetMap().get(p.symbol);
    settleBotPosition(p, asset ? Number(asset.price) : p.entry, 'manual');
    botState.positions.splice(idx, 1);
    saveBot();
    renderAgentLive();
  }

  /* ---------- الصفقات الخاطفة: عدادات تنازلية وإغلاق تلقائي بالثانية ---------- */
  function formatRemain(ms) {
    const remain = Math.max(0, ms);
    if (remain >= 60000) {
      const total = Math.ceil(remain / 1000);
      return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
    }
    if (remain <= 10000) return `${(remain / 1000).toFixed(1)}s`;
    return `${Math.ceil(remain / 1000)}s`;
  }

  function tickPositionClocks(now) {
    document.querySelectorAll('[data-count-end]').forEach((node) => {
      const end = Number(node.dataset.countEnd);
      const total = Number(node.dataset.countTotal) || 1;
      const remain = Math.max(0, end - now);
      const label = node.querySelector('b');
      if (label) label.textContent = formatRemain(remain);
      const bar = node.querySelector('i');
      if (bar) bar.style.width = `${Math.max(0, Math.min(100, (remain / total) * 100))}%`;
      node.classList.toggle('is-soon', remain <= Math.min(5000, total * 0.25));
    });
  }

  // بتشتغل كل ربع ثانية: بتحدث العدادات وبتقفل الصفقات عند انتهاء مدتها بالسعر اللحظي
  function scalpWatch() {
    const now = Date.now();
    const prices = symbolAssetMap();
    let changed = false;

    for (const p of [...botState.positions]) {
      const asset = prices.get(p.symbol);
      const cur = asset && Number(asset.price) > 0 ? Number(asset.price) : null;
      const expired = now - p.openedTs >= p.duration;
      const stop = cur == null ? null : stopState(p, cur);
      if (!expired && !stop) continue;
      settleBotPosition(p, cur == null ? p.entry : cur, stop || 'time');
      const idx = botState.positions.indexOf(p);
      if (idx >= 0) botState.positions.splice(idx, 1);
      changed = true;
    }

    for (const alloc of smartState.allocations) {
      const expired = alloc.positions.filter((p) => now - p.openedTs >= p.duration);
      for (const p of expired) {
        const asset = prices.get(p.symbol);
        const cur = asset && Number(asset.price) > 0 ? Number(asset.price) : p.entry;
        settleCopyPosition(alloc, p, cur);
        const idx = alloc.positions.indexOf(p);
        if (idx >= 0) alloc.positions.splice(idx, 1);
        changed = true;
      }
    }

    tickPositionClocks(now);

    if (changed) {
      saveBot();
      saveSmart();
      renderAgentLive();
    }
  }
  function pickBotCandidate(prices, minSignal) {
    let best = null;
    let top = null;
    for (const sym of botState.assets) {
      const asset = prices.get(sym);
      if (!asset || !(Number(asset.price) > 0)) continue;
      if (botState.positions.some((p) => p.symbol === sym)) continue;
      const s = signalFor(sym, asset);
      if (Math.abs(s) < minSignal) continue;
      const side = s >= 0 ? 'buy' : 'sell';
      const ev = evaluateTrade(sym, asset, side);
      const cand = { sym, asset, side, signal: s, ev };
      if (!top || ev.score > top.ev.score) top = cand;
      // بدون توافق EMA 9/21 + RSI مفيش صفقة — حتى لو تقييم AI عالي
      if (ev.confOk && ev.score >= filterThreshold() && (!best || ev.score > best.ev.score)) best = cand;
    }
    return { best, top };
  }
  async function forceTrade() {
    if (!planAllowsAI()) { openPlans(); return; }
    const prices = symbolAssetMap();
    const { best, top } = pickBotCandidate(prices, 0);
    if (!best && !top) { toast('مفيش إشارة كافية حالياً — جرّب أصول تانية', 'error'); return; }
    if (best && botState.positions.length >= effectiveCap()) { toast('وصلت للحد الأقصى للمراكز المفتوحة', 'error'); return; }
    const cand = best || top;
    if (!best) {
      pushEvaluation(cand.ev, 'filtered', 'تنفيذ يدوي');
      saveBot();
      renderAgentLive();
      toast(
        cand.ev.confOk
          ? `محرك AI رفض الصفقة — جودة ${cand.ev.score}/100 أقل من العتبة ${filterThreshold()}`
          : `مفيش توافق إشارات على ${cand.sym} — EMA 9/21 و RSI مش متفقين على ${cand.side === 'buy' ? 'الشراء' : 'البيع'}`,
        'error'
      );
      if (window.PulseSound) window.PulseSound.play('error');
      return;
    }

    const sizing = botSizing();
    const gate = await aiTradeGate({
      symbol: cand.sym,
      side: cand.side,
      notional: Math.round(sizing.notional * 100) / 100,
      sl_pct: sizing.profile.sl,
      tp_pct: sizing.profile.tp,
      source: 'manual',
    });
    if (!gate.approved) {
      pushEvaluation(cand.ev, 'rejected', 'بوابة مخاطر AI · تنفيذ يدوي');
      saveBot();
      renderAgentLive();
      aiRejectToast(gate);
      return;
    }

    const fresh = symbolAssetMap().get(cand.sym) || cand.asset;
    const result = openBotPosition(cand.sym, fresh, cand.side, gate);
    pushEvaluation(cand.ev, result.ok ? 'opened' : 'filtered', 'تنفيذ يدوي');
    saveBot();
    if (result.ok) {
      lastOpenTs = Date.now();
      renderAgentLive();
      const pos = botState.positions[botState.positions.length - 1];
      toast(
        `البوت فتح ${cand.side === 'buy' ? 'شراء' : 'بيع'} ${cand.sym} بجودة ${cand.ev.score}/100 · مخاطرة ${pos.riskPct}% ≈ ${fmtNum(pos.riskAmount, 2)} USDT · وقف خسارة ${fmtNum(pos.slPrice)}`,
        'success'
      );
      if (window.PulseSound) window.PulseSound.play('success');
    } else if (result.reason === 'riskcap') {
      toast(`سقف المخاطرة الإجمالي ${MAX_TOTAL_RISK_PCT}% من الرصيد وصل — اقفل مركز أول`, 'error');
    } else {
      renderAgentLive();
      toast('الرصيد التجريبي مش كافي لفتح صفقة', 'error');
    }
  }

  /* ---------- نسخ الاستراتيجيات الذكي ---------- */
  function copySizing(alloc, strat) {
    return Math.min(RISK[strat.risk].base * 0.6, Math.floor(alloc.equity * 0.15));
  }
  function openCopyPosition(alloc, strat, sym, asset, side, gate) {
    // النسخ الذكي كمان بيعدي على بوابة مخاطر المساعد الذكي
    if (!gate || !gate.approved || !gate.pass) return false;
    const price = Number(asset.price);
    const notional = copySizing(alloc, strat);
    if (!(price > 0) || notional < 10 || notional > alloc.equity) return false;
    alloc.equity -= notional;
    alloc.positions.push({
      id: 'c' + Date.now() + Math.floor(Math.random() * 1e3),
      symbol: sym, side, entry: price, notional, qty: notional / price, leverage: 1,
      tpPct: RISK[strat.risk].tp, slPct: RISK[strat.risk].sl,
      slPrice: slPriceFor(side, price, RISK[strat.risk].sl),
      tpPrice: tpPriceFor(side, price, RISK[strat.risk].tp),
      approvalId: gate.pass, aiRisk: gate.risk,
      openedTs: Date.now(), duration: 180000, source: 'copy', stratId: strat.id, allocId: alloc.id,
    });
    botState.history.unshift({ kind: 'open', symbol: sym, side, ts: Date.now(), src: 'copy', strat: strat.name, ai: true });
    if (botState.history.length > 40) botState.history.length = 40;
    saveSmart();
    return true;
  }
  function settleCopyPosition(alloc, p, cur) {
    const pnl = cappedPnl(p, cur);
    const margin = Number(p.notional) || 0;
    alloc.equity = money(alloc.equity + Math.max(0, margin + pnl));
    alloc.stats.trades += 1;
    alloc.stats[pnl >= 0 ? 'wins' : 'losses'] += 1;
    alloc.stats.profit = money((Number(alloc.stats.profit) || 0) + pnl);
    if (window.PulseTrade && window.PulseTrade.recordClosedTrade) {
      window.PulseTrade.recordClosedTrade({
        symbol: p.symbol,
        side: p.side,
        amount: p.qty,
        entry: p.entry,
        exit: cur,
        pnl,
        pct: margin > 0 ? pctRound((pnl / margin) * 100) : 0,
        leverage: posLeverage(p),
        margin: money(margin),
        source: 'copy',
        ts: Date.now(),
      });
    }
    const strat = stratById(p.stratId);
    botState.history.unshift({ kind: pnl >= 0 ? 'win' : 'loss', symbol: p.symbol, side: p.side, pnl, ts: Date.now(), src: 'copy', strat: strat ? strat.name : '' });
    if (botState.history.length > 40) botState.history.length = 40;
    saveSmart();
    if (window.PulseSound) window.PulseSound.play(pnl >= 0 ? 'success' : 'error');
  }
  async function copyEngineTick(now, prices) {
    if (!planAllowsAI() || state.connection === 'offline') return false;
    let changed = false;
    for (const alloc of smartState.allocations) {
      const strat = stratById(alloc.stratId);
      if (!strat) continue;
      const keep = [];
      for (const p of alloc.positions) {
        const asset = prices.get(p.symbol);
        const cur = asset ? Number(asset.price) : null;
        if (cur == null) { keep.push(p); continue; }
        const dir = p.side === 'buy' ? 1 : -1;
        const movePct = dir * (cur - p.entry) / p.entry * 100;
        let close = movePct >= p.tpPct || movePct <= -p.slPct || now - p.openedTs >= p.duration;
        if (!close && botState.protection) {
          const ev = evaluateTrade(p.symbol, asset, p.side);
          if (movePct <= -p.slPct * 0.75 && (ev.reversal || ev.score < 45)) {
            close = true;
            pushEvaluation(ev, 'protected', 'نسخ ذكي · حماية رأس المال');
          }
        }
        if (close) { settleCopyPosition(alloc, p, cur); changed = true; }
        else keep.push(p);
      }
      alloc.positions = keep;
      if (!alloc.enabled || alloc.positions.length >= strat.maxPos) continue;
      if (now - (alloc.lastOpenTs || 0) < 8000) continue;
      const exposure = alloc.positions.reduce((s, p) => s + p.notional, 0);
      if (exposure >= alloc.equity * 0.6) continue;
      let pick = null;
      let top = null;
      for (const sym of strat.universe) {
        const asset = prices.get(sym);
        if (!asset || !(Number(asset.price) > 0)) continue;
        if (alloc.positions.some((p) => p.symbol === sym)) continue;
        const sig = strategySignal(strat.strategy, sym, asset);
        if (Math.abs(sig) < 0.03) continue;
        const side = sig >= 0 ? 'buy' : 'sell';
        const ev = evaluateTrade(sym, asset, side);
        const cand = { sym, asset, side, ev };
        if (!top || ev.score > top.ev.score) top = cand;
        if (ev.confOk && ev.score >= filterThreshold() && (!pick || ev.score > pick.ev.score)) pick = cand;
      }
      if (!top) continue;
      alloc.lastOpenTs = now;
      changed = true;
      if (!pick) {
        pushEvaluation(top.ev, 'filtered', strat.name);
        continue;
      }
      const gate = await aiTradeGate({
        symbol: pick.sym,
        side: pick.side,
        notional: copySizing(alloc, strat),
        sl_pct: RISK[strat.risk].sl,
        tp_pct: RISK[strat.risk].tp,
        source: 'copy',
      });
      if (gate.approved) {
        const fresh = prices.get(pick.sym) || pick.asset;
        const opened = openCopyPosition(alloc, strat, pick.sym, fresh, pick.side, gate);
        pushEvaluation(pick.ev, opened ? 'copied' : 'filtered', strat.name);
      } else {
        pushEvaluation(pick.ev, 'rejected', `${strat.name} · بوابة مخاطر AI`);
        aiRejectToast(gate);
      }
    }
    if (changed) saveSmart();
    return changed;
  }

  // ---------- محرك البوت ----------
  // الحلقة async لأن كل فتح مركز لازم يعدي أولاً على بوابة مخاطر المساعد الذكي.
  let botTickBusy = false;
  async function botEngineTick() {
    if (botTickBusy) return;
    botTickBusy = true;
    try {
      await botEngineStep();
    } catch (error) {
      // نتجاهل الخطأ — التكة الجاية هتعيد المحاولة
    } finally {
      botTickBusy = false;
    }
  }

  async function botEngineStep() {
    const now = Date.now();
    const prices = symbolAssetMap();
    trackPrices(prices);
    let changed = false;

    const keep = [];
    for (const p of botState.positions) {
      const asset = prices.get(p.symbol);
      const cur = asset ? Number(asset.price) : null;
      if (cur == null) { keep.push(p); continue; }
      const stop = stopState(p, cur);
      if (stop) {
        settleBotPosition(p, cur, stop);
        changed = true;
        continue;
      }
      if (now - p.openedTs >= p.duration) {
        settleBotPosition(p, cur, 'time');
        changed = true;
        continue;
      }
      const dir = p.side === 'buy' ? 1 : -1;
      const movePct = dir * (cur - p.entry) / p.entry * 100;
      if (botState.protection && planAllowsAI()) {
        const ev = evaluateTrade(p.symbol, asset, p.side);
        if (!p.slTightened && movePct <= -p.slPct * 0.35 && ev.reversal && ev.score < 60) {
          p.slPct = Math.max(0.4, +(p.slPct * 0.65).toFixed(2));
          p.slPrice = slPriceFor(p.side, p.entry, p.slPct);
          p.slTightened = true;
          botState.history.unshift({ kind: 'protect', symbol: p.symbol, side: p.side, ts: now, text: `تم تقليل وقف الخسارة إلى ${p.slPct}% عند ${fmtNum(p.slPrice)}` });
          if (botState.history.length > 40) botState.history.length = 40;
          pushEvaluation(ev, 'adjusted', 'تعديل وقف الخسارة');
          toast(`${p.symbol}: AI قرّب وقف الخسارة لـ ${fmtNum(p.slPrice)} لحماية المركز`, 'info');
          changed = true;
        }
        if (movePct <= -p.slPct * 0.8 && (ev.reversal || ev.score <= 40)) {
          settleBotPosition(p, cur, 'protect');
          pushEvaluation(ev, 'protected', 'إغلاق تلقائي · حماية رأس المال');
          changed = true;
          continue;
        }
      }
      keep.push(p);
    }
    botState.positions = keep;

    const cfg = AGGRO[botState.aggro];
    // ممنوع فتح صفقات والبوت «أوفلاين» — لو السيرفر قفل أو الأسعار قديمة البوت بيستنى بس
    const pricesFresh = state.updatedTs && (Date.now() - Number(state.updatedTs) * 1000) < 120000;
    if (botState.enabled && planAllowsAI() && state.connection !== 'offline' && pricesFresh
        && botState.positions.length < effectiveCap() && now - lastOpenTs >= cfg.cooldown) {
      const { best, top } = pickBotCandidate(prices, cfg.threshold);
      if (best || top) {
        const cand = best || top;
        lastOpenTs = now;
        changed = true;
        let opened = false;
        let rejected = false;
        if (best) {
          const sizing = botSizing();
          const gate = await aiTradeGate({
            symbol: best.sym,
            side: best.side,
            notional: Math.round(sizing.notional * 100) / 100,
            sl_pct: sizing.profile.sl,
            tp_pct: sizing.profile.tp,
            source: 'bot',
          });
          if (gate.approved) {
            const fresh = symbolAssetMap().get(best.sym) || best.asset;
            const result = openBotPosition(best.sym, fresh, best.side, gate);
            opened = result.ok;
            if (opened) {
              const pos = botState.positions[botState.positions.length - 1];
              toast(
                `🤖 مساعد BallourTrade فتح ${best.side === 'buy' ? 'شراء' : 'بيع'} ${best.sym} · وقف خسارة ${fmtNum(pos.slPrice)} · مخاطرة ${fmtNum(pos.riskAmount, 2)} USDT`,
                'success'
              );
              if (window.PulseSound) window.PulseSound.play('success');
            }
          } else {
            rejected = true;
            aiRejectToast(gate);
          }
        }
        pushEvaluation(
          cand.ev,
          opened ? 'opened' : rejected ? 'rejected' : 'filtered',
          opened ? 'مساعد BallourTrade' : rejected ? 'بوابة مخاطر AI' : (best ? 'سقف المخاطرة' : 'البوت الذاتي')
        );
      }
    }

    if (await copyEngineTick(now, prices)) changed = true;
    if (changed) saveBot();
    renderAgentLive();
  }

  // ---------- العرض ----------
  function aggregateStats() {
    const s = botState.stats;
    const out = { trades: s.trades, wins: s.wins, losses: s.losses, profit: s.profit };
    for (const a of smartState.allocations) {
      if (!a.stats) continue;
      out.trades += a.stats.trades;
      out.wins += a.stats.wins;
      out.losses += a.stats.losses;
      out.profit += a.stats.profit;
    }
    return out;
  }
  function winRate() {
    const s = aggregateStats();
    const total = s.wins + s.losses;
    return total ? Math.round(s.wins / total * 100) : null;
  }
  function renderAgentStats() {
    const s = aggregateStats();
    const wr = winRate();
    const wrEl = $('#agent-winrate');
    if (wrEl) wrEl.textContent = wr == null ? '—' : `${wr}%`;
    const arc = $('#agent-gauge-arc');
    if (arc) arc.style.strokeDashoffset = String(314 * (1 - (wr == null ? 0 : wr) / 100));
    const set = (id, v) => { const n = $('#' + id); if (n) n.textContent = String(v); };
    set('agent-stat-trades', s.trades);
    set('agent-stat-accepted', botState.positions.length + smartState.allocations.reduce((n, a) => n + a.positions.length, 0));
    set('agent-stat-wins', s.wins);
    set('agent-stat-losses', s.losses);
    const profit = $('#agent-stat-profit');
    if (profit) { profit.textContent = `${s.profit >= 0 ? '+' : '−'}${fmtNum(Math.abs(s.profit), 2)} USDT`; profit.className = s.profit >= 0 ? 'up' : 'down'; }
  }

  // ---------- إدارة المخاطرة: نسبة كل صفقة + وقف الخسارة الإجباري ----------
  function renderRiskControl() {
    const pct = clampRiskPct(botState.riskPct);
    document.querySelectorAll('#agent-riskpct [data-riskpct]').forEach((b) => {
      b.classList.toggle('is-active', Number(b.dataset.riskpct) === pct);
    });
    const val = $('#agent-riskpct-val');
    if (val) val.textContent = `${pct}%`;
    const note = $('#agent-risk-note');
    if (note) {
      const balance = window.PulseTrade ? window.PulseTrade.getUsdt() : 0;
      const profile = RISK[botState.risk] || RISK.med;
      const perTrade = balance * pct / 100;
      const cap = balance * MAX_TOTAL_RISK_PCT / 100;
      note.textContent = `حد الخسارة لكل صفقة ${fmtNum(perTrade, 2)} USDT (${pct}% من ${fmtNum(balance, 0)} USDT) · وقف خسارة إجباري ${profile.sl}% · المخاطرة المفتوحة ${fmtNum(botOpenRisk(), 2)} / ${fmtNum(cap, 2)} USDT`;
    }
  }

  // ---------- لوحة الأداء وسجل الصفقات المقفولة ----------
  function renderPerformance() {
    const list = Array.isArray(botState.closed) ? botState.closed : [];
    const wins = list.filter((t) => Number(t.pnl) > 0);
    const losses = list.filter((t) => Number(t.pnl) < 0);
    const grossWin = wins.reduce((sum, t) => sum + Number(t.pnl), 0);
    const grossLoss = losses.reduce((sum, t) => sum + Math.abs(Number(t.pnl)), 0);
    const set = (id, v, cls) => {
      const node = $('#' + id);
      if (!node) return;
      node.textContent = String(v);
      if (cls) node.className = cls;
    };
    set('perf-closed', list.length);
    set('perf-wl', `${wins.length} / ${losses.length}`);
    set('perf-sl', list.filter((t) => t.reason === 'sl').length, 'down');
    set('perf-avg-win', `+${fmtNum(wins.length ? grossWin / wins.length : 0, 2)}`, 'up');
    set('perf-avg-loss', `−${fmtNum(losses.length ? grossLoss / losses.length : 0, 2)}`, 'down');
    const pf = grossLoss > 0 ? (grossWin / grossLoss) : (grossWin > 0 ? Infinity : 0);
    set('perf-pf', Number.isFinite(pf) && pf > 0 ? pf.toFixed(2) : grossWin > 0 ? '∞' : '—', pf >= 1 ? 'up' : 'down');
    const note = $('#agent-perf-note');
    if (note) {
      const slN = list.filter((t) => t.reason === 'sl').length;
      note.textContent = list.length
        ? `${list.length} صفقة مقفولة · ${slN} ضربة وقف خسارة · مخاطرة ${clampRiskPct(botState.riskPct)}% لكل صفقة`
        : `وقف خسارة إجباري على كل صفقة · مخاطرة ${clampRiskPct(botState.riskPct)}% من الرصيد`;
    }
    const body = $('#agent-trades-body');
    if (!body) return;
    const empty = $('#agent-trades-empty');
    if (empty) empty.hidden = list.length > 0;
    body.innerHTML = list.slice(0, 20).map((t) => {
      const info = CLOSE_REASON[t.reason] || CLOSE_REASON.time;
      const cls = Number(t.pnl) >= 0 ? 'up' : 'down';
      return `<tr>
        <td><b class="pos-table__sym">${esc(t.symbol)}</b></td>
        <td><span class="pos-side ${t.side === 'buy' ? 'up' : 'down'}">${t.side === 'buy' ? 'شراء ▲' : 'بيع ▼'}</span></td>
        <td class="pos-num">${fmtNum(t.entry)}</td>
        <td class="pos-num">${fmtNum(t.exit)}</td>
        <td><span class="perf-reason perf-reason--${t.reason || 'time'}">${info.label}</span></td>
        <td class="pos-num ${cls}"><b>${Number(t.pnl) >= 0 ? '+' : '−'}${fmtNum(Math.abs(Number(t.pnl)), 2)}</b> <small>${fmtPct(t.pct)}</small></td>
        <td class="perf-time">${timeAgo(t.ts)}</td>
      </tr>`;
    }).join('');
  }
  function renderPositions() {
    const body = $('#bot-positions-body');
    if (!body) return;
    const prices = symbolAssetMap();
    const rows = [];
    for (const p of botState.positions) {
      const asset = prices.get(p.symbol);
      const cur = asset ? Number(asset.price) : null;
      const pnl = cappedPnl(p, cur);
      const dir = p.side === 'buy' ? 1 : -1;
      const pct = cur == null || !p.entry ? 0 : pctRound(dir * (cur - p.entry) / p.entry * 100);
      rows.push({ source: 'bot', id: p.id, symbol: p.symbol, side: p.side, entry: p.entry, cur, size: p.notional, pnl, pct, sl: Number(p.slPrice) > 0 ? Number(p.slPrice) : slPriceFor(p.side, p.entry, p.slPct), end: p.openedTs + p.duration, total: p.duration });
    }
    for (const alloc of smartState.allocations) {
      const strat = stratById(alloc.stratId);
      for (const p of alloc.positions) {
        const asset = prices.get(p.symbol);
        const cur = asset ? Number(asset.price) : null;
        const pnl = cappedPnl(p, cur);
        const dir = p.side === 'buy' ? 1 : -1;
        const pct = cur == null || !p.entry ? 0 : pctRound(dir * (cur - p.entry) / p.entry * 100);
        rows.push({ source: 'copy', id: p.id, allocId: alloc.id, symbol: p.symbol, side: p.side, entry: p.entry, cur, size: p.notional, pnl, pct, sl: Number(p.slPrice) > 0 ? Number(p.slPrice) : slPriceFor(p.side, p.entry, p.slPct), strat: strat ? strat.name : '', end: p.openedTs + p.duration, total: p.duration });
      }
    }
    const userPos = window.PulseTrade && window.PulseTrade.getPositions ? window.PulseTrade.getPositions() : [];
    for (const u of userPos) {
      const asset = prices.get(u.symbol);
      const cur = asset ? Number(asset.price) : null;
      const pnl = cur == null ? 0 : money((cur - u.entry) * u.qty);
      const pct = cur == null || !u.entry ? 0 : pctRound((cur - u.entry) / u.entry * 100);
      rows.push({ source: 'user', symbol: u.symbol, side: 'buy', entry: u.entry, cur, size: u.qty * u.entry, pnl, pct, sl: null });
    }
    const empty = $('#bot-positions-empty');
    if (empty) empty.hidden = rows.length > 0;
    const note = $('#bot-positions-note');
    if (note) note.textContent = `${rows.length} مركز مفتوح · PnL لحظي`;
    body.innerHTML = rows.map((r) => {
      const cls = r.pnl >= 0 ? 'up' : 'down';
      const src = r.source === 'bot'
        ? '<span class="pos-src pos-src--bot">🤖 بوت</span>'
        : r.source === 'copy'
          ? '<span class="pos-src pos-src--copy" title="نسخ ذكي">📡 نسخ</span>'
          : '<span class="pos-src pos-src--user">👤 يدوي</span>';
      const closeKey = r.source === 'bot' ? `bot:${r.id}` : r.source === 'copy' ? `copy:${r.allocId}:${r.id}` : `user:${r.symbol}`;
      const clockCell = r.end
        ? `<td class="pos-clock" data-count-end="${r.end}" data-count-total="${r.total}"><b>${formatRemain(r.end - Date.now())}</b><span class="pos-clock__bar"><i style="width:${Math.max(0, Math.min(100, ((r.end - Date.now()) / r.total) * 100))}%"></i></span></td>`
        : '<td class="pos-clock pos-clock--none">—</td>';
      const slDist = r.sl != null && r.entry ? pctRound((r.sl - r.entry) / r.entry * 100) : null;
      const slHit = r.sl != null && r.cur != null && (r.side === 'buy' ? r.cur <= r.sl : r.cur >= r.sl);
      const slCell = r.sl == null
        ? '<td class="pos-num pos-sl pos-sl--none">—</td>'
        : `<td class="pos-num pos-sl ${slHit ? 'is-hit' : ''}"><b>${fmtNum(r.sl)}</b><small>${fmtPct(slDist)}</small></td>`;
      return `<tr>
        <td>${src}</td>
        <td><b class="pos-table__sym">${esc(r.symbol)}</b></td>
        <td><span class="pos-side ${r.side === 'buy' ? 'up' : 'down'}">${r.side === 'buy' ? 'شراء ▲' : 'بيع ▼'}</span></td>
        <td class="pos-num">${fmtNum(r.entry)}</td>
        <td class="pos-num">${r.cur == null ? '—' : fmtNum(r.cur)}</td>
        ${slCell}
        <td class="pos-num">${fmtNum(r.size, 2)} $</td>
        <td class="pos-num ${cls}"><b>${r.pnl >= 0 ? '+' : '−'}${fmtNum(Math.abs(r.pnl), 2)}</b> <small>${fmtPct(r.pct)}</small></td>
        ${clockCell}
        <td><button class="pos-close" type="button" data-close-pos="${closeKey}">إغلاق</button></td>
      </tr>`;
    }).join('');
  }
  function renderEvaluator() {
    const feed = $('#ai-feed');
    if (!feed) return;
    const list = Array.isArray(botState.evaluations) ? botState.evaluations : [];
    const note = $('#ai-note');
    if (note) {
      const rejected = list.filter((e) => e.action === 'filtered' || e.action === 'rejected').length;
      const passed = list.filter((e) => e.action === 'opened' || e.action === 'copied').length;
      const protectedN = list.filter((e) => e.action === 'protected' || e.action === 'adjusted').length;
      note.textContent = list.length ? `${list.length} تقييم · ${passed} مقبولة · ${rejected} مرفوضة · ${protectedN} حماية/تعديل` : `عتبة القبول ${filterThreshold()}/100`;
    }
    if (!list.length) {
      feed.innerHTML = '<div class="ai-feed__empty">محرك التقييم جاهز — أول إشارة هتظهر هنا مع قرار AI الكامل.</div>';
      return;
    }
    const actionMeta = {
      opened: { label: 'نُفِّذت', cls: 'ok' },
      copied: { label: 'انسخت', cls: 'ok' },
      filtered: { label: 'مرفوضة', cls: 'no' },
      rejected: { label: 'رفض AI', cls: 'no' },
      protected: { label: 'حماية', cls: 'prot' },
      adjusted: { label: 'تعديل', cls: 'prot' },
    };
    const deep = deepAnalysis();
    feed.innerHTML = list.slice(0, 10).map((e) => {
      const v = VERDICT_LABEL[e.verdict] || '—';
      const a = actionMeta[e.action] || actionMeta.filtered;
      const detail = deep
        ? `<span class="ai-chip">RSI ${e.rsi == null ? '—' : Math.round(e.rsi)}</span><span class="ai-chip">EMA ${e.fast != null && e.slow != null ? (e.fast >= e.slow ? '9>21 ↑' : '9<21 ↓') : '—'}</span><span class="ai-chip ${e.confOk ? 'is-ok' : 'is-no'}">${e.confOk ? 'توافق' : 'تعارض'} ${e.strength == null ? '' : e.strength + '%'}</span><span class="ai-chip">${e.liq > 0.6 ? 'سيولة عالية' : e.liq < 0.35 ? 'سيولة ضعيفة' : 'سيولة متوسطة'}</span>`
        : '<span class="ai-chip ai-chip--locked">🔒 Super Analysis في الاشتراك السنوي</span>';
      const reasons = (e.reasons || []).map(esc).join(' · ') || 'مؤشرات متوازنة';
      return `<div class="ai-row ai-row--${a.cls}">
        <span class="ai-row__score">${e.score}</span>
        <div class="ai-row__main">
          <b>${esc(e.symbol)} <small>${e.side === 'buy' ? 'شراء ▲' : 'بيع ▼'}</small> · ${v}</b>
          <small>${e.meta ? esc(e.meta) + ' · ' : ''}${reasons}</small>
          <div class="ai-row__chips">${detail}</div>
        </div>
        <span class="ai-row__tag ai-row__tag--${a.cls}">${a.label}</span>
        <small class="ai-row__ts">${timeAgo(e.ts)}</small>
      </div>`;
    }).join('');
  }
  function renderStrategies() {
    const grid = $('#strat-grid');
    if (!grid) return;
    const linked = new Set(smartState.allocations.map((a) => a.stratId));
    const allowed = planAllowsAI();
    grid.innerHTML = STRATS.map((s) => {
      const isLinked = linked.has(s.id);
      const full = smartState.allocations.length >= smartCap();
      return `<article class="strat-card strat-card--${s.risk}" style="--h:${s.hue}">
        <div class="strat-card__top"><span class="strat-card__icon">${s.icon}</span><div class="strat-card__id"><b>${esc(s.name)}</b><small>${esc(s.tagline)}</small></div><span class="strat-card__risk">${STRAT_RISK_LABEL[s.risk]}</span></div>
        <div class="strat-card__stats">
          <div><span>عائد Back-test</span><b class="up">+${s.backtest.roi.toFixed(1)}%</b></div>
          <div><span>نسبة نجاح</span><b>${s.backtest.winRate}%</b></div>
          <div><span>Profit Factor</span><b>${s.backtest.pf.toFixed(1)}</b></div>
        </div>
        <p class="strat-card__desc">${esc(s.desc)}</p>
        <div class="strat-card__filter"><span class="ai-badge">AI FILTER</span> الصفقات اللي تقييمها أقل من ${filterThreshold()}/100 بتترفض قبل النسخ</div>
        <button class="strat-card__link ${isLinked ? 'is-linked' : ''}" type="button" data-strat="${s.id}" ${isLinked || !allowed || full ? 'disabled' : ''}>${isLinked ? '✓ مرتبطة بمحفظتك' : allowed ? (full ? 'وصلت للحد الأقصى' : 'ربط المحفظة ونسخ') : 'متاح في الباقات المدفوعة'}</button>
      </article>`;
    }).join('');
  }
  function renderSmartCopy() {
    const host = $('#copy-allocs');
    if (!host) return;
    const note = $('#copy-note');
    if (note) note.textContent = planAllowsAI()
      ? `${smartState.allocations.length}/${smartCap()} استراتيجية مرتبطة · AI يفلتر قبل النسخ`
      : 'النسخ الذكي متاح في الباقات المدفوعة';
    if (!smartState.allocations.length) {
      host.innerHTML = '<div class="copy-allocs__empty">مفيش استراتيجيات مرتبطة. اختار استراتيجية من فوق واربط محفظتك — محرك AI هيفلتر كل صفقة قبل نسخها.</div>';
      return;
    }
    const prices = symbolAssetMap();
    host.innerHTML = smartState.allocations.map((a) => {
      const s = stratById(a.stratId) || { name: a.stratId, icon: '📡', hue: 200 };
      const openValue = a.positions.reduce((sum, p) => {
        const asset = prices.get(p.symbol);
        return sum + Number(p.notional) + cappedPnl(p, asset ? Number(asset.price) : null);
      }, 0);
      const value = a.equity + openValue;
      const pnl = value - a.amount;
      const pct = a.amount ? pnl / a.amount * 100 : 0;
      const cls = pnl >= 0 ? 'up' : 'down';
      return `<div class="copy-alloc" style="--h:${s.hue}">
        <span class="copy-alloc__icon">${s.icon}</span>
        <div class="copy-alloc__id"><b>${esc(s.name)}</b><small>رأس المال ${fmtNum(a.amount, 0)} USDT · ${a.positions.length} مركز</small></div>
        <div class="copy-alloc__equity"><span>قيمة الحساب</span><b>${fmtNum(value, 2)} USDT</b></div>
        <div class="copy-alloc__pnl ${cls}"><span>PnL</span><b>${pnl >= 0 ? '+' : '−'}${fmtNum(Math.abs(pnl), 2)} · ${fmtPct(pct)}</b></div>
        <button class="copy-alloc__stop" type="button" data-stop-copy="${a.id}">إيقاف واسترداد</button>
      </div>`;
    }).join('');
  }
  function renderAgentHistory() {
    const host = $('#agent-history');
    if (!host) return;
    const note = $('#agent-history-note');
    if (note) note.textContent = `${botState.history.length} حدث`;
    if (!botState.history.length) { host.innerHTML = '<div class="agent-history__empty">مفيش أحداث لسه — فعّل البوت واستنى أول صفقة.</div>'; return; }
    const meta = {
      win: { icon: '✓', cls: 'up', txt: (h) => `${h.src === 'copy' ? 'نسخ ' + (h.strat || '') + ': ' : 'البوت: '}صفقة ${h.symbol} رابحة${h.note ? ' — ' + h.note : ''}` },
      loss: { icon: '✕', cls: 'down', txt: (h) => `${h.src === 'copy' ? 'نسخ ' + (h.strat || '') + ': ' : 'البوت: '}صفقة ${h.symbol} خاسرة${h.note ? ' — ' + h.note : ''}` },
      open: { icon: '▶', cls: 'acc', txt: (h) => `${h.src === 'copy' ? 'نسخ ' + (h.strat || '') + ': ' : 'البوت فتح '}${h.side === 'buy' ? 'شراء' : 'بيع'} ${h.symbol}${h.dur ? ' · إغلاق بعد ' + durationLabel(h.dur) : ''}` },
      protect: { icon: '🛡', cls: 'acc', txt: (h) => `حماية رأس المال: ${h.symbol} — ${h.text || 'تعديل وقائي'}` },
    };
    host.innerHTML = botState.history.slice(0, 14).map((h) => {
      const m = meta[h.kind] || meta.open;
      const pnl = h.pnl != null ? `<b class="${h.pnl >= 0 ? 'up' : 'down'}">${h.pnl >= 0 ? '+' : '−'}${fmtNum(Math.abs(h.pnl), 2)} USDT</b>` : '';
      return `<div class="agent-event agent-event--${m.cls}"><span class="agent-event__icon">${m.icon}</span><span class="agent-event__txt">${m.txt(h)}</span>${pnl}<small>${timeAgo(h.ts)}</small></div>`;
    }).join('');
  }
  // أزرار أصول البوت: تبويبات كريبتو/معادن/أسهم + سعر حي لكل أصل
  function renderAssetPicker() {
    const host = $('#agent-assets');
    if (!host) return;
    const tab = ASSET_PICKS[botState.assetTab] ? botState.assetTab : 'crypto';
    document.querySelectorAll('#agent-asset-tabs [data-asset-tab]').forEach((b) => {
      const on = b.dataset.assetTab === tab;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', String(on));
    });
    const sig = `${tab}|${botState.assets.join(',')}`;
    if (host.dataset.sig !== sig) {
      host.dataset.sig = sig;
      const prices = symbolAssetMap();
      host.innerHTML = ASSET_PICKS[tab].map((p) => {
        const on = botState.assets.includes(p.sym);
        const asset = prices.get(p.sym);
        const price = asset && asset.price != null ? fmtNum(asset.price) : '—';
        const chg = asset && asset.change_pct != null ? Number(asset.change_pct) : null;
        const trend = chg == null ? '' : chg >= 0 ? 'is-up' : 'is-down';
        return `<button type="button" role="checkbox" aria-checked="${on}" data-asset="${esc(p.sym)}" class="${on ? 'is-active' : ''}" title="${esc(p.name)}">
          <b>${esc(p.label)}</b><small class="${trend}">${price}</small>
        </button>`;
      }).join('');
    } else {
      const prices = symbolAssetMap();
      host.querySelectorAll('[data-asset]').forEach((b) => {
        const asset = prices.get(b.dataset.asset);
        const small = b.querySelector('small');
        if (!small) return;
        small.textContent = asset && asset.price != null ? fmtNum(asset.price) : '—';
        const chg = asset && asset.change_pct != null ? Number(asset.change_pct) : null;
        small.className = chg == null ? '' : chg >= 0 ? 'is-up' : 'is-down';
      });
    }
    const count = $('#agent-assets-count');
    if (count) count.textContent = String(botState.assets.length);
    const note = $('#agent-assets-note');
    if (note) {
      const labels = botState.assets.map((sym) => assetPickMeta(sym).label);
      note.textContent = labels.length
        ? `المختار (${labels.length}): ${labels.slice(0, 5).join(' · ')}${labels.length > 5 ? ` +${labels.length - 5}` : ''} — البوت بيفتح صفقات خاطفة على الأصول دي فقط بالعدادات الزمنية.`
        : 'اختر أصل واحد على الأقل عشان البوت يشتغل.';
    }
  }
  function renderAgent() {
    updatePlanBadges();
    const allowed = planAllowsAI();
    const gate = $('#agent-gate');
    const body = $('#agent-body');
    if (gate) gate.hidden = allowed;
    if (body) body.hidden = !allowed;
    const on = botState.enabled && allowed;
    const status = $('#agent-hero-status');
    if (status) status.dataset.on = String(on);
    const statusLabel = $('#agent-status-label');
    if (statusLabel) statusLabel.textContent = on ? 'نشط · يتداول لحظياً' : 'متوقف';
    const toggle = $('#agent-toggle');
    if (toggle) { toggle.classList.toggle('is-on', botState.enabled); toggle.setAttribute('aria-pressed', String(botState.enabled)); }
    const tl = $('#agent-toggle-label');
    if (tl) tl.textContent = botState.enabled ? 'البوت نشط — اضغط للإيقاف' : 'تفعيل البوت';
    document.querySelectorAll('#agent-risk [data-risk]').forEach((b) => b.classList.toggle('is-active', b.dataset.risk === botState.risk));
    document.querySelectorAll('#agent-aggro [data-aggro]').forEach((b) => b.classList.toggle('is-active', b.dataset.aggro === botState.aggro));
    document.querySelectorAll('#agent-strategy [data-strategy]').forEach((b) => b.classList.toggle('is-active', b.dataset.strategy === botState.strategy));
    renderAssetPicker();
    document.querySelectorAll('#agent-duration [data-duration]').forEach((b) => b.classList.toggle('is-active', Number(b.dataset.duration) === botState.duration));
    const durVal = $('#agent-duration-val');
    if (durVal) durVal.textContent = durationLabel(botState.duration);
    const mp = $('#agent-maxpos');
    if (mp) mp.value = String(botState.maxPositions);
    const mpVal = $('#agent-maxpos-val');
    if (mpVal) mpVal.textContent = String(effectiveCap());
    const protect = $('#agent-protect');
    if (protect) { protect.classList.toggle('is-on', botState.protection); protect.setAttribute('aria-pressed', String(botState.protection)); }
    renderRiskControl();
    renderAgentStats();
    renderPositions();
    renderEvaluator();
    renderPerformance();
    renderStrategies();
    renderSmartCopy();
    renderAgentHistory();
  }
  function renderAgentLive() {
    const on = botState.enabled && planAllowsAI();
    const status = $('#agent-hero-status');
    if (status) status.dataset.on = String(on);
    const statusLabel = $('#agent-status-label');
    if (statusLabel) statusLabel.textContent = on ? 'نشط · يتداول لحظياً' : 'متوقف';
    if (state.view !== 'agent') return;
    renderAssetPicker();
    renderRiskControl();
    renderAgentStats();
    renderPositions();
    renderEvaluator();
    renderPerformance();
    renderSmartCopy();
    renderAgentHistory();
  }
  function setView(view) {
    state.view = view;
    const wrap = document.querySelector('.wrap');
    if (wrap) wrap.classList.toggle('view-agent', view === 'agent');
    const av = $('#agent-view');
    if (av) av.hidden = view !== 'agent';
    document.querySelectorAll('.mainnav__btn').forEach((b) => {
      const active = b.dataset.view === view;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-selected', String(active));
    });
    if (view === 'agent') { renderAgent(); syncSubscription(); }
    else layout();
  }
  function toggleAgent() {
    if (!planAllowsAI()) { openPlans(); return; }
    botState.enabled = !botState.enabled;
    saveBot();
    renderAgent();
    toast(botState.enabled ? 'البوت اشتغل — هيبدأ يتداول على حركة السعر اللحظية' : 'تم إيقاف البوت', 'info');
    if (window.PulseSound) window.PulseSound.play(botState.enabled ? 'success' : 'info');
  }

  // ---------- ربط الاستراتيجيات ----------
  function closeCopyPosition(allocId, posId) {
    const alloc = smartState.allocations.find((a) => a.id === allocId);
    if (!alloc) return;
    const idx = alloc.positions.findIndex((p) => p.id === posId);
    if (idx < 0) return;
    const p = alloc.positions[idx];
    const asset = symbolAssetMap().get(p.symbol);
    settleCopyPosition(alloc, p, asset ? Number(asset.price) : p.entry);
    alloc.positions.splice(idx, 1);
    saveSmart();
    saveBot();
    renderAgentLive();
    toast(`أغلقت مركز ${p.symbol} من النسخ الذكي`, 'info');
  }
  function openStratModal(id) {
    const s = stratById(id);
    if (!s) return;
    if (!planAllowsAI()) { openPlans(); return; }
    if (smartState.allocations.some((a) => a.stratId === id)) return;
    if (smartState.allocations.length >= smartCap()) { toast('وصلت للحد الأقصى للاستراتيجيات في باقتك', 'error'); return; }
    pendingStratId = id;
    const head = $('#strat-modal-head');
    if (head) head.innerHTML = `<span class="copy-modal__avatar" style="--h:${s.hue}">${s.icon}</span><div><b>${esc(s.name)}</b><small>${esc(s.tagline)} · ${s.backtest.winRate}% نجاح في back-test</small></div>`;
    const availEl = $('#strat-avail');
    if (availEl) availEl.textContent = `${fmtNum(window.PulseTrade ? window.PulseTrade.getUsdt() : 0, 2)} USDT`;
    const amount = $('#strat-amount');
    if (amount) amount.value = '250';
    const note = $('#strat-filter-note');
    if (note) note.textContent = `محرك AI هيرفض أي صفقة تقييمها أقل من ${filterThreshold()}/100، وهيقفل المركز تلقائياً لو ظهرت مؤشرات انعكاس مبكرة.`;
    const modal = $('#strat-modal');
    if (modal) modal.hidden = false;
    document.body.style.overflow = 'hidden';
  }
  function closeStratModal() {
    const modal = $('#strat-modal');
    if (modal) modal.hidden = true;
    pendingStratId = null;
    document.body.style.overflow = '';
  }
  function confirmStratCopy() {
    const s = stratById(pendingStratId);
    if (!s) return;
    const input = $('#strat-amount');
    const avail = window.PulseTrade ? window.PulseTrade.getUsdt() : 0;
    const amt = Math.floor(Number(input ? input.value : 0));
    if (!(amt >= 50)) { toast('الحد الأدنى للربط 50 USDT', 'error'); return; }
    if (amt > avail) { toast('المبلغ أكبر من رصيدك التجريبي', 'error'); return; }
    if (smartState.allocations.length >= smartCap()) { toast('وصلت للحد الأقصى للاستراتيجيات في باقتك', 'error'); return; }
    if (!window.PulseTrade || !window.PulseTrade.spendUsdt(amt)) { toast('تعذّر خصم المبلغ من المحفظة', 'error'); return; }
    smartState.allocations.push({
      id: 'a' + Date.now(), stratId: s.id, amount: amt, equity: amt, enabled: true,
      positions: [], lastOpenTs: 0, startedTs: Date.now(), stats: { trades: 0, wins: 0, losses: 0, profit: 0 },
    });
    saveSmart();
    closeStratModal();
    renderAgent();
    toast(`تم ربط ${s.name} بمبلغ ${fmtNum(amt, 0)} USDT — محرك AI هيفلتر كل صفقة قبل نسخها`, 'success');
    if (window.PulseSound) window.PulseSound.play('success');
  }
  function stopCopyAlloc(id) {
    const idx = smartState.allocations.findIndex((a) => a.id === id);
    if (idx < 0) return;
    const a = smartState.allocations[idx];
    const prices = symbolAssetMap();
    for (const p of a.positions) {
      const asset = prices.get(p.symbol);
      settleCopyPosition(a, p, asset ? Number(asset.price) : p.entry);
    }
    a.positions = [];
    if (window.PulseTrade) window.PulseTrade.addUsdt(Math.max(0, a.equity));
    const s = stratById(a.stratId);
    smartState.allocations.splice(idx, 1);
    saveSmart();
    saveBot();
    renderAgent();
    toast(`تم إيقاف نسخ ${s ? s.name : 'الاستراتيجية'} واسترداد ${fmtNum(Math.max(0, a.equity), 2)} USDT`, 'info');
  }

  /* ------------------------------------------------------------
     الشارت الحي التفاعلي (Live Interactive Chart)
     تكات ثانية بثانية + متوسطات SMA 9 / 21 + مؤشر تقاطع
     ------------------------------------------------------------ */
  const LC_MAX_TICKS = 420;
  const LC_SEED = 90;
  let lcKey = '';
  let lcAssetId = '';
  let lcTicks = [];
  let lcWindow = 60;
  let lcTimer = null;
  let lcGeo = null;
  let lcPointer = null;
  let lcHover = null;

  const lcAsset = () => state.assets.get(lcAssetId) || symbolAssetMap().get(String(lcKey || '').toUpperCase());
  const lcPriceDigits = (p) => (p >= 100 ? 2 : p >= 1 ? 4 : 6);
  const lcXOf = (t, geo) => geo.pad.l + ((t - geo.from) / Math.max(1, geo.to - geo.from)) * geo.plotW;
  const lcYOf = (p, geo) => geo.pad.t + (1 - (p - geo.min) / Math.max(1e-12, geo.max - geo.min)) * geo.plotH;

  function chartAssetList() {
    return [...state.assets.values()]
      .filter((a) => a.price != null && String(a.symbol || '').trim() && !STABLE_SYMBOLS.has(String(a.symbol).toUpperCase()))
      .sort((a, b) => (Number(b.quote_volume) || 0) - (Number(a.quote_volume) || 0))
      .slice(0, 32);
  }

  function fillLcAssets() {
    const sel = $('#lc-asset');
    if (!sel) return;
    const prev = lcAssetId;
    const list = chartAssetList();
    sel.innerHTML = list
      .map((a) => `<option value="${esc(a.key)}">${esc(a.symbol)} — ${esc(a.name || '')}</option>`)
      .join('');
    if (prev && list.some((a) => a.key === prev)) sel.value = prev;
    else if (!sel.value && list.length) sel.value = list[0].key;
  }

  function seedLc() {
    const asset = lcAsset();
    const series = asset ? seriesFor(lcKey, asset).filter((v) => Number.isFinite(v) && v > 0) : [];
    const price = asset && Number(asset.price) > 0 ? Number(asset.price) : series[series.length - 1];
    const now = Date.now();
    const points = series.slice(-LC_SEED);
    lcTicks = points.map((p, i) => ({ t: now - (points.length - 1 - i) * 1000, p }));
    if (!lcTicks.length) {
      if (price > 0) lcTicks = [{ t: now - 1000, p: price }, { t: now, p: price }];
    } else if (!(price > 0) || lcTicks[lcTicks.length - 1].p !== price) {
      lcTicks.push({ t: now, p: price > 0 ? price : lcTicks[lcTicks.length - 1].p });
    }
    lcHover = null;
    lcPointer = null;
    const cross = $('#lc-cross');
    if (cross) cross.hidden = true;
  }

  function renderLcQuote(asset) {
    const last = lcTicks[lcTicks.length - 1];
    const price = asset && Number(asset.price) > 0 ? Number(asset.price) : last ? last.p : 0;
    const set = (id, text) => { const n = $(id); if (n) n.textContent = text; };
    set('#lc-price', price > 0 ? fmtNum(price, lcPriceDigits(price)) : '—');
    set('#lc-symbol', asset ? asset.symbol : lcKey);
    const chg = asset ? Number(asset.change_pct) : 0;
    const chgNode = $('#lc-chg');
    if (chgNode) {
      const val = Number.isFinite(chg) ? chg : 0;
      chgNode.textContent = `${val >= 0 ? '+' : '−'}${Math.abs(val).toFixed(2)}%`;
      chgNode.className = val > 0.005 ? 'up' : val < -0.005 ? 'down' : 'flat';
    }
    const prices = lcTicks.map((k) => k.p);
    if (prices.length) {
      set('#lc-high', fmtNum(Math.max(...prices), lcPriceDigits(price)));
      set('#lc-low', fmtNum(Math.min(...prices), lcPriceDigits(price)));
    }
    const rsi = rsiOf(prices, 14);
    set('#lc-rsi', rsi == null ? '—' : rsi.toFixed(1));
    set('#lc-ticks', String(lcTicks.length));
    set('#lc-updated', clockFormat.format(new Date()));
  }

  function lcSmaAt(prices, i, n) {
    if (i < n - 1) return null;
    let sum = 0;
    for (let k = i - n + 1; k <= i; k++) sum += prices[k];
    return sum / n;
  }

  function drawLiveChart() {
    const canvas = $('#lc-canvas');
    if (!canvas || !lcTicks.length) return;
    const rect = canvas.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (!(w > 0) || !(h > 0)) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const pad = { l: 12, r: 64, t: 16, b: 22 };
    const plotW = Math.max(10, w - pad.l - pad.r);
    const plotH = Math.max(10, h - pad.t - pad.b);
    const to = lcTicks[lcTicks.length - 1].t;
    const from = to - lcWindow * 1000;
    const vis = lcTicks.filter((k) => k.t >= from);
    if (vis.length < 2) return;

    let min = Infinity;
    let max = -Infinity;
    vis.forEach((k) => { if (k.p < min) min = k.p; if (k.p > max) max = k.p; });
    if (!(max > min)) { const d = Math.max(Math.abs(max) * 0.001, 1e-9); min -= d; max += d; }
    const span = max - min;
    min -= span * 0.08;
    max += span * 0.08;

    lcGeo = { w, h, pad, plotW, plotH, from, to, min, max, vis };
    const yOf = (p) => lcYOf(p, lcGeo);
    const xOf = (t) => lcXOf(t, lcGeo);

    // الشبكة الرأسية والأفقية
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (let i = 0; i <= 4; i++) {
      const y = pad.t + (plotH * i) / 4;
      const p = max - ((max - min) * i) / 4;
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.09)';
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(pad.l + plotW, y);
      ctx.stroke();
      ctx.fillStyle = 'rgba(148, 163, 184, 0.62)';
      ctx.fillText(fmtNum(p, lcPriceDigits(p)), pad.l + plotW + 7, y);
    }
    ctx.textAlign = 'center';
    for (let i = 0; i <= 3; i++) {
      const t = from + ((to - from) * i) / 3;
      const x = xOf(t);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.06)';
      ctx.beginPath();
      ctx.moveTo(x, pad.t);
      ctx.lineTo(x, pad.t + plotH);
      ctx.stroke();
      ctx.fillStyle = 'rgba(148, 163, 184, 0.5)';
      ctx.fillText(`−${Math.round((to - t) / 1000)}ث`, x, h - 9);
    }

    // منطقة السعر المتدرجة
    const area = ctx.createLinearGradient(0, pad.t, 0, pad.t + plotH);
    area.addColorStop(0, 'rgba(14, 203, 129, 0.22)');
    area.addColorStop(1, 'rgba(14, 203, 129, 0)');
    ctx.beginPath();
    vis.forEach((k, i) => {
      const x = xOf(k.t);
      const y = yOf(k.p);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.lineTo(xOf(vis[vis.length - 1].t), pad.t + plotH);
    ctx.lineTo(xOf(vis[0].t), pad.t + plotH);
    ctx.closePath();
    ctx.fillStyle = area;
    ctx.fill();

    // خط السعر
    ctx.beginPath();
    vis.forEach((k, i) => {
      const x = xOf(k.t);
      const y = yOf(k.p);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#0ecb81';
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.shadowColor = 'rgba(14, 203, 129, 0.4)';
    ctx.shadowBlur = 7;
    ctx.stroke();
    ctx.shadowBlur = 0;

    // المتوسطات المتحركة SMA 9 / 21
    const prices = vis.map((k) => k.p);
    const strokeSma = (n, color) => {
      if (prices.length < n) return;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < prices.length; i++) {
        const v = lcSmaAt(prices, i, n);
        if (v == null) { started = false; continue; }
        const x = xOf(vis[i].t);
        const y = yOf(v);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    };
    strokeSma(9, '#f0b90b');
    strokeSma(21, '#4b8bf5');

    // نقطة السعر الحالية + سعره على محور اليمين
    const last = vis[vis.length - 1];
    const lx = xOf(last.t);
    const ly = yOf(last.p);
    ctx.beginPath();
    ctx.arc(lx, ly, 3.4, 0, Math.PI * 2);
    ctx.fillStyle = '#0ecb81';
    ctx.shadowColor = '#0ecb81';
    ctx.shadowBlur = 8;
    ctx.fill();
    ctx.shadowBlur = 0;

    const tagText = fmtNum(last.p, lcPriceDigits(last.p));
    ctx.font = 'bold 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    const tagW = Math.max(46, ctx.measureText(tagText).width + 12);
    const tagX = pad.l + plotW + 2;
    const tagY = Math.max(pad.t + 8, Math.min(pad.t + plotH - 8, ly));
    ctx.fillStyle = '#0ecb81';
    ctx.beginPath();
    ctx.roundRect(tagX, tagY - 8, Math.min(tagW, pad.r - 6), 16, 4);
    ctx.fill();
    ctx.fillStyle = '#0b0e11';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(tagText, tagX + Math.min(tagW, pad.r - 6) / 2, tagY + 0.5);

    // خطوط التقاطع
    if (lcHover && lcPointer) {
      const hx = xOf(lcHover.t);
      const hy = yOf(lcHover.p);
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.42)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(hx, pad.t);
      ctx.lineTo(hx, pad.t + plotH);
      ctx.moveTo(pad.l, hy);
      ctx.lineTo(pad.l + plotW, hy);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(hx, hy, 3, 0, Math.PI * 2);
      ctx.fillStyle = '#e2e8f0';
      ctx.fill();
    }
  }

  function updateLcCrosshair() {
    if (!lcPointer || !lcGeo) return;
    const geo = lcGeo;
    const x = Math.max(geo.pad.l, Math.min(geo.pad.l + geo.plotW, lcPointer.x));
    const t = geo.from + ((x - geo.pad.l) / geo.plotW) * (geo.to - geo.from);
    let best = null;
    let dist = Infinity;
    geo.vis.forEach((k) => {
      const d = Math.abs(k.t - t);
      if (d < dist) { dist = d; best = k; }
    });
    if (!best) return;
    lcHover = best;
    const cross = $('#lc-cross');
    if (cross) {
      const priceNode = $('#lc-cross-price');
      const timeNode = $('#lc-cross-time');
      if (priceNode) priceNode.textContent = `${fmtNum(best.p, lcPriceDigits(best.p))} USDT`;
      if (timeNode) timeNode.textContent = `${clockFormat.format(new Date(best.t))} · قبل ${Math.max(0, Math.round((geo.to - best.t) / 1000))}ث`;
      const left = Math.max(8, Math.min(geo.w - 124, lcXOf(best.t, geo) + 12));
      const top = Math.max(8, Math.min(geo.h - 48, lcYOf(best.p, geo) - 42));
      cross.style.left = `${left}px`;
      cross.style.top = `${top}px`;
      cross.hidden = false;
    }
    drawLiveChart();
  }

  function lcLoop() {
    const asset = lcAsset();
    if (!asset) return;
    const price = Number(asset.price);
    const now = Date.now();
    if (!(price > 0)) {
      renderLcQuote(asset);
      drawLiveChart();
      return;
    }
    const last = lcTicks[lcTicks.length - 1];
    if (!last || now - last.t >= 1000) lcTicks.push({ t: now, p: price });
    else last.p = price;
    if (lcTicks.length > LC_MAX_TICKS) lcTicks.splice(0, lcTicks.length - LC_MAX_TICKS);
    renderLcQuote(asset);
    drawLiveChart();
  }

  function openLiveChart(symbol) {
    const modal = $('#livechart-modal');
    if (!modal) return;
    fillLcAssets();
    const sel = $('#lc-asset');
    let asset = null;
    if (symbol) {
      asset = [...state.assets.values()].find((a) => a.key === symbol) || symbolAssetMap().get(String(symbol).toUpperCase()) || null;
    }
    if (!asset && sel) asset = state.assets.get(sel.value) || null;
    if (!asset) asset = chartAssetList()[0] || null;
    if (asset) {
      lcAssetId = asset.key;
      lcKey = String(asset.symbol).toUpperCase();
      if (sel) sel.value = asset.key;
    }
    seedLc();
    renderLcQuote(lcAsset());
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    drawLiveChart();
    if (!lcTimer) lcTimer = window.setInterval(lcLoop, 250);
  }

  function closeLiveChart() {
    const modal = $('#livechart-modal');
    if (modal) modal.hidden = true;
    if (lcTimer) { window.clearInterval(lcTimer); lcTimer = null; }
    lcPointer = null;
    lcHover = null;
    const cross = $('#lc-cross');
    if (cross) cross.hidden = true;
    document.body.style.overflow = '';
  }

  function bindLiveChart() {
    const open = $('#livechart-open');
    if (open) open.addEventListener('click', () => openLiveChart());
    const close = $('#lc-close');
    if (close) close.addEventListener('click', closeLiveChart);
    document.querySelectorAll('[data-lc-close]').forEach((n) => n.addEventListener('click', closeLiveChart));
    const sel = $('#lc-asset');
    if (sel) sel.addEventListener('change', () => {
      const asset = state.assets.get(sel.value);
      lcAssetId = sel.value;
      lcKey = asset ? String(asset.symbol).toUpperCase() : lcKey;
      seedLc();
      renderLcQuote(lcAsset());
      drawLiveChart();
    });
    const seg = $('#lc-window-seg');
    if (seg) seg.addEventListener('click', (e) => {
      const b = e.target.closest('[data-lc-win]');
      if (!b) return;
      lcWindow = Number(b.dataset.lcWin) || 60;
      seg.querySelectorAll('[data-lc-win]').forEach((n) => n.classList.toggle('is-active', n === b));
      drawLiveChart();
    });
    const trade = $('#lc-trade');
    if (trade) trade.addEventListener('click', () => {
      const key = lcAssetId;
      closeLiveChart();
      if (window.PulseTrade && key) window.PulseTrade.open(key);
    });
    const canvas = $('#lc-canvas');
    if (canvas) {
      canvas.addEventListener('pointermove', (e) => {
        const rect = canvas.getBoundingClientRect();
        lcPointer = { x: e.clientX - rect.left, y: e.clientY - rect.top };
        updateLcCrosshair();
      });
      canvas.addEventListener('pointerleave', () => {
        lcPointer = null;
        lcHover = null;
        const cross = $('#lc-cross');
        if (cross) cross.hidden = true;
        drawLiveChart();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const modal = $('#livechart-modal');
      if (modal && !modal.hidden) closeLiveChart();
    });
    window.addEventListener('resize', () => {
      const modal = $('#livechart-modal');
      if (modal && !modal.hidden) drawLiveChart();
    });
  }

  /* ------------------------------------------------------------
     نظام الإنجازات والشارات (Achievements & Badges)
     ------------------------------------------------------------ */
  const ACH_KEY = 'pulselive.achievements.v1';
  const ACH_STEP = 250;
  const ACH_LEVELS = ['مبتدئ', 'متداول', 'محترف', 'خبير', 'نخبة', 'أسطورة'];

  const ACH_DEFS = [
    {
      id: 'first-trade', title: 'أول خطوة', desc: 'أغلق أول صفقة ليك في السوق', tier: 'bronze', xp: 40,
      icon: '<path d="M4 19h16"/><path d="M8 19V9M12 19V5M16 19v-7"/>',
      test: (c) => c.closed >= 1,
    },
    {
      id: 'first-win', title: 'أول مكسب', desc: 'اقفل صفقة على ربح', tier: 'bronze', xp: 50,
      icon: '<path d="M12 3v4M12 17v4M5 12H3M21 12h-2"/><circle cx="12" cy="12" r="5"/>',
      test: (c) => c.wins >= 1,
    },
    {
      id: 'streak-3', title: 'ثلاثية نظيفة', desc: '3 صفقات رابحة ورا بعض', tier: 'silver', xp: 120,
      icon: '<path d="M5 15l4-4 3 3 6-7"/><path d="M18 7h3v3"/>',
      test: (c) => c.streak >= 3,
    },
    {
      id: 'streak-5', title: 'سلسلة نار', desc: '5 صفقات رابحة متتالية', tier: 'gold', xp: 220,
      icon: '<path d="M12 3c1 3 4 4 4 8a4 4 0 0 1-8 0c0-2 1-3 2-4 0 2 2 2 2-4z"/><path d="M12 21v-3"/>',
      test: (c) => c.streak >= 5,
    },
    {
      id: 'trades-10', title: 'متداول نشيط', desc: '10 صفقات مغلقة', tier: 'silver', xp: 100,
      icon: '<path d="M4 7h16M4 12h16M4 17h10"/>',
      test: (c) => c.closed >= 10,
    },
    {
      id: 'trades-25', title: 'خبير السوق', desc: '25 صفقة مغلقة', tier: 'gold', xp: 260,
      icon: '<path d="M3 17l5-5 4 3 6-8"/><path d="M14 7h5v5"/>',
      test: (c) => c.closed >= 25,
    },
    {
      id: 'net-100', title: 'أول 100', desc: 'صافي ربح 100 USDT', tier: 'silver', xp: 150,
      icon: '<circle cx="12" cy="12" r="8"/><path d="M12 7v10M9.5 9.5h4a1.8 1.8 0 0 1 0 3.6H9.5M9.5 13.1h4.2a1.9 1.9 0 0 1 0 3.8H9.5"/>',
      test: (c) => c.net >= 100,
    },
    {
      id: 'net-500', title: 'نص الألف', desc: 'صافي ربح 500 USDT', tier: 'gold', xp: 320,
      icon: '<path d="M12 3l2.6 5.6 6.1.8-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6L3.3 9.4l6.1-.8z"/>',
      test: (c) => c.net >= 500,
    },
    {
      id: 'bot-trades-5', title: 'تاجر آلي', desc: 'خلي البوت ينفذ 5 صفقات', tier: 'silver', xp: 150,
      icon: '<rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 7V4M8 12h.01M16 12h.01M9 16h6"/>',
      test: (c) => c.botTrades >= 5,
    },
  ];

  function loadAch() {
    try {
      const raw = JSON.parse(localStorage.getItem(ACH_KEY) || 'null');
      if (raw && typeof raw === 'object') {
        const earned = raw.earned && typeof raw.earned === 'object' ? raw.earned : {};
        return { earned, seen: Number(raw.seen) || 0 };
      }
    } catch (error) { /* تجاهل */ }
    return { earned: {}, seen: 0 };
  }
  const achState = loadAch();
  const saveAch = () => { try { localStorage.setItem(ACH_KEY, JSON.stringify(achState)); } catch (error) { /* تجاهل */ } };

  const achEarned = (id) => Boolean(achState.earned[id]);
  const achXp = () => ACH_DEFS.reduce((sum, d) => sum + (achEarned(d.id) ? d.xp : 0), 0);

  function achContext() {
    const stats = window.PulseTrade && window.PulseTrade.getStats ? window.PulseTrade.getStats() : {};
    return {
      closed: Number(stats.closed) || 0,
      wins: Number(stats.wins) || 0,
      streak: Number(stats.streak) || 0,
      net: Number(stats.net) || 0,
      usdt: Number(stats.usdt) || 0,
      botTrades: Number(botState.stats && botState.stats.trades) || 0,
    };
  }

  function updateProfileDot() {
    const dot = $('#profile-dot');
    if (!dot) return;
    const unseen = ACH_DEFS.some((d) => {
      const ts = Number(achState.earned[d.id]) || 0;
      return ts > 0 && ts > (Number(achState.seen) || 0);
    });
    dot.hidden = !unseen;
  }

  const signedMoney = (v) => `${v >= 0 ? '+' : '−'}${fmtNum(Math.abs(v), 2)}`;

  function renderProfile() {
    const ctx = achContext();
    const set = (id, text) => { const n = $(id); if (n) n.textContent = text; };
    set('#profile-stat-trades', String(ctx.closed));
    set('#profile-stat-winrate', ctx.closed ? `${Math.round((ctx.wins / ctx.closed) * 100)}%` : '—');
    const netNode = $('#profile-stat-net');
    if (netNode) {
      netNode.textContent = signedMoney(ctx.net);
      netNode.className = ctx.net > 0.005 ? 'up' : ctx.net < -0.005 ? 'down' : '';
    }
    set('#profile-stat-balance', `${fmtNum(ctx.usdt, 2)}`);

    const xp = achXp();
    const level = Math.min(ACH_LEVELS.length, Math.floor(xp / ACH_STEP) + 1);
    const title = ACH_LEVELS[level - 1];
    const inLevel = xp - (level - 1) * ACH_STEP;
    const pct = level >= ACH_LEVELS.length ? 100 : Math.min(100, (inLevel / ACH_STEP) * 100);
    set('#profile-level', `المستوى ${level} · ${title}`);
    set('#profile-xp', String(xp));
    const bar = $('#profile-xp-bar');
    if (bar) bar.style.width = `${pct}%`;
    set('#profile-next', level >= ACH_LEVELS.length
      ? 'وصلت لأعلى مستوى — أسطورة BallourTrade'
      : xp === 0
        ? 'لسه بدري — ابدأ أول صفقة وافتح شاراتك'
        : `${Math.max(0, ACH_STEP - inLevel)} XP للمستوى ${level + 1} · ${ACH_LEVELS[level]}`);

    const earnedCount = ACH_DEFS.filter((d) => achEarned(d.id)).length;
    set('#profile-badge-count', `${earnedCount} / ${ACH_DEFS.length}`);
    const grid = $('#profile-badge-grid');
    if (grid) {
      grid.innerHTML = ACH_DEFS.map((d) => {
        const earned = achEarned(d.id);
        return `<article class="badge-card tier-${d.tier} ${earned ? 'is-earned' : 'is-locked'}" title="${esc(d.desc)}">
          <span class="badge-card__icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d.icon}</svg></span>
          <div class="badge-card__body">
            <b>${esc(d.title)}</b>
            <small>${esc(d.desc)} · +${d.xp} XP</small>
            <span class="badge-card__state">${earned ? 'مُنجَزة ✓' : 'مقفولة'}</span>
          </div>
        </article>`;
      }).join('');
    }
  }

  /* ---------------- بيانات الحساب والاشتراك داخل الملف الشخصي ---------------- */
  function renderProfileAccount() {
    const u = currentUser;
    if (!u) return;
    const set = (id, text) => { const n = $(id); if (n) n.textContent = text; };
    set('#profile-trader-id', u.trader_id || '—');
    const royalBadge = $('#profile-royal-badge');
    if (royalBadge) royalBadge.hidden = u.role !== 'super_admin';
    renderProfileAvatar(u.avatar || '');
    const fullName = $('#pa-fullname');
    if (fullName && document.activeElement !== fullName) fullName.value = u.full_name || '';
    const email = $('#pa-email');
    if (email) email.value = u.email || '';
    const note = $('#pa-note');
    if (note && document.activeElement !== note) note.value = u.account_note || '';
    const phone = $('#pa-phone');
    if (phone && document.activeElement !== phone) {
      if (phoneProfile && u.phone) { try { phoneProfile.setNumber(u.phone); } catch (error) { phone.value = u.phone; } }
      else if (!phoneProfile || !phone.value) phone.value = u.phone || '';
    }
    set('#pa-email-hint', u.email_verified ? 'البريد متحقق ✓' : 'البريد غير متحقق — أكّده من الإعدادات');
    const phoneBadge = $('#pa-phone-badge');
    if (phoneBadge) phoneBadge.hidden = !u.phone_verified;
    set('#profile-balance', u.balance != null ? `${fmtNum(Number(u.balance) || 0, 2)} USDT` : '—');
    const phoneState = u.phone_verified
      ? 'موثّق عبر البريد ✓'
      : 'غير مؤكد — اضغط «تأكيد رقم الهاتف» لاستلام كود على بريدك';
    set('#pa-phone-hint', u.phone ? `${phoneState} · ${u.phone}` : 'مفيش رقم مسجل — ضيف رقمك واضغط تأكيد');
    const cur = $('#pa-current-wrap');
    if (cur) cur.hidden = !!u.password_set;
    const sub = profileSubscription;
    if (sub) {
      set('#pa-sub-state', sub.label || '—');
      set('#pa-sub-plan', sub.plan_label || '—');
      set('#pa-sub-label', sub.label || '—');
      set('#pa-sub-expiry', sub.expires_at ? authStamp(sub.expires_at) : '—');
      set('#pa-sub-days', sub.state === 'active' ? String(sub.days_left) : '—');
      const noteEl = $('#pa-sub-note');
      if (noteEl) {
        noteEl.hidden = !sub.pending_plan;
        noteEl.textContent = sub.pending_plan ? `طلب باقة ${planLabel(sub.pending_plan)} بانتظار موافقة الأدمن` : '';
      }
    }
  }

  async function loadProfileAccount() {
    try {
      const res = await fetch('/api/profile', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (res.status === 401) { handleSessionLoss(); return; }
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.ok || !data.user) return;
      currentUser = data.user;
      profileSubscription = data.subscription || null;
      saveAccount(currentUser);
      renderProfileAccount();
    } catch (error) { /* نتجاهل — البيانات المعروضة من آخر مزامنة */ }
  }

  async function profileApi(path, method, payload) {
    const res = await fetch(path, {
      method,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (error) { data = null; }
    if (res.status === 401) { handleSessionLoss(); throw new Error('auth_required'); }
    if (!res.ok || !data || !data.ok) {
      const message = authErrorMessage(data, res.status);
      throw Object.assign(new Error(message), { code: data && data.code, data });
    }
    if (data.user) {
      currentUser = data.user;
      profileSubscription = data.subscription || profileSubscription;
      saveAccount(currentUser);
      syncWalletFromServer(currentUser);
      updateAccountButton();
      renderProfileAccount();
    }
    return data;
  }

  async function saveProfileFields() {
    if (!currentUser) return;
    const btn = $('#pa-save');
    if (btn) btn.disabled = true;
    showBox('#pa-error', '');
    try {
      await profileApi('/api/profile', 'PATCH', {
        full_name: fieldValue('#pa-fullname').trim(),
        account_note: fieldValue('#pa-note').trim(),
      });
      toast('تم حفظ بيانات الحساب', 'success');
    } catch (error) {
      if (error.message !== 'auth_required') showBox('#pa-error', error.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function sendPhoneCode() {
    if (!currentUser) return;
    const phone = phoneValue(phoneProfile, '#pa-phone');
    if (!/^\+[1-9]\d{6,14}$/.test(phone)) {
      showBox('#pa-error', ACCOUNT_ERRORS.invalid_phone);
      return;
    }
    const btn = $('#pa-phone-send');
    if (btn) btn.disabled = true;
    showBox('#pa-error', '');
    try {
      const data = await profileApi('/api/profile/phone/email-start', 'POST', {
        phone,
        phone_country: phoneCountry(phoneProfile),
      });
      const change = $('#pa-phone-change');
      if (change) change.hidden = false;
      setText('#pa-phone-target', data.phone || phone);
      const hint = $('#pa-phone-email-hint');
      if (hint) hint.textContent = `بعتنالك كود 6 أرقام على ${data.email || 'بريدك'} — صالح 10 دقايق.`;
      const code = $('#pa-phone-code');
      if (code) { code.value = ''; code.focus(); }
      toast('بعتنالك كود تأكيد رقم الهاتف على بريدك', 'success');
    } catch (error) {
      if (error.message !== 'auth_required') showBox('#pa-error', error.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function resendPhoneCode() {
    if (!currentUser) return;
    const phone = phoneValue(phoneProfile, '#pa-phone');
    if (!/^\+[1-9]\d{6,14}$/.test(phone)) {
      showBox('#pa-error', ACCOUNT_ERRORS.invalid_phone);
      return;
    }
    const btn = $('#pa-phone-resend');
    if (btn) btn.disabled = true;
    showBox('#pa-error', '');
    try {
      await profileApi('/api/profile/phone/email-start', 'POST', {
        phone,
        phone_country: phoneCountry(phoneProfile),
      });
      const hint = $('#pa-phone-email-hint');
      if (hint) hint.textContent = 'تم إرسال كود جديد على بريدك — صالح 10 دقايق.';
      toast('تم إرسال كود جديد على بريدك', 'success');
    } catch (error) {
      if (error.message !== 'auth_required') showBox('#pa-error', error.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function verifyPhoneChange() {
    if (!currentUser) return;
    const code = fieldValue('#pa-phone-code').trim();
    if (!/^\d{6}$/.test(code)) { showBox('#pa-error', 'اكتب كود 6 أرقام'); return; }
    showBox('#pa-error', '');
    try {
      await profileApi('/api/profile/phone/email-verify', 'POST', { code });
      const change = $('#pa-phone-change');
      if (change) change.hidden = true;
      toast('تم توثيق رقم الهاتف عبر البريد ✓', 'success');
    } catch (error) {
      if (error.message !== 'auth_required') showBox('#pa-error', error.message);
    }
  }

  async function sendEmailChange() {
    if (!currentUser) return;
    const email = fieldValue('#pa-email-new').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) { showBox('#pa-error', ACCOUNT_ERRORS.invalid_email); return; }
    showBox('#pa-error', '');
    try {
      const data = await profileApi('/api/profile/email/start', 'POST', { email });
      const row = $('#pa-email-verify-row');
      if (row) row.hidden = false;
      const code = $('#pa-email-code');
      if (code) { code.value = ''; code.focus(); }
      if (data.channel === 'debug') showBox('#pa-error', `وضع التطوير: الكود ${data.debug_code || ''}`);
      else toast('كود التأكيد اتبعت على بريدك الحالي', 'success');
    } catch (error) {
      if (error.message !== 'auth_required') showBox('#pa-error', error.message);
    }
  }

  async function verifyEmailChange() {
    if (!currentUser) return;
    const code = fieldValue('#pa-email-code').trim();
    if (!/^\d{6}$/.test(code)) { showBox('#pa-error', 'اكتب كود 6 أرقام'); return; }
    showBox('#pa-error', '');
    try {
      await profileApi('/api/profile/email/verify', 'POST', { code });
      const wrap = $('#pa-email-change');
      if (wrap) wrap.hidden = true;
      const newInput = $('#pa-email-new');
      if (newInput) newInput.value = '';
      toast('تم تحديث بريدك الإلكتروني', 'success');
    } catch (error) {
      if (error.message !== 'auth_required') showBox('#pa-error', error.message);
    }
  }

  async function saveProfilePassword() {
    if (!currentUser) return;
    const current = fieldValue('#pa-current');
    const next = fieldValue('#pa-new');
    if (next.length < 8 || next.length > 128) { showBox('#pa-error', ACCOUNT_ERRORS.weak_password); return; }
    showBox('#pa-error', '');
    try {
      await profileApi('/api/profile/password', 'POST', {
        current_password: current,
        new_password: next,
      });
      $('#pa-current').value = '';
      $('#pa-new').value = '';
      toast('تم تغيير كلمة المرور', 'success');
    } catch (error) {
      if (error.message !== 'auth_required') showBox('#pa-error', error.message);
    }
  }

  async function logoutAccount() {
    try {
      await fetch('/api/auth/logout', { method: 'POST', headers: { Accept: 'application/json' } });
    } catch (error) { /* تجاهل — الجلسة هتتقفل محلياً */ }
    currentUser = null;
    profileSubscription = null;
    try { localStorage.removeItem(ACCOUNT_KEY); } catch (error) { /* تجاهل */ }
    closeProfile();
    fullAccess = false;
    if (currentPlan !== 'free') activatePlan('free');
    currentPlanExpires = '';
    updatePlanBadges();
    updateAccountButton();
    applyAuthGate(null);
    toast('تم تسجيل الخروج', 'info');
  }

  function bindProfileAccount() {
    phoneProfile = initPhoneInput($('#pa-phone'));
    const save = $('#pa-save');
    if (save) save.addEventListener('click', saveProfileFields);
    const phoneSend = $('#pa-phone-send');
    if (phoneSend) phoneSend.addEventListener('click', sendPhoneCode);
    const phoneVerify = $('#pa-phone-verify');
    if (phoneVerify) phoneVerify.addEventListener('click', verifyPhoneChange);
    const phoneResend = $('#pa-phone-resend');
    if (phoneResend) phoneResend.addEventListener('click', resendPhoneCode);
    const emailToggle = $('#pa-email-toggle');
    if (emailToggle) {
      emailToggle.addEventListener('click', () => {
        const wrap = $('#pa-email-change');
        if (wrap) wrap.hidden = !wrap.hidden;
      });
    }
    const emailSend = $('#pa-email-send');
    if (emailSend) emailSend.addEventListener('click', sendEmailChange);
    const emailVerify = $('#pa-email-verify');
    if (emailVerify) emailVerify.addEventListener('click', verifyEmailChange);
    const passSave = $('#pa-pass-save');
    if (passSave) passSave.addEventListener('click', saveProfilePassword);
    const avatarBtn = $('#profile-avatar-btn');
    const avatarInput = $('#profile-avatar-input');
    if (avatarBtn && avatarInput) {
      avatarBtn.addEventListener('click', () => avatarInput.click());
      avatarInput.addEventListener('change', uploadProfileAvatar);
    }
    const traderCopy = $('#profile-trader-copy');
    if (traderCopy) traderCopy.addEventListener('click', copyTraderId);
    const logout = $('#profile-logout-alt') || $('#profile-logout');
    if (logout) logout.addEventListener('click', logoutAccount);
    const upgrade = $('#pa-upgrade');
    if (upgrade) upgrade.addEventListener('click', () => { closeProfile(); openPlans(); });
  }


  function evaluateAchievements() {
    const ctx = achContext();
    const fresh = [];
    ACH_DEFS.forEach((d) => {
      if (!achEarned(d.id) && d.test(ctx)) {
        achState.earned[d.id] = Date.now();
        fresh.push(d);
      }
    });
    if (fresh.length) {
      saveAch();
      updateProfileDot();
      fresh.forEach((d, i) => window.setTimeout(() => {
        toast(`إنجاز جديد: ${d.title} · +${d.xp} XP`, 'success');
        if (window.PulseSound) window.PulseSound.play('success');
      }, i * 650));
    }
    const modal = $('#profile-modal');
    if (modal && !modal.hidden) renderProfile();
  }

  let activeProfileTab = 'identity';

  function applyProfileTab(tab) {
    const name = ['identity', 'plan', 'xp', 'journal'].indexOf(tab) !== -1 ? tab : 'identity';
    activeProfileTab = name;
    document.querySelectorAll('[data-profile-tab]').forEach((btn) => {
      const on = btn.getAttribute('data-profile-tab') === name;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('[data-profile-panel]').forEach((panel) => {
      const on = panel.getAttribute('data-profile-panel') === name;
      panel.classList.toggle('is-active', on);
      panel.hidden = !on;
    });
    const modal = $('#profile-modal');
    const scroller = modal && modal.querySelector('.modal__panel--profile');
    if (scroller) {
      try { scroller.scrollTo({ top: 0, behavior: 'smooth' }); } catch (error) { scroller.scrollTop = 0; }
    }
  }

  function openProfileTab(tab) {
    openProfile(tab);
  }

  function openProfile(tab) {
    const modal = $('#profile-modal');
    if (!modal) return;
    applyProfileTab(tab || activeProfileTab || 'identity');
    if (activeProfileTab === 'journal') window.dispatchEvent(new Event('pulse:journal-open'));
    updateProfileDot();
    renderProfile();
    renderProfileAccount();
    loadProfileAccount();
    loadWeeklyXp();
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    achState.seen = Date.now();
    saveAch();
    updateProfileDot();
  }

  function closeProfile() {
    const modal = $('#profile-modal');
    if (modal) modal.hidden = true;
    document.body.style.overflow = '';
  }

  function bindProfile() {
    updateProfileDot();
    bindProfileAccount();
    document.querySelectorAll('[data-profile-tab]').forEach((btn) => {
      btn.addEventListener('click', () => applyProfileTab(btn.getAttribute('data-profile-tab')));
    });
    const close = $('#profile-close');
    if (close) close.addEventListener('click', closeProfile);
    const done = $('#profile-done');
    if (done) done.addEventListener('click', closeProfile);
    document.querySelectorAll('[data-profile-close]').forEach((n) => n.addEventListener('click', closeProfile));
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const modal = $('#profile-modal');
      if (modal && !modal.hidden) closeProfile();
    });
    window.addEventListener('pulse:wallet', () => evaluateAchievements());
    window.setInterval(evaluateAchievements, 5000);
  }

  /* ------------------------------ القائمة الجانبية ------------------------------ */
  function openSidebar() {
    const layer = $('#sidebar-layer');
    if (!layer) return;
    layer.hidden = false;
    document.body.classList.add('sidebar-open');
    const btn = $('#sidebar-open');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }
  function closeSidebar() {
    const layer = $('#sidebar-layer');
    if (layer) layer.hidden = true;
    document.body.classList.remove('sidebar-open');
    const btn = $('#sidebar-open');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
  function bindSidebar() {
    const open = $('#sidebar-open');
    if (open) open.addEventListener('click', openSidebar);
    document.querySelectorAll('[data-sidebar-close]').forEach((n) => n.addEventListener('click', closeSidebar));
    document.querySelectorAll('[data-sidebar-nav]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-sidebar-nav');
        closeSidebar();
        if (target === 'trading') {
          setView('markets');
          const hero = document.querySelector('.hero');
          if (hero && hero.scrollIntoView) hero.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else if (target === 'xp') {
          openProfileTab('xp');
        } else if (target === 'plan') {
          openProfileTab('plan');
        } else if (target === 'profile') {
          openProfileTab('identity');
        } else if (target === 'wallet') {
          if (window.PulseTrade && window.PulseTrade.openWallet) window.PulseTrade.openWallet();
          else openPlans();
        } else if (target === 'patterns') {
          openGuide();
        }
      });
    });
    const logout = $('#sidebar-logout');
    if (logout) logout.addEventListener('click', () => { closeSidebar(); logoutAccount(); });

    // سحب من حافة الشاشة لفتح/إغلاق القائمة — منطقة لمس أوسع على الموبايل
    let touchStart = null;
    document.addEventListener('touchstart', (e) => {
      const t = e.touches && e.touches[0];
      if (!t) return;
      const layer = $('#sidebar-layer');
      const isOpen = layer && !layer.hidden;
      const nearRight = t.clientX >= window.innerWidth - 40;
      const nearLeft = t.clientX <= 40;
      if (isOpen || nearRight || nearLeft) touchStart = { x: t.clientX, y: t.clientY, open: isOpen };
    }, { passive: true });
    document.addEventListener('touchend', (e) => {
      if (!touchStart) return;
      const t = e.changedTouches && e.changedTouches[0];
      const start = touchStart;
      touchStart = null;
      if (!t) return;
      const dx = t.clientX - start.x;
      const dy = Math.abs(t.clientY - start.y);
      if (Math.abs(dx) < 52 || dy > 60) return;
      if (start.open && dx > 52) closeSidebar();
      else if (!start.open && start.x >= window.innerWidth - 40 && dx < -52) openSidebar();
    }, { passive: true });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const layer = $('#sidebar-layer');
      if (layer && !layer.hidden) closeSidebar();
    });
  }

  /* ------------------------------ دليل النماذج الفنية ------------------------------ */
  const GUIDE_PATTERNS = [
    {
      id: 'hs-top', name: 'الرأس والكتفين', cat: 'reversal', bias: 'bear',
      tags: 'راس كتفين قمة انعكاس هبوط head shoulders',
      idea: 'نموذج انعكاسي بيظهر بعد اتجاه صاعد طويل؛ السعر بيرتفع لتلات قمم، الوسطى (الرأس) هي الأعلى، والكتفين حوالينها نفس المستوى تقريباً. ده أول دليل إن الزخم الصاعد بيضعف.',
      confirm: 'إغلاق شمعة تحت خط الرقبة (اللي بيوصل بين قيعان الكتفين). الكسر بكمية تداول أعلى بيدّي ثقة أكبر.',
      entry: 'بعد تأكيد الكسر وإعادة اختبار خط الرقبة من تحت — دخول بيع.',
      stop: 'فوق آخر كتف أو فوق الرأس مباشرة، حسب حجم المخاطرة اللي بتقبلها.',
      goal: 'بمسافة ارتفاع الرأس فوق خط الرقبة، بتتوضع لتحت من نقطة الكسر.',
      price: [[2, 42], [10, 54], [18, 66], [26, 52], [34, 48], [46, 92], [58, 52], [66, 46], [76, 64], [84, 48], [96, 26]],
      levels: [{ y: 50, x1: 22, x2: 92, tone: 'bear', label: 'خط العنق · Neckline' }],
      marker: [90, 30], target: [88, 34, 97, 12, 'bear'],
    },
    {
      id: 'hs-bottom', name: 'الرأس والكتفين العكسي', cat: 'reversal', bias: 'bull',
      tags: 'راس كتفين عكسي قاع انعكاس صعود inverse head shoulders',
      idea: 'نسخة مقلوبة من الرأس والكتفين: بيظهر بعد اتجاه هابط، وفيه قاع أوسط أعمق بين قاعين أقل عمقاً. بيدل على بداية تحوّل الزخم لصالح المشترين.',
      confirm: 'إغلاق شمعة فوق خط الرقبة (اللي بيوصل بين قمم الكتفين).',
      entry: 'بعد الكسر وإعادة الاختبار من فوق — دخول شراء.',
      stop: 'تحت آخر قاع أو تحت الرأس مباشرة.',
      goal: 'بمسافة عمق الرأس تحت خط الرقبة، بتتوضع لفوق من نقطة الكسر.',
      price: [[2, 58], [10, 46], [18, 34], [26, 48], [34, 52], [46, 8], [58, 48], [66, 54], [76, 36], [84, 52], [96, 74]],
      levels: [{ y: 50, x1: 22, x2: 92, tone: 'bull', label: 'خط العنق · Neckline' }],
      marker: [90, 70], target: [88, 66, 97, 88, 'bull'],
    },
    {
      id: 'double-top', name: 'القمة المزدوجة', cat: 'reversal', bias: 'bear',
      tags: 'قمة مزدوجة double top انعكاس هبوط',
      idea: 'السعر بيحاول يخترق نفس مستوى المقاومة مرتين ويفشل، وبعدها بينزل لكسر دعم القاع اللي بينهم. شكل حرف M مبسّط.',
      confirm: 'إغلاق تحت القاع الوسيط بين القمتين (خط العنق).',
      entry: 'بيع بعد تأكيد الكسر أو عند إعادة اختبار خط العنق.',
      stop: 'فوق أعلى قمة من القمتين.',
      goal: 'بمسافة فرق القمة عن خط العنق، بتتوضع لتحت من الكسر.',
      price: [[2, 30], [16, 78], [32, 46], [50, 78], [68, 44], [84, 26], [96, 34]],
      levels: [{ y: 46, x1: 20, x2: 90, tone: 'bear' }],
      marker: [84, 26], target: [80, 34, 94, 12, 'bear'],
    },
    {
      id: 'double-bottom', name: 'القاع المزدوج', cat: 'reversal', bias: 'bull',
      tags: 'قاع مزدوج double bottom انعكاس صعود w',
      idea: 'السعر بيختبر نفس مستوى الدعم مرتين ويرتد، وبعدها بيخترق المقاومة اللي بين القاعين. شكل حرف W مبسّط.',
      confirm: 'إغلاق فوق القمة الوسيطة بين القاعين (خط العنق).',
      entry: 'شراء بعد التأكيد أو عند إعادة اختبار خط العنق من فوق.',
      stop: 'تحت أقل قاع من القاعين.',
      goal: 'بمسافة الفرق بين القاع وخط العنق، بتتوضع لفوق من الكسر.',
      price: [[2, 70], [16, 22], [32, 54], [50, 22], [68, 56], [84, 74], [96, 66]],
      levels: [{ y: 54, x1: 20, x2: 90, tone: 'bull' }],
      marker: [84, 74], target: [80, 66, 94, 88, 'bull'],
    },
    {
      id: 'triple-top', name: 'القمة الثلاثية', cat: 'reversal', bias: 'bear',
      tags: 'قمة ثلاثية triple top انعكاس هبوط',
      idea: 'زي القمة المزدوجة بس بتلات محاولات فاشلة على نفس المقاومة، وده بيدّل على مقاومة قوية وضغط بيع متكرر.',
      confirm: 'إغلاق تحت خط الدعم اللي بيربط القيعان بين القمم.',
      entry: 'بيع بعد الكسر التأكيدي.',
      stop: 'فوق أعلى قمة من التلاتة.',
      goal: 'بمسافة ارتفاع القمم عن الدعم، لتحت من الكسر.',
      price: [[2, 30], [14, 76], [24, 50], [36, 76], [46, 50], [58, 76], [70, 48], [84, 26], [96, 32]],
      levels: [{ y: 50, x1: 16, x2: 90, tone: 'bear' }],
      marker: [84, 26], target: [80, 32, 94, 10, 'bear'],
    },
    {
      id: 'triple-bottom', name: 'القاع الثلاثي', cat: 'reversal', bias: 'bull',
      tags: 'قاع ثلاثي triple bottom انعكاس صعود',
      idea: 'تلات اختبارات ناجحة على نفس الدعم مع ارتداد قوي بعد كل واحد، وده تأكيد إن المشترين واقفين عند المستوى ده.',
      confirm: 'إغلاق فوق المقاومة اللي بتربط القمم بين القيعان.',
      entry: 'شراء بعد الكسر التأكيدي.',
      stop: 'تحت أقل قاع من التلاتة.',
      goal: 'بمسافة انخفاض القيعان عن المقاومة، لفوق من الكسر.',
      price: [[2, 70], [14, 24], [24, 50], [36, 24], [46, 50], [58, 24], [70, 52], [84, 74], [96, 68]],
      levels: [{ y: 50, x1: 16, x2: 90, tone: 'bull' }],
      marker: [84, 74], target: [80, 68, 94, 90, 'bull'],
    },
    {
      id: 'cup-handle', name: 'الكوب والعروة', cat: 'continuation', bias: 'bull',
      tags: 'كوب عروة cup handle استمرارية صعود',
      idea: 'شكل كوب: هبوط هادي ثم ارتداد لأعلى في شكل U، وبعده عروة صغيرة (تصحيح بسيط) قبل استكمال الصعود.',
      confirm: 'إغلاق فوق مقاومة حافة الكوب اليمنى.',
      entry: 'شراء عند اختراق حافة الكوب، أو بعد صعود العروة.',
      stop: 'تحت قاع العروة.',
      goal: 'بمسافة عمق الكوب، بتتوضع لفوق من نقطة الاختراق.',
      price: [[2, 30], [10, 64], [20, 74], [32, 26], [44, 16], [56, 18], [66, 58], [72, 60], [78, 48], [84, 54], [94, 90]],
      levels: [{ y: 60, x1: 14, x2: 88, tone: 'bull' }],
      marker: [84, 54], target: [82, 66, 94, 92, 'bull'],
    },
    {
      id: 'inv-cup-handle', name: 'الكوب والعروة العكسي', cat: 'continuation', bias: 'bear',
      tags: 'كوب عروة عكسي inverse cup handle استمرارية هبوط',
      idea: 'كوب مقلوب بيظهر في اتجاه هابط: ارتداد صاعد هادي على شكل قوس مقلوب، وبعده عروة صغيرة لأعلى، قبل استكمال الهبوط.',
      confirm: 'إغلاق تحت حافة الكوب اليسرى/اليمنى (خط الدعم).',
      entry: 'بيع بعد كسر الحافة السفلية.',
      stop: 'فوق قمة العروة.',
      goal: 'بمسافة عمق الكوب لفوق؟ لأ — لتحت من نقطة الكسر بنفس المسافة.',
      price: [[2, 70], [10, 36], [20, 26], [32, 74], [44, 84], [56, 82], [66, 42], [72, 40], [78, 52], [84, 46], [94, 10]],
      levels: [{ y: 40, x1: 14, x2: 88, tone: 'bear' }],
      marker: [84, 46], target: [82, 34, 94, 8, 'bear'],
    },
    {
      id: 'rounding-top', name: 'القمة المستديرة', cat: 'reversal', bias: 'bear',
      tags: 'قمة مستديرة rounding top انعكاس هبوط',
      idea: 'نموذج بطيء: الصعود بيقل تدريجياً والزخم بيتبدل بسلاسة لحد ما الاتجاه يتحول لهبوط، من غير قمم حادة.',
      confirm: 'كسر الدعم الأفقي اللي بيتكوّن أسفل القوس.',
      entry: 'بيع بعد كسر الدعم.',
      stop: 'فوق أعلى نقطة في القوس.',
      goal: 'بمسافة ارتفاع القوس عن الدعم، لتحت من الكسر.',
      price: [[2, 26], [14, 46], [26, 68], [38, 82], [50, 87], [62, 80], [74, 64], [86, 44], [96, 28]],
      levels: [{ y: 34, x1: 24, x2: 96, tone: 'bear' }],
      marker: [92, 32], target: [88, 26, 97, 8, 'bear'],
    },
    {
      id: 'rounding-bottom', name: 'القاع المستدير', cat: 'reversal', bias: 'bull',
      tags: 'قاع مستدير rounding bottom انعكاس صعود',
      idea: 'قوس هادي لتحت بتقل فيه قوة البيع تدريجياً، وبعدها بيتحول لصعود ناعم. بيدل على انتقال تدريجي من بيع لشراء.',
      confirm: 'اختراق المقاومة الأفقية أعلى القوس.',
      entry: 'شراء بعد الاختراق.',
      stop: 'تحت أقل نقطة في القوس.',
      goal: 'بمسافة انخفاض القوس عن المقاومة، لفوق من الاختراق.',
      price: [[2, 74], [14, 54], [26, 32], [38, 18], [50, 13], [62, 20], [74, 36], [86, 56], [96, 72]],
      levels: [{ y: 66, x1: 24, x2: 96, tone: 'bull' }],
      marker: [92, 68], target: [88, 74, 97, 92, 'bull'],
    },
    {
      id: 'diamond-top', name: 'نموذج الماسة', cat: 'reversal', bias: 'bear',
      tags: 'ماسة diamond انعكاس هبوط',
      idea: 'التقلب بيزيد وبعدها يقل في شكل ماسة/معيّن عند القمم؛ ده بيعكس حيرة السوق قبل قرار الهبوط.',
      confirm: 'كسر الحد السفلي للماسة.',
      entry: 'بيع بعد الكسر.',
      stop: 'فوق قمة الماسة.',
      goal: 'بمسافة ارتفاع الماسة، لتحت من الكسر.',
      price: [[2, 50], [14, 68], [24, 84], [36, 92], [48, 76], [58, 56], [68, 40], [78, 28], [88, 24], [96, 30]],
      levels: [{ y: 40, x1: 54, x2: 95, tone: 'bear' }],
      marker: [86, 26], target: [82, 32, 94, 12, 'bear'],
    },
    {
      id: 'island-rev', name: 'الجزيرة الانعكاسية', cat: 'reversal', bias: 'bear',
      tags: 'جزيرة انعكاس island reversal فجوة هبوط',
      idea: 'فجوة صاعدة بتحبس جزء من السعر فوق مستوى معين، وبعد فترة قصيرة فجوة هابطة بتسيب نفس الجزء معزول — إشارة انعكاس قوية.',
      confirm: 'الفجوة الهابطة اللي بتحاصر منطقة التداول العليا.',
      entry: 'بيع بعد تأكيد الفجوة الهابطة.',
      stop: 'فوق أعلى نقطة في الجزيرة.',
      goal: 'بمسافة الجزيرة، لتحت من الفجوة.',
      price: [[2, 34], [16, 34], [20, 62], [34, 74], [48, 66], [54, 40], [66, 30], [82, 24], [96, 22]],
      levels: [{ y: 48, x1: 16, x2: 56, tone: 'bear' }],
      marker: [60, 36], target: [74, 30, 94, 14, 'bear'],
    },
    {
      id: 'bull-flag', name: 'العلم الصاعد', cat: 'continuation', bias: 'bull',
      tags: 'علم صاعد bull flag استمرارية صعود',
      idea: 'بعد اندفاعة صعودية قوية (السارية)، السعر بيريح في نطاق هابط مائل قليل وضيق (العلم). ده وقفة قبل الاستكمال.',
      confirm: 'اختراق الحد العلوي للعلم مع عودة الزخم.',
      entry: 'شراء عند الاختراق.',
      stop: 'تحت قاع العلم أو تحت منتصف السارية.',
      goal: 'بمسافة السارية، بتتوضع لفوق من نقطة الاختراق.',
      price: [[2, 20], [16, 76], [24, 68], [32, 72], [40, 64], [48, 68], [56, 60], [66, 64], [78, 84], [94, 94]],
      levels: [{ y: 76, x1: 14, x2: 60, tone: 'bull' }, { y: 58, x1: 14, x2: 60, tone: 'muted' }],
      marker: [68, 72], target: [66, 78, 92, 96, 'bull'],
    },
    {
      id: 'bear-flag', name: 'العلم الهابط', cat: 'continuation', bias: 'bear',
      tags: 'علم هابط bear flag استمرارية هبوط',
      idea: 'اندفاعة هبوطية قوية بعدها تصحيح صاعد ضيق ومائل (العلم)، وده مجرد راحة قبل استكمال الهبوط.',
      confirm: 'كسر الحد السفلي للعلم.',
      entry: 'بيع عند الكسر.',
      stop: 'فوق قمة العلم أو فوق منتصف السارية.',
      goal: 'بمسافة السارية، بتتوضع لتحت من الكسر.',
      price: [[2, 82], [16, 24], [24, 34], [32, 30], [40, 38], [48, 34], [56, 42], [66, 38], [78, 16], [94, 8]],
      levels: [{ y: 24, x1: 14, x2: 60, tone: 'bear' }, { y: 42, x1: 14, x2: 60, tone: 'muted' }],
      marker: [68, 32], target: [66, 26, 92, 6, 'bear'],
    },
    {
      id: 'bull-pennant', name: 'الراية الصاعدة', cat: 'continuation', bias: 'bull',
      tags: 'راية صاعدة bull pennant استمرارية صعود',
      idea: 'زي العلم بس التصحيح بيتضيق في شكل مثلث صغير متماثل بعد اندفاعة صاعدة — وقفة قصيرة قبل استكمال الصعود.',
      confirm: 'اختراق الحد العلوي للراية.',
      entry: 'شراء عند الاختراق.',
      stop: 'تحت قاع الراية.',
      goal: 'بمسافة الاندفاعة الأولى، لفوق من الاختراق.',
      price: [[2, 18], [16, 78], [24, 66], [32, 72], [40, 62], [48, 68], [56, 64], [68, 70], [80, 86], [94, 94]],
      levels: [{ y: 78, x1: 14, x2: 66, tone: 'bull' }, { y: 58, x1: 14, x2: 62, tone: 'muted' }],
      marker: [70, 74], target: [68, 80, 92, 96, 'bull'],
    },
    {
      id: 'bear-pennant', name: 'الراية الهابطة', cat: 'continuation', bias: 'bear',
      tags: 'راية هابطة bear pennant استمرارية هبوط',
      idea: 'اندفاعة هبوطية قوية ثم تصحيح ضيق في شكل مثلث صغير، وبعده استكمال الهبوط في نفس الاتجاه.',
      confirm: 'كسر الحد السفلي للراية.',
      entry: 'بيع عند الكسر.',
      stop: 'فوق قمة الراية.',
      goal: 'بمسافة الاندفاعة الأولى، لتحت من الكسر.',
      price: [[2, 84], [16, 22], [24, 34], [32, 28], [40, 38], [48, 32], [56, 36], [68, 30], [80, 14], [94, 6]],
      levels: [{ y: 22, x1: 14, x2: 66, tone: 'bear' }, { y: 42, x1: 14, x2: 62, tone: 'muted' }],
      marker: [70, 26], target: [68, 20, 92, 4, 'bear'],
    },
    {
      id: 'sym-triangle', name: 'المثلث المتماثل', cat: 'continuation', bias: 'neutral',
      tags: 'مثلث متماثل symmetrical triangle استمرارية',
      idea: 'قمتان هابطتان وقيعان صاعدة بيتقاربوا تدريجياً لحد ما السعر ينحصر؛ ده ضغط بيتجمّع قبل حركة قوية في أي اتجاه.',
      confirm: 'إغلاق واضح خارج أحد ضلعي المثلث، والأفضل باتجاه الاتجاه الأصلي.',
      entry: 'دخول مع اتجاه الكسر بعد التأكيد.',
      stop: 'على الضلع المقابل للكسر.',
      goal: 'بمسافة قاعدة المثلث (أعرض جزء)، من نقطة الكسر.',
      price: [[2, 66], [14, 82], [26, 52], [38, 74], [50, 56], [62, 68], [74, 60], [86, 66], [96, 92]],
      levels: [{ y: 70, x1: 16, x2: 88, tone: 'muted' }],
      marker: [86, 68], target: [82, 74, 94, 92, 'bull'],
    },
    {
      id: 'asc-triangle', name: 'المثلث الصاعد', cat: 'continuation', bias: 'bull',
      tags: 'مثلث صاعد ascending triangle صعود مقاومة',
      idea: 'مقاومة أفقية ثابتة في الأعلى، وقيعان صاعدة من تحت — المشترين بيضغطوا تدريجياً على نفس المقاومة.',
      confirm: 'اختراق المقاومة الأفقية بإغلاق فوقها.',
      entry: 'شراء عند الاختراق، أو عند إعادة الاختبار.',
      stop: 'تحت آخر قاع صاعد.',
      goal: 'بمسافة أقصى ارتفاع للمثلث، لفوق من الاختراق.',
      price: [[2, 30], [14, 70], [24, 48], [36, 70], [46, 52], [58, 70], [68, 58], [80, 70], [90, 84], [96, 92]],
      levels: [{ y: 70, x1: 14, x2: 96, tone: 'bull' }],
      marker: [88, 82], target: [84, 78, 95, 94, 'bull'],
    },
    {
      id: 'desc-triangle', name: 'المثلث الهابط', cat: 'continuation', bias: 'bear',
      tags: 'مثلث هابط descending triangle هبوط دعم',
      idea: 'دعم أفقي ثابت في الأسفل وقمم هابطة من فوق — البائعين بيضغطوا تدريجياً على نفس الدعم.',
      confirm: 'كسر الدعم الأفقي بإغلاق تحته.',
      entry: 'بيع عند الكسر، أو عند إعادة الاختبار.',
      stop: 'فوق آخر قمة هابطة.',
      goal: 'بمسافة أقصى ارتفاع للمثلث، لتحت من الكسر.',
      price: [[2, 70], [14, 30], [24, 52], [36, 30], [46, 48], [58, 30], [68, 42], [80, 30], [90, 16], [96, 8]],
      levels: [{ y: 30, x1: 14, x2: 96, tone: 'bear' }],
      marker: [88, 18], target: [84, 22, 95, 6, 'bear'],
    },
    {
      id: 'rectangle', name: 'المستطيل السعري', cat: 'continuation', bias: 'neutral',
      tags: 'مستطيل rectangle نطاق عرضي استمرارية',
      idea: 'السعر بيتأرجح بين دعم ومقاومة أفقيين لفترة (نطاق عرضي)، وده تجميع أو تصريف قبل استكمال الاتجاه.',
      confirm: 'إغلاق خارج النطاق، والأفضل في اتجاه الترند السابق.',
      entry: 'دخول مع اتجاه الكسر بعد التأكيد.',
      stop: 'جوه النطاق قريب من الحد المقابل.',
      goal: 'بمسافة ارتفاع النطاق، من نقطة الكسر.',
      price: [[2, 40], [12, 68], [24, 40], [36, 68], [48, 40], [60, 68], [72, 42], [84, 66], [96, 88]],
      levels: [{ y: 68, x1: 12, x2: 96, tone: 'bull' }, { y: 40, x1: 12, x2: 96, tone: 'muted' }],
      marker: [84, 72], target: [82, 76, 95, 94, 'bull'],
    },
    {
      id: 'measured-move', name: 'الحركة المقاسة', cat: 'continuation', bias: 'bull',
      tags: 'حركة مقاسة measured move استمرارية صعود',
      idea: 'اتجاه صاعد على مرحلتين منفصلتين بحركتين متساويتين تقريباً، بيفصلهم تصحيح. بيستخدم لتقدير هدف الصعود التالي.',
      confirm: 'استكمال الصعود بعد التصحيح واختراق قمة الحركة الأولى.',
      entry: 'شراء عند اختراق قمة الحركة الأولى بعد التصحيح.',
      stop: 'تحت قاع التصحيح.',
      goal: 'بنسخ مسافة الحركة الأولى من نقطة قاع التصحيح — الهدف المتوقع.',
      price: [[2, 20], [18, 60], [30, 44], [46, 80], [60, 64], [78, 88], [94, 92]],
      levels: [{ y: 60, x1: 14, x2: 70, tone: 'bull' }],
      marker: [60, 68], target: [60, 70, 92, 94, 'bull'],
    },
    {
      id: 'asc-channel', name: 'القناة الصاعدة', cat: 'wedge', bias: 'bull',
      tags: 'قناة صاعدة channel اتجاه صعود',
      idea: 'السعر بيتحرك داخل نطاق صاعد بين خطين متوازيين (دعم و مقاومة طالعين). التداول جوه القناة بيتكرر لحد ما يحصل كسر.',
      confirm: 'الارتداد من الدعم السفلي بيدّي فرص شراء، وكسر القناة لتحت بيلغي الاتجاه.',
      entry: 'شراء من لمس الدعم السفلي للقناة مع تأكيد ارتداد.',
      stop: 'تحت الدعم السفلي للقناة بقليل.',
      goal: 'الحد العلوي للقناة، أو مسافة عرض القناة بعد كسرها.',
      price: [[2, 20], [16, 46], [28, 34], [42, 60], [54, 48], [68, 72], [80, 60], [92, 80]],
      levels: [{ y: 52, x1: 2, x2: 96, tone: 'muted' }, { y: 30, x1: 2, x2: 96, tone: 'bull' }],
      marker: [82, 64], target: [78, 66, 94, 86, 'bull'],
    },
    {
      id: 'desc-channel', name: 'القناة الهابطة', cat: 'wedge', bias: 'bear',
      tags: 'قناة هابطة channel اتجاه هبوط',
      idea: 'نطاق هابط بين خطين متوازيين نازلين؛ القمم والقيعان الاتنين بيقلوا بنفس الميل.',
      confirm: 'ارتداد من المقاومة العلوية فرصة بيع، وكسر القناة لفوق بيلغي الاتجاه.',
      entry: 'بيع من لمس المقاومة العلوية للقناة مع تأكيد ارتداد.',
      stop: 'فوق المقاومة العلوية بقليل.',
      goal: 'الحد السفلي للقناة، أو مسافة عرض القناة بعد كسرها.',
      price: [[2, 80], [16, 54], [28, 66], [42, 40], [54, 52], [68, 28], [80, 40], [92, 20]],
      levels: [{ y: 48, x1: 2, x2: 96, tone: 'muted' }, { y: 70, x1: 2, x2: 96, tone: 'bear' }],
      marker: [82, 36], target: [78, 34, 94, 14, 'bear'],
    },
    {
      id: 'rising-wedge', name: 'الوتد الصاعد', cat: 'wedge', bias: 'bear',
      tags: 'وتد صاعد rising wedge انعكاس هبوط',
      idea: 'قمتان وقيعان صاعدين بس بيتقاربوا لبعض؛ صعود بيضعف تدريجياً وعادة بينتهي بكسر لتحت.',
      confirm: 'كسر الحد السفلي للوتد.',
      entry: 'بيع بعد الكسر التأكيدي.',
      stop: 'فوق آخر قمة في الوتد.',
      goal: 'بمسافة أعرض جزء من الوتد، لتحت من الكسر.',
      price: [[2, 24], [14, 50], [24, 40], [36, 68], [46, 58], [58, 80], [68, 70], [78, 86], [86, 76], [96, 58]],
      levels: [{ y: 78, x1: 22, x2: 92, tone: 'bear' }, { y: 44, x1: 2, x2: 92, tone: 'muted' }],
      marker: [88, 70], target: [84, 74, 95, 50, 'bear'],
    },
    {
      id: 'falling-wedge', name: 'الوتد الهابط', cat: 'wedge', bias: 'bull',
      tags: 'وتد هابط falling wedge انعكاس صعود',
      idea: 'قيعان وقمم هابطة بتتقارب لبعض، الهبوط بيضعف تدريجياً وعادة بينتهي بكسر لفوق.',
      confirm: 'كسر الحد العلوي للوتد.',
      entry: 'شراء بعد الكسر التأكيدي.',
      stop: 'تحت آخر قاع في الوتد.',
      goal: 'بمسافة أعرض جزء من الوتد، لفوق من الكسر.',
      price: [[2, 76], [14, 50], [24, 60], [36, 32], [46, 42], [58, 20], [68, 30], [78, 14], [86, 24], [96, 42]],
      levels: [{ y: 22, x1: 22, x2: 92, tone: 'bull' }, { y: 56, x1: 2, x2: 92, tone: 'muted' }],
      marker: [88, 30], target: [84, 26, 95, 50, 'bull'],
    },
    {
      id: 'broadening', name: 'الوتد المتسع (الميجافون)', cat: 'wedge', bias: 'bear',
      tags: 'وتد متسع broadening megaphone تقلب',
      idea: 'قمتان أعلى وقيعان أقل في كل مرة — التقلب بيزيد بدل ما يقل. بيدل على حيرة وقرار سوق غير مستقر.',
      confirm: 'كسر أحد ضلعي النموذج باتجاه واضح.',
      entry: 'دخول مع اتجاه الكسر بعد التأكيد.',
      stop: 'على الضلع المقابل.',
      goal: 'بمسافة عرض النموذج عند نقطة الكسر.',
      price: [[2, 50], [12, 26], [24, 60], [36, 20], [48, 72], [58, 26], [68, 80], [78, 32], [90, 16], [96, 12]],
      levels: [{ y: 60, x1: 2, x2: 96, tone: 'muted' }],
      marker: [80, 28], target: [76, 24, 94, 6, 'bear'],
    },
    {
      id: 'gap-up', name: 'الفجوة الصاعدة', cat: 'gap', bias: 'bull',
      tags: 'فجوة صاعدة gap up اختراق انقطاع',
      idea: 'السعر بيفتح فوق أعلى سعر لليوم اللي قبله من غير تداول في النص — دليل قوة شراء مفاجئة. الفجوة الانقطاعية بتيجي بعد تجميع.',
      confirm: 'الفجوة نفسها + استمرار الإغلاق فوقها.',
      entry: 'شراء عند استقرار السعر فوق الفجوة أو بعد اختراقها.',
      stop: 'تحت قاع الفجوة (لو اتقفلت الفجوة بتضعف الفكرة).',
      goal: 'بمسافة الحركة قبل الفجوة، لفوق من نقطة الدخول.',
      price: [[2, 30], [12, 36], [22, 34], [32, 60], [42, 56], [54, 62], [66, 58], [78, 74], [90, 78], [96, 76]],
      levels: [{ y: 38, x1: 18, x2: 34, tone: 'bull' }],
      marker: [40, 58], target: [36, 58, 64, 80, 'bull'],
    },
    {
      id: 'gap-down', name: 'الفجوة الهابطة', cat: 'gap', bias: 'bear',
      tags: 'فجوة هابطة gap down انقطاع هبوط',
      idea: 'افتتاح تحت أقل سعر لليوم اللي قبله من غير تداول في النص — دليل ضغط بيع قوي.',
      confirm: 'الفجوة نفسها + بقاء السعر تحت الفجوة.',
      entry: 'بيع عند استقرار السعر تحت الفجوة أو بعد كسرها لتحت.',
      stop: 'فوق قمة الفجوة.',
      goal: 'بمسافة الحركة قبل الفجوة، لتحت من نقطة الدخول.',
      price: [[2, 70], [12, 64], [22, 66], [32, 40], [42, 44], [54, 38], [66, 42], [78, 26], [90, 22], [96, 24]],
      levels: [{ y: 62, x1: 18, x2: 34, tone: 'bear' }],
      marker: [40, 42], target: [36, 42, 64, 20, 'bear'],
    },
    {
      id: 'gap-exhaust', name: 'فجوة الاستنفاد', cat: 'gap', bias: 'bear',
      tags: 'فجوة استنفاد exhaustion gap نهاية اتجاه',
      idea: 'فجوة في نهاية اتجاه طويل بدل بدايته — بتبقى آخر محاولة اندفاع، وبتتعبأ بسرعة وبتقلب الاتجاه.',
      confirm: 'امتلاء الفجوة بسرعة أو تكوّن شمعة انعكاس بعدها.',
      entry: 'بيع بعد إشارة انعكاس وامتلاء الفجوة.',
      stop: 'فوق أعلى قمة الفجوة.',
      goal: 'رجوع لبداية الحركة السابقة (اتجاه الفجوة عكسياً).',
      price: [[2, 26], [14, 46], [26, 64], [34, 88], [44, 72], [56, 60], [68, 48], [82, 38], [96, 34]],
      levels: [{ y: 66, x1: 28, x2: 46, tone: 'bear' }],
      marker: [46, 70], target: [44, 64, 84, 36, 'bear'],
    },
    {
      id: 'adam-eve', name: 'آدم وحواء', cat: 'reversal', bias: 'bull',
      tags: 'adam eve ادم حواء قاع مزدوج انعكاس صعود',
      idea: 'قاع مزدوج غير متماثل: القاع الأول (آدم) حاد ومدبب، والتاني (حواء) أوسع وأكثر استدارة. الشكل ده بيعكس تناقص ضغط البيع وبداية تحوّل للصعود.',
      confirm: 'إغلاق فوق خط العنق اللي بيربط القمة بين القاعين.',
      entry: 'شراء بعد الكسر التأكيدي مع إدارة مخاطرة واضحة.',
      stop: 'تحت أقل نقطة في القاعين.',
      goal: 'بمسافة ارتفاع القاعين عن خط العنق، لفوق من نقطة الكسر.',
      price: [[2, 68], [10, 24], [18, 46], [28, 30], [38, 16], [50, 22], [60, 40], [70, 56], [82, 74], [94, 70]],
      levels: [{ y: 50, x1: 18, x2: 90, tone: 'bull' }],
      marker: [82, 74], target: [80, 70, 94, 90, 'bull'],
    },
    {
      id: 'bump-run', name: 'الطفرة والهروب (Bump & Run)', cat: 'reversal', bias: 'bear',
      tags: 'bump run طفرة هروب انعكاس هبوط',
      idea: 'اتجاه صاعد هادي، بعده طفرة حادة وسريعة (Bump)، ثم هبوط وتكوين بساط مسطح، وبعده محاولة صعود ضعيفة (Run) بتفشل عند خط المقاومة.',
      confirm: 'كسر خط المقاومة/البساط لتحت بعد فشل محاولة الصعود.',
      entry: 'بيع بعد الكسر التأكيدي.',
      stop: 'فوق قمة محاولة الصعود الأخيرة.',
      goal: 'بمسافة ارتفاع الطفرة عن خط المقاومة، لتحت من نقطة الكسر.',
      price: [[2, 18], [12, 46], [24, 70], [34, 92], [44, 78], [54, 64], [62, 72], [72, 58], [82, 44], [92, 26], [96, 22]],
      levels: [{ y: 62, x1: 40, x2: 94, tone: 'bear' }],
      marker: [84, 40], target: [82, 34, 95, 12, 'bear'],
    },
    {
      id: 'diamond-bottom', name: 'الماسة القاعية', cat: 'reversal', bias: 'bull',
      tags: 'ماسة قاعية diamond bottom انعكاس صعود',
      idea: 'نموذج انعكاسي عند القيعان: التقلب بيزيد وبعدها يقل في شكل ماسة/معيّن، وده بيوضّح انتقال الضغط من بيع نهائي لحيرة ثم شراء.',
      confirm: 'كسر الحد العلوي للماسة بإغلاق فوقه.',
      entry: 'شراء بعد الكسر أو عند إعادة اختبار الحد المكسور.',
      stop: 'تحت أقل نقطة في الماسة.',
      goal: 'بمسافة عمق الماسة، لفوق من نقطة الكسر.',
      price: [[2, 50], [14, 32], [24, 16], [36, 8], [48, 24], [58, 44], [68, 60], [78, 74], [88, 78], [96, 72]],
      levels: [{ y: 60, x1: 54, x2: 95, tone: 'bull' }],
      marker: [86, 76], target: [84, 70, 95, 92, 'bull'],
    },
    {
      id: 'summary-bull', name: 'ملخص النماذج الصاعدة', cat: 'summary', bias: 'bull', summary: true,
      tags: 'ملخص صاعد أنماط شراء reversal continuation',
      idea: 'النماذج اللي بتأكد احتمال صعود: الرأس والكتفين العكسي، القاع المزدوج والثلاثي، الكوب والعروة، الأعلام والرايات الصاعدة، المثلث الصاعد، الوتد الهابط، والقناة الهابطة المكسورة لفوق.',
      confirm: 'في كل الحالات: تأكيد بالكسر/الاختراق مع حجم تداول أعلى، ويفضل إعادة اختبار.',
      entry: 'شراء بعد تأكيد الاختراق، مع إدارة مخاطرة ووقف خسارة دايماً.',
      stop: 'تحت الدعم/القاع الأخير المرتبط بالنموذج.',
      goal: 'المسافة المتوقعة = قياس النموذج (ارتفاعه أو قاعدة المثلث) من نقطة الكسر.',
      price: [[2, 20], [16, 40], [28, 30], [42, 56], [56, 46], [70, 70], [84, 62], [96, 86]],
      levels: [{ y: 62, x1: 2, x2: 96, tone: 'bull' }],
      marker: [84, 66], target: [82, 70, 95, 90, 'bull'],
    },
    {
      id: 'summary-bear', name: 'ملخص النماذج الهابطة', cat: 'summary', bias: 'bear', summary: true,
      tags: 'ملخص هابط أنماط بيع reversal continuation',
      idea: 'النماذج اللي بتأكد احتمال هبوط: الرأس والكتفين، القمة المزدوجة والثلاثية، الكوب والعروة العكسي، الأعلام والرايات الهابطة، المثلث الهابط، الوتد الصاعد، والقناة الصاعدة المكسورة لتحت.',
      confirm: 'تأكيد بالكسر لتحت مع حجم تداول أعلى، ويفضل إعادة اختبار المقاومة المكسورة.',
      entry: 'بيع بعد تأكيد الكسر، مع إدارة مخاطرة ووقف خسارة دايماً.',
      stop: 'فوق المقاومة/القمة الأخيرة المرتبطة بالنموذج.',
      goal: 'المسافة المتوقعة = قياس النموذج (ارتفاعه أو قاعدة المثلث) من نقطة الكسر.',
      price: [[2, 80], [16, 60], [28, 70], [42, 44], [56, 54], [70, 30], [84, 38], [96, 14]],
      levels: [{ y: 38, x1: 2, x2: 96, tone: 'bear' }],
      marker: [84, 34], target: [82, 30, 95, 10, 'bear'],
    },
  ];

  /* نماذج الشموع اليابانية بتيجي من ملف بيانات منظم (حزم packs) — تدعم لحد 100 نموذج */
  const CANDLE_PATTERNS = (typeof window.testTradeCandlePatterns === 'function') ? window.testTradeCandlePatterns() : [];
  const GUIDE_PATTERNS_ALL = GUIDE_PATTERNS.concat(CANDLE_PATTERNS);

  const GUIDE_CAT_LABEL = { candle: 'شموع يابانية', reversal: 'انعكاسي', continuation: 'استمراري', wedge: 'وتد/قناة', gap: 'فجوة سعرية', summary: 'ملخص' };
  const GUIDE_TONE = { bull: '#0ecb81', bear: '#f6465d', muted: '#8b93a7', neutral: '#8b93a7' };

  function guideToneColor(tone) { return GUIDE_TONE[tone] || GUIDE_TONE.muted; }

  function guideSvg(p, idx) {
    /* المستوى الأول: رسم تخطيطي نظيف — حدود آمنة تماماً، بدون نصوص قابلة للقص
       وبدون زحمة شموع صغيرة. الرسم = شكل النموذج + خط الدعم/المقاومة/العنق
       + سهم اتجاه أخضر (صاعد) أو أحمر (هابط). الاسم والتصنيف في الشريط تحته. */
    const W = 340, H = 172, PAD = 16, ARROW = 44;
    const plotR = W - PAD - ARROW;
    const px = (x) => PAD + (x / 100) * (plotR - PAD);
    const py = (y) => (H - PAD) - (y / 100) * (H - PAD * 2);
    const line = guideToneColor(p.bias);
    const arrowTone = p.bias === 'neutral' ? '#8b93a7' : line;
    const uid = 'gp' + idx + '-' + p.id;
    let out = `<svg class="guide-card__svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="رسم تخطيطي لنموذج ${esc(p.name)}">`;
    out += `<defs><linearGradient id="${uid}g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${line}" stop-opacity="0.22"/><stop offset="1" stop-color="${line}" stop-opacity="0"/></linearGradient>`;
    out += `<marker id="${uid}a" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5.2" markerHeight="5.2" orient="auto"><path d="M0 0L10 5L0 10z" fill="${arrowTone}"/></marker></defs>`;
    for (let i = 1; i <= 3; i++) {
      const gy = py(i * 25);
      out += `<line x1="${PAD}" y1="${gy}" x2="${plotR}" y2="${gy}" stroke="rgba(255,255,255,.045)" stroke-width="1"/>`;
    }
    (p.levels || []).forEach((lv) => {
      const c = guideToneColor(lv.tone);
      out += `<line x1="${px(lv.x1)}" y1="${py(lv.y)}" x2="${px(lv.x2)}" y2="${py(lv.y)}" stroke="${c}" stroke-width="1.5" stroke-dasharray="6 4" opacity="0.85"/>`;
    });
    /* نقطة الكسر/الاختراق: دايرة صغيرة على المستوى المكسور */
    if (p.marker && p.levels && p.levels.length) {
      const bm = px(p.marker[0]);
      const by = py(p.levels[0].y);
      out += `<circle cx="${bm.toFixed(1)}" cy="${by.toFixed(1)}" r="4.2" fill="${line}" stroke="#050b14" stroke-width="1.5"/>`;
    }
    if (p.key && p.key.length) {
      /* شموع النموذج الأساسية فقط — كبيرة وواضحة من غير زحمة */
      let minL = Infinity, maxH = -Infinity;
      p.key.forEach((c) => { if (c.l < minL) minL = c.l; if (c.h > maxH) maxH = c.h; });
      const span = Math.max(1.5, maxH - minL);
      const midPrice = (minL + maxH) / 2;
      const top = PAD + 22, bot = H - PAD - 16;
      const cyMid = (top + bot) / 2;
      const scaleY = ((bot - top) * 0.62) / span;
      const yP = (pr) => cyMid - (pr - midPrice) * scaleY;
      const n = p.key.length;
      const innerW = plotR - PAD;
      const gap = n > 1 ? Math.min(innerW * 0.12, 34) : 0;
      const step = n > 1 ? (innerW - gap * 2) / (n - 1) : 0;
      const cw = n > 1 ? Math.min(22, Math.max(9, step * 0.5)) : 26;
      const startX = n > 1 ? PAD + gap : (PAD + plotR) / 2;
      p.key.forEach((c, i) => {
        const cx = n > 1 ? startX + i * step : startX;
        const col = c.c >= c.o ? '#0ecb81' : '#f6465d';
        out += `<line x1="${cx.toFixed(1)}" y1="${yP(c.h).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yP(c.l).toFixed(1)}" stroke="${col}" stroke-width="1.7"/>`;
        const yt = yP(Math.max(c.o, c.c));
        const yb = yP(Math.min(c.o, c.c));
        out += `<rect x="${(cx - cw / 2).toFixed(1)}" y="${yt.toFixed(1)}" width="${cw.toFixed(1)}" height="${Math.max(2.5, yb - yt).toFixed(1)}" rx="1" fill="${col}"/>`;
      });
    } else if (p.price) {
      const pts = p.price.map((pt) => `${px(pt[0]).toFixed(1)},${py(pt[1]).toFixed(1)}`);
      const base = py(0);
      out += `<polygon points="${px(p.price[0][0]).toFixed(1)},${base} ${pts.join(' ')} ${px(p.price[p.price.length - 1][0]).toFixed(1)},${base}" fill="url(#${uid}g)"/>`;
      out += `<polyline points="${pts.join(' ')}" fill="none" stroke="${line}" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round"/>`;
    }
    /* سهم الاتجاه في مسار آمن على اليمين — لا يلامس الرسم ولا يقصه */
    const ax = W - PAD - ARROW / 2;
    const topY = PAD + 6, botY = H - PAD - 6;
    if (p.bias === 'bear') {
      out += `<line x1="${ax}" y1="${topY}" x2="${ax}" y2="${botY}" stroke="${arrowTone}" stroke-width="3" stroke-linecap="round" marker-end="url(#${uid}a)"/>`;
    } else if (p.bias === 'neutral') {
      const my = (topY + botY) / 2;
      out += `<line x1="${ax - 15}" y1="${my}" x2="${ax + 13}" y2="${my}" stroke="${arrowTone}" stroke-width="3" stroke-linecap="round"/>`;
      out += `<path d="M${(ax + 13).toFixed(1)} ${my.toFixed(1)}l-7 -6M${(ax + 13).toFixed(1)} ${my.toFixed(1)}l-7 6" fill="none" stroke="${arrowTone}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`;
    } else {
      out += `<line x1="${ax}" y1="${botY}" x2="${ax}" y2="${topY}" stroke="${arrowTone}" stroke-width="3" stroke-linecap="round" marker-end="url(#${uid}a)"/>`;
    }
    out += '</svg>';
    return out;
  }

  /* الأسماء الإنجليزية للنماذج الكلاسيكية (نماذج الشموع بتيجي من ملف البيانات) */
  const GUIDE_EN = {
    'hs-top': 'Head & Shoulders', 'hs-bottom': 'Inverse Head & Shoulders',
    'double-top': 'Double Top', 'double-bottom': 'Double Bottom',
    'triple-top': 'Triple Top', 'triple-bottom': 'Triple Bottom',
    'cup-handle': 'Cup & Handle', 'inv-cup-handle': 'Inverse Cup & Handle',
    'rounding-top': 'Rounding Top', 'rounding-bottom': 'Rounding Bottom',
    'diamond-top': 'Diamond Top', 'diamond-bottom': 'Diamond Bottom',
    'island-rev': 'Island Reversal', 'bull-flag': 'Bull Flag', 'bear-flag': 'Bear Flag',
    'bull-pennant': 'Bull Pennant', 'bear-pennant': 'Bear Pennant',
    'sym-triangle': 'Symmetrical Triangle', 'asc-triangle': 'Ascending Triangle',
    'desc-triangle': 'Descending Triangle', 'rectangle': 'Rectangle',
    'measured-move': 'Measured Move', 'asc-channel': 'Ascending Channel',
    'desc-channel': 'Descending Channel', 'rising-wedge': 'Rising Wedge',
    'falling-wedge': 'Falling Wedge', 'broadening': 'Broadening Wedge',
    'gap-up': 'Gap Up', 'gap-down': 'Gap Down', 'gap-exhaust': 'Exhaustion Gap',
    'adam-eve': 'Adam & Eve', 'bump-run': 'Bump & Run',
    'summary-bull': 'Bullish Patterns — Cheat Sheet', 'summary-bear': 'Bearish Patterns — Cheat Sheet',
  };

  const GUIDE_SECTIONS = [
    { id: 'bearish', title: 'النماذج الهابطة', en: 'Bearish Patterns', tone: 'bear' },
    { id: 'bullish', title: 'النماذج الصاعدة', en: 'Bullish Patterns', tone: 'bull' },
    { id: 'wedge', title: 'الأوتاد والقنوات', en: 'Wedges & Channels', tone: 'wedge' },
    { id: 'candle', title: 'الشموع اليابانية', en: 'Candlestick Patterns', tone: 'candle' },
    { id: 'gap', title: 'الفجوات السعرية', en: 'Price Gaps', tone: 'gap' },
    { id: 'neutral', title: 'نماذج محايدة — تنتظر الكسر', en: 'Neutral / Breakout', tone: 'neutral' },
    { id: 'summary', title: 'ملخصات سريعة', en: 'Cheat Sheet Summary', tone: 'gold' },
  ];

  function guideSectionOf(p) {
    if (!p) return 'neutral';
    if (p.summary) return 'summary';
    if (p.cat === 'candle' || p.cat === 'gap' || p.cat === 'wedge') return p.cat;
    if (p.bias === 'bear') return 'bearish';
    if (p.bias === 'bull') return 'bullish';
    return 'neutral';
  }

  function guideEnglishName(p) {
    if (p && p.en) return p.en;
    return (p && GUIDE_EN[p.id]) || '';
  }

  function guideCard(p, idx) {
    const tone = p.bias === 'bear' ? 'bear' : p.bias === 'neutral' ? 'neutral' : 'bull';
    const dirGlyph = p.bias === 'bear' ? '▼' : p.bias === 'neutral' ? '◆' : '▲';
    const dirWord = p.bias === 'bear' ? 'هابط' : p.bias === 'neutral' ? 'حيادي' : 'صاعد';
    const nameAr = String(p.name || '').replace(/\s*\([^)]*\)\s*$/, '');
    const en = guideEnglishName(p);
    const points = p.summary
      ? [['يضم', p.idea], ['التأكيد', p.confirm], ['الخطة', p.goal]]
      : [['الفكرة', p.idea], ['التأكيد', p.confirm], ['الخطة', p.entry]];
    const section = guideSectionOf(p);
    let html = `<article class="cheat-card is-clickable" role="button" tabindex="0" data-pattern-idx="${idx}" aria-label="فتح شرح ${esc(nameAr)} خطوة بخطوة" data-section="${section}" data-cat="${p.cat}" data-search="${esc(p.name + ' ' + (en || '') + ' ' + (p.tags || ''))}">`;
    html += `<div class="cheat-card__fig">${guideSvg(p, idx)}</div>`;
    html += `<div class="cheat-card__body">`;
    html += `<div class="cheat-card__names"><div class="cheat-card__title-row"><h3>${esc(nameAr)}</h3><span class="cheat-card__bias cheat-card__bias--${tone}">${dirGlyph} ${dirWord}</span></div><small dir="ltr">${esc(en)}</small></div>`;
    html += `<ul class="cheat-card__points">${points.map((pt) => `<li><b>${pt[0]}</b><span title="${esc(pt[1] || '')}">${esc(pt[1] || '')}</span></li>`).join('')}</ul>`;
    html += `<span class="cheat-card__cta"><span aria-hidden="true">▶</span> شرح عملي خطوة بخطوة</span>`;
    html += '</div></article>';
    return html;
  }

  const guideState = { filter: 'all', query: '' };

  function renderGuide() {
    const host = $('#guide-grid');
    if (!host) return;
    const q = guideState.query.trim().toLowerCase();
    const list = GUIDE_PATTERNS_ALL.filter((p) => {
      if (guideState.filter !== 'all' && guideSectionOf(p) !== guideState.filter) return false;
      if (!q) return true;
      const hay = `${p.name || ''} ${p.en || ''} ${p.tags || ''}`.toLowerCase();
      return hay.indexOf(q) !== -1;
    });

    let html = '';
    GUIDE_SECTIONS.forEach((sec) => {
      const items = list.filter((p) => guideSectionOf(p) === sec.id);
      if (!items.length) return;
      html += `<section class="cheat-section cheat-section--${sec.tone}" aria-labelledby="cheat-${sec.id}">`;
      html += `<header class="cheat-section__head">
        <span class="cheat-section__dot" aria-hidden="true"></span>
        <h3 id="cheat-${sec.id}">${esc(sec.title)} <small dir="ltr">${esc(sec.en)}</small></h3>
        <span class="cheat-section__count">${items.length} نموذج</span>
      </header>`;
      html += `<div class="cheat-grid">${items.map((p) => guideCard(p, GUIDE_PATTERNS_ALL.indexOf(p))).join('')}</div>`;
      html += '</section>';
    });

    host.innerHTML = html;
    host.querySelectorAll('[data-pattern-idx]').forEach((card) => {
      const openViewer = () => {
        const pat = GUIDE_PATTERNS_ALL[Number(card.getAttribute('data-pattern-idx'))];
        if (pat) openPatternViewer(pat, 'practical');
      };
      card.addEventListener('click', openViewer);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openViewer(); }
      });
    });
    const empty = $('#guide-empty');
    if (empty) empty.hidden = list.length > 0;
    setText('#guide-count', String(list.length));
  }

  function openGuide() {
    const modal = $('#guide-modal');
    if (!modal) return;
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    renderGuide();
  }
  function closeGuide() {
    const modal = $('#guide-modal');
    if (modal) modal.hidden = true;
    document.body.style.overflow = '';
  }

  function bindGuide() {
    const modal = $('#guide-modal');
    if (!modal) return;
    renderGuide();
    const close = $('#guide-close');
    if (close) close.addEventListener('click', closeGuide);
    modal.querySelectorAll('[data-guide-close]').forEach((n) => n.addEventListener('click', closeGuide));
    const search = $('#guide-search');
    if (search) search.addEventListener('input', () => { guideState.query = search.value || ''; renderGuide(); });
    modal.querySelectorAll('[data-guide-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        guideState.filter = btn.getAttribute('data-guide-filter') || 'all';
        modal.querySelectorAll('[data-guide-filter]').forEach((b) => b.classList.toggle('is-active', b === btn));
        renderGuide();
        const body = $('#guide-body');
        if (body) body.scrollTop = 0;
      });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || modal.hidden) return;
      const pm = $('#pattern-modal');
      if (pm && !pm.hidden) return;
      const am = $('#analysis-modal');
      if (am && !am.hidden) return;
      closeGuide();
    });
  }

  /* ------------------------------ عرض النموذج بالرسم المتحرك ------------------------------ */
  const PATTERN_MS_PER_CANDLE = 230;
  const PATTERN_CANDLE_COLOR = { bull: '#0ecb81', bear: '#f6465d', neutral: '#8b93a7', muted: '#8b93a7' };
  const patternView = { p: null, candles: [], revealed: 0, playing: false, speed: 1, raf: 0, last: 0, mode: 'schematic' };

  function patternHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i += 1) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function patternRand(seed) {
    let s = seed >>> 0;
    return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  }
  function patternClamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
  function patternProgressText(done, total) { return `\u202A${done} / ${total}\u202C شمعة`; }

  function buildPatternCandles(p) {
    if (Array.isArray(p.candles) && p.candles.length) {
      return p.candles.map((c) => ({ x: c.x, o: c.o, c: c.c, h: c.h, l: c.l }));
    }
    const pts = p.price || [];
    const rnd = patternRand(patternHash(String(p.id || p.name)));
    const closes = [pts[0][1]];
    const stepsPerSeg = 3;
    for (let i = 0; i < pts.length - 1; i += 1) {
      for (let s = 1; s <= stepsPerSeg; s += 1) {
        const t = s / stepsPerSeg;
        closes.push(pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t);
      }
    }
    const n = closes.length;
    const candles = [];
    let prevClose = closes[0] + (rnd() - 0.5) * 2;
    for (let i = 0; i < n; i += 1) {
      const close = closes[i];
      const open = i === 0 ? close + (rnd() - 0.5) * 4 : prevClose;
      const move = Math.abs(close - open);
      const wick = 1.4 + rnd() * (2.2 + move * 0.45);
      candles.push({
        x: 3 + (i / Math.max(1, n - 1)) * 94,
        o: open,
        c: close,
        h: Math.max(open, close) + wick * (0.6 + rnd() * 0.7),
        l: Math.min(open, close) - wick * (0.6 + rnd() * 0.7),
      });
      prevClose = close;
    }
    return candles;
  }

  function patternCtxLabel(ctx, text, x, y, color, align) {
    ctx.save();
    ctx.font = '700 11px Cairo, sans-serif';
    ctx.textBaseline = 'middle';
    const w = ctx.measureText(text).width;
    const pad = 4;
    const bx = align === 'end' ? x - w - pad : align === 'center' ? x - w / 2 - pad : x - pad;
    ctx.fillStyle = 'rgba(5, 11, 20, 0.82)';
    ctx.fillRect(bx, y - 8, w + pad * 2, 16);
    ctx.fillStyle = color;
    ctx.textAlign = align === 'end' ? 'end' : align === 'center' ? 'center' : 'start';
    ctx.fillText(text, x, y);
    ctx.restore();
  }

  function patternXIndex(xv) {
    const n = patternView.candles.length;
    if (!n) return 0;
    return patternClamp(((xv - 3) / 94) * (n - 1), 0, n - 1);
  }

  function patternLevelLabel(p, lv, i) {
    if (lv.label) return lv.label;
    if (p.cat === 'candle') return 'مستوى التأكيد';
    if (p.cat === 'gap') return 'حد الفجوة';
    if (p.cat === 'reversal') return 'خط العنق / المستوى المكسور';
    if (p.cat === 'wedge') return i === 0 ? 'حد القناة العلوي' : 'حد القناة';
    if (p.cat === 'continuation') return i === 0 ? 'المقاومة / الحد العلوي' : 'الحد السفلي';
    return 'مستوى الإشارة';
  }

  function patternStopLevel(p) {
    const v = patternView;
    if (typeof p.stopY === 'number') return p.stopY;
    const mIdx = Math.round(patternXIndex((p.marker || [90, 50])[0]));
    const upto = v.candles.slice(0, Math.max(1, mIdx + 1));
    if (!upto.length) return p.bias === 'bear' ? 80 : 20;
    if (p.bias === 'bear') {
      const hi = Math.max.apply(null, upto.map((c) => c.h));
      return patternClamp(hi + 3, 4, 99);
    }
    const lo = Math.min.apply(null, upto.map((c) => c.l));
    return patternClamp(lo - 3, 1, 96);
  }

  function drawPattern(ts) {
    const cv = $('#pattern-canvas');
    const v = patternView;
    if (!cv || !v.p) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = cv.getBoundingClientRect();
    const W = Math.max(320, Math.round(rect.width || 900));
    const H = Math.max(200, Math.round(rect.height || (W * 520 / 1120)));
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
    }
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.direction = 'ltr';
    ctx.clearRect(0, 0, W, H);

    const PL = 16, PR = 96, PT = 26, PB = 30;
    const X = (x) => PL + (x / 100) * (W - PL - PR);
    const Y = (y) => (H - PB) - (y / 100) * (H - PT - PB);
    const revealed = v.revealed;
    const p = v.p;
    const biasColor = PATTERN_CANDLE_COLOR[p.bias] || PATTERN_CANDLE_COLOR.neutral;

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,255,255,0.055)';
    for (let gy = 0; gy <= 4; gy += 1) {
      const y = Y(gy * 25);
      ctx.beginPath(); ctx.moveTo(PL, y); ctx.lineTo(W - PR + 8, y); ctx.stroke();
    }
    for (let gx = 0; gx <= 6; gx += 1) {
      const x = X(gx * (100 / 6));
      ctx.beginPath(); ctx.moveTo(x, PT); ctx.lineTo(x, H - PB); ctx.stroke();
    }

    ctx.font = '600 11px Cairo, sans-serif';
    ctx.textBaseline = 'middle';

    (p.levels || []).forEach((lv, i) => {
      const i0 = patternXIndex(lv.x1);
      const local = patternClamp((revealed - i0) / 7, 0, 1);
      if (local <= 0) return;
      const c = PATTERN_CANDLE_COLOR[lv.tone] || PATTERN_CANDLE_COLOR.muted;
      const y = Y(lv.y);
      ctx.globalAlpha = local;
      ctx.setLineDash([6, 5]);
      ctx.strokeStyle = c;
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(X(lv.x1), y); ctx.lineTo(X(lv.x2), y); ctx.stroke();
      ctx.setLineDash([]);
      patternCtxLabel(ctx, patternLevelLabel(p, lv, i), W - 8, y - 10, c, 'end');
      ctx.globalAlpha = 1;
    });

    const marker = p.marker || [92, 50];
    const mIdx = patternXIndex(marker[0]);
    const afterMarker = patternClamp((revealed - mIdx) / 6, 0, 1);
    const bdir = p.bias === 'bear' ? -1 : p.bias === 'bull' ? 1 : 0;

    if (afterMarker > 0) {
      const stopY = patternStopLevel(p);
      const entryY = marker[1];
      const lineLeft = X(marker[0] * 0.55);
      const lineRight = X(98);

      /* الدخول المثالي (Ideal Entry) — ذهبي */
      ctx.globalAlpha = afterMarker * 0.95;
      ctx.setLineDash([7, 4]);
      ctx.strokeStyle = '#f0b90b';
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(lineLeft, Y(entryY)); ctx.lineTo(lineRight, Y(entryY)); ctx.stroke();
      ctx.setLineDash([]);
      patternCtxLabel(ctx, 'الدخول المثالي · Ideal Entry', W - 8, Y(entryY) - 10, '#f0b90b', 'end');

      /* وقف الخسارة المثالي (Ideal Stop) — أحمر */
      ctx.globalAlpha = afterMarker * 0.9;
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = '#f6465d';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(lineLeft, Y(stopY)); ctx.lineTo(lineRight, Y(stopY)); ctx.stroke();
      ctx.setLineDash([]);
      patternCtxLabel(ctx, 'وقف الخسارة · Ideal Stop', W - 8, Y(stopY) - 10, '#f6465d', 'end');

      /* الأهداف Target 1 / Target 2 + سهم اتجاه السعر المتوقع */
      if (p.target && bdir) {
        const t = p.target;
        const finalY = t[3];
        const t1Y = entryY + (finalY - entryY) * 0.6;
        const t2Y = finalY;
        const lblDy = bdir > 0 ? -10 : 10;

        ctx.globalAlpha = afterMarker * 0.8;
        ctx.setLineDash([4, 5]);
        ctx.strokeStyle = '#0ecb81';
        ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.moveTo(lineLeft, Y(t1Y)); ctx.lineTo(lineRight, Y(t1Y)); ctx.stroke();
        ctx.setLineDash([]);
        patternCtxLabel(ctx, 'Target 1', W - 8, Y(t1Y) + lblDy, '#0ecb81', 'end');

        ctx.globalAlpha = afterMarker;
        ctx.setLineDash([4, 5]);
        ctx.strokeStyle = '#34d399';
        ctx.beginPath(); ctx.moveTo(lineLeft, Y(t2Y)); ctx.lineTo(lineRight, Y(t2Y)); ctx.stroke();
        ctx.setLineDash([]);
        patternCtxLabel(ctx, 'Target 2', W - 8, Y(t2Y) + lblDy, '#34d399', 'end');

        /* سهم الاتجاه المتوقع — صلب وواضح (أخضر صعود / أحمر هبوط) */
        const arrowC = bdir > 0 ? '#0ecb81' : '#f6465d';
        ctx.globalAlpha = afterMarker;
        ctx.strokeStyle = arrowC;
        ctx.fillStyle = arrowC;
        ctx.lineWidth = 2.6;
        const ax0 = X(Math.min(97, marker[0] + 2)), ay0 = Y(entryY);
        const ax1 = X(97), ay1 = Y(t2Y);
        ctx.beginPath(); ctx.moveTo(ax0, ay0); ctx.lineTo(ax1, ay1); ctx.stroke();
        const ang = Math.atan2(ay1 - ay0, ax1 - ax0);
        const ah = 10;
        ctx.beginPath();
        ctx.moveTo(ax1, ay1);
        ctx.lineTo(ax1 - ah * Math.cos(ang - Math.PI / 7), ay1 - ah * Math.sin(ang - Math.PI / 7));
        ctx.lineTo(ax1 - ah * Math.cos(ang + Math.PI / 7), ay1 - ah * Math.sin(ang + Math.PI / 7));
        ctx.closePath();
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    const n = v.candles.length;
    const spacing = ((W - PL - PR) / Math.max(1, n - 1)) * 0.94;
    const cw = Math.max(3, Math.min(16, spacing * 0.62));
    v.candles.forEach((c, i) => {
      if (i > revealed) return;
      const frac = i <= revealed - 1 ? 1 : patternClamp(revealed - i, 0, 1);
      const up = c.c >= c.o;
      const col = up ? PATTERN_CANDLE_COLOR.bull : PATTERN_CANDLE_COLOR.bear;
      const openY = c.o + (c.c - c.o) * frac;
      const hi = Math.max(c.h, Math.max(c.o, openY));
      const lo = Math.min(c.l, Math.min(c.o, openY));
      const x = X(c.x);
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = 1.3;
      ctx.beginPath(); ctx.moveTo(x, Y(hi)); ctx.lineTo(x, Y(lo)); ctx.stroke();
      const yTop = Y(Math.max(c.o, openY));
      const yBot = Y(Math.min(c.o, openY));
      const bodyH = Math.max(1.5, yBot - yTop);
      ctx.globalAlpha = frac < 1 ? 0.9 : 1;
      ctx.fillRect(x - cw / 2, yTop, cw, bodyH);
      ctx.globalAlpha = 1;
    });

    /* مؤشر الرسم الحي: حلقة ذهبية نابضة على الشمعة اللي بتترسم دلوقتي */
    if (v.playing && revealed < n - 0.001) {
      const li = Math.min(n - 1, Math.floor(revealed));
      const lc = v.candles[li];
      const pulse = 0.5 + 0.5 * Math.sin((ts || 0) / 200);
      ctx.globalAlpha = 0.35 + 0.4 * pulse;
      ctx.strokeStyle = '#f0b90b';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(X(lc.x), Y(lc.c), 6 + 2.5 * pulse, 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha = 1;
    }

    if (revealed >= mIdx) {
      const pulse = v.playing ? 0.5 + 0.5 * Math.sin((ts || 0) / 260) : 1;
      const mx = X(marker[0]);
      const my = Y(marker[1]);
      ctx.globalAlpha = 0.22 * pulse;
      ctx.fillStyle = biasColor;
      ctx.beginPath(); ctx.arc(mx, my, 15, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = biasColor;
      ctx.beginPath(); ctx.arc(mx, my, 4.5, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#050b14'; ctx.lineWidth = 1.6; ctx.stroke();
      const label = p.bias === 'bear' ? 'نقطة الكسر' : p.bias === 'bull' ? 'نقطة الاختراق' : 'إشارة التأكيد';
      ctx.fillStyle = biasColor;
      ctx.font = '700 11.5px Cairo, sans-serif';
      const anchorEnd = mx > W - PR - 20;
      ctx.textAlign = anchorEnd ? 'end' : 'start';
      ctx.fillText(label, anchorEnd ? mx - 12 : mx + 12, my - 12);
    }

    ctx.font = '600 11px Cairo, sans-serif';
    ctx.fillStyle = 'rgba(139,147,167,0.85)';
    ctx.textAlign = 'start';
    ctx.textBaseline = 'middle';
    ctx.fillText('السعر', 6, H - 8);
    ctx.textAlign = 'end';
    ctx.fillText('الزمن ←', W - 8, H - 8);
  }

  function setPatternPlayUi() {
    const v = patternView;
    const text = $('#pattern-play-text');
    const icon = $('#pattern-play-icon');
    if (text) text.textContent = v.playing ? 'Pause' : 'Play';
    if (icon) icon.textContent = v.playing ? '❚❚' : '▶';
  }

  function patternFrame(ts) {
    const v = patternView;
    if (!v.p) return;
    if (!v.last) v.last = ts;
    let dt = ts - v.last;
    v.last = ts;
    if (dt > 250) dt = 250;
    if (v.playing) {
      v.revealed += (dt / PATTERN_MS_PER_CANDLE) * v.speed;
      if (v.revealed >= v.candles.length) {
        v.revealed = v.candles.length;
        v.playing = false;
        setPatternPlayUi();
      }
      setText('#pattern-progress', patternProgressText(Math.min(v.candles.length, Math.floor(v.revealed)), v.candles.length));
    }
    drawPattern(ts);
    v.raf = v.playing ? requestAnimationFrame(patternFrame) : 0;
  }

  function startPatternAnim() {
    const v = patternView;
    if (v.raf) cancelAnimationFrame(v.raf);
    v.last = 0;
    v.playing = true;
    setPatternPlayUi();
    v.raf = requestAnimationFrame(patternFrame);
  }

  function patternReadingSteps(p) {
    const bull = p.bias === 'bull';
    const bear = p.bias === 'bear';
    const dirWord = bear ? 'ضغط بيع' : bull ? 'ضغط شراء' : 'تجمّع ضغط';
    let trend;
    if (p.cat === 'candle') {
      trend = (p.formation ? `${p.formation} ` : '') + 'قارن شكل الشمعة/الشموع دي بالشموع اللي قبلها: حجم الجسم، طول الذيول، ومكان الإغلاق هو اللي بيحدد قوة الإشارة.';
    } else if (p.cat === 'reversal') {
      trend = bull
        ? 'اتجاه هابط قبل النموذج، ولاحظ إن القيعان بقت أعلى تدريجياً وكل ارتداد بلاقي مشترين — ده تحوّل تدريجي في الزخم.'
        : bear
          ? 'اتجاه صاعد قبل النموذج، ولاحظ إن القمم بقت أقل تدريجياً وكل صعود بلاقي بائعين — ده ضعف واضح في الزخم الصاعد.'
          : 'حركة عرضية قبل النموذج، وركّز على شكل التذبذب واتجاهه.';
    } else if (p.cat === 'continuation') {
      trend = 'النموذج بيظهر في نص اتجاه قائم: اندفاعة أولى واضحة، بعدها منطقة راحة/تصحيح صغيرة، وبعدها استكمال في نفس الاتجاه.';
    } else if (p.cat === 'gap') {
      trend = 'لاحظ الفجوة نفسها: منطقة سعرية اتخطت من غير تداول بينها وبين الشمعة اللي قبلها — ده انعكاس مباشر لقوة ' + dirWord + '.';
    } else {
      trend = 'ركّز على الحدود اللي السعر بيتحرك بينها، وازاي المسافة بين الحدين بتضيق أو تتسع مع الوقت.';
    }
    return [
      {
        t: 'قراءة الشموع خطوة بخطوة',
        html: `<p>الشمعة الخضراء = الإغلاق أعلى من الافتتاح (${'ضغط شراء'})، والشمعة الحمراء = الإغلاق أقل من الافتتاح (ضغط بيع). الذيول الطويلة بتوضح رفض سعري عند مستوى معين.</p><ul><li>${esc(trend)}</li><li>الحلقة الذهبية النابضة = مؤشر الرسم الحي اللي بيمشي شمعة بشمعة ويوضح مكان تكوّن النموذج لحظة بلحظة.</li><li>كل ما الشموع بتترسم، تابع القمم والقيعان: هل بتسجل مستويات أعلى ولا أقل؟</li><li>الذيول الطويلة فوق القمم = محاولات صعود فاشلة (بائعين)، والذيول تحت القيعان = محاولات هبوط فاشلة (مشترين).</li></ul>`,
      },
      {
        t: 'إشارة التأكيد والكسر',
        html: `<p>${esc(p.confirm)}</p><p style="margin-top:6px">الخط المتقطع على الرسم هو المستوى المهم، والنقطة المتحركة بتظهر لحظة ما الشموع توصل له وتخترقه — قبل كده أي حركة تعتبر غير مؤكدة.</p>`,
      },
      {
        t: 'نقطة الدخول المقترحة',
        html: `<p>${esc(p.entry)}</p><p style="margin-top:6px">الأفضل دايمًا انتظار الشمعة المكسورة تقفل، وبعدها إعادة الاختبار، بدل الدخول المتسرع وقت اللمسة الأولى.</p>`,
      },
    ];
  }

  function patternExplainHtml(p) {
    const tone = p.bias === 'bear' ? 'bear' : p.bias === 'bull' ? 'bull' : 'neutral';
    const dir = p.bias === 'bear' ? 'هابط' : p.bias === 'bull' ? 'صاعد' : 'حيادي';
    const steps = patternReadingSteps(p);
    let html = `<p class="pattern-explain__lead"><b>فكرة النموذج:</b> ${esc(p.idea)}</p>`;
    html += '<ol class="pattern-steps">';
    html += `<li class="pattern-step"><span class="pattern-step__num">1</span><div class="pattern-step__body"><h4>تكوّن النموذج على الشارت</h4><p>${esc(p.idea)}</p></div></li>`;
    steps.forEach((s, i) => {
      html += `<li class="pattern-step"><span class="pattern-step__num">${i + 2}</span><div class="pattern-step__body"><h4>${esc(s.t)}</h4>${s.html}</div></li>`;
    });
    const stopStep = steps.length + 2;
    html += `<li class="pattern-step"><span class="pattern-step__num">${stopStep}</span><div class="pattern-step__body"><h4>نقاط التداول التعليمية وإدارة المخاطر</h4><ul><li><b>الدخول المثالي (Ideal Entry):</b> ${esc(p.entry)} — الخط الذهبي المتقطع على الرسم بيحدد منطقة الدخول بعد تأكيد الإشارة.</li><li><b>وقف الخسارة المثالي (Ideal Stop):</b> ${esc(p.stop)} — الخط الأحمر المتقطع بيوضح مكانه التقريبي.</li><li><b>الأهداف (Target 1 / Target 2):</b> ${esc(p.goal)} — الخطين الأخضرين بيوضحوا هدف أولي سريع (Target 1) وهدف ممتد (Target 2)، والسهم الصلب بيوضح اتجاه السعر المتوقع.</li><li>حدد حجم المركز بحيث الخسارة عند ضرب وقف الخسارة متتعداش نسبة ثابتة من حسابك (مثلاً 1–2% للمبتدئين).</li><li>نسبة المخاطرة للعائد لازم تكون منطقية (الهدف أكبر من المخاطرة على الأقل 1.5–2 مرة).</li></ul></div></li>`;
    html += `<li class="pattern-step"><span class="pattern-step__num">${stopStep + 1}</span><div class="pattern-step__body"><h4>تنويه تعليمي</h4><p>النموذج ده رسم تعليمي مبسّط مش نموذج حقيقي من السوق، والاتجاه <span class="pt-${tone}">${esc(dir)}</span>. أي تطبيق يكون على الحساب التدريبي للتعلّم فقط، ومفيش ضمان لأي نتيجة على حساب حقيقي.</p></div></li>`;
    html += '</ol>';
    html += `<p class="pattern-disclaimer"><b>تنويه:</b> المحتوى دا تعليمي داخل منصة BallourTrade ومش توصية تداول ولا دعوة للشراء/البيع. الأسواق فيها مخاطر عالية، والتداول الحقيقي ممكن يخسّر رأس المال — استخدم الحساب التجريبي للتدريب.</p>`;
    return html;
  }

  function openPatternViewer(p, preferredMode) {
    const modal = $('#pattern-modal');
    if (!modal || !p) return;
    const v = patternView;
    if (v.raf) { cancelAnimationFrame(v.raf); v.raf = 0; }
    v.p = p;
    v.candles = buildPatternCandles(p);
    v.revealed = 0;
    v.speed = 1;
    v.last = 0;
    const tone = p.bias === 'bear' ? 'bear' : p.bias === 'bull' ? 'bull' : 'neutral';
    const status = p.bias === 'bear' ? 'هابط' : p.bias === 'neutral' ? 'حيادي' : 'صاعد';
    setText('#pattern-title', p.name);
    setText('#pattern-sub', `${GUIDE_CAT_LABEL[p.cat] || 'نموذج'}${p.sub ? ' · ' + p.sub : ''} · الاتجاه ${status} · رسم متحرك بالشموع اليابانية`);
    const badge = $('#pattern-badge');
    if (badge) { badge.textContent = status; badge.setAttribute('data-tone', tone); }
    setText('#pattern-tag', GUIDE_CAT_LABEL[p.cat] || 'نموذج');
    const legend = $('#pattern-legend');
    if (legend) {
      const items = [
        { dot: '#0ecb81', label: 'شمعة صاعدة' },
        { dot: '#f6465d', label: 'شمعة هابطة' },
        { line: true, color: PATTERN_CANDLE_COLOR[p.bias] || PATTERN_CANDLE_COLOR.neutral, label: 'المستوى / خط النموذج' },
        { line: true, color: '#f0b90b', label: 'الدخول المثالي (Ideal Entry)' },
        { line: true, color: '#f6465d', label: 'وقف الخسارة (Ideal Stop)' },
        { line: true, color: '#0ecb81', label: 'الأهداف (Target 1 / Target 2)' },
        { dot: PATTERN_CANDLE_COLOR[p.bias] || PATTERN_CANDLE_COLOR.neutral, label: p.bias === 'bear' ? 'نقطة الكسر' : 'نقطة الاختراق/التأكيد' },
      ];
      legend.innerHTML = items.map((it) => `<span class="pattern-legend__item">${it.line ? `<span class="pattern-legend__dot pattern-legend__dot--line" style="color:${it.color}"></span>` : `<span class="pattern-legend__dot" style="background:${it.dot}"></span>`}${esc(it.label)}</span>`).join('');
    }
    const explain = $('#pattern-explain');
    if (explain) explain.innerHTML = patternExplainHtml(p);
    modal.querySelectorAll('[data-pattern-speed]').forEach((b) => b.classList.toggle('is-active', b.getAttribute('data-pattern-speed') === '1'));
    setText('#pattern-progress', patternProgressText(0, v.candles.length));
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    const body = $('#pattern-body');
    if (body) body.scrollTop = 0;
    preparePractical(p);
    prepareTraining(p);
    loadTrainingStatus();
    if (preferredMode) v.mode = preferredMode;
    setPatternMode(v.mode || 'schematic', { animate: true });
  }

  function closePatternViewer() {
    const v = patternView;
    if (v.raf) { cancelAnimationFrame(v.raf); v.raf = 0; }
    v.playing = false;
    v.p = null;
    stopPracticalAnim();
    stopPracticalSteps();
    practicalView.p = null;
    stopTrainingAnim();
    trainingView.p = null;
    const modal = $('#pattern-modal');
    if (modal) modal.hidden = true;
    const guide = $('#guide-modal');
    document.body.style.overflow = guide && !guide.hidden ? 'hidden' : '';
  }

  function bindPatternViewer() {
    const modal = $('#pattern-modal');
    if (!modal) return;
    const close = $('#pattern-close');
    if (close) close.addEventListener('click', closePatternViewer);
    modal.querySelectorAll('[data-pattern-close]').forEach((n) => n.addEventListener('click', closePatternViewer));
    const play = $('#pattern-play');
    if (play) play.addEventListener('click', () => {
      const v = patternView;
      if (!v.p) return;
      if (v.playing) {
        v.playing = false;
        if (v.raf) { cancelAnimationFrame(v.raf); v.raf = 0; }
        drawPattern(performance.now());
      } else {
        if (v.revealed >= v.candles.length) v.revealed = 0;
        startPatternAnim();
      }
      setPatternPlayUi();
    });
    const replay = $('#pattern-replay');
    if (replay) replay.addEventListener('click', () => {
      const v = patternView;
      if (!v.p) return;
      v.revealed = 0;
      setText('#pattern-progress', patternProgressText(0, v.candles.length));
      startPatternAnim();
    });
    modal.querySelectorAll('[data-pattern-speed]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = Number(btn.getAttribute('data-pattern-speed')) || 1;
        patternView.speed = val;
        modal.querySelectorAll('[data-pattern-speed]').forEach((b) => b.classList.toggle('is-active', b === btn));
      });
    });
    modal.querySelectorAll('[data-pattern-mode]').forEach((btn) => {
      btn.addEventListener('click', () => setPatternMode(btn.getAttribute('data-pattern-mode') || 'schematic', { animate: true }));
    });
    bindPracticalControls();
    bindTrainingControls();
    const demo = $('#pattern-demo');
    if (demo) demo.addEventListener('click', () => {
      const pattern = patternView.p;
      const side = pattern && pattern.bias === 'bear' ? 'sell' : 'buy';
      closePatternViewer();
      const guide = $('#guide-modal');
      if (guide && !guide.hidden) closeGuide();
      window.setTimeout(() => {
        if (window.PulseTrade) {
          window.PulseTrade.open('crypto:bitcoin');
          if (typeof window.PulseTrade.setSide === 'function') window.PulseTrade.setSide(side);
        } else {
          startHeroSimulation();
        }
      }, 80);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modal.hidden) { e.stopPropagation(); closePatternViewer(); }
    }, true);
    window.addEventListener('resize', () => {
      if (modal.hidden || !patternView.p) return;
      if (patternView.mode === 'practical') drawPractical(performance.now());
      else if (patternView.mode === 'training') drawTraining(performance.now());
      else drawPattern(performance.now());
    });
  }

  /* ------------------------------ تحليل عملي / سيناريو شارت ------------------------------ */
  /* الشارت بيعرض النموذج كامل من أول خطوة — الخطوات بتكشف المستوى والكسر والخطة بدل إخفاء الشموع */
  const PRACTICAL_STEP_FRACTIONS = [1, 1, 1, 1, 1];
  const practicalView = {
    p: null,
    candles: [],
    scenario: 'buy',
    revealed: 0,
    step: 1,
    autoTimer: 0,
    playing: false,
    speed: 1,
    raf: 0,
    last: 0,
    show: { zones: true, trend: true, markers: true, plan: true },
  };

  function preparePractical(p) {
    const v = practicalView;
    v.p = p;
    v.candles = buildPatternCandles(p);
    v.scenario = p && p.bias === 'bear' ? 'sell' : 'buy';
    v.step = 1;
    v.revealed = Math.max(4, Math.round(v.candles.length * PRACTICAL_STEP_FRACTIONS[0])) - 1;
    v.last = 0;
    v.playing = false;
    v.speed = 1;
    stopPracticalSteps();
    if (v.raf) { cancelAnimationFrame(v.raf); v.raf = 0; }
  }

  function practicalXIndex(xv) {
    const n = practicalView.candles.length;
    if (!n) return 0;
    return patternClamp(((xv - 3) / 94) * (n - 1), 0, n - 1);
  }

  function practicalStopY(p) {
    const mIdx = Math.round(practicalXIndex((p.marker || [90, 50])[0]));
    const upto = practicalView.candles.slice(0, Math.max(1, mIdx + 1));
    if (!upto.length) return p.bias === 'bear' ? 80 : 20;
    if (p.bias === 'bear') {
      return patternClamp(Math.max.apply(null, upto.map((c) => c.h)) + 3, 4, 99);
    }
    return patternClamp(Math.min.apply(null, upto.map((c) => c.l)) - 3, 1, 96);
  }

  // حماية تعليمية: الهدف لازم يكون أكبر من المخاطرة (R:R ≥ 1.5) وإلا نوسّع الهدف أو نقرّب الوقف
  function guardRiskReward(entry, stop, target, dir) {
    let st = patternClamp(stop, 2, 98);
    let tg = patternClamp(target, 4, 96);
    let risk = Math.max(0.5, Math.abs(entry - st));
    let rr = Math.abs(tg - entry) / risk;
    if (rr < 1.5) {
      const room = dir > 0 ? 96 - entry : entry - 4;
      const maxRisk = Math.max(1, Math.min(risk, room / 2));
      if (maxRisk < risk) {
        risk = maxRisk;
        st = patternClamp(entry - dir * risk, 2, 98);
      }
      tg = patternClamp(entry + dir * risk * 2, 4, 96);
      rr = Math.abs(tg - entry) / Math.max(0.5, Math.abs(entry - st));
    }
    return { stop: st, target: tg, rr };
  }

  function practicalPlan(p) {
    const marker = p.marker || [92, 50];
    const levelY = (p.levels && p.levels.length) ? p.levels[0].y : marker[1];
    const entry = patternClamp(levelY, 8, 92);
    const sc = practicalView.scenario;
    const dir = sc === 'buy' ? 1 : -1;
    const sameBias = sc === (p.bias === 'bear' ? 'sell' : 'buy');
    const pts = Array.isArray(p.price) ? p.price : [];
    const values = pts.length ? pts.map((pt) => pt[1]) : [entry];
    const top = Math.max.apply(null, values.concat([entry]));
    const bottom = Math.min.apply(null, values.concat([entry]));
    let height = p.bias === 'bull' ? levelY - bottom : top - levelY;
    if (!(height > 2)) height = 14;
    height = patternClamp(height, 8, 34);
    /* الوقف خلف آخر قمة/قاع قبل الكسر — مش خلف أعلى نقطة في النموذج كله */
    const breakoutX = practicalBreakoutX(p, levelY, dir);
    const { peaks, valleys } = practicalPivots(p);
    let risk;
    if (dir < 0) {
      const before = peaks.filter((pt) => pt.x < breakoutX + 1);
      risk = before.length ? (before[before.length - 1].y + 2) - entry : height * 0.45;
    } else {
      const before = valleys.filter((pt) => pt.x < breakoutX + 1);
      risk = before.length ? entry - (before[before.length - 1].y - 2) : height * 0.45;
    }
    if (!(risk > 1)) risk = height * 0.45;
    risk = patternClamp(risk, 4, 22);
    const stop = patternClamp(entry - dir * risk, 2, 98);
    let target = sameBias && p.target && (p.target[3] - entry) * dir > 4
      ? p.target[3]
      : entry + dir * Math.max(height, risk * 1.6);
    const guarded = guardRiskReward(entry, stop, target, dir);
    return { entry, target: guarded.target, stop: guarded.stop, dir, rr: guarded.rr };
  }

  /* شرح عملي متسلسل: كل خطوة بتكشف جزء من الشارت مع نص قصير ومباشر */
  function practicalStepList(p, plan) {
    const up = practicalView.scenario === 'buy';
    return [
      {
        tag: 'الاتجاه',
        short: 'الاتجاه',
        title: 'الهيكل الفني والاتجاه',
        text: `ابدأ من الصورة الكبيرة: الشموع بترسم نموذج «${p.name}» ${up ? 'بعد اتجاه هابط وبداية تحوّل للصعود' : 'بعد اتجاه صاعد وبداية تحوّل للهبوط'}. التسميات الذهبية على الشارت بتحدد أجزاء النموذج نفسه (كتف أيسر/رأس/كتف أيمن في الرأس والكتفين، أو قمم/قيعان في النماذج المزدوجة والثلاثية، أو السارية والعلم في النماذج الاستمرارية) عشان تشوف الهيكل قبل أي قرار.`,
        reveal: 0.5,
      },
      {
        tag: 'المستوى الحاسم',
        short: 'المستوى',
        title: 'خط العنق / حد النموذج · Neckline',
        text: `الخط المتقطع هو ${practicalLevelLabel(p, (p.levels && p.levels[0]) || {}, 0)} — المستوى اللي بيتحدد عليه الكسر. في النماذج الانعكاسية زي الرأس والكتفين هو خط العنق اللي بيربط قيعان الكتفين، وفي النماذج الاستمرارية هو حد النموذج (علم/مثلث/مستطيل). الكسر لازم بإغلاق شمعة خارج المستوى، وبعده بنستنى إعادة الاختبار قبل الدخول.`,
        reveal: 0.66,
      },
      {
        tag: 'الكسر',
        short: 'الكسر',
        title: 'الكسر وإعادة الاختبار · Breakout / Retest',
        text: `${p.confirm || 'الإشارة بتتأكد بإغلاق شمعة خارج المستوى.'} الكسر لازم بإغلاق شمعة خارج المستوى مش مجرد لمسة، وبعده بنستنى عودة السعر للمستوى المكسور (Retest) للتأكد إنه اتحول لدعم/مقاومة قبل الدخول. لو السعر رجع جوه المستوى وأغلق عكسه، الإشارة بتتلغي.`,
        reveal: 0.8,
      },
      {
        tag: 'الخطة',
        short: 'الخطة',
        title: 'الدخول والوقف والهدف · Entry / Stop / Target',
        text: `الدخول Entry عند مستوى ${plan.entry.toFixed(0)} بعد التأكيد. الوقف Stop عند ${plan.stop.toFixed(0)} — خلف آخر قمة/قاع بيحمي سيناريو الصفقة. الهدف Target عند ${plan.target.toFixed(0)} — عند أول منطقة معارضة أو بمسافة النموذج من نقطة الكسر.`,
        rule: [`الدخول ${plan.entry.toFixed(0)}`, `الوقف ${plan.stop.toFixed(0)}`, `الهدف ${plan.target.toFixed(0)}`, `R:R ≈ 1 : ${plan.rr.toFixed(1)}`],
        reveal: 0.9,
      },
      {
        tag: 'الإدارة',
        short: 'التنفيذ',
        title: 'التنفيذ وإدارة المخاطر',
        text: 'ادخل بعد التأكيد مش أثناء الحركة، وخلّي أقصى خسارة عند الوقف في حدود 1–2% من رصيد الحساب التجريبي. الهدف لازم يكون أكبر من المخاطرة (R:R من 1.5 لـ 2 على الأقل). السهم على الشارت بيوضح الحركة المتوقعة بعد اكتمال السيناريو.',
        reveal: 1,
      },
    ];
  }

  function practicalStepReveal(step) {
    const v = practicalView;
    const n = v.candles.length;
    const frac = PRACTICAL_STEP_FRACTIONS[patternClamp(step, 1, PRACTICAL_STEP_FRACTIONS.length) - 1] || 1;
    return Math.max(4, Math.min(n, Math.round(n * frac))) - 1;
  }

  function goPracticalStep(step) {
    const v = practicalView;
    if (!v.p) return;
    v.step = patternClamp(Math.round(Number(step) || 1), 1, PRACTICAL_STEP_FRACTIONS.length);
    v.revealed = practicalStepReveal(v.step);
    syncPracticalStepUi();
    if (patternView.mode === 'practical') drawPractical(performance.now());
  }

  function syncPracticalStepUi() {
    const v = practicalView;
    const p = v.p;
    if (!p) return;
    const list = practicalStepList(p, practicalPlan(p));
    const step = v.step;
    const item = list[step - 1];
    setText('#practical-step-count', `الخطوة \u2066${step}/${list.length}\u2069`);
    const dots = $('#practical-step-dots');
    if (dots) {
      dots.innerHTML = list.map((s, i) => `<button type="button" class="step-dot${i + 1 < step ? ' is-done' : i + 1 === step ? ' is-active' : ''}" data-practical-step="${i + 1}" aria-label="الخطوة ${i + 1} من ${list.length}" title="${esc(s.short)}"></button>`).join('');
    }
    setText('#practical-step-pill', `الخطوة \u2066${step}/${list.length}\u2069 · ${item.short}`);
    const card = $('#practical-step-card');
    if (card) {
      card.innerHTML = `
        <div class="step-card__head">
          <span class="step-card__num">${step}</span>
          <b>${esc(item.title)}</b>
          <span class="step-card__tag">${esc(item.tag)}</span>
        </div>
        <p>${esc(item.text)}</p>
        ${item.rule ? `<div class="step-card__rule">${item.rule.map((r) => `<span>${esc(r)}</span>`).join('')}</div>` : ''}`;
    }
    const prev = $('#practical-prev');
    if (prev) prev.disabled = step <= 1;
    const next = $('#practical-next');
    if (next) next.disabled = step >= list.length;
    const auto = $('#practical-auto');
    if (auto) {
      auto.classList.toggle('is-on', !!v.autoTimer);
      auto.innerHTML = v.autoTimer
        ? '<span aria-hidden="true">❚❚</span> إيقاف التشغيل التلقائي'
        : '<span aria-hidden="true">▶</span> تشغيل الخطوات تلقائياً';
    }
    const planEl = $('#practical-plan');
    if (planEl) planEl.hidden = step < 4;
  }

  function startPracticalSteps() {
    const v = practicalView;
    if (!v.p) return;
    stopPracticalSteps();
    if (v.step >= PRACTICAL_STEP_FRACTIONS.length) goPracticalStep(1);
    v.autoTimer = window.setInterval(() => {
      if (!v.p || patternView.mode !== 'practical') { stopPracticalSteps(); return; }
      if (v.step >= PRACTICAL_STEP_FRACTIONS.length) { stopPracticalSteps(); return; }
      goPracticalStep(v.step + 1);
    }, 2600);
    syncPracticalStepUi();
  }

  function stopPracticalSteps() {
    const v = practicalView;
    if (v.autoTimer) { window.clearInterval(v.autoTimer); v.autoTimer = 0; }
    syncPracticalStepUi();
  }

  function practicalBreakoutX(p, levelY, dir) {
    const cs = practicalView.candles;
    const marker = p.marker || [90, 50];
    if (!cs.length) return marker[0];
    const from = Math.max(2, Math.round(practicalXIndex(p.levels && p.levels.length ? p.levels[0].x1 : 8)));
    for (let i = from + 1; i < cs.length; i += 1) {
      const prev = cs[i - 1].c;
      const cur = cs[i].c;
      if (dir > 0 && prev <= levelY && cur > levelY) return cs[i].x;
      if (dir < 0 && prev >= levelY && cur < levelY) return cs[i].x;
    }
    return patternClamp(marker[0], 20, 92);
  }

  function practicalZones(p, plan) {
    const m = p.marker || [88, 50];
    const zones = [];
    (p.levels || []).forEach((lv) => {
      zones.push({
        x1: lv.x1,
        x2: lv.x2,
        lo: patternClamp(lv.y - 3.4, 2, 95),
        hi: patternClamp(lv.y + 3.4, 5, 98),
        tone: lv.tone || (p.bias === 'bear' ? 'bear' : 'bull'),
      });
    });
    if (!zones.length) {
      zones.push({
        x1: 4, x2: patternClamp(m[0] - 4, 20, 90),
        lo: patternClamp(plan.entry - 13, 2, 90),
        hi: patternClamp(plan.entry - 6, 5, 95),
        tone: 'bull',
      });
      zones.push({
        x1: patternClamp(m[0], 20, 80), x2: 98,
        lo: patternClamp(plan.target - 4.5, 2, 92),
        hi: patternClamp(plan.target + 4.5, 5, 98),
        tone: plan.dir > 0 ? 'bear' : 'bull',
      });
    }
    return zones;
  }

  /* قمم وقيعان النموذج المستخرجة من مسار السعر — أساس التسميات والخطوط الفنية */
  function practicalPivots(p) {
    const pts = (p && p.price) || [];
    const peaks = [];
    const valleys = [];
    for (let i = 1; i < pts.length - 1; i += 1) {
      const y = pts[i][1];
      if (y >= pts[i - 1][1] && y >= pts[i + 1][1]) peaks.push({ x: pts[i][0], y, i });
      if (y <= pts[i - 1][1] && y <= pts[i + 1][1]) valleys.push({ x: pts[i][0], y, i });
    }
    return { peaks, valleys };
  }

  function practicalLevelLabel(p, lv, i) {
    const id = String((p && p.id) || '');
    if (lv && lv.label) return lv.label;
    if (id === 'cup-handle' || id === 'inv-cup-handle') return 'حافة الكوب · Rim';
    if (id === 'rectangle') return i === 0 ? 'المقاومة · Resistance' : 'الدعم · Support';
    if (p.cat === 'gap') return 'الفجوة · Gap';
    if (id.indexOf('flag') !== -1 || id.indexOf('pennant') !== -1) return i === 0 ? 'الحد العلوي للعلم' : 'الحد السفلي للعلم';
    if (p.cat === 'wedge') return i === 0 ? 'الحد العلوي · Upper' : 'الحد السفلي · Lower';
    if (p.cat === 'reversal' || p.cat === 'continuation') return 'خط العنق · Neckline';
    return 'المستوى المكسور';
  }

  /* تسميات وهندسة النموذج الحقيقية: كتف/رأس، قمم مزدوجة، سارية/علم، أضلاع مثلث... */
  function practicalStructure(p) {
    const labels = [];
    const lines = [];
    if (!p || !Array.isArray(p.price) || p.price.length < 3) return { labels, lines };
    const id = String(p.id || '');
    const { peaks, valleys } = practicalPivots(p);
    const above = p.bias !== 'bull';
    const push = (pt, text, place) => {
      if (!pt) return;
      labels.push({ x: pt.x, y: pt.y, text, place: place || (above ? 'above' : 'below') });
    };
    const byX = (a, b) => a.x - b.x;
    const topN = (arr, n) => arr.slice().sort((a, b) => b.y - a.y).slice(0, n).sort(byX);
    const lowN = (arr, n) => arr.slice().sort((a, b) => a.y - b.y).slice(0, n).sort(byX);

    if (id === 'hs-top' || id === 'hs-bottom') {
      const set = id === 'hs-top' ? topN(peaks, 3) : lowN(valleys, 3);
      if (set.length === 3) {
        const extreme = id === 'hs-top'
          ? set.reduce((a, b) => (a.y > b.y ? a : b))
          : set.reduce((a, b) => (a.y < b.y ? a : b));
        set.forEach((pt, idx) => {
          let name;
          if (pt === extreme) name = 'الرأس · Head';
          else if (idx === 0) name = 'كتف أيسر · LS';
          else name = 'كتف أيمن · RS';
          push(pt, name, id === 'hs-top' ? 'above' : 'below');
        });
      }
    } else if (id === 'double-top' || id === 'double-bottom') {
      const set = id === 'double-top' ? topN(peaks, 2) : lowN(valleys, 2);
      const word = id === 'double-top' ? 'قمة' : 'قاع';
      set.forEach((pt, idx) => push(pt, `${word} ${idx + 1}`, id === 'double-top' ? 'above' : 'below'));
    } else if (id === 'triple-top' || id === 'triple-bottom') {
      const set = id === 'triple-top' ? topN(peaks, 3) : lowN(valleys, 3);
      const word = id === 'triple-top' ? 'قمة' : 'قاع';
      set.forEach((pt, idx) => push(pt, `${word} ${idx + 1}`, id === 'triple-top' ? 'above' : 'below'));
    } else if (id === 'cup-handle' || id === 'inv-cup-handle') {
      const isTop = id === 'inv-cup-handle';
      const cup = p.price.reduce((a, b) => ((isTop ? b[1] > a[1] : b[1] < a[1]) ? b : a));
      push({ x: cup[0], y: cup[1] }, isTop ? 'الكوب المقلوب' : 'الكوب · Cup', isTop ? 'above' : 'below');
      const handle = (isTop ? peaks : valleys).filter((pt) => pt.x > 60);
      if (handle.length) push(handle[handle.length - 1], 'العروة · Handle', isTop ? 'above' : 'below');
    } else if (id.indexOf('flag') !== -1 || id.indexOf('pennant') !== -1) {
      const bull = p.bias === 'bull';
      const imp = p.price.reduce((a, b) => ((bull ? b[1] > a[1] : b[1] < a[1]) ? b : a));
      push({ x: imp[0], y: imp[1] }, 'السارية · Pole', bull ? 'above' : 'below');
      const mid = p.price[Math.floor(p.price.length / 2)];
      push({ x: mid[0], y: mid[1] }, id.indexOf('pennant') !== -1 ? 'الراية · Pennant' : 'العلم · Flag', bull ? 'below' : 'above');
    } else if (id.indexOf('triangle') !== -1 || p.cat === 'wedge') {
      if (peaks.length >= 2) {
        const a = peaks[0];
        const b = peaks[peaks.length - 1];
        lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, label: 'الحد العلوي · Upper' });
      }
      if (valleys.length >= 2) {
        const a = valleys[0];
        const b = valleys[valleys.length - 1];
        lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, label: 'الحد السفلي · Lower' });
      }
    } else if (id === 'bump-run') {
      push(topN(peaks, 1)[0], 'الطفرة · Bump', 'above');
      const base = p.price.filter((pt) => pt[0] >= 62);
      if (base.length) push({ x: base[0][0], y: base[0][1] }, 'البساط · Base', 'below');
    } else if (id === 'adam-eve') {
      lowN(valleys, 2).sort(byX).forEach((pt, idx) => push(pt, idx === 0 ? 'آدم · Adam' : 'حواء · Eve', 'below'));
    } else if (id.indexOf('diamond') !== -1) {
      const mid = p.price[Math.floor(p.price.length / 2)];
      push({ x: mid[0], y: mid[1] }, 'الماسة · Diamond', 'above');
    } else if (id.indexOf('rounding') !== -1) {
      push(p.bias === 'bear' ? topN(peaks, 1)[0] : lowN(valleys, 1)[0], 'القوس · Arc', p.bias === 'bear' ? 'above' : 'below');
    } else if (id === 'island-rev') {
      push(topN(peaks, 1)[0], 'الجزيرة · Island', 'above');
    } else if (id === 'measured-move') {
      topN(peaks, 2).forEach((pt, idx) => push(pt, idx === 0 ? 'الحركة 1' : 'الحركة 2', 'above'));
    }
    return { labels, lines };
  }

  function setPracticalPlayUi() {
    const v = practicalView;
    const text = $('#practical-play-text');
    const icon = $('#practical-play-icon');
    if (text) text.textContent = v.playing ? 'Pause' : 'Play';
    if (icon) icon.textContent = v.playing ? '❚❚' : '▶';
  }

  function practicalPlanHtml(plan) {
    const chips = [
      ['الدخول', plan.entry.toFixed(1), 'entry'],
      ['الوقف', plan.stop.toFixed(1), 'stop'],
      ['الهدف', plan.target.toFixed(1), 'target'],
      ['عائد/مخاطرة', `≈ 1 : ${plan.rr.toFixed(1)}`, 'rr'],
    ];
    return chips.map((c) => `<div class="analysis-chip analysis-chip--${c[2]}"><span>${c[0]}</span><b>${c[1]}</b></div>`).join('');
  }

  function practicalLegendHtml(p) {
    const levelColor = PATTERN_CANDLE_COLOR[(p && p.bias) || 'neutral'] || PATTERN_CANDLE_COLOR.neutral;
    const items = [
      { dot: '#0ecb81', label: 'شمعة صاعدة' },
      { dot: '#f6465d', label: 'شمعة هابطة' },
      { line: true, color: 'rgba(77,157,255,0.9)', label: 'أضلاع النموذج (مثلث/وتد/قناة)' },
      { line: true, color: levelColor, label: 'خط العنق / المستوى الفني' },
      { dot: '#f0b90b', label: 'تسميات أجزاء النموذج' },
      { line: true, color: '#f0b90b', label: 'Entry' },
      { line: true, color: '#f6465d', label: 'Stop' },
      { line: true, color: '#0ecb81', label: 'Target' },
    ];
    return items.map((it) => `<span class="pattern-legend__item">${it.line ? `<span class="pattern-legend__dot pattern-legend__dot--line" style="color:${it.color}"></span>` : `<span class="pattern-legend__dot" style="background:${it.dot}"></span>`}${esc(it.label)}</span>`).join('');
  }

  function practicalExplainHtml(p, plan) {
    const buy = practicalView.scenario === 'buy';
    const act = buy ? 'الشراء (Buy)' : 'البيع (Sell)';
    const tone = p.bias === 'bear' ? 'هابط' : p.bias === 'bull' ? 'صاعد' : 'حيادي';
    const steps = [
      {
        t: 'تكوّن النموذج خطوة بخطوة',
        html: `<p>${esc(p.idea || '')}</p><p style="margin-top:6px">الشموع بتترسم شمعة ورا شمعة على شارت داكن تعليمي (الإطار H1) — راقب القمم والقيعان والزخم مع كل شمعة جديدة.</p>`,
      },
      {
        t: 'المنطقة المهمة (Zone)',
        html: `<p>${esc(p.confirm || '')}</p><p style="margin-top:6px">المناطق المظللة على الشارت هي نطاقات دعم/طلب أو عرض/مقاومة — السعر بيعيد اختبارها قبل ما يقرر يكمل أو يرتد. المستوى اللي بيتكسر ويتم اختباره تاني بيغيّر وظيفته (مقاومة بتتحول دعم والعكس).</p>`,
      },
      {
        t: `متى يكون القرار ${act}؟`,
        html: `<ul><li><b>Breakout:</b> إغلاق شمعة خارج حدود النموذج/المستوى المهم — مش مجرد لمسة.</li><li><b>Retest:</b> عودة السعر للمستوى المكسور وإعادة اختباره من الجهة الجديدة.</li><li><b>تأكيد:</b> الدخول بعد تأكيد الكسر وإعادة الاختبار، مش أثناء الحركة نفسها. لو السعر رجع جوه المستوى وأغلق عكسه — الإشارة اتلغت.</li></ul>`,
      },
      {
        t: 'خطة الصفقة التعليمية',
        html: `<ul><li><b>Entry:</b> ${plan.entry.toFixed(1)} (مستوى تعليمي) — ${esc(p.entry || 'بعد تأكيد الإشارة')}</li><li><b>Stop:</b> ${plan.stop.toFixed(1)} — ${esc(p.stop || 'خلف أقرب قمة/قاع يحمي سيناريو الصفقة')}</li><li><b>Target:</b> ${plan.target.toFixed(1)} — ${esc(p.goal || 'عند أول منطقة معارضة في اتجاه الصفقة')}</li><li><b>Risk/Reward:</b> ≈ 1 : ${plan.rr.toFixed(1)} — قارِن مسافة الهدف بمسافة الوقف قبل أي دخول تجريبي.</li><li><b>حجم المركز:</b> خلّي أقصى خسارة عند الوقف 1–2% من رصيد الحساب التجريبي.</li></ul>`,
      },
      {
        t: 'إدارة المخاطر وتنويه',
        html: `<p>النموذج ده رسم تعليمي مش سعر حقيقي، والاتجاه العام للنموذج <b>${esc(tone)}</b>. أي تطبيق يكون على الحساب التدريبي للتعلّم فقط — مفيش توصية تداول ولا ضمان لأي نتيجة.</p>`,
      },
    ];
    let html = `<p class="pattern-explain__lead"><b>الوضع العملي:</b> شارت شموع داكن بتكوّن متدرج + قناة سعرية + مناطق مظللة، وعلامات <b>Breakout / Retest / Entry / Target / Stop</b> لتوضيح سيناريو ${act} خطوة بخطوة.</p>`;
    html += '<ol class="pattern-steps">';
    steps.forEach((s, i) => {
      html += `<li class="pattern-step"><span class="pattern-step__num">${i + 1}</span><div class="pattern-step__body"><h4>${esc(s.t)}</h4>${s.html}</div></li>`;
    });
    html += '</ol>';
    html += `<p class="pattern-disclaimer"><b>تنويه تعليمي:</b> الشارت والسيناريو هنا توضيحيان بالكامل داخل منصة BallourTrade — مش توصية تداول ولا دعوة للشراء أو البيع، والأسعار تعليمية وليست أسعاراً حقيقية. التداول الحقيقي فيه مخاطر عالية ممكن تخسّر رأس المال، والتدريب على الحساب التدريبي.</p>`;
    return html;
  }

  function syncPracticalUi() {
    const v = practicalView;
    const p = v.p;
    if (!p) return;
    const plan = practicalPlan(p);
    const buy = v.scenario === 'buy';
    setText('#practical-name', p.name);
    setText('#practical-sub', `${GUIDE_CAT_LABEL[p.cat] || 'نموذج'} · إطار تعليمي H1 · اتجاه ${p.bias === 'bear' ? 'هابط' : p.bias === 'bull' ? 'صاعد' : 'حيادي'}`);
    const badge = $('#practical-badge');
    if (badge) {
      badge.textContent = buy ? 'Buy شراء' : 'Sell بيع';
      badge.setAttribute('data-tone', buy ? 'bull' : 'bear');
    }
    const modal = $('#pattern-modal');
    if (modal) {
      modal.querySelectorAll('[data-practical-scenario]').forEach((b) => b.classList.toggle('is-active', b.getAttribute('data-practical-scenario') === v.scenario));
      modal.querySelectorAll('[data-practical-speed]').forEach((b) => b.classList.toggle('is-active', Number(b.getAttribute('data-practical-speed')) === v.speed));
    }
    const legend = $('#practical-legend');
    if (legend) legend.innerHTML = practicalLegendHtml(p);
    const planEl = $('#practical-plan');
    if (planEl) planEl.innerHTML = practicalPlanHtml(plan);
    const explain = $('#practical-explain');
    if (explain) explain.innerHTML = practicalExplainHtml(p, plan);
    setPracticalPlayUi();
    syncPracticalStepUi();
  }

  function drawPractical(ts) {
    const cv = $('#practical-canvas');
    const v = practicalView;
    if (!cv || !v.p) return;
    const p = v.p;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = cv.getBoundingClientRect();
    const W = Math.max(320, Math.round(rect.width || 900));
    const H = Math.max(200, Math.round(rect.height || (W * 520 / 1120)));
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
    }
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.direction = 'ltr';
    ctx.clearRect(0, 0, W, H);

    const PL = 16, PR = 92, PT = 24, PB = 28;
    const X = (x) => PL + (x / 100) * (W - PL - PR);
    const Y = (y) => (H - PB) - (y / 100) * (H - PT - PB);
    const revealed = v.revealed;
    const plan = practicalPlan(p);
    const bull = '#0ecb81';
    const bear = '#f6465d';
    const dirColor = plan.dir > 0 ? bull : bear;

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    for (let gy = 0; gy <= 4; gy += 1) {
      const y = Y(gy * 25);
      ctx.beginPath(); ctx.moveTo(PL, y); ctx.lineTo(W - PR + 8, y); ctx.stroke();
    }
    for (let gx = 0; gx <= 6; gx += 1) {
      const x = X(gx * (100 / 6));
      ctx.beginPath(); ctx.moveTo(x, PT); ctx.lineTo(x, H - PB); ctx.stroke();
    }

    // تسميات ذكية: بتحاول تفضل جنب خطها وإذا كان فيه تداخل تنزلق لأقرب مكان فاضي
    const labelBoxes = [];
    const drawLabel = (text, x, y, color, align) => {
      ctx.font = '700 11px Cairo, sans-serif';
      const w = ctx.measureText(String(text)).width;
      const boxAt = (yy) => {
        const x1 = align === 'end' ? x - w : align === 'center' ? x - w / 2 : x;
        return { x1, x2: x1 + w, y1: yy - 8, y2: yy + 8 };
      };
      const overlaps = (b) => labelBoxes.some((o) => b.x1 < o.x2 + 2 && o.x1 < b.x2 + 2 && b.y1 < o.y2 + 2 && o.y1 < b.y2 + 2);
      let yy = patternClamp(y, PT + 9, H - PB - 9);
      [0, -17, 17, -34, 34, -51, 51].some((off) => {
        const cand = patternClamp(y + off, PT + 9, H - PB - 9);
        if (!overlaps(boxAt(cand))) { yy = cand; return true; }
        return false;
      });
      labelBoxes.push(boxAt(yy));
      patternCtxLabel(ctx, text, x, yy, color, align);
    };

    const struct = practicalStructure(p);
    const levelMarks = [];

    /* أضلاع المثلث/الوتد/القناة الحقيقية من القمم والقيعان — بدون قنوات انحدار عشوائية */
    if (v.show.trend && (v.step || 1) >= 1 && struct.lines.length) {
      ctx.strokeStyle = 'rgba(77,157,255,0.5)';
      ctx.lineWidth = 1.3;
      ctx.setLineDash([7, 5]);
      struct.lines.forEach((ln) => {
        ctx.beginPath();
        ctx.moveTo(X(ln.x1), Y(ln.y1));
        ctx.lineTo(X(ln.x2), Y(ln.y2));
        ctx.stroke();
      });
      ctx.setLineDash([]);
    }

    /* المستويات الفنية الرقيقة (خط العنق/الدعم/المقاومة) — خط واضح بدل شريط يغطي الشموع */
    if (v.show.zones && (v.step || 1) >= 2) {
      const skipLevels = p.cat === 'wedge' || String(p.id || '').indexOf('triangle') !== -1;
      if (!skipLevels) (p.levels || []).forEach((lv, i) => {
        const tone = lv.tone || p.bias;
        const color = tone === 'bull' ? 'rgba(14,203,129,0.9)' : tone === 'bear' ? 'rgba(246,70,93,0.9)' : 'rgba(154,164,182,0.9)';
        const y = Y(lv.y);
        ctx.fillStyle = tone === 'bull' ? 'rgba(14,203,129,0.06)' : tone === 'bear' ? 'rgba(246,70,93,0.06)' : 'rgba(154,164,182,0.05)';
        ctx.fillRect(X(3), y - 2.4, X(98) - X(3), 4.8);
        ctx.setLineDash([6, 4]);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.3;
        ctx.beginPath(); ctx.moveTo(X(3), y); ctx.lineTo(X(98), y); ctx.stroke();
        ctx.setLineDash([]);
        levelMarks.push({ text: practicalLevelLabel(p, lv, i), x: X(97), y: y - 11, color });
      });
    }

    const n = v.candles.length;
    const spacing = ((W - PL - PR) / Math.max(1, n - 1)) * 0.94;
    const cw = Math.max(3, Math.min(15, spacing * 0.62));
    v.candles.forEach((c, i) => {
      if (i > revealed) return;
      const frac = i <= revealed - 1 ? 1 : patternClamp(revealed - i, 0, 1);
      const up = c.c >= c.o;
      const col = up ? bull : bear;
      const openY = c.o + (c.c - c.o) * frac;
      const hi = Math.max(c.h, Math.max(c.o, openY));
      const lo = Math.min(c.l, Math.min(c.o, openY));
      const x = X(c.x);
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(x, Y(hi)); ctx.lineTo(x, Y(lo)); ctx.stroke();
      const yTop = Y(Math.max(c.o, openY));
      const yBot = Y(Math.min(c.o, openY));
      ctx.globalAlpha = frac < 1 ? 0.9 : 1;
      ctx.fillRect(x - cw / 2, yTop, cw, Math.max(1.5, yBot - yTop));
      ctx.globalAlpha = 1;
    });

    /* تسميات أجزاء النموذج (كتف/رأس/علم/سارية...) — بخط رفيع فوق الشموع */
    if (struct.labels.length) {
      struct.labels.forEach((lab) => {
        if (practicalXIndex(lab.x) > revealed + 0.5) return;
        const px = X(lab.x);
        const py = Y(lab.y);
        const isAbove = lab.place !== 'below';
        const ly = patternClamp(py + (isAbove ? -18 : 18), PT + 9, H - PB - 9);
        ctx.strokeStyle = 'rgba(240,185,11,0.45)';
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(px, isAbove ? ly + 7 : ly - 7);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#f0b90b';
        ctx.beginPath(); ctx.arc(px, py, 2.6, 0, Math.PI * 2); ctx.fill();
        drawLabel(lab.text, px, ly, '#f0b90b', 'center');
      });
    }
    if ((v.step || 1) < 4) levelMarks.forEach((m) => drawLabel(m.text, m.x, m.y, m.color, 'end'));
    if ((v.step || 1) <= 2) {
      struct.lines.forEach((ln, i) => {
        const mx = X((ln.x1 + ln.x2) / 2);
        const my = Y((ln.y1 + ln.y2) / 2) + (i === 0 ? -12 : 12);
        drawLabel(ln.label, mx, my, 'rgba(158,200,255,0.95)', 'center');
      });
    }
    if (v.show.trend && (v.step || 1) >= 1) {
      const dirTxt = p.bias === 'bear' ? 'انعكاس هابط ↓' : p.bias === 'bull' ? 'انعكاس صاعد ↑' : 'اتجاه عرضي ↔';
      patternCtxLabel(ctx, dirTxt, PL, 11, p.bias === 'bear' ? '#f6465d' : p.bias === 'bull' ? '#0ecb81' : '#9aa4b6', 'start');
    }

    /* ==== علامات السيناريو العملي: Breakout / Retest / Entry / Target / Stop ==== */
    const marker = p.marker || [92, 50];
    const levelY = (p.levels && p.levels.length) ? p.levels[0].y : marker[1];
    const breakoutX = practicalBreakoutX(p, levelY, plan.dir);
    const mIdx = practicalXIndex(breakoutX);
    const retestX = patternClamp(breakoutX + 5, breakoutX + 2, 95);
    const entryX = patternClamp(breakoutX + 8, breakoutX + 3, 96);
    const rIdx = practicalXIndex(retestX);
    const eIdx = practicalXIndex(entryX);
    const fade = (idx) => patternClamp((revealed - idx) / 5, 0, 1);

    if (v.show.markers && (v.step || 1) >= 3) {
      const bAlpha = (v.step || 1) >= 3 ? 1 : fade(mIdx - 0.5);
      if (bAlpha > 0) {
        ctx.globalAlpha = bAlpha;
        const bx = X(breakoutX), by = Y(levelY);
        ctx.fillStyle = dirColor;
        ctx.beginPath(); ctx.arc(bx, by, 4.2, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = '#050b14'; ctx.lineWidth = 1.5; ctx.stroke();
        const bLabelEnd = breakoutX > 78;
        if ((v.step || 1) <= 4) drawLabel('Breakout', bLabelEnd ? bx - 9 : bx + 9, by - 14, dirColor, bLabelEnd ? 'end' : 'start');

        const rtAlpha = (v.step || 1) >= 3 ? 1 : fade(rIdx);
        if (rtAlpha > 0) {
          ctx.globalAlpha = rtAlpha;
          ctx.setLineDash([3, 3]);
          ctx.strokeStyle = dirColor;
          ctx.lineWidth = 1.2;
          ctx.beginPath(); ctx.moveTo(bx + 7, by); ctx.lineTo(X(retestX) - 7, Y(levelY)); ctx.stroke();
          ctx.setLineDash([]);
          ctx.beginPath(); ctx.arc(X(retestX), Y(levelY), 3.2, 0, Math.PI * 2); ctx.fill();
          const rLabelEnd = retestX > 84;
          if ((v.step || 1) <= 4) drawLabel('Retest', X(retestX) + (rLabelEnd ? -8 : 8), Y(levelY) + 15, dirColor, rLabelEnd ? 'end' : 'start');
        }
        ctx.globalAlpha = 1;
      }
    }

    if (v.show.plan && (v.step || 1) >= 4) {
      const eAlpha = (v.step || 1) >= 4 ? 1 : fade(eIdx);
      if (eAlpha > 0) {
        ctx.globalAlpha = eAlpha;
        const x1 = X(entryX), x2 = X(99);
        const yE = Y(plan.entry), yT = Y(plan.target), yS = Y(plan.stop);

        /* مناطق العائد/المخاطرة — بعد نقطة الدخول فقط */
        const riskTop = Math.min(yE, yS);
        const rewardTop = Math.min(yE, yT);
        ctx.fillStyle = 'rgba(14,203,129,0.10)';
        ctx.fillRect(x1, rewardTop, x2 - x1, Math.abs(yT - yE));
        ctx.fillStyle = 'rgba(246,70,93,0.10)';
        ctx.fillRect(x1, riskTop, x2 - x1, Math.abs(yS - yE));
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(14,203,129,0.35)';
        ctx.strokeRect(x1, rewardTop, x2 - x1, Math.abs(yT - yE));
        ctx.strokeStyle = 'rgba(246,70,93,0.35)';
        ctx.strokeRect(x1, riskTop, x2 - x1, Math.abs(yS - yE));
        ctx.setLineDash([]);

        /* Entry */
        ctx.setLineDash([7, 4]);
        ctx.strokeStyle = '#f0b90b';
        ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.moveTo(x1, yE); ctx.lineTo(x2, yE); ctx.stroke();
        ctx.setLineDash([]);

        /* Stop */
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = bear;
        ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.moveTo(x1, yS); ctx.lineTo(x2, yS); ctx.stroke();
        ctx.setLineDash([]);

        /* Target */
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = bull;
        ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.moveTo(x1, yT); ctx.lineTo(x2, yT); ctx.stroke();
        ctx.setLineDash([]);
        // تسميات الخطة في هامش السعر الأيمن — مرتّبة ومش فوق الشموع
        const planLabels = [
          { text: `Target ${Math.round(plan.target)}`, y: yT, color: bull },
          { text: `Entry ${Math.round(plan.entry)}`, y: yE, color: '#f0b90b' },
          { text: `Stop ${Math.round(plan.stop)}`, y: yS, color: bear },
        ].sort((a, b) => a.y - b.y);
        let labelCursor = PT + 10;
        planLabels.forEach((l) => { l.y = Math.max(l.y, labelCursor); labelCursor = l.y + 18; });
        const over = labelCursor - 18 - (H - PB - 10);
        if (over > 0) planLabels.forEach((l) => { l.y -= over; });
        planLabels.forEach((l) => drawLabel(l.text, W - 6, l.y, l.color, 'end'));

        /* سهم حركة السعر المتوقعة */
        const travel = (v.step || 1) >= 5 ? patternClamp((revealed - eIdx) / Math.max(2, n - eIdx), 0, 1) : 0;
        if (travel > 0) {
          const ax0 = x1;
          const ay0 = yE;
          const ax1 = x1 + (x2 - x1) * travel;
          const ay1 = yE + (yT - yE) * travel;
          ctx.strokeStyle = dirColor;
          ctx.fillStyle = dirColor;
          ctx.lineWidth = 2.6;
          ctx.beginPath(); ctx.moveTo(ax0, ay0); ctx.lineTo(ax1, ay1); ctx.stroke();
          const ang = Math.atan2(ay1 - ay0, ax1 - ax0);
          const ah = 9;
          ctx.beginPath();
          ctx.moveTo(ax1, ay1);
          ctx.lineTo(ax1 - ah * Math.cos(ang - Math.PI / 7), ay1 - ah * Math.sin(ang - Math.PI / 7));
          ctx.lineTo(ax1 - ah * Math.cos(ang + Math.PI / 7), ay1 - ah * Math.sin(ang + Math.PI / 7));
          ctx.closePath();
          ctx.fill();
        }
        if ((v.step || 1) >= 5) {
          drawLabel('الحركة المتوقعة', X(entryX + 4), (yE + yT) / 2 + (plan.dir > 0 ? -14 : 14), dirColor, 'start');
        }
        ctx.globalAlpha = 1;
      }
    }

    /* حلقة نابضة على الشمعة الحالية أثناء الرسم */
    if (v.playing && revealed < n - 0.001) {
      const li = Math.min(n - 1, Math.floor(revealed));
      const lc = v.candles[li];
      const pulse = 0.5 + 0.5 * Math.sin((ts || 0) / 200);
      ctx.globalAlpha = 0.35 + 0.4 * pulse;
      ctx.strokeStyle = '#f0b90b';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(X(lc.x), Y(lc.c), 6 + 2.5 * pulse, 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha = 1;
    }

    ctx.font = '600 11px Cairo, sans-serif';
    ctx.fillStyle = 'rgba(139,147,167,0.85)';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'start';
    ctx.fillText('السعر', 6, H - 8);
    ctx.textAlign = 'end';
    ctx.fillText('الزمن ←', W - 8, H - 8);
    ctx.textAlign = 'start';
  }

  function practicalFrame(ts) {
    const v = practicalView;
    if (!v.p) return;
    if (!v.last) v.last = ts;
    let dt = ts - v.last;
    v.last = ts;
    if (dt > 250) dt = 250;
    if (v.playing) {
      v.revealed += (dt / PATTERN_MS_PER_CANDLE) * v.speed;
      if (v.revealed >= v.candles.length) {
        v.revealed = v.candles.length;
        v.playing = false;
        setPracticalPlayUi();
      }
      setText('#practical-progress', patternProgressText(Math.min(v.candles.length, Math.floor(v.revealed)), v.candles.length));
    }
    drawPractical(ts);
    v.raf = v.playing ? requestAnimationFrame(practicalFrame) : 0;
  }

  function startPracticalAnim() {
    const v = practicalView;
    if (!v.p) return;
    if (v.raf) cancelAnimationFrame(v.raf);
    if (v.revealed >= v.candles.length) v.revealed = 0;
    v.last = 0;
    v.playing = true;
    setPracticalPlayUi();
    v.raf = requestAnimationFrame(practicalFrame);
  }

  function stopPracticalAnim() {
    const v = practicalView;
    if (v.raf) { cancelAnimationFrame(v.raf); v.raf = 0; }
    v.playing = false;
    setPracticalPlayUi();
  }

  function setPatternMode(mode, opts = {}) {
    const modal = $('#pattern-modal');
    const v = patternView;
    if (!modal) return;
    v.mode = ['schematic', 'practical', 'training'].indexOf(mode) !== -1 ? mode : 'schematic';
    modal.querySelectorAll('[data-pattern-mode]').forEach((b) => b.classList.toggle('is-active', b.getAttribute('data-pattern-mode') === v.mode));
    const sch = $('#pattern-pane-schematic');
    const pra = $('#pattern-pane-practical');
    const trn = $('#pattern-pane-training');
    if (sch) sch.hidden = v.mode !== 'schematic';
    if (pra) pra.hidden = v.mode !== 'practical';
    if (trn) trn.hidden = v.mode !== 'training';
    const body = $('#pattern-body');
    if (body) body.scrollTop = 0;

    if (v.mode === 'schematic') {
      stopPracticalAnim();
      stopPracticalSteps();
      stopTrainingAnim();
      if (v.p) {
        if (opts.animate === false) drawPattern(performance.now());
        else startPatternAnim();
      }
      setPatternPlayUi();
    } else if (v.mode === 'practical') {
      stopTrainingAnim();
      stopPracticalSteps();
      if (v.raf) { cancelAnimationFrame(v.raf); v.raf = 0; }
      v.playing = false;
      setPatternPlayUi();
      syncPracticalUi();
      if (!v.p) return;
      goPracticalStep(v.step || 1);
    } else {
      if (v.raf) { cancelAnimationFrame(v.raf); v.raf = 0; }
      v.playing = false;
      stopPracticalAnim();
      stopPracticalSteps();
      setPatternPlayUi();
      syncTrainingUi();
      if (trainingView.answered && trainingView.revealed < trainingView.candles.length) startTrainingReveal();
      else goTrainingStep(trainingView.step || 1);
    }
  }

  function bindPracticalControls() {
    const modal = $('#pattern-modal');
    if (!modal) return;
    const prev = $('#practical-prev');
    if (prev) prev.addEventListener('click', () => { stopPracticalSteps(); goPracticalStep(practicalView.step - 1); });
    const next = $('#practical-next');
    if (next) next.addEventListener('click', () => { stopPracticalSteps(); goPracticalStep(practicalView.step + 1); });
    const auto = $('#practical-auto');
    if (auto) auto.addEventListener('click', () => {
      if (practicalView.autoTimer) stopPracticalSteps();
      else startPracticalSteps();
    });
    const stepReset = $('#practical-reset');
    if (stepReset) stepReset.addEventListener('click', () => { stopPracticalSteps(); goPracticalStep(1); });
    const stepDots = $('#practical-step-dots');
    if (stepDots) stepDots.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-practical-step]');
      if (!btn) return;
      stopPracticalSteps();
      goPracticalStep(Number(btn.getAttribute('data-practical-step')));
    });
    const play = $('#practical-play');
    if (play) play.addEventListener('click', () => {
      const v = practicalView;
      if (!v.p) return;
      if (v.playing) {
        v.playing = false;
        if (v.raf) { cancelAnimationFrame(v.raf); v.raf = 0; }
        drawPractical(performance.now());
      } else {
        startPracticalAnim();
      }
      setPracticalPlayUi();
    });
    const replay = $('#practical-replay');
    if (replay) replay.addEventListener('click', () => {
      const v = practicalView;
      if (!v.p) return;
      v.revealed = 0;
      setText('#practical-progress', patternProgressText(0, v.candles.length));
      startPracticalAnim();
    });
    modal.querySelectorAll('[data-practical-speed]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = Number(btn.getAttribute('data-practical-speed')) || 1;
        practicalView.speed = val;
        modal.querySelectorAll('[data-practical-speed]').forEach((b) => b.classList.toggle('is-active', b === btn));
      });
    });
    modal.querySelectorAll('[data-practical-scenario]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = practicalView;
        if (!v.p) return;
        const next = btn.getAttribute('data-practical-scenario') === 'sell' ? 'sell' : 'buy';
        if (v.scenario === next) return;
        v.scenario = next;
        stopPracticalSteps();
        v.step = 1;
        syncPracticalUi();
        if (patternView.mode === 'practical') goPracticalStep(1);
      });
    });
    modal.querySelectorAll('[data-practical-toggle]').forEach((cb) => {
      cb.addEventListener('change', () => {
        practicalView.show[cb.getAttribute('data-practical-toggle')] = cb.checked;
        drawPractical(performance.now());
      });
    });
  }

  /* ------------------------------ التدريب التفاعلي (اختبر نفسك) ------------------------------ */
  const TRAINING_MS_PER_CANDLE = 180;
  const TRAINING_ANSWER_LABEL = { buy: 'الشراء Buy', sell: 'البيع Sell', wait: 'الانتظار' };
  const trainingView = {
    p: null,
    candles: [],
    cut: 0,
    revealed: 0,
    step: 1,
    playing: false,
    raf: 0,
    last: 0,
    answered: false,
    choice: '',
    expected: 'wait',
    correct: false,
    persisted: false,
    awarded: 0,
    completed: new Set(),
    xpTotal: 0,
  };

  function trainingExpected(p) {
    if (!p) return 'wait';
    if (p.bias === 'bear') return 'sell';
    if (p.bias === 'bull') return 'buy';
    return 'wait';
  }

  function trainingStepReveal(step) {
    const v = trainingView;
    const cut = Math.max(2, v.cut);
    const frac = step <= 1 ? 0.5 : step === 2 ? 0.82 : 1;
    return Math.max(1, Math.min(cut, Math.round(cut * frac))) - 1;
  }

  function trainingStepList(p) {
    const lv = trainingLevel(p);
    const biasTxt = p.bias === 'bear' ? 'هابط (قمم وقيعان أدنى)' : p.bias === 'bull' ? 'صاعد (قمم وقيعان أعلى)' : 'حيادي/عرضي';
    const levelTxt = lv.tone === 'bear' ? 'مقاومة Resistance' : lv.tone === 'bull' ? 'دعم Support' : 'منطقة قرار';
    return [
      {
        tag: 'الاتجاه',
        short: 'الاتجاه',
        title: 'الاتجاه العام والقناة',
        text: `الشموع الظاهرة بتبني اتجاه ${biasTxt}. الخطين المتقطعين بيحددوا القناة السعرية: طول ما السعر محترم حدودها الاتجاه سليم، وأول كسر لها بيهدّد السيناريو.`,
      },
      {
        tag: 'المستوى',
        short: 'المستوى',
        title: `المنطقة الحاسمة · ${levelTxt}`,
        text: `المنطقة المظللة هي ${levelTxt} اللي السعر بيتعامل معاها. راقب إغلاق الشموع جوه المنطقة أو خارجها — اللمسة لوحدها مش تأكيد، والتأكيد الحقيقي بإغلاق شمعة واضحة.`,
      },
      {
        tag: 'القرار',
        short: 'القرار',
        title: 'السعر وصل لنقطة القرار — قرارك؟',
        text: 'الحركة اللي جاية مخفية عنك. اختار شراء أو بيع أو انتظار، وبعد اختيارك هنكشف باقي الشموع والنتيجة مع شرح السبب وخطة الدخول والوقف والهدف.',
      },
    ];
  }

  function syncTrainingSteps() {
    const v = trainingView;
    const p = v.p;
    if (!p) return;
    const list = trainingStepList(p);
    const step = patternClamp(v.step || 1, 1, list.length);
    const item = list[step - 1];
    setText('#training-step-count', `الخطوة ${step} من ${list.length}`);
    const dots = $('#training-step-dots');
    if (dots) dots.innerHTML = list.map((s, i) => `<span class="${i + 1 < step ? 'is-done' : i + 1 === step ? 'is-active' : ''}"></span>`).join('');
    const card = $('#training-step-card');
    if (card) {
      card.innerHTML = `
        <div class="step-card__head">
          <span class="step-card__num">${step}</span>
          <b>${esc(item.title)}</b>
          <span class="step-card__tag">${esc(item.tag)}</span>
        </div>
        <p>${esc(item.text)}</p>`;
    }
    const prev = $('#training-prev');
    if (prev) prev.disabled = step <= 1;
    const next = $('#training-next');
    if (next) next.disabled = step >= list.length;
    const quiz = $('#training-quiz');
    if (quiz) quiz.hidden = v.answered || step < list.length;
    const hint = $('#training-hint');
    if (hint) {
      hint.innerHTML = v.answered
        ? ''
        : `<p class="pattern-explain__lead"><b>تلميح:</b> ${esc(p.idea || '')}</p>`;
    }
  }

  function trainingPlan(p) {
    const lv = trainingLevel(p);
    const dir = trainingView.expected === 'sell' ? -1 : trainingView.expected === 'buy' ? 1 : 0;
    if (!dir) return null;
    const entry = patternClamp(lv.y, 8, 92);
    let target = entry + dir * 16;
    if (p.target && (p.target[3] - entry) * dir > 4) target = p.target[3];
    target = patternClamp(target, 4, 96);
    const guarded = guardRiskReward(entry, entry - dir * 6.5, target, dir);
    return { entry, stop: guarded.stop, target: guarded.target, dir, rr: guarded.rr, level: lv };
  }

  function goTrainingStep(step) {
    const v = trainingView;
    if (!v.p) return;
    v.step = patternClamp(Math.round(Number(step) || 1), 1, 3);
    if (!v.answered) v.revealed = trainingStepReveal(v.step);
    syncTrainingUi();
    if (patternView.mode === 'training') drawTraining(performance.now());
  }

  function prepareTraining(p) {
    const v = trainingView;
    v.p = p;
    v.candles = buildPatternCandles(p);
    const n = v.candles.length;
    v.cut = Math.max(2, Math.min(Math.max(2, n - 2), Math.round(n * 0.72)));
    v.step = 1;
    v.revealed = Math.max(1, Math.round(v.cut * 0.5)) - 1;
    v.playing = false;
    v.last = 0;
    v.answered = false;
    v.choice = '';
    v.correct = false;
    v.persisted = false;
    v.awarded = 0;
    v.expected = trainingExpected(p);
    if (v.raf) { cancelAnimationFrame(v.raf); v.raf = 0; }
  }

  function trainingLevel(p) {
    const lv = (p.levels && p.levels.length) ? p.levels[0] : null;
    const marker = p.marker || [90, 50];
    const y = patternClamp(lv ? lv.y : marker[1], 8, 92);
    const tone = lv && lv.tone ? lv.tone : (p.bias === 'bear' ? 'bear' : p.bias === 'bull' ? 'bull' : 'neutral');
    const label = tone === 'bear' ? 'مقاومة Resistance' : tone === 'bull' ? 'دعم Support' : 'منطقة القرار';
    return { y, tone, label, x1: lv ? lv.x1 : 8, x2: lv ? lv.x2 : 96 };
  }

  function trainingChannel() {
    const v = trainingView;
    const cs = v.candles.slice(0, Math.max(2, v.cut + 1));
    const n = cs.length;
    if (n < 2) return null;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    cs.forEach((c) => {
      const y = (c.o + c.c) / 2;
      sx += c.x; sy += y; sxx += c.x * c.x; sxy += c.x * y;
    });
    const denom = n * sxx - sx * sx;
    const slope = denom ? (n * sxy - sx * sy) / denom : 0;
    const intercept = (sy - slope * sx) / n;
    let maxR = -1e9;
    let minR = 1e9;
    cs.forEach((c) => {
      const r = (c.o + c.c) / 2 - (intercept + slope * c.x);
      if (r > maxR) maxR = r;
      if (r < minR) minR = r;
    });
    return { slope, intercept, upper: maxR + 1.5, lower: minR - 1.5 };
  }

  function setTrainingProgress() {
    const v = trainingView;
    const n = v.candles.length;
    if (!v.answered) {
      const hidden = Math.max(0, n - v.cut);
      setText('#training-progress', `${patternProgressText(v.cut, n)} · متوقف قبل ${hidden} شمعة`);
    } else {
      setText('#training-progress', patternProgressText(Math.min(n, Math.floor(v.revealed)), n));
    }
  }

  function trainingExplain(p, choice) {
    const v = trainingView;
    const expectedLabel = TRAINING_ANSWER_LABEL[v.expected] || 'الانتظار';
    const choiceLabel = TRAINING_ANSWER_LABEL[choice] || '';
    const dir = p.bias === 'bear' ? 'هابط' : p.bias === 'bull' ? 'صاعد' : 'حيادي';
    const confirm = p.confirm || 'الإشارة بتتأكد بإغلاق شمعة واضحة خارج المنطقة';
    const plan = trainingPlan(p);
    const planLine = plan
      ? `الخطة التعليمية: دخول Entry عند ${plan.entry.toFixed(0)} · وقف Stop عند ${plan.stop.toFixed(0)} · هدف Target عند ${plan.target.toFixed(0)} · R:R ≈ 1 : ${plan.rr.toFixed(1)}.`
      : 'الخطة الأنسب: انتظار إغلاق شمعة واضحة خارج المنطقة قبل أي قرار.';
    if (v.correct) {
      if (v.expected === 'wait') {
        return {
          tone: 'neutral',
          title: 'قرار موفّق — الانتظار كان الأفضل',
          lines: [
            `${p.name} إشارته محايدة/ضعيفة (اتجاه ${dir})، والدخول هنا من غير تأكيد مخاطرة بلا داعي.`,
            'استنى إغلاق شمعة واضحة فوق أو تحت المنطقة، وبعدها حدّد الدخول والوقف والهدف.',
            planLine,
          ],
        };
      }
      return {
        tone: 'bull',
        title: `قرار صحيح — ${expectedLabel}`,
        lines: [
          `${p.name} اتجاهه ${dir}، و${confirm} بيدعم ${expectedLabel}.`,
          'طبّقها على الشارت: دخول بعد التأكيد، وقف خلف المنطقة، وهدف عند أقرب مستوى معاكس.',
          planLine,
        ],
      };
    }
    if (choice === 'wait') {
      return {
        tone: 'neutral',
        title: 'الانتظار آمن لكنه مش الأنسب هنا',
        lines: [
          `${p.name} إشارته كانت واضحة (اتجاه ${dir})، فالقرار الأنسب كان ${expectedLabel} بعد التأكيد.`,
          'الانتظار هنا بيضيّع فرصة واضحة؛ الدخول يكون بعد إغلاق الشمعة خارج المنطقة مش أثناء الحركة.',
          planLine,
        ],
      };
    }
    return {
      tone: 'bear',
      title: 'القرار عكس إشارة النموذج',
      lines: [
        `${p.name} نموذج ${dir}، فالقرار الأنسب كان ${expectedLabel} مش ${choiceLabel}.`,
        `السبب: ${confirm} — والدخول عكس الإشارة من غير تأكيد بيعرّضك لارتداد سريع.`,
        planLine,
      ],
    };
  }

  function syncTrainingUi() {
    const v = trainingView;
    const p = v.p;
    if (!p) return;
    setText('#training-name', p.name);
    setText('#training-sub', `${GUIDE_CAT_LABEL[p.cat] || 'نموذج'} · إطار تعليمي H1 · قرار قبل الحركة الأخيرة`);
    const badge = $('#training-badge');
    if (badge) {
      let text = 'تدريب جديد';
      let tone = 'neutral';
      if (v.answered) {
        text = v.correct ? 'أتممت النموذج ✓' : 'قرار غير مثالي — جرّب تاني';
        tone = v.correct ? 'bull' : 'bear';
      } else if (v.completed.has(p.id)) {
        text = 'أتممته قبل كده ✓';
        tone = 'bull';
      }
      badge.textContent = text;
      badge.setAttribute('data-tone', tone);
    }
    const quiz = $('#training-quiz');
    if (quiz) quiz.hidden = v.answered || (v.step || 1) < 3;
    document.querySelectorAll('[data-training-answer]').forEach((btn) => {
      const ans = btn.getAttribute('data-training-answer');
      btn.disabled = v.answered;
      btn.classList.toggle('is-correct', v.answered && ans === v.expected);
      btn.classList.toggle('is-wrong', v.answered && ans === v.choice && !v.correct);
    });
    const result = $('#training-result');
    if (result) {
      if (!v.answered) {
        result.hidden = true;
        result.innerHTML = '';
      } else {
        const ex = trainingExplain(p, v.choice);
        const xpLine = !currentUser
          ? 'سجّل الدخول عشان نحفظ التقدم ونضيف نقاط XP لحسابك.'
          : v.correct
            ? (v.awarded > 0
              ? `+${v.awarded} XP أضيفت لحسابك — إجمالي تدريبك ${v.xpTotal} XP.`
              : 'النقاط محتسبة قبل كده — إعادة التدريب للتقوية فقط.')
            : 'الإجابة دي ما أضافتش XP — جرّب نموذج تاني أو أعد المحاولة.';
        result.hidden = false;
        result.className = `training-result training-result--${ex.tone}`;
        result.innerHTML = `
          <div class="training-result__head">
            <span class="training-result__icon" aria-hidden="true">${v.correct ? '✓' : '!'}</span>
            <div><b>${esc(ex.title)}</b><span>${esc(xpLine)}</span></div>
          </div>
          ${ex.lines.map((line) => `<p>${esc(line)}</p>`).join('')}
          <div class="training-result__actions">
            <button type="button" class="pattern-demo-btn" data-training-demo>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 17l5-5 4 3 6-8"/><path d="M14 7h5v5"/></svg>
              جرّب الفكرة على الشارت
            </button>
          </div>`;
      }
    }
    setTrainingProgress();
    syncTrainingSteps();
  }

  function drawTraining(ts) {
    const cv = $('#training-canvas');
    const v = trainingView;
    const p = v.p;
    if (!cv || !p) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = cv.getBoundingClientRect();
    if (!rect.width) return;
    const W = Math.max(320, Math.round(rect.width || 900));
    const H = Math.max(200, Math.round(rect.height || (W * 520 / 1120)));
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
    }
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.direction = 'ltr';
    ctx.clearRect(0, 0, W, H);

    const PL = 16, PR = 78, PT = 24, PB = 28;
    const X = (x) => PL + (x / 100) * (W - PL - PR);
    const Y = (y) => (H - PB) - (y / 100) * (H - PT - PB);
    const bull = '#0ecb81';
    const bear = '#f6465d';
    const n = v.candles.length;

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    for (let gy = 0; gy <= 4; gy += 1) {
      const y = Y(gy * 25);
      ctx.beginPath(); ctx.moveTo(PL, y); ctx.lineTo(W - PR + 8, y); ctx.stroke();
    }
    for (let gx = 0; gx <= 6; gx += 1) {
      const x = X(gx * (100 / 6));
      ctx.beginPath(); ctx.moveTo(x, PT); ctx.lineTo(x, H - PB); ctx.stroke();
    }

    const lv = trainingLevel(p);
    const zoneCol = lv.tone === 'bear'
      ? { fill: 'rgba(246,70,93,0.13)', line: 'rgba(246,70,93,0.82)' }
      : lv.tone === 'bull'
        ? { fill: 'rgba(14,203,129,0.13)', line: 'rgba(14,203,129,0.82)' }
        : { fill: 'rgba(139,147,167,0.13)', line: 'rgba(180,188,204,0.8)' };
    const zx1 = X(Math.max(2, lv.x1));
    const zx2 = X(Math.min(98, lv.x2));
    const zTop = Y(patternClamp(lv.y + 4, 2, 98));
    const zBot = Y(patternClamp(lv.y - 4, 2, 98));
    const zW = Math.max(10, zx2 - zx1);
    const zH = Math.max(4, zBot - zTop);
    const tLabelBoxes = [];
    const drawTLabel = (text, x, y, color, align) => {
      ctx.font = '700 11px Cairo, sans-serif';
      const w = ctx.measureText(String(text)).width;
      const boxAt = (yy) => {
        const x1 = align === 'end' ? x - w : align === 'center' ? x - w / 2 : x;
        return { x1, x2: x1 + w, y1: yy - 8, y2: yy + 8 };
      };
      const hits = (b) => tLabelBoxes.some((o) => b.x1 < o.x2 + 2 && o.x1 < b.x2 + 2 && b.y1 < o.y2 + 2 && o.y1 < b.y2 + 2);
      let yy = patternClamp(y, PT + 9, H - PB - 9);
      [0, -17, 17, -34, 34, -51, 51].some((off) => {
        const cand = patternClamp(y + off, PT + 9, H - PB - 9);
        if (!hits(boxAt(cand))) { yy = cand; return true; }
        return false;
      });
      tLabelBoxes.push(boxAt(yy));
      patternCtxLabel(ctx, text, x, yy, color, align);
    };

    const stepNow = v.answered ? 4 : (v.step || 1);
    if (stepNow >= 2) {
      ctx.fillStyle = zoneCol.fill;
      ctx.fillRect(zx1, zTop, zW, zH);
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = zoneCol.line;
      ctx.lineWidth = 1.3;
      ctx.strokeRect(zx1, zTop, zW, zH);
      ctx.setLineDash([]);
      drawTLabel(lv.label, zx1 + 5, zTop - 9, zoneCol.line, 'start');
    }

    const ch = trainingChannel();
    const endCutX = v.cut < n ? v.candles[v.cut].x : (v.candles[n - 1] ? v.candles[n - 1].x : 80);
    if (ch && stepNow >= 1) {
      ctx.strokeStyle = 'rgba(77,157,255,0.75)';
      ctx.lineWidth = 1.3;
      ctx.setLineDash([6, 5]);
      [ch.upper, ch.lower].forEach((off) => {
        ctx.beginPath();
        ctx.moveTo(X(3), Y(ch.intercept + ch.slope * 3 + off));
        ctx.lineTo(X(endCutX), Y(ch.intercept + ch.slope * endCutX + off));
        ctx.stroke();
      });
      ctx.setLineDash([]);
    }

    const spacing = ((W - PL - PR) / Math.max(1, n - 1)) * 0.94;
    const cw = Math.max(3, Math.min(15, spacing * 0.62));
    v.candles.forEach((c, i) => {
      if (i > v.revealed) return;
      const frac = i <= v.revealed - 1 ? 1 : patternClamp(v.revealed - i, 0, 1);
      const up = c.c >= c.o;
      const col = up ? bull : bear;
      const openY = c.o + (c.c - c.o) * frac;
      const hi = Math.max(c.h, Math.max(c.o, openY));
      const lo = Math.min(c.l, Math.min(c.o, openY));
      const x = X(c.x);
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(x, Y(hi)); ctx.lineTo(x, Y(lo)); ctx.stroke();
      const yTop = Y(Math.max(c.o, openY));
      const yBot = Y(Math.min(c.o, openY));
      ctx.fillRect(x - cw / 2, yTop, cw, Math.max(1.5, yBot - yTop));
    });

    if (!v.answered && stepNow >= 3) {
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(240,185,11,0.75)';
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(X(endCutX), PT + 4); ctx.lineTo(X(endCutX), H - PB); ctx.stroke();
      ctx.setLineDash([]);
      const last = v.candles[Math.min(n - 1, v.cut)];
      if (last) {
        const lx = X(last.x);
        const ly = Y(last.c);
        ctx.strokeStyle = 'rgba(240,185,11,0.5)';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(lx, ly, 9, 0, Math.PI * 2); ctx.stroke();
        ctx.fillStyle = '#f0b90b';
        ctx.beginPath(); ctx.arc(lx, ly, 3.4, 0, Math.PI * 2); ctx.fill();
      }
      drawTLabel('السعر هنا — قرارك؟', X(endCutX) - 7, PT + 10, '#f0b90b', 'end');
    } else {
      const dirSign = v.expected === 'buy' ? 1 : v.expected === 'sell' ? -1 : 0;
      const col = v.expected === 'buy' ? bull : v.expected === 'sell' ? bear : '#8b93a7';
      let endY = lv.y;
      if (dirSign) {
        endY = lv.y + dirSign * 16;
        if (p.target && (p.target[3] - lv.y) * dirSign > 3) endY = p.target[3];
        endY = patternClamp(endY, 6, 94);
        const sx = X(endCutX);
        const sy = Y(lv.y);
        const ex = X(97);
        const ey = Y(endY);
        ctx.strokeStyle = col;
        ctx.fillStyle = col;
        ctx.lineWidth = 2.6;
        ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(ex, ey); ctx.stroke();
        const ang = Math.atan2(ey - sy, ex - sx);
        const ah = 9;
        ctx.beginPath();
        ctx.moveTo(ex, ey);
        ctx.lineTo(ex - ah * Math.cos(ang - Math.PI / 7), ey - ah * Math.sin(ang - Math.PI / 7));
        ctx.lineTo(ex - ah * Math.cos(ang + Math.PI / 7), ey - ah * Math.sin(ang + Math.PI / 7));
        ctx.closePath();
        ctx.fill();
      }
      const moveLabel = v.expected === 'wait'
        ? 'الحركة المتوقعة: انتظار تأكيد'
        : `الحركة المتوقعة: ${v.expected === 'buy' ? 'Buy' : 'Sell'}`;
      drawTLabel(moveLabel, W - 8, Y(endY) - 12, col, 'end');
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(X(endCutX), Y(lv.y)); ctx.lineTo(W - PR + 6, Y(lv.y)); ctx.stroke();
      ctx.setLineDash([]);

      /* خطة التدريب بعد الإجابة: Entry / Stop / Target */
      const plan = trainingPlan(p);
      if (plan) {
        const px1 = X(endCutX) + 4;
        const px2 = W - PR + 4;
        const yE = Y(plan.entry), yS = Y(plan.stop), yT = Y(plan.target);
        const upper = Math.min(yE, yT), lower = Math.max(yE, yT);
        ctx.fillStyle = 'rgba(14,203,129,0.06)';
        ctx.fillRect(px1, upper, Math.max(0, px2 - px1), Math.max(1, lower - upper));
        ctx.fillStyle = 'rgba(246,70,93,0.06)';
        ctx.fillRect(px1, Math.min(yE, yS), Math.max(0, px2 - px1), Math.max(1, Math.abs(yS - yE)));
        ctx.setLineDash([6, 4]);
        ctx.strokeStyle = '#f0b90b';
        ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.moveTo(px1, yE); ctx.lineTo(px2, yE); ctx.stroke();
        ctx.strokeStyle = bear;
        ctx.beginPath(); ctx.moveTo(px1, yS); ctx.lineTo(px2, yS); ctx.stroke();
        ctx.strokeStyle = bull;
        ctx.beginPath(); ctx.moveTo(px1, yT); ctx.lineTo(px2, yT); ctx.stroke();
        ctx.setLineDash([]);
        const tLabels = [
          { text: 'هدف Target', y: yT, color: bull },
          { text: 'دخول Entry', y: yE, color: '#f0b90b' },
          { text: 'وقف Stop', y: yS, color: bear },
        ].sort((a, b) => a.y - b.y);
        let tCursor = PT + 8;
        tLabels.forEach((l) => { l.y = Math.max(l.y, tCursor + 16); tCursor = l.y; });
        const tOver = tCursor - (H - PB - 8);
        if (tOver > 0) tLabels.forEach((l) => { l.y -= tOver; });
        tLabels.forEach((l) => drawTLabel(l.text, px1 + 2, l.y, l.color, 'start'));
      }
    }

    ctx.font = '600 11px Cairo, sans-serif';
    ctx.fillStyle = 'rgba(139,147,167,0.85)';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'start';
    ctx.fillText('السعر', 6, H - 8);
    ctx.textAlign = 'end';
    ctx.fillText('الزمن ←', W - 8, H - 8);
    ctx.textAlign = 'start';
  }

  function trainingFrame(ts) {
    const v = trainingView;
    if (!v.p) return;
    if (!v.last) v.last = ts;
    let dt = ts - v.last;
    v.last = ts;
    if (dt > 250) dt = 250;
    if (v.playing) {
      v.revealed += (dt / TRAINING_MS_PER_CANDLE);
      if (v.revealed >= v.candles.length) {
        v.revealed = v.candles.length;
        v.playing = false;
      }
      setTrainingProgress();
    }
    drawTraining(ts);
    v.raf = v.playing ? requestAnimationFrame(trainingFrame) : 0;
  }

  function startTrainingReveal() {
    const v = trainingView;
    if (!v.p) return;
    if (v.raf) cancelAnimationFrame(v.raf);
    v.revealed = v.cut;
    v.last = 0;
    v.playing = true;
    v.raf = requestAnimationFrame(trainingFrame);
  }

  function stopTrainingAnim() {
    const v = trainingView;
    if (v.raf) { cancelAnimationFrame(v.raf); v.raf = 0; }
    v.playing = false;
  }

  async function persistTraining() {
    const v = trainingView;
    if (!v.p || v.persisted) return;
    if (!currentUser) {
      syncTrainingUi();
      return;
    }
    v.persisted = true;
    try {
      const res = await fetch('/api/training/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ pattern_id: v.p.id, answer: v.choice, correct: v.correct }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) return;
      v.awarded = Number(data.xp_awarded) || 0;
      v.xpTotal = Number(data.xp_total) || 0;
      if (Array.isArray(data.completed)) v.completed = new Set(data.completed);
      if (v.awarded > 0) {
        toast(`+${v.awarded} XP · ${v.p.name} — تم حفظ التدريب في حسابك`, 'success');
        if (window.PulseSound) window.PulseSound.play('success');
      }
      if (data.week) renderWeeklyXp(data.week);
      syncTrainingUi();
    } catch (error) { /* التدريب يفضل شغال حتى لو الحفظ فشل */ }
  }

  function handleTrainingAnswer(choice) {
    const v = trainingView;
    if (!v.p || v.answered) return;
    v.step = 3;
    v.answered = true;
    v.choice = choice;
    v.correct = choice === v.expected;
    if (v.correct && v.p.id) v.completed.add(v.p.id);
    syncTrainingUi();
    startTrainingReveal();
    persistTraining();
  }

  async function loadTrainingStatus() {
    if (!currentUser) return;
    try {
      const res = await fetch('/api/training/status', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.ok) return;
      trainingView.completed = new Set(Array.isArray(data.completed) ? data.completed : []);
      trainingView.xpTotal = Number(data.xp_total) || 0;
      if (patternView.mode === 'training') syncTrainingUi();
    } catch (error) { /* تجاهل */ }
  }

  function bindTrainingControls() {
    const modal = $('#pattern-modal');
    if (!modal) return;
    const prev = $('#training-prev');
    if (prev) prev.addEventListener('click', () => goTrainingStep(trainingView.step - 1));
    const next = $('#training-next');
    if (next) next.addEventListener('click', () => goTrainingStep(trainingView.step + 1));
    modal.querySelectorAll('[data-training-answer]').forEach((btn) => {
      btn.addEventListener('click', () => handleTrainingAnswer(btn.getAttribute('data-training-answer') || 'wait'));
    });
    modal.addEventListener('click', (event) => {
      if (!event.target.closest('[data-training-demo]')) return;
      event.preventDefault();
      const v = trainingView;
      const side = (v.expected || v.choice) === 'sell' ? 'sell' : 'buy';
      closePatternViewer();
      const guide = $('#guide-modal');
      if (guide && !guide.hidden) closeGuide();
      window.setTimeout(() => {
        if (window.PulseTrade) {
          window.PulseTrade.open('crypto:bitcoin');
          if (typeof window.PulseTrade.setSide === 'function') window.PulseTrade.setSide(side);
        }
      }, 80);
    });
    const reset = $('#training-reset');
    if (reset) reset.addEventListener('click', () => {
      const v = trainingView;
      if (!v.p) return;
      const p = v.p;
      const done = new Set(v.completed);
      stopTrainingAnim();
      prepareTraining(p);
      v.completed = done;
      syncTrainingUi();
      drawTraining(performance.now());
    });
  }

  /* ------------------------------ التحليل التطبيقي (شارت داكن) ------------------------------ */
  const ANALYSIS_SCENARIOS = {
    buy: {
      key: 'buy',
      label: 'سيناريو شراء Buy',
      tone: 'bull',
      path: [[2, 38], [8, 45], [13, 41], [18, 47], [24, 42], [30, 50], [36, 55], [42, 61.5], [46, 64], [50, 61], [55, 62.5], [60, 66], [68, 70], [76, 74], [84, 77], [92, 80], [98, 78]],
      demand: { x1: 2, x2: 56, lo: 36, hi: 43, label: 'منطقة طلب / دعم' },
      supply: { x1: 58, x2: 99, lo: 76, hi: 84, label: 'منطقة عرض / مقاومة' },
      trend: { p1: [7, 36.5], p2: [96, 73], offset: 9 },
      trigger: { y: 60, x1: 30, dotX: 44, retestX: 53, label: 'مستوى الكسر 60' },
      plan: { entryLo: 58, entryHi: 62, stop: 54, target: 76, x1: 52, x2: 78 },
      story: 'السعر في اتجاه صاعد عام (قمم وقيعان أعلى). بعد ارتداد من منطقة الطلب/الدعم، اخترق مقاومة 60، ثم أعاد اختبار المستوى المكسور، واستكمل الصعود ناحية منطقة العرض.',
      zoneNote: 'منطقة الطلب = منطقة ظهر فيها مشترون بقوة وارتد منها السعر أكتر من مرة؛ طول ما السعر فوقها السيناريو الصاعد سليم. منطقة العرض فوق = منطقة فشل فيها الصعود سابقاً، فهدف واقعي يكون قبلها أو عند حدها السفلي.',
      trendNote: 'خط الاتجاه الصاعد بيوصل القيعان المتزايدة، والخط الموازي له بيكوّن قناة سعرية. الشموع بتحترم القناة طوال الاتجاه؛ كسر القناة لتحت بيدّي إنذار مبكر باحتمال تغيّر الاتجاه.',
      triggerNote: 'الكسر لازم بإغلاق شمعة فوق 60 مش مجرد لمسة. الدخول الأفضل بعد إعادة اختبار المستوى المكسور والتأكد إنه اتحول لدعم (المقاومة المكسورة بتبقى دعم).',
      riskNote: 'وقف الخسارة تحت قاع إعادة الاختبار/أدنى منطقة الطلب، والهدف عند الحد السفلي لمنطقة العرض.',
    },
    sell: {
      key: 'sell',
      label: 'سيناريو بيع Sell',
      tone: 'bear',
      path: [[2, 62], [8, 55], [13, 59], [18, 53], [24, 58], [30, 50], [36, 45], [42, 38.5], [46, 36], [50, 39], [55, 37.5], [60, 34], [68, 30], [76, 26], [84, 23], [92, 20], [98, 22]],
      demand: { x1: 58, x2: 99, lo: 16, hi: 24, label: 'منطقة طلب / دعم' },
      supply: { x1: 2, x2: 56, lo: 57, hi: 64, label: 'منطقة عرض / مقاومة' },
      trend: { p1: [7, 63.5], p2: [96, 27], offset: 9 },
      trigger: { y: 40, x1: 30, dotX: 44, retestX: 53, label: 'مستوى الكسر 40' },
      plan: { entryLo: 38, entryHi: 42, stop: 46, target: 24, x1: 52, x2: 78 },
      story: 'السعر في اتجاه هابط عام (قمم وقيعان أدنى). بعد رفض من منطقة العرض/المقاومة، كسر دعم 40، ثم أعاد اختبار المستوى المكسور من تحت، واستكمل الهبوط ناحية منطقة الطلب.',
      zoneNote: 'منطقة العرض = منطقة ظهر فيها بائعون بقوة ورفضت السعر أكتر من مرة؛ طول ما السعر تحتها السيناريو الهابط سليم. منطقة الطلب تحت = منطقة ارتداد سابق للمشترين، فهدف واقعي يكون قبلها أو عند حدها العلوي.',
      trendNote: 'خط الاتجاه الهابط بيوصل القمم المتناقصة، والخط الموازي له بيكوّن قناة هابطة. احترام القناة معناه إن الاتجاه سليم؛ كسر القناة لفوق إنذار مبكر باحتمال انعكاس.',
      triggerNote: 'الكسر لازم بإغلاق شمعة تحت 40 مش مجرد لمسة. الدخول الأفضل بعد إعادة اختبار المستوى المكسور والتأكد إنه اتحول لمقاومة (الدعم المكسور بيبقى مقاومة).',
      riskNote: 'وقف الخسارة فوق قمة إعادة الاختبار/أعلى منطقة العرض، والهدف عند الحد العلوي لمنطقة الطلب.',
    },
  };

  const analysisView = {
    scenario: 'buy',
    visible: false,
    show: { zones: true, trend: true, trigger: true, plan: true },
    cache: {},
  };

  function analysisCandles(sc) {
    if (analysisView.cache[sc.key]) return analysisView.cache[sc.key];
    const rnd = patternRand(patternHash('analysis-' + sc.key));
    const n = 44;
    const closes = [];
    for (let i = 0; i < n; i += 1) {
      const t = (i / (n - 1)) * 100;
      let seg = 0;
      while (seg < sc.path.length - 2 && sc.path[seg + 1][0] < t) seg += 1;
      const a = sc.path[seg];
      const b = sc.path[seg + 1];
      const k = patternClamp((t - a[0]) / Math.max(1, b[0] - a[0]), 0, 1);
      closes.push(patternClamp(a[1] + (b[1] - a[1]) * k + (rnd() - 0.5) * 1.7, 8, 92));
    }
    const candles = [];
    let prev = closes[0] + (rnd() - 0.5) * 1.4;
    for (let i = 0; i < n; i += 1) {
      const c = closes[i];
      const o = prev;
      const w = 0.5 + rnd() * 1.3;
      candles.push({
        x: 3 + (i / (n - 1)) * 94,
        o: o,
        c: c,
        h: Math.max(o, c) + w * (0.4 + rnd() * 0.8),
        l: Math.min(o, c) - w * (0.4 + rnd() * 0.8),
      });
      prev = c;
    }
    analysisView.cache[sc.key] = candles;
    return candles;
  }

  function analysisTrendY(sc, x) {
    const t = sc.trend;
    const k = (x - t.p1[0]) / Math.max(1, t.p2[0] - t.p1[0]);
    return t.p1[1] + (t.p2[1] - t.p1[1]) * k;
  }

  function drawAnalysis() {
    const cv = $('#analysis-canvas');
    const v = analysisView;
    if (!cv || !v.visible) return;
    const sc = ANALYSIS_SCENARIOS[v.scenario];
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = cv.getBoundingClientRect();
    const W = Math.max(320, Math.round(rect.width || 900));
    const H = Math.max(200, Math.round(rect.height || (W * 520 / 1120)));
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
    }
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.direction = 'ltr';
    ctx.clearRect(0, 0, W, H);

    const PL = 16, PR = 96, PT = 26, PB = 30;
    const X = (x) => PL + (x / 100) * (W - PL - PR);
    const Y = (y) => (H - PB) - (y / 100) * (H - PT - PB);
    const bull = PATTERN_CANDLE_COLOR.bull;
    const bear = PATTERN_CANDLE_COLOR.bear;
    const acc = sc.tone === 'bull' ? bull : bear;

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,255,255,0.055)';
    for (let gy = 0; gy <= 4; gy += 1) {
      const y = Y(gy * 25);
      ctx.beginPath(); ctx.moveTo(PL, y); ctx.lineTo(W - PR + 8, y); ctx.stroke();
    }
    for (let gx = 0; gx <= 6; gx += 1) {
      const x = X(gx * (100 / 6));
      ctx.beginPath(); ctx.moveTo(x, PT); ctx.lineTo(x, H - PB); ctx.stroke();
    }
    ctx.font = '600 11px Cairo, sans-serif';
    ctx.textBaseline = 'middle';

    const drawZone = (z, demand) => {
      const color = demand
        ? { fill: 'rgba(14,203,129,0.09)', line: 'rgba(14,203,129,0.75)' }
        : { fill: 'rgba(246,70,93,0.09)', line: 'rgba(246,70,93,0.75)' };
      const x1 = X(z.x1), x2 = X(z.x2);
      const yTop = Y(z.hi), yBot = Y(z.lo);
      ctx.fillStyle = color.fill;
      ctx.fillRect(x1, yTop, x2 - x1, yBot - yTop);
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = color.line;
      ctx.lineWidth = 1.3;
      ctx.strokeRect(x1, yTop, x2 - x1, yBot - yTop);
      ctx.setLineDash([]);
      patternCtxLabel(ctx, z.label, x1 + 6, yTop - 10, color.line, 'start');
    };

    if (v.show.zones) {
      drawZone(sc.demand, true);
      drawZone(sc.supply, false);
    }

    if (v.show.trend) {
      const t = sc.trend;
      ctx.strokeStyle = 'rgba(77,157,255,0.9)';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([7, 5]);
      ctx.beginPath(); ctx.moveTo(X(t.p1[0]), Y(t.p1[1])); ctx.lineTo(X(t.p2[0]), Y(t.p2[1])); ctx.stroke();
      ctx.globalAlpha = 0.55;
      ctx.beginPath(); ctx.moveTo(X(t.p1[0]), Y(t.p1[1] + t.offset)); ctx.lineTo(X(t.p2[0]), Y(t.p2[1] + t.offset)); ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
      patternCtxLabel(ctx, 'خط اتجاه + قناة سعرية', X(t.p1[0]) + 6, Y(t.p1[1] + t.offset) - 12, 'rgba(126,183,255,0.95)', 'start');
    }

    const candles = analysisCandles(sc);
    const spacing = ((W - PL - PR) / Math.max(1, candles.length - 1)) * 0.94;
    const cw = Math.max(2.5, Math.min(9, spacing * 0.62));
    candles.forEach((c) => {
      const col = c.c >= c.o ? bull : bear;
      const x = X(c.x);
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = 1.1;
      ctx.beginPath(); ctx.moveTo(x, Y(c.h)); ctx.lineTo(x, Y(c.l)); ctx.stroke();
      const yTop = Y(Math.max(c.o, c.c));
      const yBot = Y(Math.min(c.o, c.c));
      ctx.fillRect(x - cw / 2, yTop, cw, Math.max(1.2, yBot - yTop));
    });

    if (v.show.trigger) {
      const tr = sc.trigger;
      ctx.setLineDash([6, 5]);
      ctx.strokeStyle = acc;
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(X(tr.x1), Y(tr.y)); ctx.lineTo(X(99), Y(tr.y)); ctx.stroke();
      ctx.setLineDash([]);
      patternCtxLabel(ctx, tr.label, W - 8, Y(tr.y) - 10, acc, 'end');

      const dx = X(tr.dotX), dy = Y(tr.y);
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = acc;
      ctx.beginPath(); ctx.arc(dx, dy, 12, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.arc(dx, dy, 4.5, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#050b14'; ctx.lineWidth = 1.6; ctx.stroke();
      patternCtxLabel(ctx, sc.tone === 'bull' ? 'اختراق مؤكد' : 'كسر مؤكد', dx + 10, dy - 16, acc, 'start');

      const rx = X(tr.retestX);
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = acc;
      ctx.lineWidth = 1.3;
      ctx.beginPath(); ctx.moveTo(dx + 8, dy); ctx.lineTo(rx - 8, Y(tr.y)); ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath(); ctx.arc(rx, Y(tr.y), 3.4, 0, Math.PI * 2); ctx.fill();
      patternCtxLabel(ctx, 'إعادة اختبار', rx + 8, Y(tr.y) + 16, acc, 'start');
    }

    if (v.show.plan) {
      const pl = sc.plan;
      const px1 = X(pl.x1), px2 = X(pl.x2);
      const yHi = Y(pl.entryHi), yLo = Y(pl.entryLo);
      ctx.fillStyle = sc.tone === 'bull' ? 'rgba(14,203,129,0.10)' : 'rgba(246,70,93,0.10)';
      ctx.fillRect(px1, yHi, px2 - px1, yLo - yHi);
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = sc.tone === 'bull' ? 'rgba(14,203,129,0.8)' : 'rgba(246,70,93,0.8)';
      ctx.lineWidth = 1.2;
      ctx.strokeRect(px1, yHi, px2 - px1, yLo - yHi);
      ctx.setLineDash([]);
      patternCtxLabel(ctx, 'منطقة الدخول', px2 - 6, (yHi + yLo) / 2, sc.tone === 'bull' ? bull : bear, 'end');

      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = bear;
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(X(pl.x1 - 8), Y(pl.stop)); ctx.lineTo(X(99), Y(pl.stop)); ctx.stroke();
      ctx.setLineDash([]);
      patternCtxLabel(ctx, 'وقف الخسارة', W - 8, Y(pl.stop) - 10, bear, 'end');

      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = bull;
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(X(pl.x1 - 8), Y(pl.target)); ctx.lineTo(X(99), Y(pl.target)); ctx.stroke();
      ctx.setLineDash([]);
      patternCtxLabel(ctx, 'الهدف', W - 8, Y(pl.target) - 10, bull, 'end');
    }

    ctx.font = '600 11px Cairo, sans-serif';
    ctx.fillStyle = 'rgba(139,147,167,0.85)';
    ctx.textAlign = 'start';
    ctx.fillText('السعر', 6, H - 8);
    ctx.textAlign = 'end';
    ctx.fillText('الزمن ←', W - 8, H - 8);
    ctx.textAlign = 'start';
  }

  function analysisPlanHtml(sc) {
    const mid = (sc.plan.entryLo + sc.plan.entryHi) / 2;
    const risk = Math.abs(mid - sc.plan.stop);
    const reward = Math.abs(sc.plan.target - mid);
    const rr = (reward / Math.max(1, risk)).toFixed(1);
    const chips = [
      ['الدخول', `${sc.plan.entryLo} – ${sc.plan.entryHi}`, 'entry'],
      ['وقف الخسارة', String(sc.plan.stop), 'stop'],
      ['الهدف', String(sc.plan.target), 'target'],
      ['عائد/مخاطرة', `≈ 1 : ${rr}`, 'rr'],
    ];
    return chips.map((c) => `<div class="analysis-chip analysis-chip--${c[2]}"><span>${c[0]}</span><b>${c[1]}</b></div>`).join('');
  }

  function analysisExplainHtml(sc) {
    const buy = sc.tone === 'bull';
    const act = buy ? 'الشراء (Buy)' : 'البيع (Sell)';
    const steps = [
      {
        t: 'قصة الشارت خطوة بخطوة',
        html: `<p>${esc(sc.story)}</p><p style="margin-top:6px">الشموع هنا توضيحية (رسم تعليمي مش سعر حقيقي)، وكل شمعة بتحكي صراع بين مشترين وبائعين خلال فترة زمنية.</p>`,
      },
      {
        t: 'قراءة مناطق العرض/الطلب (المقاومة/الدعم)',
        html: `<p>${esc(sc.zoneNote)}</p><ul><li>منطقة العرض/المقاومة بتترسم فوق تجمع شموع فاشلة في الصعود، ومنطقة الطلب/الدعم تحت تجمع شموع ارتدت منها لأعلى.</li><li>المنطقة نطاق مش خط سعري واحد — قوة المنطقة بتزيد كل ما السعر احترمها أكتر من مرة.</li></ul>`,
      },
      {
        t: 'خط الاتجاه والقناة',
        html: `<p>${esc(sc.trendNote)}</p><p style="margin-top:6px">خط الاتجاه بيترسم على قمم أو قيعان متتالية، والقناة عبارة عن خط موازي له — السعر بيمشي بينهم في أغلب الوقت.</p>`,
      },
      {
        t: 'نقطة القرار: الكسر وإعادة الاختبار',
        html: `<p>${esc(sc.triggerNote)}</p><ul><li>سيناريو ${act} بيبقى صالح بعد إغلاق شمعة خارج مستوى الكسر (60 للشراء / 40 للبيع في المثال ده).</li><li>لو رجع السعر جوه المستوى المكسور وأغلق عكسه — الإشارة اتلغت، والأفضل الانتظار أو تفعيل وقف الخسارة.</li></ul>`,
      },
      {
        t: 'خطة الصفقة التعليمية',
        html: `<ul><li><b>منطقة الدخول:</b> بعد تأكيد الكسر وإعادة الاختبار (مش أثناء الكسر نفسه).</li><li><b>وقف الخسارة:</b> ${esc(sc.riskNote)}</li><li><b>الهدف:</b> عند أول منطقة عرض/طلب متعارضة مع اتجاه الصفقة.</li><li><b>حجم المركز:</b> حدّد الخسارة المحتملة عند الوقف بحد أقصى 1–2% من رصيد الحساب التعليمي.</li><li><b>عائد/مخاطرة:</b> قارِن مسافة الهدف بمسافة الوقف قبل الدخول — نسبة أقل من 1:1.5 غالباً متستاهلش المخاطرة.</li></ul>`,
      },
    ];
    let html = `<p class="pattern-explain__lead"><b>فكرة التحليل التطبيقي:</b> بدل ما تحفظ النموذج، هنطبّق خطوات التحليل الفني على شارت داكن كامل — مناطق عرض/طلب، خط اتجاه وقناة، كسر وإعادة اختبار، ثم خطة ${act} بوقف وهدف.</p>`;
    html += '<ol class="pattern-steps">';
    steps.forEach((s, i) => {
      html += `<li class="pattern-step"><span class="pattern-step__num">${i + 1}</span><div class="pattern-step__body"><h4>${esc(s.t)}</h4>${s.html}</div></li>`;
    });
    html += '</ol>';
    html += `<p class="pattern-disclaimer"><b>تنويه تعليمي:</b> الشارت والسيناريو هنا توضيحيان بالكامل داخل منصة BallourTrade — مش توصية تداول ولا دعوة للشراء أو البيع، والأسعار مش حقيقية. التداول الحقيقي فيه مخاطر عالية ممکن تخسّر رأس المال، والتدريب يكون على الحساب التدريبي.</p>`;
    return html;
  }

  function syncAnalysisUi() {
    const sc = ANALYSIS_SCENARIOS[analysisView.scenario];
    setText('#analysis-sub', `BallourTrade · ${sc.label} · شارت توضيحي تعليمي (ليس سعر حقيقي)`);
    const badge = $('#analysis-badge');
    if (badge) badge.textContent = sc.tone === 'bull' ? 'شراء تعليمي' : 'بيع تعليمي';
    const modal = $('#analysis-modal');
    if (modal) modal.querySelectorAll('[data-analysis-scenario]').forEach((b) => b.classList.toggle('is-active', b.getAttribute('data-analysis-scenario') === analysisView.scenario));
    const plan = $('#analysis-plan');
    if (plan) plan.innerHTML = analysisPlanHtml(sc);
    const explain = $('#analysis-explain');
    if (explain) explain.innerHTML = analysisExplainHtml(sc);
  }

  function openAnalysis() {
    const modal = $('#analysis-modal');
    if (!modal) return;
    analysisView.visible = true;
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    syncAnalysisUi();
    const body = $('#analysis-body');
    if (body) body.scrollTop = 0;
    drawAnalysis();
    requestAnimationFrame(() => { if (analysisView.visible) drawAnalysis(); });
  }

  function closeAnalysis() {
    analysisView.visible = false;
    const modal = $('#analysis-modal');
    if (modal) modal.hidden = true;
    const guide = $('#guide-modal');
    const pattern = $('#pattern-modal');
    const openOther = (guide && !guide.hidden) || (pattern && !pattern.hidden);
    document.body.style.overflow = openOther ? 'hidden' : '';
  }

  function bindAnalysis() {
    const modal = $('#analysis-modal');
    if (!modal) return;
    const openBtn = $('#open-analysis');
    if (openBtn) openBtn.addEventListener('click', openAnalysis);
    const close = $('#analysis-close');
    if (close) close.addEventListener('click', closeAnalysis);
    const demo = $('#analysis-demo');
    if (demo) demo.addEventListener('click', () => {
      const side = analysisView.scenario === 'sell' ? 'sell' : 'buy';
      closeAnalysis();
      const guide = $('#guide-modal');
      if (guide && !guide.hidden) closeGuide();
      window.setTimeout(() => {
        if (window.PulseTrade) {
          window.PulseTrade.open('crypto:bitcoin');
          if (typeof window.PulseTrade.setSide === 'function') window.PulseTrade.setSide(side);
        }
      }, 80);
    });
    modal.querySelectorAll('[data-analysis-close]').forEach((n) => n.addEventListener('click', closeAnalysis));
    modal.querySelectorAll('[data-analysis-scenario]').forEach((btn) => {
      btn.addEventListener('click', () => {
        analysisView.scenario = btn.getAttribute('data-analysis-scenario') || 'buy';
        syncAnalysisUi();
        drawAnalysis();
      });
    });
    modal.querySelectorAll('[data-analysis-toggle]').forEach((cb) => {
      cb.addEventListener('change', () => {
        analysisView.show[cb.getAttribute('data-analysis-toggle')] = cb.checked;
        drawAnalysis();
      });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modal.hidden) { e.stopPropagation(); closeAnalysis(); }
    }, true);
    window.addEventListener('resize', () => {
      if (modal && !modal.hidden) drawAnalysis();
    });
  }

  /* ------------------------------ نقاط الأسبوع ------------------------------ */
  async function loadWeeklyXp() {
    if (!currentUser) return;
    try {
      const res = await fetch('/api/xp/me', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.ok || !data.week) return;
      renderWeeklyXp(data.week);
    } catch (error) { /* تجاهل */ }
  }
  function renderWeeklyXp(week) {
    const xp = Number(week.xp) || 0;
    const goal = Number(week.goal) || 1000;
    setText('#profile-week-xp', String(xp));
    setText('#profile-week-xp-2', `${xp} / ${goal} XP`);
    const bar = $('#profile-week-bar');
    if (bar) bar.style.width = `${Math.min(100, (xp / goal) * 100)}%`;
    const label = $('#profile-week-label');
    if (label) label.textContent = xp >= goal
      ? 'وصلت لهدف الأسبوع — استمر!'
      : `باقي ${Math.max(0, goal - xp)} XP لهدف الأسبوع · 40 XP لكل 1000$ ربح · +50 بونص لصفقة ≥ 2000$`;
  }
  window.addEventListener('pulse:xp', (event) => {
    if (event && event.detail) renderWeeklyXp(event.detail);
  });

  /* ------------------------------ استكمال البيانات (Onboarding) ------------------------------ */
  let onboardEmailTarget = '';
  function openOnboarding(user) {
    const modal = $('#onboard-modal');
    if (!modal) return;
    const name = $('#onb-fullname');
    if (name) name.value = (user && (user.full_name || user.username)) || '';
    onboardEmailTarget = (user && user.email) || '';
    setText('#onboard-email', onboardEmailTarget);
    const otpForm = $('#onboard-otp-form');
    const form = $('#onboard-form');
    if (form) form.hidden = false;
    if (otpForm) otpForm.hidden = true;
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
  }
  function closeOnboarding() {
    const modal = $('#onboard-modal');
    if (modal) modal.hidden = true;
    if (!document.querySelector('.modal:not([hidden])')) document.body.style.overflow = '';
  }
  function maybeShowOnboarding(user) {
    if (!user) return;
    if (user.needs_onboarding) openOnboarding(user);
    else if (!currentUser || !currentUser.needs_onboarding) {
      // الحساب مكتمل — اقفل نافذة الاستكمال لو مفتوحة
      const modal = $('#onboard-modal');
      if (modal && !modal.hidden) closeOnboarding();
    }
  }

  /* ------------------------------ جولة الترحيب (3 خطوات) ------------------------------ */
  const tourState = { index: 0, saving: false };
  const TOUR_STEPS = 3;

  function renderTour() {
    const modal = $('#tour-modal');
    if (!modal) return;
    modal.querySelectorAll('[data-tour-step]').forEach((sec) => {
      sec.classList.toggle('is-active', Number(sec.getAttribute('data-tour-step')) === tourState.index);
    });
    modal.querySelectorAll('#tour-dots span').forEach((dot, i) => {
      dot.classList.toggle('is-active', i === tourState.index);
    });
    const next = $('#tour-next');
    if (next) next.textContent = tourState.index >= TOUR_STEPS - 1 ? 'افتح صفقة تجريبية' : 'التالي';
  }

  function openTour() {
    const modal = $('#tour-modal');
    if (!modal) return;
    tourState.index = 0;
    renderTour();
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  async function persistTourDone() {
    if (!currentUser || currentUser.tour_done) return;
    currentUser.tour_done = true;
    saveAccount(currentUser);
    if (tourState.saving) return;
    tourState.saving = true;
    try {
      await fetch('/api/onboarding/tour-done', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: '{}',
      });
    } catch (error) { /* الجولة اتقفلت محلياً — مش هنعطّل المستخدم */ }
    finally { tourState.saving = false; }
  }

  function closeTour(save) {
    const modal = $('#tour-modal');
    if (modal) modal.hidden = true;
    if (!document.querySelector('.modal:not([hidden])')) document.body.style.overflow = '';
    if (save !== false) persistTourDone();
  }

  function maybeShowTour(user) {
    if (!user || user.needs_onboarding || user.tour_done || user.is_staff) return;
    const modal = $('#tour-modal');
    if (!modal || !modal.hidden) return;
    window.setTimeout(() => {
      if (currentUser && !currentUser.tour_done) openTour();
    }, 550);
  }

  function bindTour() {
    const modal = $('#tour-modal');
    if (!modal) return;
    const next = $('#tour-next');
    if (next) next.addEventListener('click', () => {
      if (tourState.index >= TOUR_STEPS - 1) {
        closeTour(true);
        window.setTimeout(startHeroSimulation, 90);
        return;
      }
      tourState.index += 1;
      renderTour();
    });
    const skip = $('#tour-skip');
    if (skip) skip.addEventListener('click', () => closeTour(true));
    const close = $('#tour-close');
    if (close) close.addEventListener('click', () => closeTour(true));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modal.hidden) closeTour(true);
    });
  }
  async function submitOnboarding(e) {
    if (e) e.preventDefault();
    const fullName = fieldValue('#onb-fullname').trim();
    const phone = fieldValue('#onb-phone').trim();
    const pass = fieldValue('#onb-password');
    const pass2 = fieldValue('#onb-password2');
    showBox('#onb-error', '');
    if (fullName.length < 2) { showBox('#onb-error', 'اكتب اسمك الكامل'); return; }
    if (!/^\+[1-9]\d{6,14}$/.test(phone.replace(/[\s\-()]/g, ''))) { showBox('#onb-error', ACCOUNT_ERRORS.invalid_phone); return; }
    if (pass.length < 8) { showBox('#onb-error', ACCOUNT_ERRORS.weak_password); return; }
    if (pass !== pass2) { showBox('#onb-error', 'كلمتا المرور غير متطابقتين'); return; }
    const btn = $('#onb-submit');
    if (btn) btn.disabled = true;
    try {
      await profileApi('/api/onboarding/start', 'POST', {
        full_name: fullName, phone: phone.replace(/[\s\-()]/g, ''), password: pass,
      });
      const form = $('#onboard-form');
      const otpForm = $('#onboard-otp-form');
      if (form) form.hidden = true;
      if (otpForm) otpForm.hidden = false;
      const code = $('#onb-code');
      if (code) { code.value = ''; code.focus(); }
      toast('بعتنالك كود التحقق — اكتبه عشان تكمّل', 'success');
    } catch (error) {
      if (error.message !== 'auth_required') showBox('#onb-error', error.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  async function verifyOnboarding(e) {
    if (e) e.preventDefault();
    const code = fieldValue('#onb-code').trim();
    showBox('#onb-otp-error', '');
    if (!/^\d{6}$/.test(code)) { showBox('#onb-otp-error', 'اكتب كود 6 أرقام'); return; }
    const btn = $('#onb-verify');
    if (btn) btn.disabled = true;
    try {
      await profileApi('/api/onboarding/verify', 'POST', { code });
      closeOnboarding();
      toast('تم استكمال الحساب — أهلاً بيك في BallourTrade', 'success');
    } catch (error) {
      if (error.message !== 'auth_required') showBox('#onb-otp-error', error.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  async function resendOnboarding() {
    try {
      const data = await profileApi('/api/onboarding/resend', 'POST', {});
      toast(data.message || 'تم إرسال كود جديد', 'success');
    } catch (error) {
      if (error.message !== 'auth_required') showBox('#onb-otp-error', error.message);
    }
  }
  function bindOnboarding() {
    const form = $('#onboard-form');
    if (form) form.addEventListener('submit', submitOnboarding);
    const otpForm = $('#onboard-otp-form');
    if (otpForm) otpForm.addEventListener('submit', verifyOnboarding);
    const resend = $('#onb-resend');
    if (resend) resend.addEventListener('click', resendOnboarding);
  }

  /* ------------------------------------------------------------
     حساب حقيقي + لوحة الإدارة
     ------------------------------------------------------------ */
  const ACCOUNT_KEY = 'pulselive.account.v1';
  const ACCOUNT_ERRORS = {
    invalid_username: 'اسم المستخدم غير صالح — من 3 إلى 24 حرفاً بدون مسافات',
    invalid_email: 'اكتب بريداً إلكترونياً صحيحاً',
    weak_password: 'كلمة المرور قصيرة — 8 أحرف على الأقل',
    username_taken: 'اسم المستخدم محجوز — جرّب اسماً آخر',
    email_taken: 'البريد الإلكتروني مسجّل بالفعل',
    rate_limited: 'محاولات كثيرة — حاول بعد دقائق',
    too_large: 'البيانات كبيرة جداً — جرّب مرة أخرى',
    registration_closed: 'التسجيل مقفول مؤقتاً — المنصة في الوضع الخاص',
    user_suspended: 'الحساب موقوف من إدارة المنصة — تواصل مع الدعم',
    google_failed: 'تعذّر التحقق من حساب Google — جرّب تاني',
    google_unavailable: 'دخول Google غير متاح حالياً — جرّب تاني، أو استخدم التسجيل بالبريد الإلكتروني',
    google_not_configured: 'دخول Google غير مُهيّأ على السيرفر — أضف GOOGLE_CLIENT_ID في ملف .env وأعد تشغيل السيرفر',
    google_conflict: 'البريد ده مرتبط بحساب Google تاني — استخدم حساب Google الأصلي',
    google_inapp: 'دخول Google مش شغال جوه متصفح التطبيقات (فيسبوك/إنستجرام/واتساب…). افتح الموقع في Safari أو Chrome من برّه، أو سجّل بالبريد الإلكتروني.',
    google_popup: 'المتصفح منع نافذة تسجيل Google — اسمح بالنوافذ المنبثقة للموقع ده، أو سجّل بالبريد الإلكتروني.',
    google_origin: 'دخول Google مش مفعّل للنطاق ده — لازم تضيف الدومين الحالي (HTTPS) في Authorized JavaScript origins في Google Cloud Console.',
    auth_required: 'لازم تسجّل دخول الأول عشان تستخدم أدوات المنصة',
    invalid_credentials: 'اسم المستخدم أو كلمة المرور غير صحيحة',
    invalid_full_name: 'اكتب اسمك الكامل (حرفين على الأقل، بدون رموز غريبة)',
    invalid_phone: 'رقم الهاتف غير صالح — اختار الدولة واكتب الرقم صح',
    phone_taken: 'رقم الهاتف ده مستخدم في حساب تاني',
    email_unverified: 'الحساب لسه مش متفعّل — اكتب كود التحقق اللي بعتناه على بريدك',
    already_verified: 'البريد متحقق بالفعل — سجّل الدخول',
    smtp_not_configured: 'إرسال كود التحقق غير مفعّل على السيرفر — أضف إعدادات SMTP في .env وأعد التشغيل',
    otp_send_failed: 'تعذّر إرسال الكود دلوقتي — جرّب تاني بعد شوية',
    otp_invalid: 'الكود غلط — راجع الأرقام وجرّب تاني',
    otp_expired: 'انتهت صلاحية الكود — اطلب كود جديد',
    otp_locked: 'محاولات كثيرة غلط — اطلب كود جديد',
    otp_missing: 'مفيش كود نشط — اطلب كود جديد',
    otp_cooldown: 'استنى شوية قبل طلب كود جديد',
    otp_rate_limited: 'طلبت أكواد كتير — جرّب بعد ساعة',
    wrong_password: 'كلمة المرور الحالية غير صحيحة',
    same_password: 'كلمة المرور الجديدة لازم تكون مختلفة عن الحالية',
    same_email: 'البريد الجديد نفس البريد الحالي',
    same_phone: 'الرقم الجديد نفس الرقم الحالي',
    note_too_long: 'الملاحظات أطول من 500 حرف',
    nothing_to_update: 'مفيش تغييرات للحفظ',
    admin_auth: 'مفيش صلاحية للوصول',
    admin_only: 'مفيش صلاحية للوصول',
    super_admin_protected: 'حساب السوبر أدمن محمي — لا يمكن تعديله أو حذفه',
    role_forbidden: 'لا يمكن تغيير أدوار الحسابات — السوبر أدمن محدد بالبريد',
    network: 'تعذّر الاتصال بالسيرفر — جرّب تاني',
  };
  const BINANCE_ERRORS = {
    binance_format: 'أدخل API Key و API Secret صحيحين (حروف وأرقام فقط)',
    binance_auth: 'بيانات Binance غير صحيحة — راجع المفتاح وصلاحية القراءة',
    binance_time: 'ساعة الجهاز غير متزامنة مع Binance — اضبط الوقت وجرّب تاني',
    binance_rate: 'تم تجاوز حد الطلبات على Binance — استنى شوية',
    binance_network: 'تعذّر الاتصال بـ Binance — راجع اتصال الإنترنت',
    binance_missing: 'مفاتيح Binance غير محفوظة — اربط الحساب الأول',
    binance_error: 'رفضت Binance الطلب — جرّب تاني',
    admin_auth: 'مفيش صلاحية للوصول',
    admin_only: 'مفيش صلاحية للوصول',
  };
  const EXEC_ERRORS = {
    binance_exec: 'إعداد التنفيذ غير صالح — راجع الوضع والحد الأقصى',
    binance_format: 'أدخل مفاتيح Testnet صحيحة (حروف وأرقام فقط)',
    binance_missing: 'المفاتيح مش كاملة — اربط Binance الأول أو اكتب مفاتيح Testnet',
    binance_auth: 'المفاتيح مرفوضة — تأكد إن صلاحية Futures مفعّلة على المفتاح',
    binance_time: BINANCE_ERRORS.binance_time,
    binance_rate: BINANCE_ERRORS.binance_rate,
    binance_network: BINANCE_ERRORS.binance_network,
    binance_symbol: 'الرمز ده غير متاح على Binance Futures',
    binance_error: 'رفضت Binance الطلب — جرّب تاني',
    network: 'تعذّر الاتصال بالسيرفر — جرّب تاني',
  };
  const DEMO_ERRORS = {
    empty: 'اكتب مبلغ صحيح الأول',
    range: 'المبلغ لازم يكون بين 0 و 100,000,000 USDT',
    notready: 'محفظة التداول غير جاهزة — افتح شاشة التداول وجرّب تاني',
    failed: 'تعذّر تحديث المحفظة التجريبية',
  };
  const USERNAME_RE = /^[A-Za-z0-9_.\-\u0600-\u06FF]{3,24}$/;
  const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[A-Za-z]{2,24}$/;
  const FULL_NAME_RE = /^[\u0600-\u06FFA-Za-z][\u0600-\u06FFA-Za-z .'\-]{1,59}$/;

  let accountBusy = false;
  let adminBusy = false;
    let adminSearchTimer = 0;
  let registrationOpen = true;
  let ownerPrivateMode = true;
  let googleConfig = null;
  let googleScriptPromise = null;
  let googleRendered = false;
  let googleAwaitingCredential = false;
  let currentUser = null;
  let profileSubscription = null;
  let phoneRegister = null;
  let phoneProfile = null;
  let otpState = { userId: 0, purpose: 'verify_email', resendAt: 0, timer: 0, target: '' };
  let ownerBusy = false;
  let binanceLinked = false;
  let binanceBusy = false;
  let binanceSnapshot = null;
  let execBusy = false;
  let execState = null;
  let demoBusy = false;

  const setText = (selector, value) => {
    const node = $(selector);
    if (node) node.textContent = String(value);
  };
  const fieldValue = (selector) => {
    const node = $(selector);
    return node ? node.value : '';
  };

  function authStamp(value) {
    const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    return match ? `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}` : (String(value || '') || '—');
  }

  function authClock() {
    const now = new Date();
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }

  function readAccount() {
    try {
      const raw = localStorage.getItem(ACCOUNT_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && parsed.username ? parsed : null;
    } catch (error) {
      return null;
    }
  }

  function saveAccount(user) {
    try { localStorage.setItem(ACCOUNT_KEY, JSON.stringify(user)); } catch (error) { /* تجاهل */ }
    setAdminAccess(user);
  }

  function setAuthBusy(buttonSelector, busy) {
    const btn = $(buttonSelector);
    if (!btn) return;
    btn.disabled = busy;
    btn.classList.toggle('is-busy', busy);
    const spin = $('.checkout__spinner', btn);
    if (spin) spin.hidden = !busy;
  }

  function showAccountError(code) {
    const box = $('#account-error');
    if (!box) return;
    box.textContent = ACCOUNT_ERRORS[code] || ACCOUNT_ERRORS.network;
    box.hidden = false;
  }

  function clearAccountError() {
    const box = $('#account-error');
    if (box) box.hidden = true;
  }

  function googleVisible() {
    if (readAccount()) return false;
    const otp = $('#otp-panel');
    if (otp && !otp.hidden) return false;
    return true;
  }

  // متصفحات التطبيقات المدمجة (فيسبوك/إنستجرام/تيك توك/واتساب/لينكدإن…) بتمنع
  // نوافذ Google ومنها بتيجي شاشة بيضاء على الموبايل — بنكتشفها ونطلب فتح متصفح حقيقي.
  function isInAppBrowser() {
    const ua = navigator.userAgent || '';
    const known = /FBAN|FBAV|FB_IAB|FB4A|Instagram|Line\/|WhatsApp|Snapchat|Twitter|LinkedInApp|MicroMessenger|TikTok|musical_ly|Pinterest/i.test(ua);
    const androidWebView = /Android/i.test(ua) && /\bwv\b/i.test(ua);
    return known || androidWebView;
  }

  function applyGoogleVisibility() {
    const wrap = $('#auth-google');
    if (!wrap) return;
    const show = googleVisible();
    wrap.hidden = !show;
    const divider = $('#auth-google-or');
    if (divider) divider.hidden = !registrationOpen;
    const fallback = $('#google-fallback');
    const hint = $('#google-hint');
    const host = $('#google-btn');
    const enabled = !!(googleConfig && googleConfig.enabled);
    const blocked = enabled && isInAppBrowser();
    if (fallback) fallback.hidden = enabled || blocked;
    if (hint) hint.hidden = !!(enabled && !blocked && googleRendered);
    if (host) host.hidden = !enabled || blocked;
    if (show && blocked) {
      console.warn('[Google] متصفح داخل تطبيق مدمج — GIS مش هيشتغل هنا:', navigator.userAgent);
      showGoogleError('google_inapp');
    }
    if (show && enabled && !blocked) renderGoogleButton();
  }

  function applyRegistrationState(isOpen) {
    registrationOpen = !!isOpen;
    const modal = $('#account-modal');
    if (!currentUser && modal && !modal.hidden) {
      showAuthTab(registrationOpen ? 'register' : 'login');
    }
    applyGoogleVisibility();
  }

  async function loadGoogleConfig() {
    try {
      const res = await fetch('/api/auth/google/config', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!res.ok) {
        console.warn('[Google] تعذّر قراءة /api/auth/google/config — status', res.status);
        return;
      }
      const data = await res.json();
      if (!data || !data.ok) {
        console.warn('[Google] استجابة إعدادات Google غير صالحة', data);
        return;
      }
      googleConfig = data;
      if (typeof data.registration_open === 'boolean') registrationOpen = data.registration_open;
      if (typeof data.private_mode === 'boolean') ownerPrivateMode = data.private_mode;
      if (data.enabled) {
        console.info(
          '[Google] مفعّل — client_id ينتهي بـ', String(data.client_id || '').slice(-24),
          '| الأصل:', data.origin || location.origin, '| HTTPS:', data.https, '| متصفح مدمج:', isInAppBrowser(),
        );
      } else {
        console.warn('[Google] غير مفعّل: السيرفر لم يجد GOOGLE_CLIENT_ID (تحقق من .env بجوار app.py ثم أعد التشغيل)');
      }
      applyGoogleVisibility();
    } catch (error) {
      console.warn('[Google] تعذّر الاتصال بالسيرفر لقراءة إعدادات Google', error);
    }
  }

  function loadGoogleScript() {
    if (window.google && window.google.accounts && window.google.accounts.id) return Promise.resolve(true);
    if (!googleScriptPromise) {
      googleScriptPromise = new Promise((resolve) => {
        const script = document.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.async = true;
        script.defer = true;
        script.onload = () => resolve(true);
        script.onerror = () => {
          console.error('[Google] فشل تحميل سكربت Google Identity Services من https://accounts.google.com/gsi/client — تحقق من الاتصال أو مانع الإعلانات/CSP');
          googleScriptPromise = null;
          resolve(false);
        };
        document.head.appendChild(script);
      });
    }
    return googleScriptPromise;
  }

  function showGoogleError(code) {
    const box = $('#google-error');
    if (!box) return;
    box.textContent = ACCOUNT_ERRORS[code] || ACCOUNT_ERRORS.network;
    box.hidden = false;
  }

  function clearGoogleError() {
    const box = $('#google-error');
    if (box) box.hidden = true;
  }

  async function renderGoogleButton(force) {
    if (!googleVisible()) return;
    const modal = $('#account-modal');
    if (!modal || modal.hidden) return;
    if (googleRendered && !force) return;
    const wrap = $('#auth-google');
    const fallback = $('#google-fallback');
    const hint = $('#google-hint');
    if (isInAppBrowser()) {
      const host = $('#google-btn');
      if (host) host.hidden = true;
      if (fallback) fallback.hidden = true;
      if (hint) hint.hidden = true;
      console.warn('[Google] متصفح تطبيق مدمج — مش هنرسم زر GIS عشان نتجنب الشاشة البيضاء. الأصل:', location.origin);
      showGoogleError('google_inapp');
      return;
    }
    if (wrap) wrap.classList.add('is-loading');
    const ok = await loadGoogleScript();
    if (wrap) wrap.classList.remove('is-loading');
    if (!ok) {
      const host = $('#google-btn');
      if (host) host.hidden = true;
      if (fallback) fallback.hidden = false;
      if (hint) hint.hidden = false;
      showGoogleError('google_unavailable');
      return;
    }
    try {
      window.google.accounts.id.initialize({
        client_id: googleConfig.client_id,
        callback: handleGoogleCredential,
        auto_select: false,
        cancel_on_tap_outside: true,
        ux_mode: 'popup',
        itp_support: true,
        use_fedcm_for_prompt: true,
      });
      const host = $('#google-btn');
      if (host) {
        host.innerHTML = '';
        // على الموبايل الضيق: عرض الزر على مقاس الحاوية بدل 320px الثابتة
        // اللي كانت بتطلع بره الشاشة وتسبب فراغ/قص في المودال.
        const hostWidth = Math.max(200, Math.min(320, Math.round(host.clientWidth || host.parentElement && host.parentElement.clientWidth || 320)));
        console.info('[Google] رسم الزر — الأصل:', location.origin, '| HTTPS:', location.protocol === 'https:', '| عرض:', hostWidth);
        window.google.accounts.id.renderButton(host, {
          type: 'standard',
          theme: 'filled_black',
          size: 'large',
          shape: 'pill',
          text: 'continue_with',
          logo_alignment: 'left',
          width: hostWidth,
          locale: 'ar',
        });
        if (!host.dataset.watchPopup) {
          host.dataset.watchPopup = '1';
          host.addEventListener('click', () => {
            googleAwaitingCredential = true;
            window.setTimeout(() => {
              if (!googleAwaitingCredential || accountBusy || !googleVisible()) return;
              if (document.hasFocus() && document.visibilityState === 'visible') {
                console.warn('[Google] مفيش نافذة Google ظهرت بعد الضغط — المتصفح غالباً حظر الـ popup');
                showGoogleError('google_popup');
              }
            }, 3000);
          });
        }
        googleRendered = true;
        host.hidden = false;
        if (fallback) fallback.hidden = true;
        if (hint) hint.hidden = true;
        clearGoogleError();
        window.setTimeout(() => {
          if (!googleRendered || !host.isConnected || host.hidden) return;
          if (host.childElementCount === 0) {
            console.warn(
              '[Google] GIS لم يرسم زر Google — تأكد أن أصل الدومين مضاف في Authorized JavaScript origins',
              'وأن client_id صحيح. current client_id ينتهي بـ', String(googleConfig.client_id || '').slice(-24),
            );
            googleRendered = false;
            host.hidden = true;
            if (fallback) fallback.hidden = false;
            if (hint) hint.hidden = false;
            // على HTTPS غالباً السبب إن الأصل مش مضاف في Google Cloud Console
            showGoogleError(location.protocol === 'https:' ? 'google_origin' : 'google_unavailable');
          }
        }, 1800);
      }
    } catch (error) {
      console.error('[Google] خطأ أثناء تهيئة GIS أو رسم الزر', error);
      const host = $('#google-btn');
      if (host) host.hidden = true;
      if (fallback) fallback.hidden = false;
      if (hint) hint.hidden = false;
      showGoogleError('google_unavailable');
    }
  }

  async function retryGoogleSignIn() {
    if (accountBusy) return;
    clearGoogleError();
    if (isInAppBrowser()) {
      console.warn('[Google] المحاولة من داخل متصفح تطبيق مدمج — محتاج متصفح خارجي:', navigator.userAgent);
      showGoogleError('google_inapp');
      return;
    }
    const button = $('#google-fallback');
    if (button) {
      button.disabled = true;
      button.classList.add('is-busy');
    }
    try {
      if (!googleConfig) await loadGoogleConfig();
      if (!googleConfig || !googleConfig.enabled) {
        console.warn('[Google] زر المتابعة اتعصر لكن السيرفر مش لاقي GOOGLE_CLIENT_ID — راجع .env وأعد التشغيل');
        showGoogleError('google_not_configured');
        return;
      }
      googleScriptPromise = null;
      googleRendered = false;
      const host = $('#google-btn');
      if (host) host.hidden = false;
      await renderGoogleButton(true);
    } finally {
      if (button) {
        button.disabled = false;
        button.classList.remove('is-busy');
      }
    }
  }

  async function handleGoogleCredential(response) {
    googleAwaitingCredential = false;
    const credential = response && response.credential;
    if (!credential) {
      // المستخدم قفل نافذة Google، أو المتصفح منعها — منسيبش الشاشة بيضاء
      console.info('[Google] رجع من النافذة بدون credential (إلغاء أو منع popup)');
      if (isInAppBrowser()) showGoogleError('google_inapp');
      return;
    }
    if (accountBusy) return;
    accountBusy = true;
    clearGoogleError();
    clearAccountError();
    const wrap = $('#auth-google');
    if (wrap) wrap.classList.add('is-busy');
    try {
      const res = await fetch('/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential }),
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) {
        const code = (data && data.code) || (res.status === 429 ? 'rate_limited' : 'network');
        console.error('[Google] رفض السيرفر تسجيل الدخول — code:', code, '| status:', res.status, '|', data && data.error);
        showGoogleError(code);
        return;
      }
      const user = data.user || {};
      applyAuthGate(user, {
        welcome: data.created
          ? (data.trial_started ? 'تم إنشاء الحساب — تجربة يومين بتبدأ الآن' : 'تم إنشاء الحساب بحساب Google')
          : 'تم تسجيل الدخول بحساب Google',
      });
      if (window.PulseSound) window.PulseSound.play('success');
    } catch (error) {
      showGoogleError('network');
    } finally {
      accountBusy = false;
      if (wrap) wrap.classList.remove('is-busy');
    }
  }

  async function loadAuthStatus() {
    try {
      const res = await fetch('/api/auth/status', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.ok) return;
      ownerPrivateMode = !!data.private_mode;
      applyRegistrationState(data.registration_open);
    } catch (error) { /* تجاهل — نسيب الحالة الافتراضية */ }
  }

  function accountInitials(user) {
    const name = String((user && (user.full_name || user.username || user.email)) || '').trim();
    if (!name) return '؟';
    const parts = name.replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean);
    const letters = parts.slice(0, 2).map((p) => p[0]).join('');
    return (letters || name[0]).toUpperCase();
  }

  async function copyText(value) {
    const text = String(value || '');
    if (!text) return false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (error) { /* fallback تحت */ }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch (error) {
      return false;
    }
  }

  async function copyTraderId() {
    const source = currentUser || readAccount();
    const value = source && source.trader_id;
    if (!value) { toast('معرّف المتداول مش متاح دلوقتي', 'error'); return; }
    const ok = await copyText(value);
    toast(ok ? `تم نسخ معرّف المتداول ${value}` : 'تعذّر النسخ — انسخ المعرّف يدويًا', ok ? 'success' : 'error');
  }

  function renderProfileAvatar(url) {
    const img = $('#profile-avatar-img');
    const fallback = $('#profile-avatar-fallback');
    if (!img) return;
    if (url) {
      img.src = url;
      img.hidden = false;
      if (fallback) fallback.hidden = true;
    } else {
      img.removeAttribute('src');
      img.hidden = true;
      if (fallback) fallback.hidden = false;
    }
  }

  function compressAvatar(file) {
    return new Promise((resolve, reject) => {
      if (!file || !/^image\//.test(file.type || '')) { reject(new Error('الملف ده مش صورة — اختار PNG أو JPG أو WEBP')); return; }
      if (file.size > 8 * 1024 * 1024) { reject(new Error('الصورة أكبر من 8 ميجا — جرّب صورة أصغر')); return; }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('مقدرتش أقرأ الصورة — جرّب تاني'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('الصورة تالفة أو غير مدعومة'));
        img.onload = () => {
          const size = 256;
          const srcW = img.naturalWidth || img.width || 1;
          const srcH = img.naturalHeight || img.height || 1;
          const scale = Math.max(size / srcW, size / srcH);
          const w = Math.max(1, Math.round(srcW * scale));
          const h = Math.max(1, Math.round(srcH * scale));
          const canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d');
          if (!ctx) { reject(new Error('المتصفح مش قادر يعالج الصورة')); return; }
          ctx.fillStyle = '#0b0e11';
          ctx.fillRect(0, 0, size, size);
          ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.86));
        };
        img.src = String(reader.result);
      };
      reader.readAsDataURL(file);
    });
  }

  async function uploadProfileAvatar(event) {
    if (!currentUser) { toast('سجّل دخولك الأول عشان تغيّر صورتك', 'error'); return; }
    const input = event && event.target;
    const file = input && input.files && input.files[0];
    const btn = $('#profile-avatar-btn');
    if (!file) return;
    if (btn) btn.disabled = true;
    showBox('#pa-error', '');
    try {
      const dataUrl = await compressAvatar(file);
      await profileApi('/api/profile/avatar', 'POST', { image: dataUrl });
      toast('تم تحديث صورتك الشخصية ✓', 'success');
    } catch (error) {
      if (error.message !== 'auth_required') {
        showBox('#pa-error', error.message || 'تعذّر رفع الصورة');
        toast(error.message || 'تعذّر رفع الصورة', 'error');
      }
    } finally {
      if (input) input.value = '';
      if (btn) btn.disabled = false;
    }
  }

  function updateAccountButton() {
    const label = $('#account-open-label');
    const btn = $('#account-open');
    const saved = currentUser || readAccount();
    const display = saved ? (saved.full_name || saved.username || saved.email || 'حسابي') : 'دخول';
    if (label) label.textContent = saved ? 'تبديل الحساب' : 'تسجيل / دخول';
    if (btn) btn.title = saved ? `حسابك: ${saved.username || saved.email || ''}` : 'إنشاء حساب حقيقي مجاني — بدون إيداع';
    const chipName = $('#user-chip-name');
    if (chipName) chipName.textContent = display;
    const initials = accountInitials(saved);
    const avatarUrl = saved && saved.avatar ? String(saved.avatar) : '';
    ['#user-chip-avatar', '#user-menu-avatar'].forEach((sel) => {
      const node = $(sel);
      if (!node) return;
      if (avatarUrl) node.innerHTML = `<img src="${esc(avatarUrl)}" alt="" loading="lazy">`;
      else node.textContent = initials;
    });
    const menuName = $('#user-menu-name');
    if (menuName) menuName.textContent = saved ? display : 'زائر';
    const menuSub = $('#user-menu-sub');
    if (menuSub) menuSub.textContent = saved ? (saved.email || saved.username || '') : 'سجّل دخولك للوصول لحسابك';
    const menuRoyal = $('#user-menu-royal');
    if (menuRoyal) menuRoyal.hidden = !(saved && saved.role === 'super_admin');
    const wrap = $('#user-menu-wrap');
    if (wrap) wrap.classList.toggle('is-guest', !saved);
  }

  function closeUserMenu() {
    const menu = $('#user-menu');
    const chip = $('#user-chip');
    if (menu) menu.hidden = true;
    if (chip) chip.setAttribute('aria-expanded', 'false');
  }

  function toggleUserMenu(force) {
    const menu = $('#user-menu');
    const chip = $('#user-chip');
    if (!menu || !chip) return;
    const open = force != null ? force : menu.hidden;
    menu.hidden = !open;
    chip.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) updateAccountButton();
  }

  function bindUserMenu() {
    const chip = $('#user-chip');
    const menu = $('#user-menu');
    if (!chip || !menu) return;
    chip.addEventListener('click', (event) => {
      event.stopPropagation();
      const saved = currentUser || readAccount();
      if (!saved) { openAccount(); return; }
      toggleUserMenu();
    });
    menu.addEventListener('click', (event) => {
      const action = event.target.closest('[data-user-action]');
      if (action) {
        closeUserMenu();
        const kind = action.getAttribute('data-user-action');
        if (kind === 'profile') openProfileTab('identity');
        else if (kind === 'plan') openProfileTab('plan');
        else if (kind === 'xp') openProfileTab('xp');
        else if (kind === 'journal') openProfileTab('journal');
        return;
      }
      if (event.target.closest('#livechart-open, #add, #refresh, #account-open')) closeUserMenu();
    });
    const logout = $('#user-menu-logout');
    if (logout) logout.addEventListener('click', () => { closeUserMenu(); logoutAccount(); });
    document.addEventListener('click', (event) => {
      if (!menu.hidden && !event.target.closest('#user-menu-wrap')) closeUserMenu();
    });
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeUserMenu(); });
  }

  // ------------------------------ بوابة الدخول الإلزامية
  function showAuthTab(tab) {
    const isRegister = tab === 'register';
    const tabButtons = document.querySelectorAll('[data-auth-tab]');
    tabButtons.forEach((btn) => {
      const active = btn.getAttribute('data-auth-tab') === tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    const loginForm = $('#login-form');
    const registerForm = $('#account-form');
    const otp = $('#otp-panel');
    const success = $('#account-success');
    const tabs = $('#auth-tabs');
    if (tabs) tabs.hidden = false;
    const regTab = document.querySelector('[data-auth-tab="register"]');
    if (regTab && registrationOpen) { regTab.disabled = false; regTab.title = ''; }
    if (otp) otp.hidden = true;
    if (success) success.hidden = true;
    if (loginForm) loginForm.hidden = isRegister;
    if (registerForm) registerForm.hidden = !isRegister;
    if (isRegister && !registrationOpen) {
      showAccountClosed();
      return;
    }
    applyGoogleVisibility();
    window.setTimeout(() => {
      const input = isRegister ? $('#acc-fullname') : $('#login-identifier');
      if (input && !input.closest('[hidden]')) input.focus();
    }, 80);
  }

  function applyAuthGate(user, opts = {}) {
    const modal = $('#account-modal');
    if (user) {
      currentUser = user;
      saveAccount(user);
      syncWalletFromServer(user);
      updateAccountButton();
      if (modal) modal.hidden = true;
      document.body.style.overflow = '';
      window.dispatchEvent(new CustomEvent('pulse:auth', { detail: { user } }));
      syncSubscription(true);
      maybeShowOnboarding(user);
      maybeShowTour(user);
      maybeLockAccess(user);
      if (opts.welcome) toast(opts.welcome, 'success');
    } else {
      currentUser = null;
      setAdminAccess(null);
      clearTrialLock();
      if (modal) modal.hidden = false;
      document.body.style.overflow = 'hidden';
      const close = $('#account-close');
      if (close) close.hidden = true;
      showAuthTab(registrationOpen ? 'register' : 'login');
      loadGoogleConfig();
    }
  }

  async function bootstrapAuth() {
    try {
      const res = await fetch('/api/auth/me', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!res.ok) throw new Error('auth_me_failed');
      const data = await res.json();
      if (data && data.ok && data.user) {
        currentUser = data.user;
        profileSubscription = data.subscription || null;
        saveAccount(data.user);
        syncWalletFromServer(data.user);
        updateAccountButton();
        const modal = $('#account-modal');
        if (modal) modal.hidden = true;
        document.body.style.overflow = '';
        syncSubscription(true);
        renderProfileAccount();
        maybeShowOnboarding(data.user);
        maybeShowTour(data.user);
        maybeLockAccess(data.user);
        window.dispatchEvent(new CustomEvent('pulse:auth', { detail: { user: data.user } }));
        return;
      }
    } catch (error) { /* السيرفر غير متاح — هنعرض البوابة برضه */ }
    applyAuthGate(null);
  }

  function initPhoneInput(input) {
    if (!input || !window.intlTelInput) return null;
    try {
      return window.intlTelInput(input, {
        initialCountry: 'eg',
        preferredCountries: ['eg', 'sa', 'ae', 'jo', 'kw', 'qa', 'us', 'gb'],
        separateDialCode: true,
        autoPlaceholder: 'aggressive',
        formatOnDisplay: true,
        strictMode: false,
      });
    } catch (error) {
      console.warn('[Phone] تعذّر تهيئة intl-tel-input', error);
      return null;
    }
  }

  function phoneValue(inst, fallbackSelector) {
    if (inst) {
      const num = inst.getNumber();
      if (num) return num;
      const data = inst.getSelectedCountryData && inst.getSelectedCountryData();
      const raw = fieldValue(fallbackSelector).replace(/[^\d]/g, '');
      if (data && data.dialCode && raw) return `+${data.dialCode}${raw}`;
    }
    return fieldValue(fallbackSelector).trim();
  }

  function phoneCountry(inst) {
    const data = inst && inst.getSelectedCountryData && inst.getSelectedCountryData();
    return data && data.iso2 ? String(data.iso2).toUpperCase() : '';
  }

  function otpCodeValue() {
    return Array.from(document.querySelectorAll('[data-otp]')).map((n) => n.value || '').join('');
  }

  function resetOtpInputs() {
    document.querySelectorAll('[data-otp]').forEach((n) => { n.value = ''; });
    const first = document.querySelector('[data-otp="0"]');
    if (first) first.focus();
  }

  function startOtpCountdown(seconds) {
    const btn = $('#otp-resend');
    if (!btn) return;
    const duration = Math.max(0, Number(seconds) || 0);
    otpState.resendAt = Date.now() + duration * 1000;
    if (otpState.timer) window.clearInterval(otpState.timer);
    const tick = () => {
      const left = Math.max(0, Math.ceil((otpState.resendAt - Date.now()) / 1000));
      if (left > 0) {
        btn.disabled = true;
        btn.textContent = `إعادة إرسال الكود بعد ${left} ث`;
      } else {
        btn.disabled = false;
        btn.textContent = 'إعادة إرسال الكود';
        if (otpState.timer) window.clearInterval(otpState.timer);
        otpState.timer = 0;
      }
    };
    tick();
    otpState.timer = window.setInterval(tick, 1000);
  }

  function showOtpStep(payload) {
    otpState.userId = payload.user_id || otpState.userId;
    otpState.purpose = payload.purpose || 'verify_email';
    otpState.target = payload.email || '';
    const modal = $('#account-modal');
    if (modal) modal.hidden = false;
    document.body.style.overflow = 'hidden';
    const close = $('#account-close');
    if (close) close.hidden = true;
    const register = $('#account-form');
    const login = $('#login-form');
    const success = $('#account-success');
    const wrap = $('#auth-google');
    if (register) register.hidden = true;
    if (login) login.hidden = true;
    if (success) success.hidden = true;
    if (wrap) wrap.hidden = true;
    const tabs = $('#auth-tabs');
    if (tabs) tabs.hidden = true;
    const otp = $('#otp-panel');
    if (otp) otp.hidden = false;
    setText('#otp-target', otpState.target || 'بريدك');
    const err = $('#otp-error');
    if (err) err.hidden = true;
    const note = $('#otp-note');
    if (note) {
      note.textContent = (payload.channel === 'debug' || payload.channel === 'server_log')
        ? 'إرسال الإيميل متوقف مؤقتاً على السيرفر — كود التحقق مسجّل في لوج السيرفر (OTP-FALLBACK) وصالح 10 دقايق.'
        : 'الكود صالح 10 دقايق — لو مبعتش، استنى العدّاد وبعت تاني.';
    }
    resetOtpInputs();
    startOtpCountdown(payload.resend_after || 60);
  }

  function showAccountClosed() {
    const form = $('#account-form');
    const login = $('#login-form');
    const otp = $('#otp-panel');
    const view = $('#account-success');
    if (form) form.hidden = true;
    if (otp) otp.hidden = true;
    if (view) view.hidden = true;
    if (login) login.hidden = false;
    const tabs = $('#auth-tabs');
    const regTab = document.querySelector('[data-auth-tab="register"]');
    if (regTab) { regTab.disabled = true; regTab.title = 'التسجيل مقفول من إدارة المنصة'; }
    showBox('#login-error', ACCOUNT_ERRORS.registration_closed);
    applyGoogleVisibility();
  }

  function authErrorMessage(data, status) {
    const code = (data && data.code) || (status === 429 ? 'rate_limited' : 'network');
    return (data && data.error) || ACCOUNT_ERRORS[code] || ACCOUNT_ERRORS.network;
  }

  function showBox(selector, message) {
    const box = $(selector);
    if (!box) return;
    box.textContent = message || '';
    box.hidden = !message;
  }

  function resetAccountForm() {
    const form = $('#account-form');
    const view = $('#account-success');
    if (view) view.hidden = true;
    if (form) {
      form.reset();
      form.hidden = false;
    }
    clearAccountError();
    clearGoogleError();
    showAuthTab('register');
  }

  function showAccountSuccess(user, mode) {
    const form = $('#account-form');
    const view = $('#account-success');
    const wrap = $('#auth-google');
    if (form) form.hidden = true;
    const login = $('#login-form');
    const otp = $('#otp-panel');
    const tabs = $('#auth-tabs');
    if (login) login.hidden = true;
    if (otp) otp.hidden = true;
    if (tabs) tabs.hidden = true;
    if (wrap) wrap.hidden = true;
    if (view) view.hidden = false;
    const title = $('#account-success-title');
    if (title) {
      title.textContent = mode === 'login' ? 'تم تسجيل الدخول بنجاح'
        : mode === 'saved' ? 'حسابك المسجّل'
        : 'تم إنشاء الحساب بنجاح';
    }
    setText('#account-success-name', user.full_name || user.username || '—');
    setText('#account-success-user', user.username || '—');
    setText('#account-success-email', user.email || '—');
    setText('#account-success-provider', user.provider === 'google' ? 'حساب Google' : 'بريد إلكتروني');
    setText('#account-success-time', authStamp(user.created_at));
  }

  function openAccount() {
    if (currentUser) { openProfile(); return; }
    applyAuthGate(null);
  }

  function closeAccount() {
    if (!currentUser) {
      toast('لازم تسجّل دخول الأول عشان تستخدم المنصة', 'info');
      return;
    }
    const modal = $('#account-modal');
    if (modal) modal.hidden = true;
    document.body.style.overflow = '';
  }

  async function submitLogin(event) {
    event.preventDefault();
    if (accountBusy) return;
    const identifier = fieldValue('#login-identifier').trim();
    const password = fieldValue('#login-password');
    showBox('#login-error', '');
    if (!identifier || !password) {
      showBox('#login-error', 'اكتب اسم المستخدم/البريد وكلمة المرور');
      return;
    }
    accountBusy = true;
    setAuthBusy('#login-submit', true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier, password }),
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (data && data.code === 'email_unverified') {
        showOtpStep({
          user_id: data.user_id,
          email: data.email,
          channel: data.channel,
          resend_after: data.resend_after,
          debug_code: data.debug_code,
          purpose: 'verify_email',
        });
        toast('الحساب لسه مش متفعّل — اكتب كود التحقق', 'info');
        return;
      }
      if (!res.ok || !data || !data.ok) {
        showBox('#login-error', authErrorMessage(data, res.status));
        return;
      }
      applyAuthGate(data.user, { welcome: 'تم تسجيل الدخول — أهلاً بيك' });
    } catch (error) {
      showBox('#login-error', ACCOUNT_ERRORS.network);
    } finally {
      accountBusy = false;
      setAuthBusy('#login-submit', false);
    }
  }

  async function submitAccount(event) {
    event.preventDefault();
    if (accountBusy) return;
    if (!registrationOpen) {
      showAccountClosed();
      return;
    }

    const fullName = fieldValue('#acc-fullname').trim();
    const username = fieldValue('#acc-username').trim();
    const email = fieldValue('#acc-email').trim().toLowerCase();
    const password = fieldValue('#acc-password');
    const phone = phoneValue(phoneRegister, '#acc-phone');
    const phoneIso = phoneCountry(phoneRegister);

    showBox('#account-error', '');
    if (!FULL_NAME_RE.test(fullName)) return showBox('#account-error', ACCOUNT_ERRORS.invalid_full_name);
    if (!USERNAME_RE.test(username)) return showBox('#account-error', ACCOUNT_ERRORS.invalid_username);
    if (!EMAIL_RE.test(email)) return showBox('#account-error', ACCOUNT_ERRORS.invalid_email);
    if (password.length < 8 || password.length > 128) return showBox('#account-error', ACCOUNT_ERRORS.weak_password);
    if (!/^\+[1-9]\d{6,14}$/.test(phone)) {
      return showBox('#account-error', ACCOUNT_ERRORS.invalid_phone);
    }

    accountBusy = true;
    setAuthBusy('#account-submit', true);
    try {
      const res = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          full_name: fullName,
          username,
          email,
          password,
          phone,
          phone_country: phoneIso,
        }),
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) {
        showBox('#account-error', authErrorMessage(data, res.status));
        return;
      }
      showOtpStep({
        user_id: data.user_id,
        email: data.email,
        channel: data.channel,
        resend_after: data.resend_after,
        debug_code: data.debug_code,
        purpose: 'verify_email',
      });
      toast('تم إنشاء الحساب — اكتب كود التحقق اللي وصلك', 'success');
    } catch (error) {
      showBox('#account-error', ACCOUNT_ERRORS.network);
    } finally {
      accountBusy = false;
      setAuthBusy('#account-submit', false);
    }
  }

  async function submitOtp(event) {
    if (event) event.preventDefault();
    if (accountBusy) return;
    const code = otpCodeValue();
    showBox('#otp-error', '');
    if (!/^\d{6}$/.test(code)) {
      showBox('#otp-error', 'اكتب الكود المكوّن من 6 أرقام كامل');
      return;
    }
    const endpoint = otpState.purpose === 'login' ? '/api/auth/verify-email' : '/api/auth/verify-email';
    accountBusy = true;
    setAuthBusy('#otp-submit', true);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: otpState.userId, code }),
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) {
        showBox('#otp-error', authErrorMessage(data, res.status));
        resetOtpInputs();
        return;
      }
      if (otpState.timer) { window.clearInterval(otpState.timer); otpState.timer = 0; }
      applyAuthGate(data.user, {
        welcome: data.trial_started ? 'تم تفعيل حسابك — تجربة مجانية يومين بتبدأ الآن' : 'تم تفعيل حسابك — أهلاً بيك',
      });
      if (window.PulseSound) window.PulseSound.play('success');
    } catch (error) {
      showBox('#otp-error', ACCOUNT_ERRORS.network);
    } finally {
      accountBusy = false;
      setAuthBusy('#otp-submit', false);
    }
  }

  async function resendOtp() {
    if (!otpState.userId) return;
    const btn = $('#otp-resend');
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/auth/resend-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: otpState.userId, purpose: otpState.purpose }),
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) {
        showBox('#otp-error', authErrorMessage(data, res.status));
        if (btn) btn.disabled = false;
        return;
      }
      showBox('#otp-error', '');
      const note = $('#otp-note');
      if (note && data.channel === 'debug') note.textContent = `وضع التطوير: الكود ${data.debug_code || ''}`;
      toast('بعتنالك كود جديد', 'success');
      resetOtpInputs();
      startOtpCountdown(data.resend_after || 60);
    } catch (error) {
      showBox('#otp-error', ACCOUNT_ERRORS.network);
      if (btn) btn.disabled = false;
    }
  }

  function bindAccount() {
    updateAccountButton();
    phoneRegister = initPhoneInput($('#acc-phone'));
    const open = $('#account-open');
    if (open) open.addEventListener('click', openAccount);
    ['#account-close', '#account-done'].forEach((selector) => {
      const btn = $(selector);
      if (btn) btn.addEventListener('click', closeAccount);
    });
    document.querySelectorAll('[data-account-close]').forEach((n) => n.addEventListener('click', closeAccount));
    const again = $('#account-again');
    if (again) again.addEventListener('click', resetAccountForm);

    document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
      btn.addEventListener('click', () => showAuthTab(btn.getAttribute('data-auth-tab')));
    });

    const googleFallback = $('#google-fallback');
    if (googleFallback) googleFallback.addEventListener('click', retryGoogleSignIn);

    const eye = $('#acc-pass-eye');
    const pass = $('#acc-password');
    if (eye && pass) {
      eye.addEventListener('click', () => {
        const reveal = pass.type === 'password';
        pass.type = reveal ? 'text' : 'password';
        eye.setAttribute('aria-pressed', reveal ? 'true' : 'false');
        eye.setAttribute('aria-label', reveal ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور');
        pass.focus();
      });
    }

    const form = $('#account-form');
    if (form) form.addEventListener('submit', submitAccount);
    const loginForm = $('#login-form');
    if (loginForm) loginForm.addEventListener('submit', submitLogin);
    const otpForm = $('#otp-form');
    if (otpForm) otpForm.addEventListener('submit', submitOtp);
    const resend = $('#otp-resend');
    if (resend) resend.addEventListener('click', resendOtp);

    document.querySelectorAll('[data-otp]').forEach((input) => {
      input.addEventListener('input', (event) => {
        const node = event.target;
        node.value = String(node.value || '').replace(/[^\d]/g, '').slice(0, 1);
        if (node.value) {
          const next = document.querySelector(`[data-otp="${Number(node.getAttribute('data-otp')) + 1}"]`);
          if (next) next.focus();
        }
        showBox('#otp-error', '');
      });
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Backspace' && !input.value) {
          const prev = document.querySelector(`[data-otp="${Number(input.getAttribute('data-otp')) - 1}"]`);
          if (prev) { prev.focus(); prev.value = ''; }
        }
      });
      input.addEventListener('paste', (event) => {
        const text = String((event.clipboardData && event.clipboardData.getData('text')) || '').replace(/[^\d]/g, '').slice(0, 6);
        if (!text) return;
        event.preventDefault();
        document.querySelectorAll('[data-otp]').forEach((node, index) => { node.value = text[index] || ''; });
        const target = document.querySelector(`[data-otp="${Math.min(5, text.length)}"]`);
        if (target) target.focus();
      });
    });

    ['#login-identifier', '#login-password'].forEach((selector) => {
      const input = $(selector);
      if (input) input.addEventListener('input', () => showBox('#login-error', ''));
    });
    ['#acc-fullname', '#acc-username', '#acc-email', '#acc-phone', '#acc-password'].forEach((selector) => {
      const input = $(selector);
      if (input) input.addEventListener('input', clearAccountError);
    });

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const modal = $('#account-modal');
      if (modal && !modal.hidden && currentUser) closeAccount();
    });
  }

  // الوصول للوحة الإدارة بيتحدد من الجلسة الحقيقية — السوبر أدمن فقط، بدون أي إشارة للباقي
  function setAdminAccess(user) {
    const role = user ? user.role : '';
    const isSuper = role === 'super_admin';
    const isStaff = isSuper || role === 'admin';
    window.PT_SUPER_ADMIN = isSuper;
    window.PT_ADMIN_STAFF = isStaff;
    const btn = $('#admin-open');
    if (btn) btn.hidden = !isStaff;
    const row = btn && btn.closest('.footer__admin-row');
    if (row) row.hidden = !isStaff;
    // فاصل التحديث إعداد عام للسيرفر — بيتغيّر من حساب السوبر أدمن فقط
    const intervalPick = document.querySelector('.interval-pick');
    if (intervalPick) intervalPick.hidden = !isSuper;
  }

  function showAdminPanel() {
    const panel = $('#admin-panel');
    if (panel) panel.hidden = false;
    const modal = $('#admin-modal');
    if (modal) modal.classList.toggle('is-super-view', !!window.PT_SUPER_ADMIN);
    renderDemoBadge();
  }

  function openAdmin() {
    const modal = $('#admin-modal');
    if (!modal) return;
    if (!currentUser || !(currentUser.role === 'super_admin' || currentUser.role === 'admin')) {
      // مفيش وصول — مفيش نافذة ولا رسالة توضّح وجود لوحة إدارة
      closeAdmin();
      return;
    }
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    showAdminPanel();
    if (window.PT_SUPER_ADMIN) {
      loadOwnerState();
      loadExecState();
      loadLeaderboard();
    }
    loadAdminUsers('');
    loadAdminSubscriptions(activeSubFilter);
  }

  function closeAdmin() {
    const modal = $('#admin-modal');
    if (modal) modal.hidden = true;
    document.body.style.overflow = '';
  }

  function renderAdminUsers(payload) {
    const users = Array.isArray(payload.users) ? payload.users : [];
    const total = Number(payload.total) || 0;
    const body = $('#admin-users-body');
    const superView = !!window.PT_SUPER_ADMIN;
    const planOptions = [
      ['free', 'بدون باقة'],
      ['weekly', 'أسبوعي — 200 ج.م'],
      ['monthly', 'شهري — 500 ج.م'],
      ['yearly', 'سنوي — 2000 ج.م'],
    ];
    if (body) {
      body.innerHTML = users.map((user, index) => {
        const plan = ['free', 'weekly', 'monthly', 'yearly'].includes(user.plan) ? user.plan : 'free';
        const active = user.active !== 0 && user.active !== false;
        const isSuperTarget = user.role === 'super_admin';
        const isAdminTarget = user.role === 'admin';
        const id = Number(user.id) || 0;
        const expires = user.plan_expires_at ? authStamp(user.plan_expires_at) : '—';
        const balance = Number(user.balance) || 0;
        const superCells = superView
          ? `<td class="is-super-only"><span class="admin-balance">
               <input type="number" class="admin-table__balance" data-user="${id}" value="${balance}" min="0" step="100" inputmode="decimal" ${isSuperTarget ? 'disabled' : ''} aria-label="رصيد ${esc(user.username || '')}">
               <button type="button" class="admin-table__mini" data-balance-save="${id}" ${isSuperTarget ? 'disabled' : ''}>حفظ</button>
             </span></td>
             <td class="is-super-only"><select class="admin-table__role" data-user="${id}" ${isSuperTarget ? 'disabled' : ''} aria-label="دور ${esc(user.username || '')}">
               <option value="user"${isAdminTarget ? '' : ' selected'}>مستخدم</option>
               <option value="admin"${isAdminTarget ? ' selected' : ''}>مشرف</option>
             </select>${isSuperTarget ? '<span class="admin-table__super">Super</span>' : ''}</td>
             <td class="is-super-only">${isSuperTarget
               ? '<span class="admin-table__muted">محمي</span>'
               : `<span class="admin-pass"><input type="password" class="admin-table__pass" data-user="${id}" placeholder="كلمة مرور مؤقتة" autocomplete="new-password" maxlength="128"><button type="button" class="admin-table__mini" data-pass-set="${id}">تعيين</button></span>`}</td>
             <td class="is-super-only">${isSuperTarget
               ? '<span class="admin-table__muted" title="حساب السوبر أدمن محمي — لا يمكن حذفه">محمي</span>'
               : `<button type="button" class="admin-table__del" data-user="${id}" data-name="${esc(user.username || '')}" title="حذف الحساب نهائياً مع كل بياناته">حذف</button>`}</td>`
          : '<td class="is-super-only">—</td><td class="is-super-only">—</td><td class="is-super-only">—</td><td class="is-super-only">—</td>';
        return `<tr>
        <td class="admin-table__idx">${index + 1}</td>
        <td class="admin-table__who"><b>${esc(user.username || '—')}</b>${
          user.provider === 'google'
            ? '<span class="admin-provider" title="حساب مسجّل عبر Google">G</span>'
            : ''
        }${isAdminTarget ? '<span class="admin-role-tag">مشرف</span>' : ''}${
          user.phone_verified
            ? `<span class="admin-phone-tag is-ok" title="موثّق عبر البريد: ${esc(user.phone || '')}">📱 موثّق</span>`
            : user.phone_fallback_verified
              ? `<span class="admin-phone-tag is-fallback" title="تأكيد بالبريد: ${esc(user.phone || '')}">📱 بديل</span>`
              : user.phone
                ? `<span class="admin-phone-tag is-warn" title="غير موثّق: ${esc(user.phone)}">📱 غير موثّق</span>`
                : ''
        }</td>
        <td class="admin-table__mail" dir="ltr">${esc(user.email || '—')}</td>
        <td class="admin-table__time">${esc(authStamp(user.created_at))}</td>
        <td>${isSuperTarget
          ? '<span class="admin-table__muted" title="السوبر أدمن وصول كامل دايمًا">وصول كامل</span>'
          : `<select class="admin-table__plan" data-user="${id}" aria-label="باقة ${esc(user.username || '')}">
          ${planOptions.map(([value, label]) => `<option value="${value}"${plan === value ? ' selected' : ''}>${label}</option>`).join('')}
        </select>`}</td>
        <td class="admin-table__exp"><span dir="ltr">${esc(expires)}</span>
          ${isSuperTarget ? '' : `<select class="admin-table__extend" data-user="${id}" aria-label="تمديد اشتراك ${esc(user.username || '')}" ${plan === 'free' ? 'disabled title="الحساب بدون باقة — فعّل باقة الأول"' : ''}>
            <option value="">تمديد…</option>
            <option value="7">+7 أيام</option>
            <option value="30">+30 يوماً</option>
            <option value="90">+90 يوماً</option>
            <option value="365">+365 يوماً</option>
          </select>`}
        </td>
        <td>${isSuperTarget
          ? '<button type="button" class="admin-table__toggle is-on" disabled title="حساب السوبر أدمن دايماً نشط">نشط</button>'
          : `<button type="button" class="admin-table__toggle ${active ? 'is-on' : 'is-off'}" data-user="${id}" data-active="${active ? '1' : '0'}" title="${active ? 'إيقاف الحساب' : 'تفعيل الحساب'}">${active ? 'نشط' : 'موقوف'}</button>`}</td>
        ${superCells}
      </tr>`;
      }).join('');
    }
    const empty = $('#admin-empty');
    if (empty) empty.hidden = users.length > 0;
    setText('#admin-stat-total', total);
    setText('#admin-stat-today', Number(payload.today) || 0);
    setText('#admin-stat-last', users.length ? authStamp(users[0].created_at) : '—');
    setText('#admin-foot-count', `عرض ${users.length} من ${total}`);
    setText('#admin-foot-time', authClock());
  }

  async function loadLeaderboard() {
    if (!window.PT_SUPER_ADMIN) return;
    try {
      const { ok, data } = await adminRequest('/api/admin/leaderboard');
      if (!ok || !data.ok) { if (adminAuthFailed(data)) dropAdminSession(); return; }
      setText('#leader-week', data.week || '—');
      setText('#leader-goal', String(Number(data.goal) || 1000));
      const list = $('#admin-leaders-list');
      const leaders = Array.isArray(data.leaders) ? data.leaders : [];
      if (list) {
        list.innerHTML = leaders.map((u, i) => `<article class="leader-row">
          <span class="leader-row__rank">${i + 1}</span>
          <span class="leader-row__avatar">${u.avatar ? `<img src="${esc(u.avatar)}" alt="" loading="lazy">` : esc(accountInitials({ username: u.username || u.email }))}</span>
          <div class="leader-row__who"><b>${esc(u.username || `#${u.id}`)}</b><small dir="ltr">${esc(u.email || '')}</small></div>
          <span class="leader-row__xp"><b>${Number(u.xp) || 0}</b> XP</span>
          <span class="leader-row__trades">${Number(u.trades) || 0} صفقة</span>
          <span class="leader-row__id">${u.trader_id ? `<b dir="ltr">${esc(u.trader_id)}</b><button type="button" class="leader-row__copy" data-trader-copy="${esc(u.trader_id)}" title="نسخ معرّف المتداول" aria-label="نسخ معرّف ${esc(u.trader_id)}">⧉</button>` : ''}</span>
        </article>`).join('');
        list.querySelectorAll('[data-trader-copy]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const ok = await copyText(btn.getAttribute('data-trader-copy'));
            toast(ok ? 'تم نسخ معرّف المتداول' : 'تعذّر النسخ — انسخ المعرّف يدويًا', ok ? 'success' : 'error');
          });
        });
      }
      const empty = $('#admin-leaders-empty');
      if (empty) empty.hidden = leaders.length > 0;
    } catch (error) { /* تجاهل */ }
  }

  function subStatusLabel(status) {
    return status === 'approved' ? 'مقبول' : status === 'rejected' ? 'مرفوض' : 'قيد المراجعة';
  }

  function renderAdminSubscriptions(payload) {
    const requests = Array.isArray(payload.requests) ? payload.requests : [];
    const counts = payload.counts || {};
    setText('#sub-count-all', Number(counts.total) || 0);
    setText('#sub-count-pending', Number(counts.pending) || 0);
    setText('#sub-count-approved', Number(counts.approved) || 0);
    setText('#sub-count-rejected', Number(counts.rejected) || 0);
    const list = $('#admin-subs-list');
    if (list) {
      list.innerHTML = requests.map((req) => {
        const status = ['pending', 'approved', 'rejected'].includes(req.status) ? req.status : 'pending';
        const user = req.user || {};
        const actions = status === 'pending'
          ? `<div class="sub-req__actions">
               <button type="button" class="sub-req__btn sub-req__btn--ok" data-sub-approve="${req.id}" data-user="${req.user_id}">موافقة وتفعيل</button>
               <button type="button" class="sub-req__btn sub-req__btn--no" data-sub-reject="${req.id}">رفض</button>
             </div>`
          : `<div class="sub-req__actions"><small class="sub-req__reviewed">${esc(req.reviewed_at ? authStamp(req.reviewed_at) : '—')}</small></div>`;
        return `<article class="sub-req" data-id="${req.id}">
          <div class="sub-req__who"><b>${esc(user.username || `#${req.user_id}`)}</b><small dir="ltr">${esc(user.email || '—')}</small></div>
          <div class="sub-req__plan"><b>${esc(req.plan_label || req.plan)}</b><small>${Number(req.amount) || 0} ج.م</small></div>
          <div class="sub-req__meta"><span>${esc(authStamp(req.created_at))}</span><small>${req.reference ? 'مرجع: ' + esc(req.reference) : 'بدون مرجع'}${req.note ? ' — ' + esc(req.note) : ''}${req.admin_note ? ' — ملاحظة الأدمن: ' + esc(req.admin_note) : ''}</small></div>
          <span class="sub-pill is-${status}">${subStatusLabel(status)}</span>
          ${actions}
        </article>`;
      }).join('');
    }
    const empty = $('#admin-subs-empty');
    if (empty) empty.hidden = requests.length > 0;
    setText('#admin-subs-time', authClock());
  }

  async function loadAdminSubscriptions(status = '') {
    if (!window.PT_ADMIN_STAFF) return;
    const list = $('#admin-subs-list');
    if (list) list.classList.add('is-loading');
    try {
      const { ok, data } = await adminRequest(`/api/admin/subscriptions?limit=200${status ? `&status=${encodeURIComponent(status)}` : ''}`);
      if (!ok || !data.ok) {
        if (adminAuthFailed(data)) dropAdminSession();
        else toast('تعذّر تحميل طلبات الاشتراك', 'error');
        return;
      }
      renderAdminSubscriptions(data);
    } catch (error) {
      toast(ACCOUNT_ERRORS.network, 'error');
    } finally {
      if (list) list.classList.remove('is-loading');
    }
  }

  async function adminReviewRequest(reqId, action) {
    if (!reqId || adminBusy) return;
    adminBusy = true;
    try {
      const { ok, data } = await adminRequest(`/api/admin/subscriptions/${reqId}`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      if (!ok || !data.ok) {
        if (adminAuthFailed(data)) { dropAdminSession(); return; }
        toast(data.error || 'تعذّر تحديث الطلب', 'error');
        return;
      }
      toast(data.message || 'تم تحديث الطلب', 'success');
      await loadAdminUsers(fieldValue('#admin-search'));
      await loadAdminSubscriptions(activeSubFilter);
      syncSubscription(true);
    } catch (error) {
      toast(ACCOUNT_ERRORS.network, 'error');
    } finally {
      adminBusy = false;
    }
  }
  let activeSubFilter = '';

  function adminAuthFailed(data) {
    return !!data && (data.code === 'admin_only' || data.code === 'auth_required');
  }

  async function adminRequest(path, options = {}) {
    const headers = Object.assign({}, options.headers || {});
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, Object.assign({}, options, { headers, cache: 'no-store' }));
    let data = null;
    try { data = await res.json(); } catch (error) { data = null; }
    return { ok: res.ok, status: res.status, data: data || {} };
  }

  async function adminUpdateUser(id, payload) {
    if (!id || adminBusy) return;
    adminBusy = true;
    try {
      const { ok, data } = await adminRequest(`/api/admin/users/${id}`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!ok || !data.ok) {
        if (adminAuthFailed(data)) { dropAdminSession(); return; }
        toast(data.error || 'تعذّر تحديث الحساب', 'error');
        return;
      }
      toast(`تم تحديث حساب ${data.user && data.user.username ? data.user.username : '#' + id}`, 'success');
      adminBusy = false;
      await loadAdminUsers(fieldValue('#admin-search'));
      syncSubscription(true);
    } catch (error) {
      toast(ACCOUNT_ERRORS.network, 'error');
    } finally {
      adminBusy = false;
    }
  }

  async function adminDeleteUser(id, name) {
    if (!id || adminBusy) return;
    const label = name ? `«${name}»` : `#${id}`;
    const sure = window.confirm(
      `تأكيد حذف حساب ${label} نهائياً؟\n\n` +
      'هيتشال من قاعدة البيانات مع كل بياناته: الاشتراكات، الجلسات، أكواد التحقق، وطلبات الاشتراك.\n' +
      'الحذف نهائي ولا يمكن الرجوع فيه — لكن نفس البريد الإلكتروني يقدر يسجّل حساب جديد من الأول بعد الحذف.'
    );
    if (!sure) return;
    adminBusy = true;
    try {
      const { ok, data } = await adminRequest(`/api/admin/users/${id}`, { method: 'DELETE' });
      if (!ok || !data.ok) {
        if (adminAuthFailed(data)) { dropAdminSession(); return; }
        toast(data.error || 'تعذّر حذف الحساب', 'error');
        return;
      }
      toast(data.message || 'تم حذف الحساب نهائياً', 'success');
      adminBusy = false;
      await loadAdminUsers(fieldValue('#admin-search'));
      await loadAdminSubscriptions(activeSubFilter);
      syncSubscription(true);
    } catch (error) {
      toast(ACCOUNT_ERRORS.network, 'error');
    } finally {
      adminBusy = false;
    }
  }

  function dropAdminSession() {
    setAdminAccess(null);
    closeAdmin();
  }

  // أدوات السوبر أدمن فقط: الرصيد / الدور / كلمة مرور مؤقتة
  async function adminSetBalance(id, value) {
    if (!id || !window.PT_SUPER_ADMIN) return;
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) { toast('اكتب رصيد صحيح (رقم ≥ 0)', 'error'); return; }
    try {
      const { ok, data } = await adminRequest(`/api/admin/users/${id}/balance`, {
        method: 'POST', body: JSON.stringify({ balance: amount }),
      });
      if (!ok || !data.ok) {
        if (adminAuthFailed(data)) { dropAdminSession(); return; }
        toast(data.error || 'تعذّر تحديث الرصيد', 'error');
        return;
      }
      toast(data.message || 'تم تحديث الرصيد', 'success');
      await loadAdminUsers(fieldValue('#admin-search'));
    } catch (error) { toast(ACCOUNT_ERRORS.network, 'error'); }
  }

  async function adminSetRole(id, role) {
    if (!id || !window.PT_SUPER_ADMIN) return;
    try {
      const { ok, data } = await adminRequest(`/api/admin/users/${id}/role`, {
        method: 'POST', body: JSON.stringify({ role }),
      });
      if (!ok || !data.ok) {
        if (adminAuthFailed(data)) { dropAdminSession(); return; }
        toast(data.error || 'تعذّر تغيير الدور', 'error');
        return;
      }
      toast(role === 'admin' ? 'تمت ترقية الحساب لمشرف' : 'تم تنزيل الحساب لمستخدم', 'success');
      await loadAdminUsers(fieldValue('#admin-search'));
    } catch (error) { toast(ACCOUNT_ERRORS.network, 'error'); }
  }

  async function adminSetPassword(id, input) {
    if (!id || !window.PT_SUPER_ADMIN) return;
    const password = input ? input.value : '';
    if (password.length < 8) { toast('كلمة المرور لازم 8 أحرف على الأقل', 'error'); return; }
    try {
      const { ok, data } = await adminRequest(`/api/admin/users/${id}/password`, {
        method: 'POST', body: JSON.stringify({ password }),
      });
      if (!ok || !data.ok) {
        if (adminAuthFailed(data)) { dropAdminSession(); return; }
        toast(data.error || 'تعذّر تعيين كلمة المرور', 'error');
        return;
      }
      if (input) input.value = '';
      toast(data.message || 'تم تعيين كلمة المرور المؤقتة', 'success');
    } catch (error) { toast(ACCOUNT_ERRORS.network, 'error'); }
  }

  async function loadAdminUsers(query = '') {
    if (adminBusy) return;
    adminBusy = true;
    const body = $('#admin-users-body');
    if (body) body.classList.add('is-loading');
    try {
      const { ok, data } = await adminRequest(`/api/admin/users?limit=200&q=${encodeURIComponent(String(query).trim())}`);
      if (!ok || !data.ok) {
        if (adminAuthFailed(data)) dropAdminSession();
        else toast('تعذّر تحميل قائمة العملاء', 'error');
        return;
      }
      renderAdminUsers(data);
    } catch (error) {
      toast(ACCOUNT_ERRORS.network, 'error');
    } finally {
      adminBusy = false;
      if (body) body.classList.remove('is-loading');
    }
  }

  /* ------------------------- الوضع الخاص + ربط Binance ------------------------- */
  function fmtAmount(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '—';
    if (num === 0) return '0';
    const digits = Math.abs(num) >= 1000 ? 2 : 8;
    return num.toLocaleString('en-US', { maximumFractionDigits: digits });
  }

  function renderOwnerMode() {
    const toggle = $('#owner-toggle');
    const badge = $('#owner-badge');
    const hint = $('#owner-hint');
    if (toggle) toggle.checked = ownerPrivateMode;
    if (badge) {
      badge.textContent = ownerPrivateMode ? 'مفعّل' : 'مفتوح';
      badge.classList.toggle('is-on', ownerPrivateMode);
    }
    if (hint) {
      hint.textContent = ownerPrivateMode
        ? 'التسجيل مقفول حالياً لكل الزوار — المنصة لك وحدك أثناء الاختبار.'
        : 'التسجيل مفتوح للجميع مؤقتاً — أي زائر يقدر يسجّل.';
    }
  }

  function showBinanceError(code) {
    const box = $('#bn-error');
    if (!box) return;
    box.textContent = BINANCE_ERRORS[code] || BINANCE_ERRORS.binance_error;
    box.hidden = false;
  }

  function clearBinanceError() {
    const box = $('#bn-error');
    if (box) box.hidden = true;
  }

  function renderBinanceBalances(payload) {
    const rows = payload && Array.isArray(payload.balances) ? payload.balances : [];
    const list = $('#bn-assets');
    if (list) {
      list.innerHTML = rows.map((row) => `<li><span>${esc(row.asset || '—')}</span><b dir="ltr">${esc(fmtAmount(row.free))}</b></li>`).join('');
    }
    const empty = $('#bn-assets-empty');
    if (empty) empty.hidden = rows.length > 0;
    setText('#bn-usdt', payload ? fmtAmount(payload.usdt_free) : '—');
  }

  function renderBinanceState(state) {
    const binance = (state && state.binance) || {};
    binanceLinked = !!binance.configured;
    const form = $('#bn-form');
    const linked = $('#bn-linked');
    const badge = $('#bn-badge');
    if (form) form.hidden = binanceLinked;
    if (linked) linked.hidden = !binanceLinked;
    if (badge) {
      badge.textContent = binanceLinked ? 'مربوط' : 'غير مربوط';
      badge.classList.toggle('is-on', binanceLinked);
    }
    if (!binanceLinked) {
      binanceSnapshot = null;
      renderBinanceBalances(null);
      return;
    }
    setText('#bn-key-mask', binance.api_key_masked || '—');
    setText('#bn-last-sync', binance.last_sync ? authStamp(binance.last_sync) : '—');
    if (state && state.balances) renderBinanceBalances(state.balances);
  }

  async function loadOwnerState() {
    renderOwnerMode();
    try {
      const { ok, data } = await adminRequest('/api/admin/state');
      if (!ok || !data.ok) {
        if (adminAuthFailed(data)) dropAdminSession();
        return;
      }
      ownerPrivateMode = !!data.private_mode;
      applyRegistrationState(!!data.registration_open);
      renderOwnerMode();
      renderBinanceState(data);
      if (data.balances) binanceSnapshot = data.balances;
      if (binanceLinked && !data.balances) loadBinanceBalance(false);
    } catch (error) {
      toast(ACCOUNT_ERRORS.network, 'error');
    }
  }

  async function setPrivateMode(enabled) {
    if (ownerBusy) return;
    ownerBusy = true;
    const toggle = $('#owner-toggle');
    if (toggle) toggle.disabled = true;
    try {
      const res = await fetch('/api/admin/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ private_mode: !!enabled }),
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) {
        if (adminAuthFailed(data)) dropAdminSession();
        else toast('تعذّر تحديث وضع المنصة', 'error');
        return;
      }
      ownerPrivateMode = !!data.private_mode;
      applyRegistrationState(!!data.registration_open);
      renderOwnerMode();
      toast(
        ownerPrivateMode ? 'تم تفعيل الوضع الخاص — التسجيل مقفول' : 'تم فتح التسجيل العام',
        'success'
      );
    } catch (error) {
      toast(ACCOUNT_ERRORS.network, 'error');
    } finally {
      ownerBusy = false;
      if (toggle) toggle.disabled = false;
      renderOwnerMode();
    }
  }

  async function submitBinanceKeys(event) {
    event.preventDefault();
    if (binanceBusy) return;
    clearBinanceError();
    const apiKey = fieldValue('#bn-key').trim();
    const apiSecret = fieldValue('#bn-secret').trim();
    if (!/^[A-Za-z0-9]{16,128}$/.test(apiKey) || !/^[A-Za-z0-9]{16,128}$/.test(apiSecret)) {
      showBinanceError('binance_format');
      return;
    }
    binanceBusy = true;
    setAuthBusy('#bn-save', true);
    try {
      const res = await fetch('/api/admin/binance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: apiKey, api_secret: apiSecret }),
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) {
        if (adminAuthFailed(data)) dropAdminSession();
        else showBinanceError((data && data.code) || 'binance_error');
        return;
      }
      const form = $('#bn-form');
      if (form) form.reset();
      binanceSnapshot = data.balances || null;
      renderBinanceState(data);
      toast('تم ربط Binance وجلب الرصيد الحقيقي', 'success');
      if (window.PulseSound) window.PulseSound.play('success');
    } catch (error) {
      showBinanceError('binance_network');
    } finally {
      binanceBusy = false;
      setAuthBusy('#bn-save', false);
    }
  }

  async function loadBinanceBalance(showToast = true) {
    if (binanceBusy) return;
    binanceBusy = true;
    const btn = $('#bn-refresh');
    if (btn) btn.disabled = true;
    clearBinanceError();
    try {
      const { ok, data } = await adminRequest('/api/admin/binance/balance');
      if (!ok || !data.ok) {
        if (adminAuthFailed(data)) dropAdminSession();
        else showBinanceError((data && data.code) || 'binance_error');
        return;
      }
      binanceSnapshot = data;
      renderBinanceBalances(data);
      setText('#bn-last-sync', authStamp(data.fetched_at));
      if (showToast) toast('تم تحديث الرصيد من Binance', 'success');
    } catch (error) {
      showBinanceError('binance_network');
    } finally {
      binanceBusy = false;
      if (btn) btn.disabled = false;
    }
  }

  async function removeBinanceKeys() {
    if (binanceBusy) return;
    binanceBusy = true;
    const btn = $('#bn-remove');
    if (btn) btn.disabled = true;
    clearBinanceError();
    try {
      const res = await fetch('/api/admin/binance', {
        method: 'DELETE',
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) {
        if (adminAuthFailed(data)) dropAdminSession();
        else showBinanceError((data && data.code) || 'binance_error');
        return;
      }
      binanceSnapshot = null;
      renderBinanceState(data);
      const list = $('#bn-assets');
      if (list) list.innerHTML = '';
      toast('تم حذف مفاتيح Binance', 'info');
      loadExecState();
    } catch (error) {
      showBinanceError('binance_network');
    } finally {
      binanceBusy = false;
      if (btn) btn.disabled = false;
    }
  }

  function syncWalletWithBalance() {
    if (!binanceSnapshot) {
      toast('حدّث الرصيد من Binance الأول', 'info');
      return;
    }
    const usdt = Number(binanceSnapshot.usdt_free);
    if (!Number.isFinite(usdt) || usdt < 0) {
      toast('رصيد USDT غير صالح على Binance', 'error');
      return;
    }
    if (!window.PulseTrade || typeof window.PulseTrade.setUsdt !== 'function') {
      toast('محفظة التداول غير جاهزة — افتح شاشة التداول وجرّب تاني', 'error');
      return;
    }
    if (!window.PulseTrade.setUsdt(usdt)) {
      toast('تعذّر تحديث المحفظة', 'error');
      return;
    }
    toast(`تمت مزامنة المحفظة مع رصيد Binance: ${fmtAmount(usdt)} USDT`, 'success');
    if (window.PulseSound) window.PulseSound.play('success');
  }

  /* ------------------------- تنفيذ التداول الحقيقي (Futures) ------------------------- */
  function showExecError(code) {
    const box = $('#exec-error');
    if (!box) return;
    box.textContent = EXEC_ERRORS[code] || EXEC_ERRORS.binance_error;
    box.hidden = false;
  }

  function clearExecError() {
    const box = $('#exec-error');
    if (box) box.hidden = true;
  }

  function execModeLabel(mode) {
    if (mode === 'live') return 'حقيقي';
    if (mode === 'testnet') return 'Testnet';
    return 'متوقف';
  }

  function renderExecPositions(rows) {
    const list = $('#exec-positions');
    if (list) {
      list.innerHTML = rows.map((row) => {
        const side = row.side === 'sell' ? 'بيع' : 'شراء';
        const pnl = Number(row.pnl) || 0;
        const pnlClass = pnl > 0 ? 'up' : (pnl < 0 ? 'down' : '');
        const pnlSign = pnl > 0 ? '+' : '';
        return `<li class="exec-pos"><span class="exec-pos__sym">${esc(row.symbol || '—')}</span><span class="exec-pos__meta">${side} ×${esc(fmtAmount(row.leverage))}</span><span class="exec-pos__pnl ${pnlClass}">${pnlSign}${esc(fmtAmount(pnl))} USDT</span></li>`;
      }).join('');
    }
    const empty = $('#exec-positions-empty');
    if (empty) empty.hidden = rows.length > 0;
  }

  function renderExecState(state) {
    execState = state || null;
    const mode = state ? state.mode : 'off';
    const ready = !!(state && state.ready);
    const badge = $('#exec-badge');
    if (badge) {
      badge.textContent = execModeLabel(mode);
      badge.classList.toggle('is-test', mode === 'testnet');
      badge.classList.toggle('is-live', mode === 'live');
    }
    const select = $('#exec-mode');
    if (select) select.value = mode;
    const max = $('#exec-max');
    if (max) max.value = state ? state.max_usdt : 50;
    const testnet = $('#exec-testnet');
    if (testnet) testnet.hidden = mode !== 'testnet';
    if (state && state.testnet_linked) {
      const tkey = $('#exec-tkey');
      const tsecret = $('#exec-tsecret');
      if (tkey) tkey.placeholder = 'محفوظ مسبقاً — اكتب بس لو عايز تغيّره';
      if (tsecret) tsecret.placeholder = 'محفوظ مسبقاً — اكتب بس لو عايز تغيّره';
    }
    const linked = $('#exec-linked');
    if (linked) linked.hidden = !ready;
    if (!ready) {
      setText('#exec-usdt', '—');
      setText('#exec-mode-val', '—');
      setText('#exec-max-val', '—');
      renderExecPositions([]);
      const note = $('#exec-note');
      if (note) note.textContent = '';
      return;
    }
    setText('#exec-mode-val', execModeLabel(mode));
    setText('#exec-max-val', `${fmtAmount(state.max_usdt)} USDT`);
    const futures = state.futures || null;
    const note = $('#exec-note');
    if (note) {
      if (state.futures_error) {
        note.textContent = `تحذير: ${state.futures_error}`;
      } else if (mode === 'live') {
        note.textContent = 'التنفيذ الحقيقي شغال — الأوامر بتتبعت فعلاً لحساب Binance Futures. فلوسك على Binance، والإيداع والسحب من Binance نفسه.';
      } else if (mode === 'testnet') {
        note.textContent = 'شغال على شبكة Testnet التجريبية — مفيش فلوس حقيقية بتتحرك.';
      } else {
        note.textContent = '';
      }
    }
    setText('#exec-usdt', futures && futures.balance ? fmtAmount(futures.balance.usdt) : '—');
    renderExecPositions(futures && Array.isArray(futures.positions) ? futures.positions : []);
  }

  async function loadExecState() {
    try {
      const { ok, data } = await adminRequest('/api/admin/binance/exec');
      if (!ok || !data.ok) {
        if (adminAuthFailed(data)) dropAdminSession();
        return;
      }
      renderExecState(data.exec || data);
    } catch (error) {
      /* هيتجاب تاني مع فتح اللوحة */
    }
  }

  async function saveExecSettings() {
    if (execBusy) return;
    clearExecError();
    const mode = fieldValue('#exec-mode');
    if (mode === 'testnet') {
      const tkey = fieldValue('#exec-tkey').trim();
      const tsecret = fieldValue('#exec-tsecret').trim();
      if (tkey || tsecret) {
        if (!/^[A-Za-z0-9]{16,128}$/.test(tkey) || !/^[A-Za-z0-9]{16,128}$/.test(tsecret)) {
          showExecError('binance_format');
          return;
        }
      }
    }
    const maxUsdt = Number(fieldValue('#exec-max'));
    execBusy = true;
    setAuthBusy('#exec-save', true);
    try {
      const res = await fetch('/api/admin/binance/exec', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode,
          max_usdt: Number.isFinite(maxUsdt) ? maxUsdt : 50,
          testnet_key: fieldValue('#exec-tkey').trim(),
          testnet_secret: fieldValue('#exec-tsecret').trim(),
        }),
      });
      let data = null;
      try { data = await res.json(); } catch (error) { data = null; }
      if (!res.ok || !data || !data.ok) {
        if (adminAuthFailed(data)) dropAdminSession();
        else showExecError((data && data.code) || 'binance_error');
        return;
      }
      const exec = data.exec || data;
      renderExecState(exec);
      const tkey = $('#exec-tkey');
      const tsecret = $('#exec-tsecret');
      if (tkey) tkey.value = '';
      if (tsecret) tsecret.value = '';
      toast(
        exec.mode === 'off'
          ? 'تم إيقاف التنفيذ الحقيقي — التداول رجع تجريبي'
          : `تم تفعيل وضع التنفيذ ${execModeLabel(exec.mode)}`,
        'success'
      );
      if (window.PulseSound) window.PulseSound.play('success');
      if (window.PulseTrade && typeof window.PulseTrade.setExecMode === 'function') {
        window.PulseTrade.setExecMode(exec.mode, exec);
      }
    } catch (error) {
      showExecError('network');
    } finally {
      execBusy = false;
      setAuthBusy('#exec-save', false);
    }
  }

  /* ------------------------- التحكم في رصيد المحفظة التجريبية ------------------------- */
  function showDemoError(code) {
    const box = $('#demo-error');
    if (!box) return;
    box.textContent = DEMO_ERRORS[code] || DEMO_ERRORS.failed;
    box.hidden = false;
  }

  function clearDemoError() {
    const box = $('#demo-error');
    if (box) box.hidden = true;
  }

  function demoBalance() {
    if (!window.PulseTrade || typeof window.PulseTrade.getUsdt !== 'function') return null;
    const value = Number(window.PulseTrade.getUsdt());
    return Number.isFinite(value) && value >= 0 ? value : null;
  }

  function renderDemoBadge() {
    const badge = $('#demo-badge');
    if (!badge) return;
    const value = demoBalance();
    badge.textContent = value == null ? '—' : `${fmtAmount(value)} USDT`;
  }

  function applyDemoBalance(event) {
    event.preventDefault();
    if (demoBusy) return;
    clearDemoError();
    const raw = fieldValue('#demo-balance').trim();
    if (!raw) {
      showDemoError('empty');
      return;
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > 100000000) {
      showDemoError('range');
      return;
    }
    if (!window.PulseTrade || typeof window.PulseTrade.setUsdt !== 'function') {
      showDemoError('notready');
      return;
    }
    demoBusy = true;
    setAuthBusy('#demo-apply', true);
    try {
      if (!window.PulseTrade.setUsdt(value)) {
        showDemoError('failed');
        return;
      }
      const input = $('#demo-balance');
      if (input) input.value = '';
      renderDemoBadge();
      toast(`تم ضبط رصيد المحفظة التجريبية على ${fmtAmount(value)} USDT`, 'success');
      if (window.PulseSound) window.PulseSound.play('success');
    } finally {
      demoBusy = false;
      setAuthBusy('#demo-apply', false);
    }
  }

  function bindAdmin() {
    const open = $('#admin-open');
    if (open) open.addEventListener('click', openAdmin);
    ['#admin-close'].forEach((selector) => {
      const btn = $(selector);
      if (btn) btn.addEventListener('click', closeAdmin);
    });
    document.querySelectorAll('[data-admin-close]').forEach((n) => n.addEventListener('click', closeAdmin));

    const refresh = $('#admin-refresh');
    if (refresh) refresh.addEventListener('click', () => {
      loadAdminUsers(fieldValue('#admin-search'));
      loadAdminSubscriptions(activeSubFilter);
      if (window.PT_SUPER_ADMIN) loadLeaderboard();
    });

    const logout = $('#admin-logout');
    if (logout) logout.addEventListener('click', closeAdmin);

    const search = $('#admin-search');
    if (search) search.addEventListener('input', () => {
      window.clearTimeout(adminSearchTimer);
      adminSearchTimer = window.setTimeout(() => loadAdminUsers(search.value), 280);
    });

    // إدارة الحسابات بيد الأدمن فقط: تغيير الباقة + تمديد المدة + إيقاف/تفعيل
    const usersBody = $('#admin-users-body');
    if (usersBody) {
      usersBody.addEventListener('change', (event) => {
        const planSelect = event.target.closest('.admin-table__plan');
        if (planSelect) {
          adminUpdateUser(Number(planSelect.dataset.user), { plan: planSelect.value });
          return;
        }
        const extendSelect = event.target.closest('.admin-table__extend');
        if (extendSelect && extendSelect.value) {
          const days = Number(extendSelect.value);
          extendSelect.value = '';
          if (days > 0) adminUpdateUser(Number(extendSelect.dataset.user), { extend_days: days });
          return;
        }
        const roleSelect = event.target.closest('.admin-table__role');
        if (roleSelect) {
          adminSetRole(Number(roleSelect.dataset.user), roleSelect.value);
        }
      });
      usersBody.addEventListener('click', (event) => {
        const delBtn = event.target.closest('.admin-table__del');
        if (delBtn) {
          adminDeleteUser(Number(delBtn.dataset.user), delBtn.dataset.name || '');
          return;
        }
        const balBtn = event.target.closest('[data-balance-save]');
        if (balBtn) {
          const id = Number(balBtn.dataset.balanceSave);
          const input = usersBody.querySelector(`.admin-table__balance[data-user="${id}"]`);
          adminSetBalance(id, input ? input.value : '');
          return;
        }
        const passBtn = event.target.closest('[data-pass-set]');
        if (passBtn) {
          const id = Number(passBtn.dataset.passSet);
          const input = usersBody.querySelector(`.admin-table__pass[data-user="${id}"]`);
          adminSetPassword(id, input);
          return;
        }
        const btn = event.target.closest('.admin-table__toggle');
        if (!btn) return;
        btn.disabled = true;
        adminUpdateUser(Number(btn.dataset.user), { active: btn.dataset.active !== '1' });
      });
    }

    // طلبات الاشتراك التجريبي: فلترة + موافقة/رفض
    const subFilters = $('#admin-sub-filters');
    if (subFilters) {
      subFilters.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-sub-filter]');
        if (!btn) return;
        activeSubFilter = btn.dataset.subFilter || '';
        subFilters.querySelectorAll('[data-sub-filter]').forEach((b) => b.classList.toggle('is-active', b === btn));
        loadAdminSubscriptions(activeSubFilter);
      });
    }
    const subsList = $('#admin-subs-list');
    if (subsList) {
      subsList.addEventListener('click', (event) => {
        const approve = event.target.closest('[data-sub-approve]');
        if (approve) {
          adminReviewRequest(Number(approve.dataset.subApprove), 'approve');
          return;
        }
        const reject = event.target.closest('[data-sub-reject]');
        if (reject) adminReviewRequest(Number(reject.dataset.subReject), 'reject');
      });
    }

    const ownerToggle = $('#owner-toggle');
    if (ownerToggle) ownerToggle.addEventListener('change', () => setPrivateMode(ownerToggle.checked));

    const bnForm = $('#bn-form');
    if (bnForm) bnForm.addEventListener('submit', submitBinanceKeys);
    ['#bn-key', '#bn-secret'].forEach((selector) => {
      const input = $(selector);
      if (input) input.addEventListener('input', clearBinanceError);
    });
    const bnRefresh = $('#bn-refresh');
    if (bnRefresh) bnRefresh.addEventListener('click', () => loadBinanceBalance(true));
    const bnSync = $('#bn-sync-wallet');
    if (bnSync) bnSync.addEventListener('click', syncWalletWithBalance);
    const bnRemove = $('#bn-remove');
    if (bnRemove) bnRemove.addEventListener('click', removeBinanceKeys);

    const execMode = $('#exec-mode');
    if (execMode) execMode.addEventListener('change', () => {
      const testnet = $('#exec-testnet');
      if (testnet) testnet.hidden = execMode.value !== 'testnet';
      clearExecError();
    });
    ['#exec-max', '#exec-tkey', '#exec-tsecret'].forEach((selector) => {
      const input = $(selector);
      if (input) input.addEventListener('input', clearExecError);
    });
    const execSave = $('#exec-save');
    if (execSave) execSave.addEventListener('click', saveExecSettings);

    const demoForm = $('#demo-form');
    if (demoForm) demoForm.addEventListener('submit', applyDemoBalance);
    const demoInput = $('#demo-balance');
    if (demoInput) demoInput.addEventListener('input', clearDemoError);

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const modal = $('#admin-modal');
      if (modal && !modal.hidden) closeAdmin();
    });
  }

  function bootAuthPage() {
    const page = window.__AUTH_PAGE__;
    if (page === 'register') { openAccount(); return; }
    if (page !== 'admin') return;
    let opened = false;
    const tryOpen = () => {
      if (opened) return;
      if (currentUser && (currentUser.role === 'super_admin' || currentUser.role === 'admin')) {
        opened = true;
        openAdmin();
      }
    };
    if (currentUser) { tryOpen(); return; }
    window.addEventListener('pulse:auth', tryOpen);
    const timer = window.setInterval(tryOpen, 700);
    window.setTimeout(() => window.clearInterval(timer), 15000);
  }

  function bindAgent() {
    document.querySelectorAll('.mainnav__btn').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
    const planBtn = $('#plan-btn');
    if (planBtn) planBtn.addEventListener('click', openPlans);
    const gateUp = $('#agent-gate-upgrade');
    if (gateUp) gateUp.addEventListener('click', async () => {
      // لو الأدمن وافق للتو: نزامن أولاً قبل عرض الباقات
      await syncSubscription(true);
      if (planAllowsAI()) { renderAgent(); toast('الباقة اتفعّلت — البوت الذكي مفتوح', 'success'); return; }
      openPlans();
    });
    document.querySelectorAll('[data-plans-close]').forEach((n) => n.addEventListener('click', closePlans));
    const trialLockBox = $('#trial-lock');
    if (trialLockBox) {
      const lockUpgrade = $('#trial-lock-upgrade');
      if (lockUpgrade) lockUpgrade.addEventListener('click', () => {
        suspendTrialLock();
        document.body.style.overflow = '';
        openPlans();
      });
      const lockLogout = $('#trial-lock-logout');
      if (lockLogout) lockLogout.addEventListener('click', () => { clearTrialLock(); logoutAccount(); });
    }
    const plansGrid = $('#plans-grid');
    if (plansGrid) plansGrid.addEventListener('click', (e) => {
      const b = e.target.closest('[data-plan]');
      if (!b || b.disabled) return;
      openCheckout(b.dataset.plan);
    });
    const premiumCta = $('#premium-cta');
    if (premiumCta) premiumCta.addEventListener('click', () => {
      if (currentPlan !== 'free') { toast(`باقتك ${planLabel(currentPlan)} مفعّلة — كل ميزات الذكاء الاصطناعي متاحة`, 'info'); return; }
      openPlans();
    });
    document.querySelectorAll('[data-checkout-close]').forEach((n) => n.addEventListener('click', closeCheckout));
    const coForm = $('#checkout-form');
    if (coForm) coForm.addEventListener('submit', submitCheckout);
    ['#co-reference', '#co-note'].forEach((selector) => {
      const input = $(selector);
      if (input) input.addEventListener('input', () => checkoutError(null));
    });
    const payMethods = $('#pay-methods');
    if (payMethods) payMethods.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pay-method]');
      if (!btn || btn.disabled) return;
      setPaymentMethod(btn.getAttribute('data-pay-method'));
    });
    const coDone = $('#checkout-success-done');
    if (coDone) coDone.addEventListener('click', finishCheckout);
    const toggle = $('#agent-toggle');
    if (toggle) toggle.addEventListener('click', toggleAgent);
    const protect = $('#agent-protect');
    if (protect) protect.addEventListener('click', () => {
      botState.protection = !botState.protection;
      saveBot();
      renderAgent();
      toast(botState.protection ? 'حماية رأس المال التلقائية مفعّلة — AI هيعدّل أو يقفل المراكز عند الانعكاس' : 'تم إيقاف حماية رأس المال التلقائية', 'info');
    });
    const risk = $('#agent-risk');
    if (risk) risk.addEventListener('click', (e) => {
      const b = e.target.closest('[data-risk]');
      if (b) { botState.risk = b.dataset.risk; saveBot(); renderAgent(); }
    });
    const riskPct = $('#agent-riskpct');
    if (riskPct) riskPct.addEventListener('click', (e) => {
      const b = e.target.closest('[data-riskpct]');
      if (!b) return;
      const pct = Number(b.dataset.riskpct);
      if (!RISK_PCTS.includes(pct)) return;
      botState.riskPct = pct;
      saveBot();
      renderAgent();
      toast(`مخاطرة كل صفقة اتظبطت على ${pct}% من رصيد الحساب — حجم المركز بيتحدد من مسافة وقف الخسارة`, 'info');
    });
    const aggro = $('#agent-aggro');
    if (aggro) aggro.addEventListener('click', (e) => {
      const b = e.target.closest('[data-aggro]');
      if (b) { botState.aggro = b.dataset.aggro; saveBot(); renderAgent(); }
    });
    const strategy = $('#agent-strategy');
    if (strategy) strategy.addEventListener('click', (e) => {
      const b = e.target.closest('[data-strategy]');
      if (b) { botState.strategy = b.dataset.strategy; saveBot(); renderAgent(); }
    });
    const assetTabs = $('#agent-asset-tabs');
    if (assetTabs) assetTabs.addEventListener('click', (e) => {
      const b = e.target.closest('[data-asset-tab]');
      if (!b || !ASSET_TABS.includes(b.dataset.assetTab)) return;
      botState.assetTab = b.dataset.assetTab;
      saveBot();
      renderAssetPicker();
    });
    const assets = $('#agent-assets');
    if (assets) assets.addEventListener('click', (e) => {
      const b = e.target.closest('[data-asset]');
      if (!b) return;
      const sym = b.dataset.asset;
      const meta = assetPickMeta(sym);
      if (botState.assets.includes(sym)) {
        if (botState.assets.length <= 1) { toast('لازم أصل واحد على الأقل شغّال عشان البوت يفتح صفقات', 'error'); return; }
        botState.assets = botState.assets.filter((s) => s !== sym);
        toast(`${meta.label} اتشال من أصول البوت`, 'info');
      } else {
        botState.assets.push(sym);
        toast(`${meta.label} اتضاف لأصول البوت — هيبدأ يتداول عليه بالعدادات الزمنية`, 'success');
      }
      saveBot();
      renderAgent();
    });
    const mp = $('#agent-maxpos');
    if (mp) mp.addEventListener('input', () => { botState.maxPositions = Number(mp.value); saveBot(); renderAgent(); });
    const durSeg = $('#agent-duration');
    if (durSeg) durSeg.addEventListener('click', (e) => {
      const b = e.target.closest('[data-duration]');
      if (!b) return;
      const ms = Number(b.dataset.duration);
      if (!SCALP_DURATIONS.includes(ms)) return;
      botState.duration = ms;
      saveBot();
      renderAgent();
      toast(`مدة الصفقة القادمة: ${durationLabel(ms)} — هتتقفل تلقائياً عند انتهاء العداد`, 'info');
    });
    const analyze = $('#agent-analyze');
    if (analyze) analyze.addEventListener('click', forceTrade);
    const posBody = $('#bot-positions-body');
    if (posBody) posBody.addEventListener('click', (e) => {
      const b = e.target.closest('[data-close-pos]');
      if (!b) return;
      const parts = b.dataset.closePos.split(':');
      if (parts[0] === 'bot') closeBotPositionById(parts[1]);
      else if (parts[0] === 'copy') closeCopyPosition(parts[1], parts[2]);
      else if (window.PulseTrade && window.PulseTrade.closePosition) { window.PulseTrade.closePosition(parts[1]); renderAgentLive(); }
    });
    const stratGrid = $('#strat-grid');
    if (stratGrid) stratGrid.addEventListener('click', (e) => {
      const b = e.target.closest('[data-strat]');
      if (b && !b.disabled) openStratModal(b.dataset.strat);
    });
    document.querySelectorAll('[data-strat-close]').forEach((n) => n.addEventListener('click', closeStratModal));
    const stratConfirm = $('#strat-confirm');
    if (stratConfirm) stratConfirm.addEventListener('click', confirmStratCopy);
    const stratPresets = $('#strat-presets');
    if (stratPresets) stratPresets.addEventListener('click', (e) => {
      const b = e.target.closest('[data-copy-amt]');
      if (!b) return;
      const input = $('#strat-amount');
      if (!input) return;
      const avail = window.PulseTrade ? Math.floor(window.PulseTrade.getUsdt()) : 0;
      input.value = b.dataset.copyAmt === 'max' ? String(avail) : b.dataset.copyAmt;
    });
    const allocs = $('#copy-allocs');
    if (allocs) allocs.addEventListener('click', (e) => {
      const b = e.target.closest('[data-stop-copy]');
      if (b) stopCopyAlloc(b.dataset.stopCopy);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const co = $('#checkout-modal');
      const strat = $('#strat-modal');
      if (co && !co.hidden) closeCheckout();
      else if (strat && !strat.hidden) closeStratModal();
      else if (!$('#plans-modal').hidden) closePlans();
    });
    window.setInterval(botEngineTick, 2000);
    window.setInterval(scalpWatch, 250);
  }

  /* ============================================================
     نظام تعدد اللغات — عربي / إنجليزي
     - قاموس نصي شامل + أنماط ذكية للرسائل الديناميكية
     - ترجمة فورية لكل الصفحة من غير إعادة تحميل
     - تبديل lang/dir + حفظ الاختيار في localStorage
     ============================================================ */
  const LANG_KEY = 'pulselive.lang.v1';
  const AR_TEXT_RE = /[\u0600-\u06FF]/;
  const I18N_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'CODE', 'PRE']);
  const I18N_ATTRS = ['title', 'aria-label', 'placeholder', 'alt'];

  const I18N_DICT = {
    // ---------- الشريط العلوي ----------
    'BallourTrade — الرئيسية': 'BallourTrade — Home',
    'BallourTrade | AI TRADING PLATFORM': 'BallourTrade | AI TRADING PLATFORM',
    'أسهم · عملات رقمية · لحظة بلحظة': 'Stocks · Crypto · Real time',
    'الشارت الحي': 'Live Chart',
    'ملفك الشخصي والإنجازات': 'Your profile & achievements',
    'حسابي': 'My Account',
    'المحفظة التجريبية — اضغط لعرض الأرباح وسجل الصفقات': 'Practice wallet — click to see P&L and trade history',
    'حالة الاتصال بالسيرفر': 'Server connection status',
    'جارٍ الاتصال…': 'Connecting…',
    'أسعار العملات الرقمية لحظية من Binance': 'Live crypto prices from Binance',
    'عملات لحظية': 'Live Crypto',
    'فاصل تحديث الأسهم (العملات لحظية دائماً)': 'Stock refresh interval (crypto is always live)',
    'الأسهم': 'Stocks',
    'دقيقة': '1 min',
    'دقيقتين': '2 min',
    'خطط الاشتراك — ترقية الباقة': 'Subscription plans — upgrade',
    'ترقية': 'Upgrade',
    'ترقية الاشتراك': 'Upgrade plan',
    'كتم أصوات التداول': 'Mute trading sounds',
    'تفعيل أصوات التداول': 'Enable trading sounds',
    'الصوت': 'Sound',
    'تحديث فوري (R)': 'Refresh now (R)',
    'تحديث': 'Refresh',
    'إضافة أصل': 'Add asset',
    'مؤشرات السوق العالمية': 'Global market indices',
    'العربية': 'Arabic',
    'اللغة / Language': 'Language',
    'اللغة': 'Language',
    'الأقسام الرئيسية': 'Main sections',
    'ملخص السوق': 'Market summary',
    'أدوات العرض': 'View tools',
    'للبحث ·': 'to search ·',

    // ---------- الأسواق / الإحصائيات ----------
    'الأسواق': 'Markets',
    'البوت الذكي': 'Smart Bot',
    'أفضل صعود اليوم': 'Best gainer today',
    'أكبر هبوط اليوم': 'Biggest loser today',
    'متوسط الحركة': 'Average move',
    'لكل الأصول': 'All assets',
    'أصول متتبعة': 'Tracked assets',
    'أسهم وعملات': 'Stocks & crypto',
    'الكل': 'All',
    'المعادن': 'Metals',
    'الأسهم العالمية': 'Global Stocks',
    'السلع': 'Commodities',
    'السلع والمعادن': 'Commodities & Metals',
    'العملات الرقمية': 'Crypto',
    'ابحث بالاسم أو الرمز…': 'Search by name or symbol…',
    'ترتيب': 'Sort',
    'الافتراضي': 'Default',
    'أعلى صعود': 'Top gainers',
    'أكبر هبوط': 'Top losers',
    'أعلى سعر': 'Highest price',
    'أقل سعر': 'Lowest price',
    'الاسم أبجدياً': 'Name A–Z',
    'مفيش نتائج مطابقة': 'No matching results',

    // ---------- شريط المؤشرات العالمي / السلع ----------
    'حجم التداول 24س': '24h Trading Volume',
    'الأصول النشطة': 'Active assets',
    'معنويات السوق': 'Market sentiment',
    'أفضل صعود': 'Top gainer',
    'صعودي': 'Bullish',
    'هبوطي': 'Bearish',
    'محايد': 'Neutral',
    'الذهب': 'Gold',
    'الفضة': 'Silver',
    'النفط الخام': 'Crude Oil',
    'الغاز الطبيعي': 'Natural Gas',
    'نفط برنت': 'Brent Crude',
    'النحاس': 'Copper',
    'البلاتين': 'Platinum',
    'البلاديوم': 'Palladium',
    'وقود التدفئة': 'Heating Oil',
    'بنزين': 'Gasoline',
    'الذرة': 'Corn',
    'القمح': 'Wheat',
    'فول الصويا': 'Soybeans',
    'القهوة': 'Coffee',
    'السكر': 'Sugar',
    'القطن': 'Cotton',
    'الكاكاو': 'Cocoa',
    'المواشي': 'Live Cattle',
    'الخنازير': 'Lean Hogs',
    'جرّب كلمة بحث تانية، أو اضغط «إضافة أصل» لمتابعة سهم/عملة جديدة.': 'Try another search, or tap “Add asset” to track a new stock or coin.',
    'آخر تحديث': 'Last update',
    '· آخر تحديث': '· Last update',
    'لتحديث فوري · الأسعار قد تتأخر بضع ثوانٍ وليست نصيحة استثمارية': 'for instant refresh · prices may be delayed a few seconds and are not investment advice',
    'البيانات من': 'Data from',
    'و': 'and',
    'مفيش صعود حتى الآن — تابع الأسواق.': 'No gainers yet — keep watching the markets.',
    'لا يوجد صعود حتى الآن': 'No gainers yet',
    'لا يوجد هبوط حتى الآن': 'No losers yet',
    'لا يوجد رسم بياني': 'No chart data',
    'جارٍ التحميل': 'Loading',
    'فتح شاشة التداول': 'Open trade view',
    'تداول السوق ده': 'Trade this market',
    'قائمة المتابعة فاضية': 'Your watchlist is empty',
    'اضغط «إضافة أصل» عشان تتابع أول سهم أو عملة رقمية.': 'Tap “Add asset” to start tracking your first stock or coin.',

    // ---------- نافذة إضافة أصل ----------
    'إضافة أصل للمتابعة': 'Add an asset to watch',
    'إضافة للمتابعة': 'Add to watchlist',
    'رمز السهم (مثال: NVDA)': 'Ticker (e.g. NVDA)',
    'رمز السلعة على Yahoo (مثال: GC=F للذهب)': 'Yahoo commodity symbol (e.g. GC=F for gold)',
    'اسم العملة أو رمزها (مثال: bitcoin أو BTC)': 'Coin name or ticker (e.g. bitcoin or BTC)',
    'اكتب رمز السهم أو اسم العملة الأول': 'Enter the ticker or coin name first',

    // ---------- بوت التداول الذكي ----------
    'AI Smart Trading Bot · صفقات السوق الحية': 'AI Smart Trading Bot · Live market trades',
    'بوت التداول الآلي الذكي': 'Autonomous smart trading bot',
    'البوت بيقرأ الأسعار الحية لحظة بلحظة، ويفتح ويقفل صفقات شراء/بيع تجريبية تلقائياً على حركة السعر — ومحرك AI مش بيفتح أي صفقة غير لما تتوافق فلترتين فنيتين (RSI + تقاطع المتوسطات EMA 9/21) مع تقييم السيولة والتقلب، وكل صفقة بتتفتح بوقف خسارة إجباري ومخاطرة مسموحة 1%–2% من رصيد الحساب. أرباح وخسائر كل مركز بتتحدث لحظياً بسعر السوق الحقيقي، وتقدر تشغّل صفقات خاطفة مدتها 5 ثواني لحد دقيقة مع عداد تنازلي وإغلاق تلقائي بالثانية.': 'The bot reads live prices tick by tick and opens/closes simulated buy/sell trades automatically on price movement. The AI engine refuses any trade unless two technical filters agree (RSI + EMA 9/21 crossover) along with liquidity and volatility scoring, and every trade opens with a mandatory stop-loss and 1%–2% risk of the account balance. Every position P&L updates live at the real market price, and you can run scalping trades from 5 seconds up to one minute with a countdown and second-accurate auto-close.',
    'متوقف': 'Stopped',
    'البوت الذكي متاح في باقات Pro و AI Master': 'Smart Bot is available on the Weekly, Monthly and Yearly plans',
    'البوت الذكي متاح في الباقات المدفوعة (أسبوعي · شهري · سنوي)': 'Smart Bot is available on paid plans (Weekly · Monthly · Yearly)',
    'Super Admin — وصول كامل': 'Super Admin — full access',
    'Super Admin': 'Super Admin',
    'حساب Super Admin — كل الأدوات والـ AI Bot مفتوحة تلقائياً': 'Super Admin account — all tools and the AI Bot are unlocked automatically',
    'حسابك بقى Super Admin — كل الأدوات والـ AI Bot مفتوحة': 'Your account is now Super Admin — all tools and the AI Bot are unlocked',
    'منح أدمن': 'Make admin',
    'الوصول الكامل': 'Full access',
    'رقّي اشتراكك عشان تفعّل التداول الآلي اللحظي مع تتبّع المراكز ونسبة النجاح والأرباح.': 'Upgrade your plan to unlock real-time automated trading with position tracking, win rate and P&L.',
    'التحكم في البوت': 'Bot controls',
    'تفعيل البوت': 'Activate bot',
    'حماية رأس المال التلقائية': 'Automatic capital protection',
    'الاستراتيجية': 'Strategy',
    'زخم Momentum': 'Momentum',
    'ارتداد Mean-Rev': 'Mean-Reversion',
    'مستوى المخاطرة': 'Risk level',
    'منخفض': 'Low',
    'متوسط': 'Medium',
    'عالي': 'High',
    'وتيرة التداول': 'Trading pace',
    'هادئة': 'Calm',
    'متوسطة': 'Moderate',
    'سريعة': 'Fast',
    'مدة الصفقة الخاطفة': 'Scalping trade duration',
    'مدة الصفقة': 'Trade duration',
    'مدة الصفقة القادمة:': 'Next trade duration:',
    'المركز بيتقفل تلقائياً عند انتهاء العداد بالسعر اللحظي.': 'The position auto-closes at the live price when the timer ends.',
    'الأصول المفضلة': 'Preferred assets',
    'عملات رقمية': 'Crypto',
    'معادن': 'Metals',
    'أسهم عالمية': 'Global stocks',
    'اختر أصل واحد على الأقل عشان البوت يشتغل.': 'Pick at least one asset for the bot to run.',
    'لازم أصل واحد على الأقل شغّال عشان البوت يفتح صفقات': 'Keep at least one asset selected so the bot can open trades',
    'أقصى مراكز مفتوحة': 'Max open positions',
    'أقصى عدد مراكز مفتوحة': 'Max number of open positions',
    'افتح صفقة بأقوى إشارة الآن': 'Open a trade on the strongest signal now',
    'أداء البوت': 'Bot performance',
    '● مباشر': '● Live',
    'نسبة النجاح': 'Win rate',
    'نسبة النجاح —': 'Win rate —',
    'صفقات منفذة': 'Executed trades',
    'مراكز مفتوحة': 'Open positions',
    'رابحة': 'Winning',
    'خاسرة': 'Losing',
    'صافي الربح المحقق': 'Realized net profit',
    'محرك تقييم الصفقات': 'Trade scoring engine',
    'المراكز المفتوحة': 'Open positions',
    'المصدر': 'Source',
    'الأصل': 'Asset',
    'الاتجاه': 'Side',
    'سعر الدخول': 'Entry price',
    'السعر الحالي': 'Current price',
    'الحجم': 'Size',
    'الربح/الخسارة اللحظي': 'Live P&L',
    'الربح/الخسارة': 'P&L',
    'المدة المتبقية': 'Time left',
    'مخاطرة كل صفقة': 'Risk per trade',
    'SL إجباري': 'Mandatory SL',
    'نسبة المخاطرة لكل صفقة': 'Risk percentage per trade',
    'وقف الخسارة': 'Stop-loss',
    'لوحة الأداء والتنبيهات': 'Performance & alerts',
    'صفقات مقفولة': 'Closed trades',
    'رابحة / خاسرة': 'Wins / Losses',
    'ضربات وقف الخسارة': 'Stop-loss hits',
    'متوسط الربح': 'Average win',
    'متوسط الخسارة': 'Average loss',
    'سبب الإغلاق': 'Exit reason',
    'الدخول': 'Entry',
    'الخروج': 'Exit',
    'وقف خسارة': 'Stop-loss',
    'جني أرباح': 'Take-profit',
    'إغلاق زمني': 'Time exit',
    'حماية رأس المال': 'Capital protection',
    'إغلاق يدوي': 'Manual close',
    'مفيش صفقات مقفولة لسه. أول ما البوت يقفل صفقة (وقف خسارة / جني أرباح / إغلاق زمني) هتلاقيها هنا بسبب الإغلاق ونتيجتها.': 'No closed trades yet. Once the bot closes a trade (stop-loss / take-profit / time exit) it will show here with its exit reason and result.',
    'مخاطرة كل صفقة اتظبطت على': 'Risk per trade set to',
    'مفيش توافق إشارات على': 'No signal confluence on',
    'مفيش مراكز مفتوحة دلوقتي. فعّل البوت وهيبدأ يفتح صفقات على حركة السعر، أو افتح صفقة يدوية من صفحة التداول وهتظهر هنا بربحها وخسارتها اللحظية.': 'No open positions right now. Activate the bot to start trading price movement, or open a manual trade from the trade view and its live P&L will show here.',
    'النسخ الذكي للاستراتيجيات': 'Smart strategy copying',
    'النسخ الذكي متاح في باقات Pro و AI Master': 'Smart Copy is available on the Weekly, Monthly and Yearly plans',
    'سجل البوت المباشر': 'Live bot log',
    'محرك AI رفض الصفقة — جودة': 'AI engine rejected the trade — score',
    'محرك AI هيرفض أي صفقة تقييمها أقل من': 'The AI engine rejects any trade scoring below',
    'عتبة القبول': 'Acceptance threshold',
    'نسبة نجاح': 'Win rate',
    'عائد Back-test': 'Back-test return',
    'ربط المحفظة ونسخ': 'Link wallet & copy',
    'AI يفلتر قبل النسخ': 'AI filters before copying',
    'البوت نشط — اضغط للإيقاف': 'Bot active — click to stop',
    'البوت اشتغل — هيبدأ يتداول على حركة السعر اللحظية': 'Bot started — trading live price movement now',
    'تم إيقاف البوت': 'Bot stopped',
    'البوت فتح صفقة': 'Bot opened a trade',
    'أُغلقت تلقائياً لحماية رأس المال': 'Auto-closed to protect capital',
    'إغلاق تلقائي · حماية رأس المال': 'Auto-close · Capital protection',
    'إغلاق تلقائي بعد': 'Auto-close after',
    'تنفيذ يدوي': 'Manual execution',
    'AI': 'AI',
    'مرفوضة': 'Rejected',
    'نُفِّذت': 'Executed',
    'مفيش إشارة كافية حالياً — جرّب أصول تانية': 'Not enough signal right now — try other assets',
    'وصلت للحد الأقصى للمراكز المفتوحة': 'You reached the maximum open positions',
    'وصلت للحد الأقصى للاستراتيجيات في باقتك': 'You reached the maximum strategies on your plan',
    'محفظتك وميزات AI جاهزة — فعّل البوت أو اربط استراتيجية': 'Your wallet and AI features are ready — start the bot or link a strategy',
    'تم تحديث الأسعار الآن': 'Prices updated now',
    'تعذّر خصم المبلغ من المحفظة': 'Could not deduct the amount from your wallet',
    'الرصيد التجريبي مش كافي لفتح صفقة': 'Practice balance is not enough to open a trade',
    'مفيش أحداث لسه — فعّل البوت واستنى أول صفقة.': 'No events yet — activate the bot and wait for the first trade.',
    'محرك التقييم جاهز — أول إشارة هتظهر هنا مع قرار AI الكامل.': 'Scoring engine ready — the first signal will appear here with the full AI decision.',
    'محرك تقييم الصفقات AI (RSI · EMA 9/21 · سيولة)': 'AI trade scoring engine (RSI · EMA 9/21 · Liquidity)',
    'أسعار لحظية + PnL لحظي لكل مركز': 'Live prices + live P&L per position',
    'حماية رأس المال وإغلاق المراكز تلقائياً': 'Capital protection with automatic position closing',
    'حد المراكز المتزامنة': 'Concurrent positions limit',
    'أولوية تنفيذ + دعم 24/7': 'Execution priority + 24/7 support',
    'تفصيل المؤشرات الخارق Super Analysis': 'Super Analysis indicator breakdown',
    'استراتيجية واحدة': 'One strategy',
    'حتى 3 استراتيجيات': 'Up to 3 strategies',
    'بوت تداول آلي (مركزين)': 'Automated bot (2 positions)',
    'حتى 6 مراكز للبوت': 'Up to 6 bot positions',
    'تحليل فني آلي للحظة': 'Instant automated technical analysis',
    'أولوية تنفيذ الأوامر': 'Order execution priority',
    'تنبيهات صوتية': 'Sound alerts',
    'تنبيهات صوتية متقدمة': 'Advanced sound alerts',
    'وتيرة تحليل سريعة جداً': 'Ultra-fast analysis pace',
    'إدارة مخاطرة متقدمة': 'Advanced risk management',
    'دعم أولوية 24/7': '24/7 priority support',
    'تداول تجريبي غير محدود': 'Unlimited practice trading',
    'شارت محلي + TradingView': 'Local chart + TradingView',
    'متابعة لحظية لـ': 'Live tracking of',
    'كل مميزات Free': 'All Free features',
    'كل مميزات Pro Trader': 'All Pro Trader features',

    // ---------- النسخ الذكي ----------
    'ربط محفظتك باستراتيجية آلية': 'Link your wallet to an automated strategy',
    'تأكيد الربط والنسخ الذكي': 'Confirm linking & smart copy',
    'رأس المال المخصص للنسخ': 'Capital allocated to copy trading',
    'الرصيد المتاح': 'Available balance',
    'الحد الأدنى للربط 50 USDT': 'Minimum allocation is 50 USDT',
    'مفيش استراتيجيات مرتبطة. اختار استراتيجية من فوق واربط محفظتك — محرك AI هيفلتر كل صفقة قبل نسخها.': 'No linked strategies. Pick a strategy above and link your wallet — the AI engine filters every trade before copying it.',
    'مطاردة الزخم القوي': 'Chasing strong momentum',
    'الارتداد من التطرف': 'Reversal from extremes',
    'اختراق التقلبات': 'Volatility breakout',
    'متابعة الاتجاه اليومي': 'Following the daily trend',
    'تدخل مع اتجاه الزخم لما المتوسط القصير يخترق الطويل، وتقفل عند انعكاس الإشارة.': 'Enters with momentum when the short moving average crosses the long one, and exits when the signal reverses.',
    'تدخل عكس التطرف لما RSI يبقى في مناطق التشبع، بهدف ارتداد سريع.': 'Enters against extremes when RSI reaches oversold/overbought zones, targeting a quick bounce.',
    'تشتغل على اختراقات التقلب مع فلتر سيولة صارم من محرك AI قبل أي دخول.': 'Trades volatility breakouts with a strict AI liquidity filter before any entry.',
    'تمسك الاتجاه العام وتتجنب الدخول عكس الترند اليومي أو ضد تقاطع المتوسطات.': 'Follows the overall trend and avoids entries against the daily trend or moving-average crossovers.',
    'فلترة صفقات نسخ الاستراتيجيات — مفيش صفقة عشوائية بتتنسخ.': 'Copied trades are filtered — no random trades get mirrored.',
    'مخاطرة منخفضة': 'Low risk',
    'مخاطرة متوسطة': 'Medium risk',
    'مخاطرة عالية': 'High risk',
    'نسخ ذكي · حماية رأس المال': 'Smart copy · Capital protection',
    'تم إيقاف النسخ الذكي واسترداد رأس ماله — الخدمة متاحة في Pro و AI Master': 'Smart Copy stopped and its capital refunded — available on the Weekly, Monthly and Yearly plans',
    'الصفقات اللي تقييمها أقل': 'Trades scoring below',
    'بتترفض قبل النسخ': 'are rejected before copying',

    // ---------- التقييم / المخاطر ----------
    'ممتازة': 'Excellent',
    'جيدة': 'Good',
    'مخاطرة': 'Risky',
    'تقييم المخاطرة': 'Risk assessment',
    'سيئة': 'Bad',
    'RSI تشبع بيعي': 'RSI oversold',
    'RSI تشبع بيعي — خطر ارتداد': 'RSI oversold — bounce risk',
    'RSI تشبع شرائي': 'RSI overbought',
    'RSI تشبع شرائي — خطر انعكاس': 'RSI overbought — reversal risk',
    'RSI قريب من التشبع': 'RSI near extremes',
    'RSI في نطاق صحي': 'RSI in a healthy range',
    'RSI تحت المنتصف': 'RSI below midpoint',
    'المتوسط القصير أعلى من الطويل': 'Short MA above long MA',
    'المتوسط القصير أدنى من الطويل': 'Short MA below long MA',
    'تقاطع المتوسطات ضد الصفقة': 'MA crossover against the trade',
    'تقلب مرتفع': 'High volatility',
    'سيولة ضعيفة': 'Weak liquidity',
    'سيولة قوية': 'Strong liquidity',
    'مؤشرات متوازنة': 'Balanced indicators',
    'مؤشرات غير مستقرة': 'Unstable indicators',
    'دخول عكس الاتجاه العام': 'Entry against the overall trend',
    'زخم لحظي ضد الصفقة': 'Momentum against the trade',
    'ضغط بيعي عالي': 'Heavy selling pressure',
    'ضغط شرائي عالي': 'Heavy buying pressure',
    'تشبع بيعي': 'Oversold',
    'تشبع شرائي': 'Overbought',
    'تذبذب عالي': 'High volatility',
    'ضغط بيعي عالي وسيولة ضعيفة': 'Heavy selling pressure and weak liquidity',
    'ضغط بيعي عالي وتذبذب عالي': 'Heavy selling pressure and high volatility',
    'ضغط شرائي عالي وسيولة ضعيفة': 'Heavy buying pressure and weak liquidity',
    'ضغط شرائي عالي وتذبذب عالي': 'Heavy buying pressure and high volatility',
    'تشبع شرائي وسيولة ضعيفة': 'Overbought with weak liquidity',
    'تشبع شرائي وتذبذب عالي': 'Overbought with high volatility',
    'تشبع بيعي وسيولة ضعيفة': 'Oversold with weak liquidity',
    'تشبع بيعي وتذبذب عالي': 'Oversold with high volatility',
    'تحذير ذكي': 'Smart warning',
    'تحذير ذكي من المخاطر': 'Smart risk warning',
    'احتمال انعكاس السعر': 'Reversal probability',
    'خطر مرتفع': 'High risk',
    'خطر متوسط': 'Medium risk',
    'اتجاه صاعد': 'Uptrend',
    'اتجاه هابط': 'Downtrend',
    'إلغاء الصفقة بناءً على نصيحة الـ AI': 'Cancel the trade based on AI advice',
    'تجاهل والمتابعة': 'Ignore and continue',
    'تجاهل': 'Ignore',
    'إغلاق المركز': 'Close position',
    'حماية رأس المال التلقائية مفعّلة — AI هيعدّل أو يقفل المراكز عند الانعكاس': 'Automatic capital protection is on — AI adjusts or closes positions on reversal',
    'تم إيقاف حماية رأس المال التلقائية': 'Automatic capital protection turned off',
    'حماية رأس المال:': 'Capital protection:',

    // ---------- خطط الاشتراك / الدفع ----------
    'خطط الاشتراك': 'Subscription plans',
    'اختار الباقة المناسبة ليك — الترقية تجريبية بالكامل من غير أي دفع حقيقي.': 'Choose the plan that fits you — upgrades are fully simulated with no real payment.',
    'للمتداول الجاد': 'For serious traders',
    'للبداية والاستكشاف': 'To get started and explore',
    'قوة الذكاء الاصطناعي الكاملة': 'Full AI power',
    'مجاناً': 'Free',
    'خطتك الحالية ✓': 'Your current plan ✓',
    'الرجوع لـ Free': 'Back to Free',
    'الأكثر شيوعاً': 'Most popular',
    'إتمام الاشتراك': 'Complete subscription',
    'تأكيد الدفع الآمن': 'Confirm secure payment',
    'اسم حامل البطاقة': 'Cardholder name',
    'حامل البطاقة': 'Cardholder',
    'اسمك هنا': 'Your name',
    'رقم البطاقة': 'Card number',
    'تاريخ الانتهاء': 'Expiry date',
    'تنتهي': 'Expires',
    'استخدام بيانات بطاقة تجريبية': 'Use test card details',
    '🔒 محاكي دفع تجريبي — مفيش خصم حقيقي ومفيش بيانات بطاقة بتتخزّن.': '🔒 Payment simulator — no real charge and no card data is stored.',
    'جارٍ التحقق من البطاقة…': 'Verifying card…',
    'جارٍ التحقق…': 'Verifying…',
    'تم الدفع بنجاح': 'Payment successful',
    'تم التحقق — جارٍ تفعيل الباقة…': 'Verified — activating your plan…',
    'تم تفعيل VIP AI Agent': 'VIP AI Agent activated',
    'الباقة اتفعّلت على حسابك المحلي وفكّت قفل كل ميزات الذكاء الاصطناعي.': 'The plan is now active on your local account and unlocked all AI features.',
    'تمام — ابدأ التداول': 'Done — start trading',
    'اشترك الآن': 'Subscribe now',
    'اشترك الآن — $': 'Subscribe now — $',
    'الميزة': 'Feature',
    'أنت بالفعل على AI Master — كل ميزات الذكاء الاصطناعي مفعّلة': 'Your plan already includes every AI feature',
    'متاح في Pro Trader و AI Master': 'Available on paid plans',
    'محرك التقييم المتقدم + حماية رأس المال + النسخ الذكي، تحت باقة مدفوعة': 'Advanced scoring engine + capital protection + smart copy, on a paid plan',
    'AI Super Analysis — النسخة الاحترافية': 'AI Super Analysis — Pro edition',
    'تقييم كل صفقة من 100 بناءً على RSI والمتوسطات المتحركة والسيولة والتقلب.': 'Scores every trade out of 100 using RSI, moving averages, liquidity and volatility.',
    'رفض تلقائي للصفقات عالية المخاطرة قبل التنفيذ لحماية المحفظة.': 'Automatically rejects high-risk trades before execution to protect the wallet.',
    'إغلاق أو تعديل وقف الخسارة تلقائياً عند ظهور مؤشرات انعكاس مبكرة.': 'Automatically closes or adjusts stop-loss at early reversal signals.',
    'رقم البطاقة غير صالح — جرّب بيانات البطاقة التجريبية بالأسفل': 'Invalid card number — try the test card details below',
    'رقم البطاقة لازم يكون 16 رقم بالضبط': 'Card number must be exactly 16 digits',
    'كود CVV لازم يكون 3 أرقام': 'CVV must be 3 digits',
    'تاريخ الانتهاء غير صالح أو البطاقة منتهية': 'Expiry date is invalid or the card has expired',
    'اكتب اسم حامل البطاقة': 'Enter the cardholder name',

    // ---------- المحفظة / الفلاتر / التذييل ----------
    'حساب تجريبي': 'practice account',
    'رصيد المحفظة': 'Wallet balance',
    'PnL لحظي': 'live P&L',
    'سهم': 'Stock',
    'سلعة': 'Commodity',
    'معدن': 'Metal',
    'عملة رقمية': 'Crypto',
    'اضغط': 'Press',
    'تكبير / تصغير النافذة': 'Resize window',
    'تكبير / تصغير': 'Resize',
    'تصغير لأيقونة': 'Minimize to icon',
    '/شهر': '/mo',

    // ---------- مساعد BallourTrade ----------
    'مساعد BallourTrade': 'BallourTrade Assistant',
    'مساعد السوق': 'Market assistant',
    'تحليل مخاطر وأسعار لحظية': 'Risk analysis & live prices',
    'فتح مساعد BallourTrade': 'Open BallourTrade Assistant',
    'نوع المستثمر:': 'Investor type:',
    'نوع المستثمر': 'Investor type',
    'محافظ': 'Conservative',
    'متوازن': 'Balanced',
    'جريء': 'Aggressive',
    'إرسال': 'Send',
    'اسأل عن عملة أو سهم أو المخاطر…': 'Ask about a coin, stock or risk…',
    'أهلاً! أنا مساعد BallourTrade الذكي. بحلّل السوق لحظياً بـ EMA وRSI، وبقترح صفقات قوية مع وقف وهدف — واضغط «تنفيذ الصفقة الآن» عشان تفتحها على محفظتك مباشرة. اسألني أو اختار سؤال من تحت.': 'Hi! I am the BallourTrade smart assistant. I analyze the market live with EMA and RSI and propose strong trades with a stop and target — press “Execute trade now” to open it on your wallet instantly. Ask me anything or pick a question below.',
    'أخطر الأصول': 'Riskiest assets',
    'السوق طالع ولا نازل؟': 'Is the market up or down?',
    'أوزّع فلوسي إزاي؟': 'How should I allocate?',
    'بحلل السوق… ثواني': 'Analyzing the market… one moment',
    'معرفتش أجيب رد دلوقتي، جرّب تاني.': 'Could not get a reply right now — try again.',
    'مقدرتش أوصل للسيرفر. اتأكد إن الموقع شغّال وجرّب تاني.': 'Could not reach the server. Make sure the site is running and try again.',

    // ---------- ملف المتداول / الإنجازات ----------
    'ملف المتداول': 'Trader profile',
    'الإنجازات والشارات': 'Achievements & badges',
    'المستوى': 'Level',
    'مبتدئ': 'Beginner',
    'متداول': 'Trader',
    'محترف': 'Professional',
    'خبير': 'Expert',
    'نخبة': 'Elite',
    'أسطورة': 'Legend',
    'أول خطوة': 'First step',
    'أغلق أول صفقة ليك في السوق': 'Close your first market trade',
    'أول مكسب': 'First profit',
    'اقفل صفقة على ربح': 'Close a trade in profit',
    'ثلاثية نظيفة': 'Clean treble',
    '3 صفقات رابحة ورا بعض': '3 winning trades in a row',
    'سلسلة نار': 'Hot streak',
    '5 صفقات رابحة متتالية': '5 winning trades in a row',
    'متداول نشيط': 'Active trader',
    '10 صفقات مغلقة': '10 closed trades',
    'خبير السوق': 'Market expert',
    '25 صفقة مغلقة': '25 closed trades',
    'أول 100': 'First 100',
    'صافي ربح 100 USDT': '100 USDT net profit',
    'نص الألف': 'Half a thousand',
    'صافي ربح 500 USDT': '500 USDT net profit',
    'تاجر آلي': 'Auto trader',
    'خلي البوت ينفذ 5 صفقات': 'Have the bot execute 5 trades',
    'مُنجَزة ✓': 'Earned ✓',
    'مقفولة': 'Locked',
    'لسه بدري — ابدأ أول صفقة': 'Not yet — start your first trade',
    'لسه بدري — ابدأ أول صفقة وافتح شاراتك': 'Not yet — make your first trade and unlock your badges',
    'وصلت لأعلى مستوى — أسطورة BallourTrade': 'Top level reached — BallourTrade Legend',
    'إنجاز جديد:': 'New achievement:',
    'مستوى المخاطرة:': 'Risk level:',
    'حماية': 'Protection',
    'الآن': 'Now',

    // ---------- الشارت الحي ----------
    'تحديث ثانية بثانية · مؤشرات SMA 9 / 21': 'Second-by-second updates · SMA 9 / 21 indicators',
    'اختر السوق': 'Choose market',
    'أعلى الجلسة': 'Session high',
    'أدنى الجلسة': 'Session low',
    'مدة النافذة': 'Window duration',
    'السعر': 'Price',
    'تكات': 'Ticks',
    'مؤشرات SMA 9 / 21': 'SMA 9 / 21 indicators',
    'رسم سعري لحظي مع خطوط المؤشرات': 'Live price chart with indicator lines',

    // ---------- المحفظة ----------
    'تفاصيل المحفظة': 'Wallet details',
    'محفظة تجريبية · Spot USDT': 'Practice wallet · Spot USDT',
    'الرصيد الحالي': 'Current balance',
    'محفظة تجريبية · Spot USDT ': 'Practice wallet · Spot USDT ',
    'إجمالي الأرباح': 'Total profit',
    'إجمالي الخسائر': 'Total loss',
    'صافي الربح': 'Net profit',
    'سجل الصفقات المنتهية': 'Closed trades history',
    'محسوبة بعد العمولة': 'Calculated after fees',
    'صافي PnL': 'Net PnL',
    'صفقات مغلقة': 'Closed trades',
    'لسه مفيش صفقات مغلقة.': 'No closed trades yet.',
    'أي عملية بيع بتحقق الربح أو الخسارة وبتظهر هنا فورًا.': 'Any sell realizes profit or loss and appears here instantly.',
    'نوع الصفقة': 'Trade side',
    'سعر الخروج': 'Exit price',
    'النتيجة %': 'Result %',
    'النسبة على الهامش': 'Return on margin',
    'تلقائي': 'Auto',
    'مباشر · متصل': 'Live · Connected',
    'مباشر': 'Live',
    'تحديث دوري': 'Polling',
    'بيانات قديمة': 'Stale data',
    'انقطع الاتصال': 'Disconnected',
    'بانتظار البيانات': 'Waiting for data',
    'الرصيد التجريبي مش كافي للأمر ده': 'Practice balance is not enough for this order',
    'الرصيد التجريبي مش كافي — جرّب كمية أقل': 'Practice balance is not enough — try a smaller amount',
    'المبلغ أكبر من رصيدك التجريبي': 'Amount exceeds your practice balance',

    // ---------- شاشة التداول ----------
    'شاشة التداول': 'Trade view',
    'إغلاق': 'Close',
    'التفاصيل': 'Details',
    'تصفير': 'Reset',
    '24س تغير': '24h Change',
    'أعلى 24س': '24h High',
    'أدنى 24س': '24h Low',
    'حجم 24س': '24h Volume',
    'حجم 24س (USDT)': '24h Volume (USDT)',
    'المحفظة التجريبية': 'Practice wallet',
    'الفريم الزمني': 'Timeframe',
    'تصغير': 'Zoom out',
    'تكبير': 'Zoom in',
    'كل الشموع': 'All candles',
    'أحدث الشموع': 'Latest candles',
    'أحدث ⟶': 'Latest ⟶',
    'بدّل بين شارت TradingView والشارت المحلي': 'Switch between TradingView and the local chart',
    'ملء الشاشة': 'Fullscreen',
    'إلغاء ملء الشاشة (Esc)': 'Exit fullscreen (Esc)',
    'ملء الشاشة (F)': 'Fullscreen (F)',
    'سوقي Market': 'Market',
    'محدد Limit': 'Limit',
    'الكمية': 'Amount',
    'الرافعة المالية': 'Leverage',
    'مدة الصفقة · إغلاق تلقائي': 'Trade duration · Auto-close',
    'يدوي': 'Manual',
    'الصفقة هتتقفل تلقائيًا عند نهاية العداد بالسعر اللحظي.': 'The trade auto-closes at the live price when the countdown ends.',
    'المتاح': 'Available',
    'الإجمالي': 'Total',
    'الهامش المطلوب': 'Required margin',
    'العمولة 0.1%': 'Fee 0.1%',
    'حاسبة الربح والمخاطرة': 'Profit & risk calculator',
    'نسبة العائد إلى المخاطرة': 'Risk-to-reward ratio',
    'هدف الربح %': 'Take-profit %',
    'وقف الخسارة %': 'Stop-loss %',
    'ربح متوقع': 'Expected profit',
    'خسارة متوقعة': 'Expected loss',
    'تداول تجريبي وهمي بالكامل — أموال افتراضية فقط لأغراض التجربة.': 'Fully simulated trading — virtual funds for testing only.',
    'أسهم': 'Stocks',
    'ابحث عن عملة…': 'Search a coin…',
    'الزوج': 'Pair',
    'آخر سعر': 'Last price',
    'أوامر معلقة': 'Open orders',
    'أصولي': 'My assets',
    'سجل الصفقات': 'Trade history',
    'الوقت': 'Time',
    'النوع': 'Type',
    'العمولة': 'Fee',
    'مفيش نتائج': 'No results',
    'لسه مفيش صفقات منفذة': 'No executed trades yet',
    'مفيش أوامر معلقة — حط أمر Limit وهيظهر هنا': 'No open orders — place a Limit order and it will appear here',
    'محفظتك فاضية — نفّذ أول صفقة شراء من الفورم': 'Your wallet is empty — make your first buy order from the form',
    'مراكز الرافعة المالية': 'Leveraged positions',
    'صفقات مؤقتة · إغلاق تلقائي': 'Timed trades · Auto-close',
    'إجمالي': 'Total',
    'شراء': 'Buy',
    'بيع': 'Sell',
    'لونج': 'Long',
    'شورت': 'Short',
    'تقلب': 'Volatility',
    'سيولة': 'Liquidity',
    'حجم المركز': 'Position size',
    'السعر غير متاح': 'Price unavailable',
    'بيانات الصفقة غير صالحة': 'Invalid trade data',
    'اكتب الكمية الأول': 'Enter the amount first',
    'اكتب سعر الأمر المحدد': 'Enter the limit price',
    'الرافعة متاحة حاليًا لأوامر السوق فقط — بدّل النوع لـ Market': 'Leverage is currently available for market orders only — switch the type to Market',
    'مفيش سعر متاح للأصل ده حالياً': 'No price is available for this asset right now',
    'مفيش شموع متاحة للزوج ده على الفريم ده': 'No candles available for this pair on this timeframe',
    'فشل تحميل الشموع — اضغط الفريم تاني': 'Failed to load candles — tap the timeframe again',
    'جارٍ تحميل الشموع…': 'Loading candles…',
    'جارٍ تحميل شارت TradingView…': 'Loading TradingView chart…',
    'الشارت المحلي': 'Local chart',
    'الصفقة هتفتح بدون مؤقت — الإغلاق يدوي': 'The trade opens without a timer — close it manually',
    'المؤقت بيتطبق على أوامر السوق فقط — الأوامر المحددة هتستنى السعر.': 'The timer applies to market orders only — limit orders wait for the price.',
    'بدون مؤقت — الصفقة هتفضل مفتوحة لحد ما تقفلها بنفسك.': 'No timer — the trade stays open until you close it yourself.',
    'تم تنفيذ الصفقة رغم التحذير — راقب المركز عن قرب': 'Trade executed despite the warning — watch the position closely',
    'تم إلغاء الأمر المعلق': 'Pending order cancelled',
    'تم إغلاق مركز': 'Position closed',
    'مش قادرين نغلق': 'We could not close',
    'دلوقتي — جرّب تاني': 'right now — try again',
    'مدة الصفقة المتبقية': 'Time left',
    'تنبيه': 'Alert',
    'تحذير': 'Warning',
    'إشعار': 'Notice',
    'قبل': 'before',
    'من': 'from',
    'صفقة': 'Trade',
    'لحظي': 'Live',
    'كل دقيقة': 'Every minute',

    // ---------- التسجيل ولوحة الإدارة ----------
    'إنشاء حساب حقيقي مجاني — بدون إيداع': 'Create a free real account — no deposit',
    'تسجيل': 'Sign up',
    'إنشاء حساب مجاني': 'Create a free account',
    'بدون إيداع — سجّل وابدأ فوراً': 'No deposit — sign up and start now',
    'اسم المستخدم': 'Username',
    '3 إلى 24 حرفاً — حروف إنجليزية أو أرقام أو _ . -': '3 to 24 characters — letters, numbers or _ . -',
    'البريد الإلكتروني': 'Email',
    'كلمة المرور': 'Password',
    '8 أحرف على الأقل': 'At least 8 characters',
    'إظهار كلمة المرور': 'Show password',
    'إخفاء كلمة المرور': 'Hide password',
    'إنشاء الحساب': 'Create account',
    'بياناتك تُحفظ على سيرفر المنصة فقط — لا يُطلب أي إيداع عند التسجيل.': 'Your data is stored on the platform server only — no deposit is required to sign up.',
    'تم إنشاء الحساب بنجاح': 'Account created successfully',
    'أهلاً': 'Welcome',
    '، حسابك ظاهر الآن في لوحة إدارة المنصة.': ', your account now appears in the platform admin panel.',
    'تاريخ التسجيل': 'Registered',
    'تسجيل حساب آخر': 'Register another account',
    'لوحة الإدارة': 'Admin Panel',
    'العملاء الجدد المسجلون على المنصة': 'New customers registered on the platform',
    'مفتاح الإدارة': 'Admin key',
    'دخول': 'Sign in',
    'إجمالي العملاء': 'Total customers',
    'تسجيل اليوم': 'Signed up today',
    'آخر تسجيل': 'Latest signup',
    'بحث بالاسم أو البريد…': 'Search by name or email…',
    'خروج': 'Sign out',
    'تحديث القائمة': 'Refresh list',
    'إغلاق الجلسة': 'End session',
    'لا يوجد عملاء مطابقون بعد.': 'No matching customers yet.',
    'لوحة إدارة المنصة': 'Platform admin panel',
    'اسم المستخدم غير صالح — من 3 إلى 24 حرفاً بدون مسافات': 'Invalid username — 3 to 24 characters, no spaces',
    'اكتب بريداً إلكترونياً صحيحاً': 'Enter a valid email address',
    'كلمة المرور قصيرة — 8 أحرف على الأقل': 'Password too short — at least 8 characters',
    'اسم المستخدم محجوز — جرّب اسماً آخر': 'Username already taken — try another one',
    'البريد الإلكتروني مسجّل بالفعل': 'Email is already registered',
    'محاولات كثيرة — حاول بعد دقائق': 'Too many attempts — try again in a few minutes',
    'البيانات كبيرة جداً — جرّب مرة أخرى': 'Payload too large — try again',
    'مفتاح الإدارة غير صحيح': 'Incorrect admin key',
    'تعذّر الاتصال بالسيرفر — جرّب تاني': 'Could not reach the server — try again',
    'تعذّر تحميل قائمة العملاء': 'Could not load the customer list',

    // ---------- الوضع الخاص وربط Binance ----------
    'الوضع الخاص': 'Private mode',
    'قفل التسجيل العام — المنصة لك وحدك أثناء الاختبار.': 'Public signup lock — the platform is yours alone during testing.',
    'قفل التسجيل العام': 'Lock public signup',
    'التسجيل مقفول حالياً لكل الزوار.': 'Signup is currently closed to all visitors.',
    'مفعّل': 'Enabled',
    'مفتوح': 'Open',
    'التسجيل مقفول حالياً لكل الزوار — المنصة لك وحدك أثناء الاختبار.': 'Signup is currently closed to all visitors — the platform is yours alone during testing.',
    'التسجيل مفتوح للجميع مؤقتاً — أي زائر يقدر يسجّل.': 'Signup is temporarily open to everyone — any visitor can register.',
    'تم تفعيل الوضع الخاص — التسجيل مقفول': 'Private mode enabled — signup is locked',
    'تم فتح التسجيل العام': 'Public signup opened',
    'تعذّر تحديث وضع المنصة': 'Could not update the platform mode',
    'التسجيل مقفول مؤقتاً': 'Signup is temporarily closed',
    'المنصة في الوضع الخاص حالياً — التسجيل العام متوقف. لو عندك حساب مسجّل بالفعل هيظهر هنا تلقائياً.': 'The platform is in private mode right now — public signup is paused. If you already have an account, it will appear here automatically.',
    'ربط Binance': 'Binance link',
    'غير مربوط': 'Not linked',
    'مربوط': 'Linked',
    'ربط للقراءة فقط: جلب الرصيد الحقيقي وعرضه في محفظة المنصة.': 'Read-only link: fetch the real balance and show it in the platform wallet.',
    'ربط وحفظ': 'Link & save',
    'المفتاح': 'API key',
    'آخر مزامنة': 'Last sync',
    'رصيد USDT المتاح': 'Available USDT balance',
    'لا توجد أرصدة غير صفرية.': 'No non-zero balances.',
    'تحديث الرصيد': 'Refresh balance',
    'مزامنة المحفظة': 'Sync wallet',
    'حذف المفاتيح': 'Remove keys',
    'المفاتيح بتُخزَّن مشفّرة على السيرفر — صلاحية القراءة فقط كافية، ومتاحة أي صلاحيات سحب.': 'Keys are stored encrypted on the server — read-only permission is enough, and no withdrawal permissions are allowed.',
    'تم ربط Binance وجلب الرصيد الحقيقي': 'Binance linked and the real balance was fetched',
    'تم تحديث الرصيد من Binance': 'Balance refreshed from Binance',
    'تم حذف مفاتيح Binance': 'Binance keys removed',
    'حدّث الرصيد من Binance الأول': 'Refresh the Binance balance first',
    'رصيد USDT غير صالح على Binance': 'Invalid USDT balance on Binance',
    'محفظة التداول غير جاهزة — افتح شاشة التداول وجرّب تاني': 'Trading wallet is not ready — open the trade screen and try again',
    'تعذّر تحديث المحفظة': 'Could not update the wallet',
    'أدخل API Key و API Secret صحيحين (حروف وأرقام فقط)': 'Enter a valid API Key and API Secret (letters and numbers only)',
    'بيانات Binance غير صحيحة — راجع المفتاح وصلاحية القراءة': 'Invalid Binance credentials — check the key and its read permission',
    'ساعة الجهاز غير متزامنة مع Binance — اضبط الوقت وجرّب تاني': 'System clock is out of sync with Binance — fix the time and try again',
    'تم تجاوز حد الطلبات على Binance — استنى شوية': 'Binance rate limit reached — wait a moment',
    'تعذّر الاتصال بـ Binance — راجع اتصال الإنترنت': 'Could not reach Binance — check your internet connection',
    'مفاتيح Binance غير محفوظة — اربط الحساب الأول': 'Binance keys are not saved — link the account first',
    'رفضت Binance الطلب — جرّب تاني': 'Binance rejected the request — try again',
    'رد غير مفهوم من Binance — جرّب تاني': 'Unreadable response from Binance — try again',
    'التسجيل مقفول مؤقتاً — المنصة في الوضع الخاص': 'Signup is temporarily closed — the platform is in private mode'
  };

  const I18N_SIDE = { 'لونج': 'Long', 'شورت': 'Short', 'شراء': 'Buy', 'بيع': 'Sell', 'الشراء': 'buy', 'البيع': 'sell' };
  const sideEn = (value) => I18N_SIDE[String(value || '').trim()] || value;

  const I18N_PATTERNS = [
    // أرقام ومدد
    [/^(\d+)\s*ث$/, (m) => `${m[1]}s`],
    [/^(\d+)\s*ثانية$/, (m) => `${m[1]}s`],
    [/^(\d+)\s*دقيقة$/, (m) => `${m[1]} min`],
    [/^([\d.,]+)\s*صفقة منتهية$/, (m) => `${m[1]} closed ${m[1] === '1' ? 'trade' : 'trades'}`],
    [/^(\d+)\s*صفقات مغلقة$/, (m) => `${m[1]} closed ${m[1] === '1' ? 'trade' : 'trades'}`],
    [/^(\d+)\s*مركز مفتوح$/, (m) => `${m[1]} open ${m[1] === '1' ? 'position' : 'positions'}`],
    [/^(\d+)\s*نشطة$/, (m) => `${m[1]} active`],
    [/^عتبة القبول (.+)$/, (m) => `Acceptance threshold ${m[1]}`],
    [/^([\d/]+)\s*استراتيجية مرتبطة$/, (m) => `${m[1]} linked ${m[1] === '1' ? 'strategy' : 'strategies'}`],
    [/^(\d+)\s*حدث$/, (m) => `${m[1]} ${m[1] === '1' ? 'event' : 'events'}`],
    [/^(\d+)% نجاح في back-test$/, (m) => `${m[1]}% back-test win rate`],
    [/^(\d+) XP للمستوى (\d+)$/, (m) => `${m[1]} XP to level ${m[2]}`],
    [/^محرك AI هيرفض أي صفقة تقييمها أقل من (.+?)، وهيقفل المركز تلقائياً لو ظهرت مؤشرات انعكاس مبكرة\.$/, (m) => `The AI engine rejects any trade scoring below ${m[1]} and closes the position automatically on early reversal signals.`],
    [/^نسبة النجاح (\d+)%$/, (m) => `Win rate ${m[1]}%`],
    [/^متابعة لحظية لـ (\d+) أصل$/, (m) => `Live tracking of ${m[1]} assets`],
    [/^حجم 24س \((.+)\)$/, (m) => `24h Volume (${m[1]})`],
    [/^تقلب ([\d.]+)%$/, (m) => `Volatility ${m[1]}%`],
    [/^سيولة (\d+)%$/, (m) => `Liquidity ${m[1]}%`],
    [/^(\d+)x$/, (m) => `${m[1]}x`],
    [/^عرض (\d+) من (\d+)$/, (m) => `Showing ${m[1]} of ${m[2]}`],
    [/^حسابك: (.+)$/, (m) => `Your account: ${m[1]}`],
    [/^تمت مزامنة المحفظة مع رصيد Binance: (.+) USDT$/, (m) => `Wallet synced with Binance balance: ${m[1]} USDT`],
    [/^رفضت Binance الطلب \(كود (-?\d+)\)$/, (m) => `Binance rejected the request (code ${m[1]})`],
    [/^تعذّر التحقق من المفاتيح: (.+)$/, (m) => `Could not verify the keys: ${m[1]}`],
    [/^تعذّر حفظ المفاتيح: (.+)$/, (m) => `Could not save the keys: ${m[1]}`],
    [/^تعذّر حذف المفاتيح: (.+)$/, (m) => `Could not remove the keys: ${m[1]}`],
    [/^تعذّر جلب الرصيد: (.+)$/, (m) => `Could not fetch the balance: ${m[1]}`],

    // أوقات نسبية
    [/^قبل (\d+)ث$/, (m) => `${m[1]}s ago`],
    [/^قبل (\d+) ث$/, (m) => `${m[1]}s ago`],
    [/^قبل (\d+) د$/, (m) => `${m[1]}m ago`],
    [/^قبل (\d+) س$/, (m) => `${m[1]}h ago`],
    [/^قبل (\d+) يوم$/, (m) => `${m[1]}d ago`],
    [/^منذ (\d+) د$/, (m) => `${m[1]}m ago`],
    [/^من (\d+) أصل$/, (m) => `of ${m[1]} assets`],
    [/^الأصول (.+)$/, (m) => `Assets ${m[1]}`],
    [/^الإجمالي (.+)$/, (m) => `Total ${m[1]}`],
    [/^(شراء|بيع) ([A-Z0-9=.\-/:]+) · (.+)$/, (m) => `${m[1] === 'شراء' ? 'Buy' : 'Sell'} ${m[2]} · ${m[3]}`],
    [/^المستوى (\d+)(?: · (.+))?$/, (m) => `Level ${m[1]}${m[2] ? ` · ${i18nTranslate(m[2]) || m[2]}` : ''}`],

    // رسائل فتح / إغلاق الصفقات
    [/^فتحت (لونج|شورت) (.+?) برافعة (.+?) — هامش محجوز (.+?) · تعرّض (.+)$/, (m) => `Opened ${sideEn(m[1])} ${m[2]} at ${m[3]} leverage — margin ${m[4]} · exposure ${m[5]}`],
    [/^فتحت (لونج|شورت) (.+?) بمدة (.+?) — هامش (.+?) · هتتقفل تلقائيًا عند صفر$/, (m) => `Opened ${sideEn(m[1])} ${m[2]} for ${m[3]} — margin ${m[4]} · auto-closes at zero`],
    [/^أغلقت (لونج|شورت) (.+?) — (ربح|خسارة) (.+)$/, (m) => `Closed ${sideEn(m[1])} ${m[2]} — ${m[3] === 'ربح' ? 'Profit' : 'Loss'} ${i18nTranslate(m[4]) || m[4]}`],
    [/^انتهى وقت صفقة (.+?) \((.+?)\) — إغلاق تلقائي: (.+) · رصيدك (.+)$/, (m) => `Time is up on ${m[1]} (${m[2]}) — auto-closed: ${i18nTranslate(m[3]) || m[3]} · Balance: ${m[4]}`],
    [/^إغلاق مبكر لصفقة (.+?): (.+) · رصيدك (.+)$/, (m) => `Early close of ${m[1]}: ${i18nTranslate(m[2]) || m[2]} · Balance: ${m[3]}`],
    [/^(ربح|خسارة) (.+?) على الهامش(.*)$/, (m) => `${m[1] === 'ربح' ? 'Profit' : 'Loss'} ${m[2]} on margin${i18nTranslate(m[3]) || m[3]}`],
    [/^هتتقفل تلقائيًا بعد (.+?) بالسعر اللحظي — بدون تدخل يدوي\.$/, (m) => `Auto-closes after ${m[1]} at the live price — no manual action needed.`],
    [/^مدة الصفقة: (.+?) — هتتقفل تلقائيًا عند صفر$/, (m) => `Trade duration: ${m[1]} — auto-closes at zero`],
    [/^مدة الصفقة القادمة: (.+?) — هتتقفل تلقائياً عند انتهاء العداد$/, (m) => `Next trade duration: ${m[1]} — auto-closes when the timer ends`],
    [/^مدة الصفقة: (.+)$/, (m) => `Trade duration: ${m[1]}`],
    [/^مدة الصفقة القادمة: (.+)$/, (m) => `Next trade duration: ${m[1]}`],
    [/^فتحت (.+)$/, (m) => `Opened ${m[1]}`],
    [/^أغلقت (.+)$/, (m) => `Closed ${m[1]}`],
    [/^أغلقت مركز (.+) من النسخ الذكي$/, (m) => `Closed ${m[1]} from smart copy`],

    // المساعد الذكي: إدارة المخاطرة ووقف الخسارة وسجل الأداء
    [/^حد الخسارة لكل صفقة (.+?) USDT \((.+?)% من (.+?) USDT\) · وقف خسارة إجباري (.+?)% · المخاطرة المفتوحة (.+?) \/ (.+?) USDT$/, (m) => `Max loss per trade ${m[1]} USDT (${m[2]}% of ${m[3]} USDT) · mandatory stop-loss ${m[4]}% · open risk ${m[5]} / ${m[6]} USDT`],
    [/^(\d+) صفقة مقفولة · (\d+) ضربة وقف خسارة · مخاطرة (.+?)% لكل صفقة$/, (m) => `${m[1]} closed ${m[1] === '1' ? 'trade' : 'trades'} · ${m[2]} stop-loss hit${m[2] === '1' ? '' : 's'} · ${m[3]}% risk per trade`],
    [/^(شراء ▲|بيع ▼)$/, (m) => (m[1].indexOf('شراء') === 0 ? 'Buy ▲' : 'Sell ▼')],
    [/^وقف خسارة إجباري على كل صفقة · مخاطرة (.+?)% من الرصيد$/, (m) => `Mandatory stop-loss on every trade · ${m[1]}% risk of balance`],
    [/^([A-Z0-9=.\-/:]+) · (شراء|بيع) — (وقف خسارة|جني أرباح|إغلاق زمني|حماية رأس المال|إغلاق يدوي) عند (.+?) · ([+−][\d.,]+) USDT \((.+)\)$/, (m) => `${m[1]} · ${m[2] === 'شراء' ? 'Buy' : 'Sell'} — ${i18nTranslate(m[3]) || m[3]} at ${m[4]} · ${m[5]} USDT (${i18nTranslate(m[6]) || m[6]})`],
    [/^(وقف خسارة|جني أرباح|إغلاق زمني|حماية رأس المال|إغلاق يدوي) عند (.+)$/, (m) => `${i18nTranslate(m[1]) || m[1]} at ${m[2]}`],
    [/^البوت فتح (شراء|بيع) ([A-Z0-9=.\-/:]+) بجودة (\d+)\/100 · مخاطرة (.+?)% ≈ (.+?) USDT · وقف خسارة (.+)$/, (m) => `Bot opened ${m[1] === 'شراء' ? 'Buy' : 'Sell'} ${m[2]} at quality ${m[3]}/100 · risk ${m[4]}% ≈ ${m[5]} USDT · stop-loss ${m[6]}`],
    [/^🤖 البوت فتح (شراء|بيع) (.+?) · وقف خسارة (.+?) · مخاطرة (.+?) USDT$/, (m) => `🤖 Bot opened ${m[1] === 'شراء' ? 'Buy' : 'Sell'} ${m[2]} · stop-loss ${m[3]} · risk ${m[4]} USDT`],
    [/^مخاطرة كل صفقة اتظبطت على (.+?)% من رصيد الحساب — حجم المركز بيتحدد من مسافة وقف الخسارة$/, (m) => `Risk per trade set to ${m[1]}% of the account balance — position size is derived from the stop-loss distance`],
    [/^سقف المخاطرة الإجمالي (\d+)% من الرصيد وصل — اقفل مركز أول$/, (m) => `Total risk cap of ${m[1]}% of balance reached — close a position first`],
    [/^المختار \((\d+)\): (.+?) — البوت بيفتح صفقات خاطفة على الأصول دي فقط بالعدادات الزمنية\.$/, (m) => `Selected (${m[1]}): ${m[2]} — the bot only scalps these assets on the timers.`],
    [/^(.+?) اتضاف لأصول البوت — هيبدأ يتداول عليه بالعدادات الزمنية$/, (m) => `${m[1]} added to the bot assets — it will scalp it on the timers`],
    [/^(.+?) اتشال من أصول البوت$/, (m) => `${m[1]} removed from the bot assets`],
    [/^مفيش توافق إشارات على (.+?) — EMA 9\/21 و RSI مش متفقين على (الشراء|البيع)$/, (m) => `No signal confluence on ${m[1]} — EMA 9/21 and RSI disagree on ${m[2] === 'الشراء' ? 'buying' : 'selling'}`],
    [/^(.+?): AI قرّب وقف الخسارة لـ (.+?) لحماية المركز$/, (m) => `${m[1]}: AI moved the stop-loss to ${m[2]} to protect the position`],
    [/^تم إغلاق مركز (.+) لحماية رأس المال — رصيدك الآن (.+)$/, (m) => `Closed ${m[1]} to protect capital — balance now ${m[2]}`],
    [/^مش قادرين نغلق (.+?) دلوقتي — جرّب تاني$/, (m) => `Could not close ${m[1]} right now — try again`],
    [/^تم إلغاء صفقة (الشراء|البيع) على (.+) بناءً على تحذير الـ AI$/, (m) => `Cancelled the ${m[1] === 'الشراء' ? 'buy' : 'sell'} on ${m[2]} based on the AI warning`],
    [/^تم إلغاء صفقة (الشراء|البيع) على (.+) بناءً على نصيحة الـ AI$/, (m) => `Cancelled the ${m[1] === 'الشراء' ? 'buy' : 'sell'} on ${m[2]} based on AI advice`],

    // أوامر الشراء والبيع
    [/^تم شراء (.+?) — اتحسب عليك (.+?) \(شامل العمولة\) · رصيدك الآن (.+)$/, (m) => `Bought ${m[1]} — charged ${m[2]} (incl. fee) · Balance: ${m[3]}`],
    [/^تم بيع (.+?) — وصل لك (.+?) \(بعد العمولة\) · رصيدك الآن (.+)$/, (m) => `Sold ${m[1]} — received ${m[2]} (after fee) · Balance: ${m[3]}`],
    [/^تم شراء (.+)$/, (m) => `Bought ${m[1]}`],
    [/^تم بيع (.+)$/, (m) => `Sold ${m[1]}`],
    [/^أمر (شراء|بيع) (.+) محفوظ — هيُنفذ لما السعر يوصل (.+)$/, (m) => `${m[1] === 'شراء' ? 'Buy' : 'Sell'} order for ${m[2]} saved — executes at ${m[3]}`],
    [/^✦ نُفّذ الأمر المعلق: (شراء|بيع) (.+) بسعر (.+)$/, (m) => `✦ Pending order filled: ${m[1] === 'شراء' ? 'Buy' : 'Sell'} ${m[2]} at ${m[3]}`],
    [/^مفيش عندك (.+) كفاية للبيع$/, (m) => `Not enough ${m[1]} to sell`],
    [/^الهامش المطلوب (.+) أكبر من رصيدك المتاح$/, (m) => `Required margin ${m[1]} exceeds your available balance`],
    [/^رصيدك الآن (.+)$/, (m) => `Balance: ${m[1]}`],
    [/^رصيدك (.+)$/, (m) => `Balance: ${m[1]}`],
    [/^اتحسب عليك (.+)$/, (m) => `Charged ${m[1]}`],
    [/^وصل لك (.+)$/, (m) => `Received ${m[1]}`],

    // المراقبة والتحذير
    [/^تم إلغاء صفقة (.+)$/, (m) => `Cancelled a trade on ${m[1]}`],
    [/^(.+?): احتمال انعكاس (\d+)% — مركزك في خطر$/, (m) => `${m[1]}: ${m[2]}% reversal probability — your position is at risk`],
    [/^(.+?): (.+?) · احتمال انعكاس (\d+)%$/, (m) => `${m[1]}: ${i18nTranslate(m[2]) || m[2]} · Reversal probability ${m[3]}%`],
    [/^الاقتراح: تقليل حجم العقد إلى النصف \(≈ (.+?)\) بدل (.+?)، أو الانتظار لحين استقرار المؤشرات\.(.*)$/, (m) => `Suggestion: cut the position size in half (≈ ${m[1]}) instead of ${m[2]}, or wait until indicators stabilize.${i18nTranslate(m[3]) || m[3]}`],
    [/^الاقتراح: (.+)$/, (m) => `Suggestion: ${i18nTranslate(m[1]) || m[1]}`],
    [/^تحذير ذكي · (.+)$/, (m) => `Smart warning · ${m[1]}`],
    [/^صفقة (الشراء|البيع) على (.+?) تواجه (.+?)، نسبة الانعكاس المحتملة (\d+)%، ننصح بتجنب الدخول أو تقليل حجم العقد\.$/, (m) => `The ${m[1] === 'الشراء' ? 'buy' : 'sell'} trade on ${m[2]} faces ${i18nTranslate(m[3]) || m[3]}, with an estimated reversal probability of ${m[4]}%. We recommend avoiding entry or reducing position size.`],

    // رسائل البوت / النسخ / المتابعة
    [/^البوت فتح صفقة (شراء|بيع) (.+) بجودة (.+) — إغلاق تلقائي بعد (.+)$/, (m) => `Bot opened a ${m[1] === 'شراء' ? 'buy' : 'sell'} on ${m[2]} with score ${m[3]} — auto-close after ${m[4]}`],
    [/^محرك AI رفض الصفقة — جودة (.+) أقل من العتبة (.+)$/, (m) => `AI engine rejected the trade — score ${m[1]} below threshold ${m[2]}`],
    [/^محرك AI هيرفض أي صفقة تقييمها أقل من (.+)$/, (m) => `The AI engine rejects any trade scoring below ${m[1]}`],
    [/^الصفقات اللي تقييمها أقل من (.+?) بتترفض قبل النسخ$/, (m) => `Trades scoring below ${m[1]} are rejected before copying`],
    [/^تم ربط (.+) بمبلغ (.+) — محرك AI هيفلتر كل صفقة قبل نسخها$/, (m) => `Linked ${m[1]} with ${m[2]} — AI filters every trade before copying`],
    [/^تم إيقاف نسخ (.+) واسترداد (.+)$/, (m) => `Stopped copying ${m[1]} and refunded ${m[2]}`],
    [/^تمت إضافة (.+) للمتابعة$/, (m) => `Added ${m[1]} to your watchlist`],
    [/^تمت إزالة (.+) من المتابعة$/, (m) => `Removed ${m[1]} from your watchlist`],
    [/^رجّعنا (.+) للمتابعة$/, (m) => `Restored ${m[1]} to your watchlist`],
    [/^التحديث بقى كل (\d+) ثانية$/, (m) => `Refresh interval is now ${m[1]}s`],
    [/^أغلقت صفقة (.+) يدوياً$/, (m) => `Closed ${m[1]} manually`],
    [/^تمت إعادة المحفظة التجريبية إلى (.+)$/, (m) => `Practice wallet reset to ${m[1]}`],
    [/^تم تفعيل باقة (.+?) — ترقية تجريبية بالكامل$/, (m) => `Plan ${m[1]} activated — fully simulated upgrade`],
    [/^اشترك الآن — (\$[\d.]+)\/شهر$/, (m) => `Subscribe now — ${m[1]}/mo`],
    [/^ادفع (\$[\d.]+) وفعّل (.+)$/, (m) => `Pay ${m[1]} and activate ${m[2]}`],
    [/^تم تفعيل (.+?) — VIP AI AGENT$/, (m) => `${m[1]} activated — VIP AI AGENT`],
    [/^اتخصم (\$[\d.]+) من البطاقة (.+?) \(محاكاة\)\. كل ميزات الذكاء الاصطناعي اتفكّت على حسابك المحلي\.$/, (m) => `${m[1]} was charged to card ${m[2]} (simulated). All AI features are now unlocked on your local account.`],
    [/^باقتك الحالية: (.+?) — اضغط للتغيير$/, (m) => `Current plan: ${m[1]} — click to change`],
    [/^إنجاز جديد: (.+) · \+(\d+) XP$/, (m) => `New achievement: ${i18nTranslate(m[1]) || m[1]} · +${m[2]} XP`],
    [/^\+([\d.]+) XP$/, (m) => `+${m[1]} XP`],
    [/^\(رافعة (.+)\)$/, (m) => `(${m[1]} leverage)`]
  ];

  const i18nTextState = new WeakMap();
  const i18nAttrState = new WeakMap();
  let i18nLang = 'ar';
  let i18nObserver = null;
  let i18nTitleOrig = '';

  function i18nNormalize(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function i18nOne(key) {
    const direct = I18N_DICT[key];
    if (direct) return direct;
    for (let i = 0; i < I18N_PATTERNS.length; i += 1) {
      const pattern = I18N_PATTERNS[i][0];
      if (!pattern.test(key)) continue;
      const out = I18N_PATTERNS[i][1](key.match(pattern));
      if (out && out !== key) return out;
    }
    return null;
  }

  function i18nTranslate(raw) {
    const rawStr = String(raw == null ? '' : raw);
    const lead = (rawStr.match(/^\s*/) || [''])[0];
    const trail = (rawStr.match(/\s*$/) || [''])[0];
    const key = i18nNormalize(rawStr);
    if (!key || !AR_TEXT_RE.test(key)) return null;
    const single = i18nOne(key);
    if (single) return lead + single + trail;
    // جملة مركّبة: نترجم كل جزء لوحده بعد الفواصل النصية
    const parts = (` ${key}`).split(/(\s[·—]\s)/);
    if (parts.length > 1) {
      let changed = false;
      const merged = parts.map((part) => {
        if (/^\s*[·—]\s*$/.test(part)) return part;
        const clean = part.trim();
        const piece = i18nOne(clean);
        if (piece) { changed = true; return piece; }
        return clean;
      }).join('');
      if (changed) return lead + (merged.startsWith(' ') ? merged.slice(1) : merged) + trail;
    }
    return null;
  }

  function i18nApplyText(node) {
    if (i18nLang !== 'en' || !node) return;
    const raw = node.nodeValue;
    if (!raw || !AR_TEXT_RE.test(raw)) return;
    const match = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
    if (!match) return;
    const out = i18nTranslate(match[2]);
    if (!out) return;
    const next = match[1] + out + match[3];
    if (next === raw) return;
    i18nTextState.set(node, { orig: raw, en: next });
    node.nodeValue = next;
  }

  function i18nApplyAttr(el, name) {
    if (i18nLang !== 'en' || !el || el.nodeType !== 1) return;
    const raw = el.getAttribute(name);
    if (!raw || !AR_TEXT_RE.test(raw)) return;
    const out = i18nTranslate(raw);
    if (!out || out === raw) return;
    let map = i18nAttrState.get(el);
    if (!map) { map = Object.create(null); i18nAttrState.set(el, map); }
    map[name] = { orig: raw, en: out };
    el.setAttribute(name, out);
  }

  function i18nTranslateTree(root) {
    if (!root || i18nLang !== 'en') return;
    if (root.nodeType === 3) { i18nApplyText(root); return; }
    if (root.nodeType !== 1) return;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentNode;
        if (!parent || I18N_SKIP_TAGS.has(parent.nodeName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(i18nApplyText);

    if (root.nodeType === 1) {
      I18N_ATTRS.forEach((name) => { if (root.hasAttribute(name)) i18nApplyAttr(root, name); });
      root.querySelectorAll(I18N_ATTRS.map((name) => `[${name}]`).join(',')).forEach((el) => {
        I18N_ATTRS.forEach((name) => { if (el.hasAttribute(name)) i18nApplyAttr(el, name); });
      });
    }
  }

  function i18nRestoreTree() {
    if (!document.body) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, null);
    let node = walker.nextNode();
    while (node) {
      if (node.nodeType === 3) {
        const state = i18nTextState.get(node);
        if (state) {
          if (node.nodeValue === state.en) node.nodeValue = state.orig;
          i18nTextState.delete(node);
        }
      } else if (node.nodeType === 1) {
        const map = i18nAttrState.get(node);
        if (map) {
          I18N_ATTRS.forEach((name) => {
            const state = map[name];
            if (state && node.getAttribute(name) === state.en) node.setAttribute(name, state.orig);
          });
          i18nAttrState.delete(node);
        }
      }
      node = walker.nextNode();
    }
  }

  function i18nUpdateSwitches() {
    document.querySelectorAll('[data-lang]').forEach((btn) => {
      const active = btn.dataset.lang === i18nLang;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function i18nOnMutations(records) {
    if (i18nLang !== 'en') return;
    records.forEach((record) => {
      if (record.type === 'characterData') {
        i18nApplyText(record.target);
        return;
      }
      if (record.type === 'attributes') {
        i18nApplyAttr(record.target, record.attributeName);
        return;
      }
      record.addedNodes.forEach((node) => {
        if (node.nodeType === 3) i18nApplyText(node);
        else if (node.nodeType === 1) {
          i18nTranslateTree(node);
          if (node.querySelector && node.querySelector('[data-lang]')) i18nUpdateSwitches();
        }
      });
    });
  }

  function i18nApply(lang, persist = true) {
    const next = lang === 'en' ? 'en' : 'ar';
    if (i18nObserver) i18nObserver.disconnect();
    i18nLang = next;
    document.documentElement.lang = next;
    document.documentElement.dir = next === 'ar' ? 'rtl' : 'ltr';
    document.documentElement.dataset.uiLang = next;
    if (next === 'en') {
      i18nTranslateTree(document.body);
    } else {
      i18nRestoreTree();
    }
    document.title = next === 'en'
      ? (i18nTranslate(i18nTitleOrig) || i18nTitleOrig)
      : i18nTitleOrig;
    i18nUpdateSwitches();
    if (i18nObserver && document.body) {
      i18nObserver.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: I18N_ATTRS,
      });
    }
    if (persist) {
      try { localStorage.setItem(LANG_KEY, next); } catch (error) { /* تجاهل */ }
    }
  }

  const I18n = {
    get lang() { return i18nLang; },
    get dir() { return i18nLang === 'ar' ? 'rtl' : 'ltr'; },
    set(lang) { i18nApply(lang); },
    toggle() { i18nApply(i18nLang === 'en' ? 'ar' : 'en'); },
    t(value) { return i18nLang === 'en' ? (i18nTranslate(value) || value) : value; },
    refresh() { i18nApply(i18nLang, false); },
  };
  window.PulseI18n = I18n;

  document.addEventListener('click', (event) => {
    const btn = event.target.closest ? event.target.closest('[data-lang]') : null;
    if (!btn) return;
    const lang = btn.dataset.lang;
    if (lang === 'ar' || lang === 'en') i18nApply(lang);
  });

  function initI18n() {
    i18nTitleOrig = document.title;
    let saved = 'ar';
    try { saved = localStorage.getItem(LANG_KEY) === 'en' ? 'en' : 'ar'; } catch (error) { /* تجاهل */ }
    i18nObserver = new MutationObserver(i18nOnMutations);
    i18nApply(saved, false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initI18n);
  } else {
    initI18n();
  }

  /* ------------------------------------------------------------
     الإقلاع
     ------------------------------------------------------------ */
  function boot() {
    applySnapshot(BOOT);
    bindEvents();
    bindHeroAndCats();
    bindAgent();
    bindLiveChart();
    bindProfile();
    bindUserMenu();
    bindSidebar();
    bindGuide();
    bindPatternViewer();
    bindAnalysis();
    bindOnboarding();
    bindTour();
    bindAccount();
    bindAdmin();
    bootstrapAuth();
    loadAuthStatus();
    loadGoogleConfig();
    bootAuthPage();
    evaluateAchievements();
    updatePlanBadges();
    syncSubscription(true);
    renderAgentLive();

    // تحديث فوري لحالة الاشتراك: عند الرجوع للتاب، أو كل دقيقة — بدون تسجيل خروج ودخول
    window.setInterval(() => syncSubscription(), 60000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') syncSubscription();
    });
    window.addEventListener('focus', () => syncSubscription());
    syncIntervalSelect();
    connectStream();
    window.setInterval(tickUi, 1000);

    // احتياط: لو البث اتأخر أكتر من 3 دورات تحديث، فعّل التحديث الدوري
    window.setInterval(() => {
      const stale = Date.now() - lastEventAt > Math.max(30, state.interval * 3) * 1000;
      if (stale && (!source || source.readyState !== window.EventSource.OPEN)) startPolling();
    }, 5000);
  }

  // ننتظر DOMContentLoaded دايماً: بعد ما trade.js يجهّز محفظة PulseTrade
  // قبل تشغيل مؤقتات البوت — عشان إغلاق وقف الخسارة ما يضيعش فلوس المحفظة
  if (document.readyState === 'complete') boot();
  else document.addEventListener('DOMContentLoaded', boot);

  /* ------------------------------------------------------------
     شاشة البداية (Intro): تجميع اللوجو من الزوايا ثم فتح المنصة
     ------------------------------------------------------------ */
  (function initIntro() {
    const splash = document.getElementById('intro');
    if (!splash) return;
    try {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        splash.remove();
        return;
      }
    } catch (error) { /* تجاهل */ }

    document.body.classList.add('intro-lock');
    let visible = true;
    let timer = 0;
    const finish = () => {
      if (!visible) return;
      visible = false;
      window.clearTimeout(timer);
      splash.classList.add('is-leaving');
      document.body.classList.remove('intro-lock');
      window.setTimeout(() => splash.remove(), 620);
    };

    timer = window.setTimeout(finish, 1950);
    const skip = document.getElementById('intro-skip');
    if (skip) skip.addEventListener('click', finish);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') finish();
    });
  })();

  /* ============================================================
     تبويب التعلم ودفتر التداول (Profile & Trading Journal)
     ============================================================ */
  (function () {
    'use strict';

    const modal = $('#profile-modal');
    const content = $('#profile-journal-content');
    const STORE_KEY = 'pulselive.demo.trading.v1';
    const MAX_REASON = 500;
    const MAX_NOTES = 1000;

    const SIDE_LABEL = { buy: 'شراء Buy', sell: 'بيع Sell', wait: 'انتظار' };
    const state = { stats: null, entries: [], loading: false, saving: false };

    function esc(value) {
      return String(value == null ? '' : value).replace(/[&<>\"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    }

    function num(value, digits = 2) {
      return Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    }

    function dateText(ts) {
      if (!ts) return '—';
      try {
        const d = new Date(Number(ts) * 1000);
        return `${d.toLocaleDateString('ar-EG')} · ${d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}`;
      } catch (error) {
        return '—';
      }
    }

    function readDemoLocalStats() {
      try {
        const raw = localStorage.getItem(STORE_KEY);
        if (!raw) return { total: 0, winRate: 0, best: 0 };
        const acc = JSON.parse(raw);
        const closed = Array.isArray(acc.closed) ? acc.closed : [];
        const total = closed.length;
        const wins = closed.filter((t) => Number(t.pnl) > 0).length;
        const winRate = total ? Math.round((wins / total) * 100) : 0;
        const best = total ? Math.max(...closed.map((t) => Number(t.pnl) || 0)) : 0;
        return { total, winRate, best: best > 0 ? best : 0 };
      } catch (error) {
        return { total: 0, winRate: 0, best: 0 };
      }
    }

    async function api(path, options) {
      const res = await fetch(path, Object.assign({
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      }, options || {}));
      const data = await res.json().catch(() => ({ ok: false }));
      if (!res.ok || !data.ok) {
        const error = new Error(data.error || 'تعذّر الاتصال بالسيرفر');
        error.code = data.code || '';
        throw error;
      }
      return data;
    }

    function buildHTML(stats) {
      const u = stats.user || {};
      const l = stats.learning || {};
      const local = readDemoLocalStats();
      const pct = l.completed_patterns && l.total_patterns
        ? Math.round((l.completed_patterns / l.total_patterns) * 100)
        : 0;
      const emailStatus = u.email_verified
        ? '<span style="color:var(--up); font-weight:700;">مؤكد ✓</span>'
        : '<span style="color:var(--down); font-weight:700;">غير مؤكد ✗</span>';

      const entries = state.entries.map((entry) => `
        <article class="journal-entry" data-entry-id="${entry.id}">
          <div class="journal-entry__head">
            <div class="journal-entry__meta">
              <b dir="ltr">${esc(entry.symbol || 'عام')}</b>
              <span class="journal-entry__side journal-entry__side--${esc(entry.side || 'wait')}">${esc(SIDE_LABEL[entry.side] || 'ملاحظة')}</span>
              <time>${esc(dateText(entry.created_ts))}</time>
            </div>
            <button class="journal-entry__del" type="button" data-journal-del="${entry.id}" title="حذف الملاحظة" aria-label="حذف الملاحظة">✕</button>
          </div>
          <p class="journal-entry__reason"><b>سبب الدخول:</b> ${esc(entry.reason)}</p>
          ${entry.notes ? `<p class="journal-entry__notes"><b>ملاحظات:</b> ${esc(entry.notes)}</p>` : ''}
        </article>
      `).join('');

      return `
        <section class="profile-section">
          <div class="profile-section__head">
            <h3>بيانات الحساب</h3>
            <span class="profile-badge">${emailStatus}</span>
          </div>
          <div class="profile-grid">
            <div class="profile-card"><span class="profile-label">اسم المستخدم</span><span class="profile-value">${esc(u.username || '—')}</span></div>
            <div class="profile-card"><span class="profile-label">البريد الإلكتروني</span><span class="profile-value" style="max-width:140px;">${esc(u.email || '—')}</span></div>
            <div class="profile-card"><span class="profile-label">الاسم الكامل</span><span class="profile-value">${esc(u.full_name || '—')}</span></div>
            <div class="profile-card"><span class="profile-label">الباقة</span><span class="profile-value">${esc(u.plan || 'free')}</span></div>
            <div class="profile-card"><span class="profile-label">الرصيد التجريبي</span><span class="profile-value" style="color:var(--accent); font-weight:800;">${num(u.demo_balance)} USDT</span></div>
            <div class="profile-card"><span class="profile-label">تاريخ الإنشاء</span><span class="profile-value">${esc(dateText(u.created_ts))}</span></div>
          </div>
        </section>

        <section class="profile-section">
          <div class="profile-section__head">
            <h3>التقدم التعليمي</h3>
            <span class="profile-badge">${Number(l.xp || 0).toLocaleString()} XP</span>
          </div>
          <div class="profile-grid">
            <div class="profile-card"><span class="profile-label">إجمالي النقاط (XP)</span><span class="profile-value" style="font-size:20px; font-weight:800; color:var(--accent);">${Number(l.xp || 0).toLocaleString()}</span></div>
            <div class="profile-card"><span class="profile-label">النماذج المكتملة</span><span class="profile-value" style="font-size:20px; font-weight:800;">${l.completed_patterns || 0} / ${l.total_patterns || 25}</span></div>
            <div class="profile-card"><span class="profile-label">نسبة الإجابات الصحيحة</span><span class="profile-value" style="font-size:20px; font-weight:800;">${Number(l.correct_pct || 0).toFixed(1)} %</span></div>
            <div class="profile-card"><span class="profile-label">الشارات المحققة</span><span class="profile-value" style="font-size:20px; font-weight:800;">${l.badges || 0}</span></div>
          </div>
          <div class="profile-progress-wrap">
            <label class="profile-progress-label">تقدم إكمال النماذج</label>
            <div class="profile-progress"><div class="profile-progress__bar" style="width:${pct}%;"></div></div>
            <span class="profile-progress__text">${pct}%</span>
          </div>
        </section>

        <section class="profile-section">
          <div class="profile-section__head">
            <h3>إحصائيات التداول التدريبي</h3>
            <span class="profile-badge profile-badge--demo">افتراضي</span>
          </div>
          <div class="profile-grid">
            <div class="profile-card"><span class="profile-label">الرصيد الحالي</span><span class="profile-value" style="font-size:20px; font-weight:800; color:var(--up);">${num(u.demo_balance)} USDT</span></div>
            <div class="profile-card"><span class="profile-label">عدد الصفقات المغلقة</span><span class="profile-value" style="font-size:20px; font-weight:800;">${local.total}</span></div>
            <div class="profile-card"><span class="profile-label">نسبة الصفقات الرابحة</span><span class="profile-value" style="font-size:20px; font-weight:800;">${local.winRate} %</span></div>
            <div class="profile-card"><span class="profile-label">أكبر ربح في صفقة</span><span class="profile-value" style="font-size:20px; font-weight:800; color:var(--up);">${local.best > 0 ? num(local.best) + ' USDT' : '—'}</span></div>
          </div>
          <div class="profile-actions">
            <button class="btn btn--primary" id="journal-open-demo" type="button">افتح شاشة التداول التجريبي</button>
          </div>
        </section>

        <section class="profile-section">
          <div class="profile-section__head">
            <h3>دفتر التداول (Trade Journal)</h3>
            <span class="profile-badge">${state.entries.length} ملاحظة</span>
          </div>
          <form class="journal-form" id="journal-form" novalidate>
            <div class="journal-form__grid">
              <label class="co-field">
                <span>الأصل / الزوج</span>
                <input id="journal-symbol" type="text" maxlength="30" dir="ltr" placeholder="BTCUSDT" autocomplete="off">
              </label>
              <label class="co-field">
                <span>الاتجاه</span>
                <select id="journal-side">
                  <option value="buy">شراء Buy</option>
                  <option value="sell">بيع Sell</option>
                  <option value="wait">انتظار / مراقبة</option>
                </select>
              </label>
              <label class="co-field journal-field--wide">
                <span>سبب دخول الصفقة <em class="journal-required">*</em></span>
                <textarea id="journal-reason" rows="2" maxlength="${MAX_REASON}" placeholder="مثال: كسر مقاومة مع تأكيد شمعة صاعدة وارتفاع التداول"></textarea>
              </label>
              <label class="co-field journal-field--wide">
                <span>ملاحظات إضافية (اختياري)</span>
                <textarea id="journal-notes" rows="2" maxlength="${MAX_NOTES}" placeholder="خطة الخروج، إدارة المخاطر، أو الدرس المستفاد"></textarea>
              </label>
            </div>
            <p class="checkout__error" id="journal-error" role="alert" hidden></p>
            <div class="journal-form__actions">
              <button class="btn btn--primary" id="journal-save" type="submit">حفظ في الدفتر</button>
            </div>
          </form>
          <div class="journal-list" id="journal-list">
            ${entries || '<p class="journal-empty">لسه مفيش ملاحظات — اكتب أول سبب دخول واحفظه عشان تبني عادة مراجعة قراراتك.</p>'}
          </div>
        </section>
      `;
    }

    function render() {
      if (!content) return;
      if (!state.stats) {
        content.innerHTML = '<div class="journal-loading">تعذّر تحميل البيانات. جرّب تحديث الصفحة.</div>';
        return;
      }
      content.innerHTML = buildHTML(state.stats);
    }

    async function loadAll(force) {
      if (!content) return;
      if (state.loading) return;
      if (state.stats && !force) { render(); return; }
      state.loading = true;
      content.innerHTML = '<div class="journal-loading">جارٍ تحميل بيانات التقدم والدفتر…</div>';
      try {
        const [stats, journal] = await Promise.all([
          api('/api/profile/stats'),
          api('/api/journal'),
        ]);
        state.stats = stats;
        state.entries = Array.isArray(journal.entries) ? journal.entries : [];
        render();
      } catch (error) {
        // مبنعرضش نص خطأ السيرفر الخام (زي «المسار غير موجود») جوه التبويب — رسالة واضحة + إعادة محاولة
        const auth = error && error.code === 'auth_required';
        content.innerHTML = `
          <div class="journal-loading journal-loading--error">
            ${auth ? 'سجّل دخولك الأول عشان تشوف بيانات التقدم والدفتر.' : 'تعذّر تحميل بيانات التقدم والدفتر دلوقتي.'}
            <div style="margin-top:10px;">
              <button class="wallet-action wallet-action--ghost" type="button" id="journal-retry">إعادة المحاولة</button>
            </div>
          </div>`;
      } finally {
        state.loading = false;
      }
    }

    async function saveEntry(event) {
      if (event) event.preventDefault();
      if (state.saving) return;
      const symbolEl = $('#journal-symbol');
      const sideEl = $('#journal-side');
      const reasonEl = $('#journal-reason');
      const notesEl = $('#journal-notes');
      const errorEl = $('#journal-error');
      if (!reasonEl) return;
      const reason = String(reasonEl.value || '').trim();
      const notes = String(notesEl ? notesEl.value : '').trim();
      if (reason.length < 3) {
        if (errorEl) { errorEl.textContent = 'اكتب سبب دخول الصفقة (3 أحرف على الأقل).'; errorEl.hidden = false; }
        reasonEl.focus();
        return;
      }
      if (reason.length > MAX_REASON) {
        if (errorEl) { errorEl.textContent = 'سبب الدخول أطول من المسموح.'; errorEl.hidden = false; }
        return;
      }
      if (notes.length > MAX_NOTES) {
        if (errorEl) { errorEl.textContent = 'الملاحظات أطول من المسموح.'; errorEl.hidden = false; }
        return;
      }
      if (errorEl) errorEl.hidden = true;
      state.saving = true;
      const btn = $('#journal-save');
      if (btn) btn.disabled = true;
      try {
        const data = await api('/api/journal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            symbol: symbolEl ? symbolEl.value : '',
            side: sideEl ? sideEl.value : 'buy',
            reason,
            notes,
          }),
        });
        if (data.entry) state.entries.unshift(data.entry);
        if (state.stats && state.stats.learning) state.stats.learning.journal_count = state.entries.length;
        render();
        if (typeof toast === 'function') toast(data.message || 'تم حفظ الملاحظة', 'success');
      } catch (error) {
        if (errorEl) { errorEl.textContent = error.message || 'تعذّر حفظ الملاحظة'; errorEl.hidden = false; }
      } finally {
        state.saving = false;
        const again = $('#journal-save');
        if (again) again.disabled = false;
      }
    }

    async function deleteEntry(entryId, button) {
      if (!entryId) return;
      if (!window.confirm('تحذف الملاحظة دي من دفتر التداول؟')) return;
      if (button) button.disabled = true;
      try {
        await api(`/api/journal/${encodeURIComponent(entryId)}`, { method: 'DELETE' });
        state.entries = state.entries.filter((entry) => Number(entry.id) !== Number(entryId));
        render();
        if (typeof toast === 'function') toast('تم حذف الملاحظة', 'info');
      } catch (error) {
        if (button) button.disabled = false;
        if (typeof toast === 'function') toast(error.message || 'تعذّر حذف الملاحظة', 'error');
      }
    }

    function bind() {
      if (!content) return;
      content.addEventListener('submit', (event) => {
        if (event.target && event.target.id === 'journal-form') saveEntry(event);
      });
      content.addEventListener('click', (event) => {
        const openDemo = event.target.closest('#journal-open-demo');
        const delBtn = event.target.closest('[data-journal-del]');
        const retryBtn = event.target.closest('#journal-retry');
        if (retryBtn) {
          event.preventDefault();
          state.loading = false;
          loadAll(true);
          return;
        }
        if (openDemo) {
          event.preventDefault();
          if (modal) modal.hidden = true;
          document.body.style.overflow = '';
          window.setTimeout(() => {
            if (window.PulseTrade) window.PulseTrade.open('crypto:bitcoin');
          }, 80);
          return;
        }
        if (delBtn) {
          event.preventDefault();
          deleteEntry(delBtn.getAttribute('data-journal-del'), delBtn);
        }
      });

      // تحميل البيانات أول ما يفتح تبويب التعلم والدفتر
      document.addEventListener('click', (event) => {
        const tab = event.target.closest('[data-profile-tab="journal"], [data-user-action="journal"]');
        if (tab) window.setTimeout(() => loadAll(false), 30);
      });
      window.addEventListener('pulse:journal-open', () => loadAll(false));
      window.addEventListener('pulse:wallet', () => {
        const panel = document.querySelector('[data-profile-panel="journal"]');
        if (panel && !panel.hidden) loadAll(true);
      });
    }

    bind();
  })();
})();