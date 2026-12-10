# BallourTrade — AI Trading Platform

موقع **Flask** كامل بواجهة داكنة فاخرة لمتابعة أسعار **الأسهم العالمية** و**العملات الرقمية** لحظة بلحظة.
أسعار العملات بتتيجي **لحظياً من Binance** كل ثانيتين، والأسهم من **Yahoo Finance** في طلب واحد كل 5 ثوانٍ،
والواجهة بتتحدث تلقائياً من غير أي Refresh للصفحة.

```
أسهم  : AAPL · TSLA · NVDA · MSFT · AMZN · GOOGL · META · NFLX
عملات : BTC · ETH · TON · SOL · BNB · XRP · ADA · DOGE · AVAX · SUI · PEPE
```

---

## ✨ المميزات

| | |
|---|---|
| ⚡ **عملات لحظية فعلاً** | الأسعار من **Binance Spot** كل ثانيتين (أسعار التداول الحقيقية، مش متوسطات متأخرة)، وشارة «لحظي» بتنوّر على كل بطاقة عملة. |
| 📊 **دفعة أسهم واحدة** | كل الأسهم بتتجيب في طلب Yahoo واحد (بدل 8 طلبات)، فالتحديث كل 5 ثوانٍ من غير ما نضرب حدود الخدمة. |
| 🔄 **تحديث مباشر (SSE)** | السيرفر بيبعت التغييرات للمتصفح عبر `EventSource` لحظة حصولها، ولو البث اتقطع بيرجع تلقائياً لـ polling. |
| 🌗 **Dark Mode فخم** | خلفية أورورا متحركة، زجاج ضبابي، تدرجات، وحركات ناعمة. |
| 📈 **رسوم Sparkline** | منحنى آخر شهر للأسهم، وآخر 48 ساعة للعملات (من شمعات Binance)، مرسوم بـ SVG بدون مكتبات رسومات. |
| 🎯 **بطاقات غنية** | سعر كبير، نسبة ومقدار التغير، توهّج أخضر/أحمر عند الحركة، ونطاق اليوم (Low/High). |
| 🎫 **شريط أسعار متحرك** | Ticker بيلف بكل الأصول (أكثر من 400 أصل) ويتوقف لما تقف عليه بالماوس. |
| 🔍 **بحث وفلترة وترتيب** | تابات (الكل/أسهم/عملات)، بحث فوري، وترتيب حسب السعر/التغير/الاسم. |
| ➕ **إضافة وإزالة** | من الواجهة: اكتب الرمز (`NVDA`) أو اسم العملة (`sui`) ويتحقق منه فوراً، مع زر «تراجع» بعد الحذف. |
| 💾 **حفظ القائمة** | `data/watchlist.json` بترجع زي ما هي بعد إعادة التشغيل، وأيقونات العملات محفوظة في `data/crypto-meta.json`. |
| 🛡️ **مقاومة الأعطال** | Binance → CoinGecko كبديل، Yahoo spark → Chart API → yfinance كبديل، ولو كله فشل بتفضل آخر أسعار مع شارة «بيانات قديمة» بدل ما الصفحة تفصل. |

---

## 🚀 التشغيل السريع

### ويندوز
```bat
cd price-tracker
run.bat
```
أو:
```powershell
cd price-tracker
.\run.ps1 -Port 5000 -Interval 5
```

### لينكس / ماك
```bash
cd price-tracker
python -m pip install -r requirements.txt
python app.py --open
```

بعد التشغيل افتح: **http://127.0.0.1:5000/**

### خيارات سطر الأوامر
```text
python app.py --port 8080 --interval 5 --open
```
| الخيار | الوظيفة |
|---|---|
| `--host` | عنوان الاستماع (استخدم `0.0.0.0` عشان تفتحه من الموبايل على نفس الشبكة). |
| `--port` | المنفذ (افتراضي 5000). |
| `--interval` | فاصل تحديث **الأسهم** بالثواني (3 – 300، افتراضي 5). |
| `--open` | يفتح المتصفح تلقائياً. |
| `--debug` | وضع التطوير مع إعادة تحميل تلقائي. |

