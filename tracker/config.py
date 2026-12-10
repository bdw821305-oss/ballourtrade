"""إعدادات المشروع ومسارات الملفات."""
from __future__ import annotations

import os
import re
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent

_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_ENV_LOADED = False


def _parse_env_file(path: Path) -> None:
    """قارئ .env بديل لـ python-dotenv (بنفس دعم علامات التنصيص والتعليقات)."""
    try:
        raw_text = path.read_text(encoding="utf-8-sig")
    except OSError:
        return
    for raw in raw_text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if not _ENV_KEY_RE.match(key):
            continue
        value = value.strip()
        fully_quoted = (
            len(value) >= 2
            and value[0] == value[-1]
            and value[0] in ("'", '"')
            and " #" not in value
        )
        if fully_quoted:
            value = value[1:-1]
        else:
            comment_at = value.find(" #")
            if comment_at != -1:
                value = value[:comment_at].rstrip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
        os.environ[key] = value


def load_project_env(force: bool = False) -> list[str]:
    """تحميل .env من جذر المشروع قبل أي قراءة لمتغيرات البيئة.

    بيستخدم python-dotenv لو متاح مع override=True، وإلا بيستخدم القارئ المدمج.
    بيرجع أسماء الملفات اللي اتحمّلت (بدون أي قيم).
    """
    global _ENV_LOADED
    if _ENV_LOADED and not force:
        return []
    _ENV_LOADED = True

    try:
        from dotenv import load_dotenv  # type: ignore
    except ImportError:
        load_dotenv = None

    loaded: list[str] = []
    for name in (".env", ".env.local"):
        path = PROJECT_ROOT / name
        if not path.is_file():
            continue
        if load_dotenv is not None:
            load_dotenv(path, override=True)
        else:
            _parse_env_file(path)
        loaded.append(name)
    return loaded


load_project_env()

def _data_dir() -> Path:
    """مجلد البيانات — يمكن تغييره بـ BALLOUR_DATA_DIR (مسار مطلق أو نسبةً لجذر المشروع)."""
    configured = os.environ.get("BALLOUR_DATA_DIR", "").strip()
    path = Path(configured).expanduser() if configured else PROJECT_ROOT / "data"
    if not path.is_absolute():
        path = PROJECT_ROOT / path
    return path


DATA_DIR = _data_dir()
LOGS_DIR = PROJECT_ROOT / "logs"
CACHE_DIR = PROJECT_ROOT / ".cache"
WATCHLIST_FILE = DATA_DIR / "watchlist.json"
META_FILE = DATA_DIR / "meta.json"
CRYPTO_META_FILE = DATA_DIR / "crypto-meta.json"
USERS_DB = DATA_DIR / "pulselive.db"
SECRETS_KEY_FILE = DATA_DIR / "secrets.key"
GEMINI_KEY_FILE = DATA_DIR / "gemini.key"

# ------------------------------------------------------------------
# الأصول الافتراضية: معادن وطاقة + أسهم + عملات رقمية
# ------------------------------------------------------------------
# السلع المتاحة: المعادن (ذهب/فضة/بلاتين/بلاديوم/نحاس/ألومنيوم) + الطاقة
# + السلع الزراعية والمواشي — كلها رموز Yahoo موثوقة ومفحوصة لحظياً
DEFAULT_COMMODITIES: list[str] = [
    # معادن
    "GC=F", "SI=F", "PL=F", "PA=F", "HG=F", "ALI=F",
    # طاقة
    "CL=F", "BZ=F", "NG=F", "RB=F", "HO=F",
    # حبوب وبذور
    "ZC=F", "ZW=F", "ZS=F", "ZL=F", "ZM=F",
    # محاصيل نقدية
    "KC=F", "SB=F", "CT=F", "CC=F",
    # مواشي
    "LE=F", "HE=F", "GF=F",
    # عصائر
    "OJ=F",
]

# سلع تمت إزالتها من المنصة — تُحذف تلقائياً من أي قائمة محفوظة قديمة
REMOVED_COMMODITIES: frozenset[str] = frozenset()