> مجلد `.deps` فيه المكتبات جاهزة محلياً، و`app.py` بيستخدمه تلقائياً لو موجود —
> فممكن تشغّل `python app.py` على طول من غير أي تثبيت.

---

## 🚀 النشر على PythonAnywhere

التطبيق Flask عادي بيشتغل على **PythonAnywhere** كـ *Manual configuration* — من غير
PORT ولا Gunicorn، لأن PythonAnywhere بيخدم التطبيق عبر WSGI بنفسه.

1. ارفع الكود (Git أو **Files → Upload**). ملف `.env` مستبعد بواسطة `.gitignore`.
2. من **Consoles → Bash** ثبّت المكتبات في بيئة افتراضية:
   ```bash
   mkvirtualenv --python=/usr/bin/python3.12 ballourtrade
   cd ~/ballourtrade && pip install -r requirements.txt
   ```
3. اعمل `.env` على السيرفر (انسخ من `.env.example`) وضع فيه `ADMIN_USERNAME` و`ADMIN_PASSWORD`
   و`GOOGLE_CLIENT_ID` و`GOOGLE_SHEET_WEBHOOK_URL` و`SECOND_SUPER_ADMIN_EMAIL` وغيرها.
   المتغيرات بتُقرأ من البيئة أو من `.env` في جذر المشروع — بدون أي إعداد خاص بمنصة معيّنة.
4. **Web → Add a new web app → Manual configuration → Python 3.12**.
5. في تبويب **Web → Code**:
   - **Source code:** `/home/USERNAME/ballourtrade`
   - **Working directory:** `/home/USERNAME/ballourtrade`
   - **Virtualenv:** `/home/USERNAME/.virtualenvs/ballourtrade`
6. في **WSGI configuration file** امسح المحتوى الافتراضي والصق محتوى `pythonanywhere_wsgi.py`
   من المشروع، وعدّل `PROJECT_DIR` لمسار المشروع (أو عيّن `BALLOUR_PROJECT_DIR`).
7. في **Static files** أضف:
   ```
   URL: /static/     Directory: /home/USERNAME/ballourtrade/static
   ```
8. اضغط **Reload** وافتح رابط الموقع. فحص الصحة: `/api/health`.

> **البيانات:** على PythonAnywhere الملفات بتفضل موجودة، فـ `data/pulselive.db` بيعيش بين
> عمليات النشر. لو عايز تحفظها في مكان تاني عيّن `BALLOUR_DATA_DIR`. زر **«مزامنة الآن»**
> في إعدادات الإدارة بيكتب نسخة كاملة (المستخدمون + الاشتراكات + المدفوعات) في Google Sheet،
> وبعد أول مزامنة ناجحة بيشتغل تحديث تلقائي كل 15 دقيقة.

### معرّفات المتداولين

| النطاق | الاستخدام |
|---|---|
| `BT-1000` — `BT-1099` | محجوز لإدارة المنصة والسوبر أدمن. |
| `BT-1100+` | تسلسل المستخدمين الجدد تلقائياً وبشكل فريد. |

معرّفا السوبر أدمن الافتراضيان `BT-1000` و`BT-1001`، ويمكن تغييرهما من **إعدادات الإدارة → الإعدادات والمعرّفات** أو من `SUPER_ADMIN_TRADER_ID` و`SECOND_SUPER_ADMIN_TRADER_ID`. لتفعيل السوبر أدمن الثاني أضف `SECOND_SUPER_ADMIN_EMAIL`.

---

## 🗂️ هيكل المشروع

```
price-tracker/
├── app.py                  # نقطة التشغيل: البانر + تشغيل المحرّك + سيرفر Flask
├── tracker/
│   ├── config.py           # المسارات + الأصول الافتراضية + فواصل التحديث
│   ├── providers.py        # Binance + Yahoo (spark/chart/yfinance) + CoinGecko
│   ├── engine.py           # حلقتين في الخلفية (أسهم/عملات) + snapshot مشترك
│   ├── agent.py            # المساعد الذكي + بوابة مخاطر الصفقات
│   ├── notifications.py    # SMTP لكود التحقق + إشعارات Google Sheets
│   ├── security.py         # هاش كلمات المرور + التوكنات + OTP + التحقق من الهاتف
│   └── web.py              # مسارات Flask: الصفحة، JSON، SSE، الحسابات، الإدارة
├── templates/
│   ├── index.html          # قالب المنصة (RTL + عربي)
│   └── admin.html          # لوحة الإدارة المحمية
├── static/
│   ├── css/style.css       # التصميم الداكن بالكامل
│   ├── css/trade.css       # شاشة التداول والشارت
│   ├── css/admin.css       # لوحة الإدارة وبوابة الدخول
│   ├── js/app.js           # التحديث اللحظي، الرسوم، الفلترة، النوافذ، التنبيهات
│   ├── js/trade.js         # شاشة التداول والشارت والتنبيهات
│   ├── js/admin.js         # لوحة الإدارة
│   └── img/                # شعارات وأيقونات BallourTrade
├── requirements.txt
├── wsgi.py                 # نقطة تشغيل WSGI (PythonAnywhere / Gunicorn محلياً)
├── pythonanywhere_wsgi.py  # قالب ملف WSGI جاهز لـ PythonAnywhere
├── .env.example            # كل متغيرات البيئة المطلوبة
├── google-apps-script.gs   # Webhook الشيت: backup / payment / leaderboard / event
├── run.bat / run.ps1
└── data/                   # قاعدة البيانات والملفات المحلية (مستبعدة من Git)
```

---

## ⚙️ كيف بيشتغل

```
Binance /ticker/24hr  ──► كل 2 ثانية ─┐
Binance /klines       ──► كل 5 دقائق  │
                                       ├─► MarketEngine ─► snapshot JSON ─► SSE ─► المتصفح
Yahoo spark (طلب واحد) ─► كل 5 ثوانٍ  │        │
Yahoo chart (تفاصيل)   ──► كل 10 دقائق │        └─► /api/prices (احتياطي)
CoinGecko (أسماء/أيقونات) ─► كل 30 دقيقة
```

1. **حلقة الأسهم:** طلب واحد من `v8/finance/spark` بيرجّع كل الرموز مع إغلاقاتها اليومية
   و`fulldayChange`، فبنحسب السعر والتغير من غير 8 طلبات لكل دورة. تفاصيل كل سهم
   (نطاق اليوم/المنصة/العملة) بتتحدث كل 10 دقائق فقط.
2. **حلقة العملات:** طلب واحد من Binance لكل الـ11 عملة كل ثانيتين، والرسوم من `klines`
   (شمعة/ساعة آخر 48 ساعة) مع كاش 5 دقائق.
3. **CoinGecko** مستخدم بس للأسماء والأيقونات (وأي عملة مش متاحة على Binance)، وبيتخزن
   على القرص في `data/crypto-meta.json` عشان يفضل موجود لو الخدمة عملت rate limit.
4. أي تحديث في أي حلقة بيرفع نسخة الـ snapshot ويوقّظ SSE، فالواجهة بتحدّث البطاقات في مكانها
   مع أنيميشن عدّاد للسعر وتوهّج حسب اتجاه الحركة.

### إعدادات
| متغيّر بيئة | الافتراضي | الوظيفة |
|---|---|---|
| `REFRESH_INTERVAL` | `5` | فاصل تحديث **الأسهم** بالثواني (وبيتغيّر من الواجهة كمان). |
| `CRYPTO_INTERVAL` | `2` | فاصل تحديث **العملات** بالثواني. |

العملات بتفضل لحظية دايماً، وقائمة «الأسهم» في الشريط العلوي بتغيّر فاصل تحديث الأسهم فقط.