DEFAULT_STOCKS: list[str] = [
    # أسهم أمريكية كبرى
    "AAPL", "TSLA", "NVDA", "MSFT", "AMZN", "GOOGL", "META", "NFLX",
    "AMD", "INTC", "ORCL", "CRM", "PLTR", "COIN", "BABA", "DIS",
    "NKE", "SBUX", "KO", "PEP", "WMT", "COST", "JNJ", "PFE",
    "UNH", "PG", "JPM", "BAC", "V", "MA", "GS", "MS",
    "XOM", "CVX", "BA", "CAT", "GE", "F", "GM", "UBER",
    "ABNB", "PYPL", "XYZ", "SHOP", "SPOT", "SONY", "TM", "RACE",
    "LLY", "T",
    # أسهم عالمية (ADR) من أوروبا وآسيا والأسواق الناشئة — أسعار لحظية من Yahoo
    "ASML", "SAP", "TSM", "NVO", "AZN", "GSK", "SNY", "SHEL",
    "BP", "HSBC", "RIO", "BHP", "DEO", "BUD", "UL", "HMC",
    "MUFG", "INFY", "BIDU", "JD", "PDD", "TCEHY",
    # أسهم أمريكية كبرى إضافية (تقنية / مالية / رعاية صحية / استهلاك / صناعة)
    "ADBE", "ADI", "AMAT", "ARM", "AVGO", "IBM", "INTU", "KLAC", "LRCX",
    "MRVL", "MU", "NOW", "QCOM", "SNOW", "PANW", "CRWD", "DDOG", "NET",
    "MDB", "OKTA", "TEAM", "HPQ", "DELL", "CSCO", "TXN", "ZM", "ROKU",
    "SNAP", "PINS", "RBLX",
    "AXP", "BLK", "BRK-B", "BX", "C", "CME", "HOOD", "ICE", "KKR", "MSTR",
    "PNC", "SCHW", "SPGI", "WFC",
    "ABBV", "ABT", "AMGN", "BMY", "CVS", "DHR", "GILD", "ISRG", "MDT",
    "MRK", "MRNA", "REGN", "TMO", "VRTX",
    "BKNG", "CMG", "DASH", "HD", "LOW", "LULU", "MCD", "TGT", "TJX",
    "YUM", "EBAY",
    "EMR", "ETN", "FCX", "FDX", "GD", "HON", "LIN", "LMT", "NEM", "NOC",
    "OXY", "PSX", "RTX", "SLB", "UPS", "VZ",
]

# أسهم حقيقية مُرمّزة على Binance (xStocks) — سعر لحظي بالـ USDT
DEFAULT_BINANCE_STOCKS: list[str] = [
    "AAPLB", "TSLAB", "NVDAB", "MSFTB", "GOOGLB", "AMZNB", "METAB", "COINB",
    "MSTRB", "HOODB", "NFLXB", "AMDB", "INTCB", "ORCLB", "CRMB", "PLTRB",
    "BABAB", "PYPLB", "QQQB", "SPYB",
    "ADBEB", "AVGOB", "QCOMB", "TSMB", "IBMB", "GSB", "LLYB", "MUB",
    "SMCIB", "ARMB", "AMCB", "GMEB", "ZMB",
]