#### متغيرات بيئة النشر
| متغيّر بيئة | الوظيفة |
|---|---|
| `GOOGLE_CLIENT_ID` | معرّف OAuth العام لتطبيق Google — بيشغّل زر «الدخول بحساب Google». بدون أي Client Secret على السيرفر (بيتم التحقق من الـ ID Token عبر `oauth2.googleapis.com/tokeninfo`). |
| `PULSELIVE_SECRET_KEY` | مفتاح تشفير مفاتيح Binance المحفوظة (اختياري — بديله `data/secrets.key`). |
| `ADMIN_USERNAME` / `ADMIN_EMAIL` / `ADMIN_PASSWORD` | بيانات دخول لوحة `/admin` — بتُقرأ من `.env` على السيرفر فقط. |
| `ADMIN_SESSION_HOURS` | مدة جلسة الإدارة بالساعات (من 1 إلى 72، الافتراضي 12). |
| `SECOND_SUPER_ADMIN_EMAIL` | البريد الاختياري للسوبر أدمن الثاني — لتفعيل المعرّف `BT-1001`. |
| `SUPER_ADMIN_TRADER_ID` / `SECOND_SUPER_ADMIN_TRADER_ID` | معرّفا السوبر أدمن داخل النطاق المحجوز (الافتراضي `BT-1000` / `BT-1001`). |
| `BALLOUR_DATA_DIR` | مجلد بيانات بديل خارج جذر المشروع (اختياري — الافتراضي `data/`). |
| `PAYMENT_ACCOUNT_NAME` | اسم المستفيد الافتراضي لوسائل الدفع اليدوية. |
| `PAYMENT_INSTAPAY_HANDLE` / `PAYMENT_INSTAPAY_NAME` | رقم واسم مستلم إنستاباي اللذان يظهران في شاشة الدفع. |
| `PAYMENT_BANK_NAME` / `PAYMENT_BANK_ACCOUNT_NAME` / `PAYMENT_BANK_ACCOUNT` / `PAYMENT_BANK_IBAN` | بيانات التحويل البنكي — بدون رقم حساب أو IBAN تبقى وسيلة التحويل البنكي مقفولة. |
| `PAYMENT_WALLET_NUMBER` / `PAYMENT_WALLET_NAME` | رقم واسم المحفظة الإلكترونية. |
| `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` | بيانات PayPal Developer — بدونها يظهر زر PayPal مقفولًا ويبقى الدفع اليدوي متاحًا. |
| `PAYPAL_MODE` / `PAYPAL_CURRENCY` / `PAYPAL_EGP_PER_USD` | بيئة PayPal (`sandbox`/`live`)، عملة الدفع وسعر تحويل الجنيه للدولار المحتسب في PayPal. |
| `GOOGLE_SHEET_WEBHOOK_URL` | رابط Google Apps Script لإشعارات وقراءة الشيت من جهة السيرفر. |
| `GEMINI_API_KEY` | مفتاح مساعد BallourTrade — يُفضّل حفظه في `data/gemini.key` على السيرفر وعدم وضعه في الكود. |

خطوات تفعيل Google (مرة واحدة في Google Cloud Console): أنشئ OAuth Client ID نوع **Web application**، وأضف عنوان الموقع في **Authorized JavaScript origins** (مثل `https://your-domain.com` و`http://localhost:5000` للتجربة)، ثم ضع المعرّف في `GOOGLE_CLIENT_ID` وأعد تشغيل الخدمة.

---

## 🔌 واجهات API

| المسار | الوصف |
|---|---|
| `GET /` | الصفحة الرئيسية. |
| `GET /api/prices` | snapshot كامل بصيغة JSON (نفس اللي بيتبعت في SSE). |
| `GET /api/stream` | بث `text/event-stream` فيه حدث `prices` مع كل تحديث. |
| `POST /api/refresh` | تحديث فوري للأسهم والعملات وانتظار النتيجة. |
| `POST /api/watchlist` | إضافة أصل: `{"kind": "stock", "symbol": "NVDA"}` أو `{"kind": "crypto", "symbol": "sui"}`. |
| `DELETE /api/watchlist/<kind>/<symbol>` | حذف أصل، مثال: `/api/watchlist/crypto/bitcoin`. |
| `POST /api/settings` | تغيير فاصل الأسهم: `{"interval": 10}`. |
| `GET /api/health` | فحص سريع للسيرفر. |
| `GET /api/auth/status` | هل التسجيل العام مفتوح؟ (وضع المنصة الخاص). |
| `GET /api/auth/google/config` | هل دخول Google مفعّل؟ + الـ `client_id` العام وحالة التسجيل. |
| `POST /api/auth/google` | دخول/إنشاء حساب عبر Google: `{"credential": "<ID Token>"}` — بترجع بيانات المستخدم وحالة الاشتراك. |
| `GET /api/admin/trader-ids` | معرّفات السوبر أدمن الحالية والمعرّف التالي للمستخدمين (سوبر أدمن فقط). |
| `POST /api/admin/trader-ids` | تغيير معرّفي السوبر أدمن: `{"super_admin":"BT-1000","second_super_admin":"BT-1001"}`. |
| `POST /api/admin/sync` | مزامنة كاملة للمستخدمين والاشتراكات/المدفوعات مع Google Sheet. |

مثال على شكل أصل داخل الـ snapshot:

```json
{
  "key": "crypto:bitcoin", "kind": "crypto", "symbol": "BTC", "name": "Bitcoin",
  "price": 78338.0, "currency": "USD", "change": 110.5, "change_pct": 0.141,
  "low": 77620.0, "high": 78878.01, "spark": [77000, 77120, "..."],
  "image": "https://coin-images.coingecko.com/coins/images/1/large/bitcoin.png",
  "source": "binance", "updated_at": "2026-11-02T11:02:10+02:00",
  "stale": false, "error": null, "id": "bitcoin"
}
```

وفي أعلى كل snapshot:
`stocks_updated_ts` (آخر تحديث أسهم)، `crypto_updated_ts` (آخر تحديث عملات)،
`interval` (الأسهم)، `crypto_interval` (العملات).

---

## 🧪 استكشاف الأخطاء

| المشكلة | الحل |
|---|---|
| **شارة «بيانات قديمة»** | الخدمة ما ردّتش في الدورة دي. الأسعار الأخيرة بتفضل معروضة، والشارة هتختفي أول تحديث ناجح. |
| **شارة «كل دقيقة» على عملة** | معناها إن Binance مش راجع لنا سعرها (أو مش متاحة عنده)، فبنستخدم CoinGecko الأبطأ. لو عايز لحظي، تأكد إن اسم العملة موجود في `BINANCE_PAIRS` داخل `tracker/providers.py`. |
| **العملات واقفة تماماً** | اتأكد من الوصول لـ `api.binance.com` من جهازك (بعض الشبكات بتحجبه) — في الحالة دي هتلاقي شارة «كل دقيقة» معتمدة على CoinGecko. |
| **المنفذ مشغول** | الموقع بيقولك المنفذ مستخدم ويقترح منفذ تاني: `python app.py --port 5001`. |
| **`ModuleNotFoundError: flask`** | `python -m pip install -r requirements.txt` (أو شغّل `run.bat` وهو هيثبّتها). |
| **الأسعار متأخرة** | بيانات الأسهم المجانية من Yahoo متأخرة عن البورصة (غالباً 15 دقيقة)، والعملات لحظية. |
| **صفحة فاضية** | شوف `logs/market.log` — فيه سجل كل تحديث والأخطاء بالتفصيل. |

---

## 📝 ملاحظات

- البيانات من **Binance** (عملات) و**Yahoo Finance** (أسهم) و**CoinGecko** (أسماء/أيقونات).
- قائمة المتابعة القديمة بتترقّى تلقائياً للقائمة الجديدة (أكثر من 400 أصل) أول مرة تشغّل النسخة دي؛
  تقدر تحذف `data/watchlist.json` في أي وقت للرجوع للافتراضي.
- عايز تغيّر الأصول الافتراضية؟ عدّل `DEFAULT_WATCHLIST` في `tracker/config.py`.
- المشروع للعرض والمتابعة الشخصية، **وليس نصيحة استثمارية**.

---

صُنع بـ ☕ و Flask · الواجهة عربية RTL بالكامل.