DEFAULT_CRYPTO: list[str] = [
    "bitcoin", "ethereum", "tether", "binancecoin", "solana",
    "ripple", "usd-coin", "cardano", "avalanche-2", "dogecoin",
    "the-open-network", "polkadot", "shiba-inu", "sui", "near",
    "chainlink", "uniswap", "pepe", "litecoin", "aptos",
    "render-token", "fetch-ai", "bittensor", "kaspa", "monero",
    "stellar", "algorand", "vechain", "tron", "polygon-ecosystem-token",
    "fantom", "arbitrum", "optimism", "hedera-hashgraph", "cosmos",
    "injective-protocol", "floki", "bonk", "sei-network", "stacks",
    "filecoin", "maker", "aave", "quant-network", "the-graph",
    "gala", "chiliz", "immutable-x", "thorchain", "worldcoin-wld",
    # عملات إضافية شهيرة وحديثة
    "bitcoin-cash", "ethereum-classic", "internet-computer", "theta-token",
    "eos", "tezos", "neo", "iota", "kava", "zilliqa", "enjincoin",
    "basic-attention-token", "decentraland", "the-sandbox", "axie-infinity",
    "zcash", "dash", "compound-governance-token", "curve-dao-token",
    "synthetix-network-token", "yearn-finance", "sushi", "pancakeswap-token",
    "1inch", "band-protocol", "api3", "uma", "lido-dao", "rocket-pool",
    "blur", "pendle", "gmx", "dydx", "hyperliquid", "akash-network",
    "arweave", "helium", "iotex", "ocean-protocol", "singularitynet",
    "celestia", "mantle", "ondo-finance", "ethena", "ethena-usde",
    "jito-governance-token", "jupiter-exchange-solana", "pyth-network",
    "wormhole", "starknet", "zetachain", "dymension", "altlayer",
    "manta-network", "pixel", "portal", "aevo", "ether-fi", "renzo",
    "omni-network", "saga-2", "tensor", "dogwifcoin", "book-of-meme",
    "memecoin", "first-digital-usd", "dai", "paypal-usd", "okb",
    "kucoin-shares", "gatechain-token", "bitget-token",
    # دفعة إضافية: عملات نشطة ومشهورة (سعر لحظي من Binance)
    "apecoin", "ethereum-name-service", "ravencoin", "siacoin",
    "nervos-network", "oasis-network", "tellor", "space-id", "liquity",
    "ssv-network", "raydium", "ordinals", "1000sats", "neiro", "act-i",
    "turbo", "notcoin", "beam-2", "eigenlayer", "scroll", "zksync",
    "layerzero", "lista-dao", "io-net", "dogs", "hamster-kombat",
    "xai-blockchain", "solayer", "berachain", "movement", "magic",
    "arkham", "mask-network", "moonbeam", "celer-network", "coti",
    "civic", "dia", "skale", "numeraire", "kyber-network-crystal",
    "bancor", "dodo", "celo", "trust-wallet-token", "safe-pal", "venus",
    "santos-fc-fan-token", "amp-token", "audius", "coin98", "osmosis",
    "spell-token", "lisk", "astar", "holotoken", "harmony", "ontology",
    "wax", "decred", "digibyte", "wrapped-bitcoin", "golem", "superfarm",
    "bella-protocol", "alpine-f1-team-fan-token", "ac-milan-fan-token",
    "juventus-fan-token", "paris-saint-germain-fan-token", "og-fan-token",
    "as-roma-fan-token", "city-coin",
]

DEFAULT_WATCHLIST: list[dict[str, str]] = (
    [{"kind": "commodity", "symbol": symbol} for symbol in DEFAULT_COMMODITIES]
    + [{"kind": "stock", "symbol": symbol} for symbol in DEFAULT_STOCKS]
    + [{"kind": "stock", "symbol": symbol} for symbol in DEFAULT_BINANCE_STOCKS]
    + [{"kind": "crypto", "symbol": symbol} for symbol in DEFAULT_CRYPTO]
)


def _env_float(name: str, default: float) -> float:
    try:
        value = float(os.environ.get(name, "").strip())
    except ValueError:
        return default
    return value if value > 0 else default


# فاصل تحديث الأسهم بالثواني (يتغيّر من الواجهة أو بالمتغير REFRESH_INTERVAL)
DEFAULT_INTERVAL = _env_float("REFRESH_INTERVAL", 5.0)
MIN_INTERVAL = 3.0
MAX_INTERVAL = 300.0

# العملات الرقمية بتتحدث كل 6 ثوانٍ (مصادر متعددة + كاش) — يقلل ضغط المزوّدين
CRYPTO_INTERVAL = _env_float("CRYPTO_INTERVAL", 6.0)


def ensure_dirs() -> None:
    """إنشاء مجلدات البيانات والكاش إن لم تكن موجودة."""
    for path in (DATA_DIR, LOGS_DIR, CACHE_DIR):
        try:
            path.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
