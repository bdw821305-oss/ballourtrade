"""طبقة جلب البيانات: Yahoo Finance للأسهم وBinance للعملات الرقمية.

كل دالة ترجّع ``Quote`` موحّد بغض النظر عن المصدر، مع مسار بديل (fallback)
لو المكتبة غير مثبّتة أو الخدمة رفضت الطلب.
"""
from __future__ import annotations

import json
import logging
import re
import threading
import time
import warnings
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import wait as wait_futures
from dataclasses import dataclass, field
from typing import Any, Iterable, Sequence

import requests

from .config import CACHE_DIR, CRYPTO_META_FILE, META_FILE

log = logging.getLogger(__name__)

HTTP_TIMEOUT = 15
SPARK_POINTS = 40
DETAIL_TTL = 600.0

YAHOO_CHART_URL = "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
YAHOO_SPARK_URL = "https://query1.finance.yahoo.com/v8/finance/spark"
BINANCE_TICKER = "https://api.binance.com/api/v3/ticker/24hr"
BINANCE_KLINES = "https://api.binance.com/api/v3/klines"
COINGECKO_MARKETS = "https://api.coingecko.com/api/v3/coins/markets"
COINGECKO_SEARCH = "https://api.coingecko.com/api/v3/search"
# مصادر بديلة للعملات (كل واحد بيرجّع كل الأزواج في طلب واحد) — مسار احتياطي لو Binance فشل
OKX_TICKERS = "https://www.okx.com/api/v5/market/tickers"
BYBIT_TICKERS = "https://api.bybit.com/v5/market/tickers"

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
)
YAHOO_HEADERS = {
    "User-Agent": USER_AGENT,
    "Accept": "application/json,text/plain,*/*",
    "Accept-Language": "en-US,en;q=0.9",
}
COINGECKO_HEADERS = {"User-Agent": USER_AGENT, "Accept": "application/json"}
BINANCE_HEADERS = {"User-Agent": USER_AGENT, "Accept": "application/json"}
OKX_HEADERS = {"User-Agent": USER_AGENT, "Accept": "application/json"}
BYBIT_HEADERS = {"User-Agent": USER_AGENT, "Accept": "application/json"}

STOCK_SYMBOL_RE = re.compile(r"^[A-Z0-9^.\-=]{1,15}$")
CRYPTO_ID_RE = re.compile(r"^[a-z0-9][a-z0-9\-]{0,49}$")

# أسماء مختصرة للأصول الشائعة (تظهر فوراً قبل أي طلب خارجي)
KNOWN_STOCKS: dict[str, str] = {
    "AAPL": "Apple Inc.",
    "TSLA": "Tesla, Inc.",
    "NVDA": "NVIDIA Corporation",
    "MSFT": "Microsoft Corporation",
    "AMZN": "Amazon.com, Inc.",
    "GOOGL": "Alphabet Inc.",
    "GOOG": "Alphabet Inc.",
    "META": "Meta Platforms, Inc.",
    "NFLX": "Netflix, Inc.",
    "AMD": "Advanced Micro Devices",
    "INTC": "Intel Corporation",
    "ORCL": "Oracle Corporation",
    "CRM": "Salesforce, Inc.",
    "PLTR": "Palantir Technologies",
    "COIN": "Coinbase Global",
    "BABA": "Alibaba Group",
    "DIS": "The Walt Disney Company",
    "NKE": "NIKE, Inc.",
    "SBUX": "Starbucks Corporation",
    "KO": "The Coca-Cola Company",
    "PEP": "PepsiCo, Inc.",
    "WMT": "Walmart Inc.",
    "COST": "Costco Wholesale",
    "JNJ": "Johnson & Johnson",
    "PFE": "Pfizer Inc.",
    "UNH": "UnitedHealth Group",
    "PG": "Procter & Gamble",
    "JPM": "JPMorgan Chase & Co.",
    "BAC": "Bank of America",
    "V": "Visa Inc.",
    "MA": "Mastercard Incorporated",
    "GS": "Goldman Sachs Group",
    "MS": "Morgan Stanley",
    "XOM": "Exxon Mobil Corporation",
    "CVX": "Chevron Corporation",
    "BA": "The Boeing Company",
    "CAT": "Caterpillar Inc.",
    "GE": "GE Aerospace",
    "F": "Ford Motor Company",
    "GM": "General Motors",
    "UBER": "Uber Technologies",
    "ABNB": "Airbnb, Inc.",
    "PYPL": "PayPal Holdings",
    "XYZ": "Block, Inc.",
    "SQ": "Block, Inc.",
    "SHOP": "Shopify Inc.",
    "SPOT": "Spotify Technology",
    "SONY": "Sony Group",
    "TM": "Toyota Motor",
    "RACE": "Ferrari N.V.",
    "LLY": "Eli Lilly and Company",
    "T": "AT&T Inc.",
    # أسماء إضافية شائعة
    "IBM": "IBM Corporation",
    "SNAP": "Snap Inc.",
    "ARM": "Arm Holdings",
    "SMCI": "Super Micro Computer",
    "MSTR": "MicroStrategy Incorporated",
    "TSM": "Taiwan Semiconductor",
    "AVGO": "Broadcom Inc.",
    "ADBE": "Adobe Inc.",
    "BRK-B": "Berkshire Hathaway",
    "SPY": "SPDR S&P 500 ETF",
    "QQQ": "Invesco QQQ Trust",
    "IWM": "iShares Russell 2000",
    "GLD": "SPDR Gold Shares",
    "SLV": "iShares Silver Trust",
    "USO": "United States Oil Fund",
    # أسهم عالمية (ADR) — أوروبا وآسيا والأسواق الناشئة
    "ASML": "ASML Holding",
    "SAP": "SAP SE",
    "NVO": "Novo Nordisk",
    "AZN": "AstraZeneca",
    "GSK": "GSK plc",
    "SNY": "Sanofi",
    "SHEL": "Shell plc",
    "BP": "BP plc",
    "HSBC": "HSBC Holdings",
    "RIO": "Rio Tinto",
    "BHP": "BHP Group",
    "DEO": "Diageo plc",
    "BUD": "Anheuser-Busch InBev",
    "UL": "Unilever plc",
    "HMC": "Honda Motor",
    "MUFG": "Mitsubishi UFJ",
    "INFY": "Infosys",
    "BIDU": "Baidu, Inc.",
    "JD": "JD.com, Inc.",
    "PDD": "PDD Holdings",
    "TCEHY": "Tencent Holdings",
    # أسهم أمريكية إضافية — تقنية وأشباه موصلات
    "ADI": "Analog Devices", "AMAT": "Applied Materials", "KLAC": "KLA Corporation",
    "LRCX": "Lam Research", "MRVL": "Marvell Technology", "MU": "Micron Technology",
    "QCOM": "Qualcomm Inc.", "NOW": "ServiceNow", "INTU": "Intuit Inc.",
    "SNOW": "Snowflake Inc.", "PANW": "Palo Alto Networks", "CRWD": "CrowdStrike",
    "DDOG": "Datadog", "NET": "Cloudflare", "MDB": "MongoDB Inc.",
    "OKTA": "Okta, Inc.", "TEAM": "Atlassian", "HPQ": "HP Inc.",
    "DELL": "Dell Technologies", "CSCO": "Cisco Systems", "TXN": "Texas Instruments",
    "ZM": "Zoom Communications", "ROKU": "Roku, Inc.", "PINS": "Pinterest",
    "RBLX": "Roblox Corporation",
    # مالية ومصارف
    "AXP": "American Express", "BLK": "BlackRock", "BX": "Blackstone Inc.",
    "C": "Citigroup", "CME": "CME Group", "HOOD": "Robinhood Markets",
    "ICE": "Intercontinental Exchange", "KKR": "KKR & Co.",
    "PNC": "PNC Financial", "SCHW": "Charles Schwab", "SPGI": "S&P Global",
    "WFC": "Wells Fargo",
    # رعاية صحية وأدوية
    "ABBV": "AbbVie", "ABT": "Abbott Laboratories", "AMGN": "Amgen",
    "BMY": "Bristol-Myers Squibb", "CVS": "CVS Health", "DHR": "Danaher",
    "GILD": "Gilead Sciences", "ISRG": "Intuitive Surgical", "MDT": "Medtronic",
    "MRK": "Merck & Co.", "MRNA": "Moderna", "REGN": "Regeneron",
    "TMO": "Thermo Fisher", "VRTX": "Vertex Pharmaceuticals",
    # استهلاك وتجزئة
    "BKNG": "Booking Holdings", "CMG": "Chipotle Mexican Grill", "DASH": "DoorDash",
    "HD": "Home Depot", "LOW": "Lowe's Companies", "LULU": "Lululemon",
    "MCD": "McDonald's", "TGT": "Target Corporation", "TJX": "TJX Companies",
    "YUM": "Yum! Brands", "EBAY": "eBay Inc.",
    # صناعة وطاقة ومواد خام
    "EMR": "Emerson Electric", "ETN": "Eaton Corporation", "FCX": "Freeport-McMoRan",
    "FDX": "FedEx Corporation", "GD": "General Dynamics", "HON": "Honeywell",
    "LIN": "Linde plc", "LMT": "Lockheed Martin", "NEM": "Newmont Corporation",
    "NOC": "Northrop Grumman", "OXY": "Occidental Petroleum", "PSX": "Phillips 66",
    "RTX": "RTX Corporation", "SLB": "SLB (Schlumberger)", "UPS": "UPS",
    "VZ": "Verizon Communications",
    # أسهم Binance الإضافية (رموزها بدون لاحقة B عند البحث بالاسم)
    "AMC": "AMC Entertainment", "GME": "GameStop",
    "EURUSD=X": "EUR/USD",
    "JPY=X": "USD/JPY",
    "GBPUSD=X": "GBP/USD",
    "^GSPC": "S&P 500",
    "^DJI": "Dow Jones",
    "^IXIC": "NASDAQ Composite",
    "^TNX": "US 10Y Treasury Yield",
    "BTC-USD": "Bitcoin USD",
    "ETH-USD": "Ethereum USD",
}

# السلع والمعادن (رموز Yahoo للعقود الآجلة)
KNOWN_COMMODITIES: dict[str, str] = {
    "GC=F": "الذهب",
    "SI=F": "الفضة",
    "CL=F": "النفط الخام",
    "NG=F": "الغاز الطبيعي",
    "BZ=F": "نفط برنت",
    "HG=F": "النحاس",
    "PL=F": "البلاتين",
    "PA=F": "البلاديوم",
    "HO=F": "وقود التدفئة",
    "RB=F": "بنزين",
    "ZC=F": "الذرة",
    "ZW=F": "القمح",
    "ZS=F": "فول الصويا",
    "KC=F": "القهوة",
    "SB=F": "السكر",
    "CT=F": "القطن",
    "CC=F": "الكاكاو",
    "LE=F": "المواشي",
    "HE=F": "الخنازير",
    "ZL=F": "زيت فول الصويا",
    "ZM=F": "كسب فول الصويا",
    "GF=F": "عجول التسمين",
    "OJ=F": "عصير البرتقال",
    "ALI=F": "الألومنيوم",
}

MARKET_NAMES: dict[str, str] = {**KNOWN_STOCKS, **KNOWN_COMMODITIES}

# رموز العملات الرقمية الشائعة -> معرّف CoinGecko (يفادي استعلام البحث)
CRYPTO_SYMBOL_MAP: dict[str, str] = {
    "btc": "bitcoin",
    "eth": "ethereum",
    "bnb": "binancecoin",
    "sol": "solana",
    "xrp": "ripple",
    "ada": "cardano",
    "doge": "dogecoin",
    "dot": "polkadot",
    "matic": "matic-network",
    "polygon": "matic-network",
    "avax": "avalanche-2",
    "link": "chainlink",
    "ltc": "litecoin",
    "trx": "tron",
    "shib": "shiba-inu",
    "uni": "uniswap",
    "atom": "cosmos",
    "xlm": "stellar",
    "etc": "ethereum-classic",
    "bch": "bitcoin-cash",
    "near": "near",
    "apt": "aptos",
    "arb": "arbitrum",
    "op": "optimism",
    "ton": "the-open-network",
    "pepe": "pepe",
    "sui": "sui",
    "icp": "internet-computer",
    "fil": "filecoin",
    "hbar": "hedera-hashgraph",
    "usdt": "tether",
    "usdc": "usd-coin",
    "kas": "kaspa",
    "kaspa": "kaspa",
    "fet": "fetch-ai",
    "tao": "bittensor",
    "pol": "polygon-ecosystem-token",
    "matic": "polygon-ecosystem-token",
    "ftm": "fantom",
    "imx": "immutable-x",
    "rune": "thorchain",
    "wld": "worldcoin-wld",
    "grt": "the-graph",
    "qnt": "quant-network",
    "mkr": "maker",
    "aave": "aave",
    "chz": "chiliz",
    "gala": "gala",
    "stx": "stacks",
    "bonk": "bonk",
    "floki": "floki",
    "vet": "vechain",
    "algo": "algorand",
    "xmr": "monero",
    "xlm": "stellar",
    "atom": "cosmos",
    "inj": "injective-protocol",
    "sei": "sei-network",
    "arb": "arbitrum",
    "op": "optimism",
    "render": "render-token",
    "ton": "the-open-network",
}

# معرّف CoinGecko -> زوج Binance (السعر اللحظي بييجي من Binance مباشرة)
BINANCE_PAIRS: dict[str, str] = {
    "bitcoin": "BTCUSDT",
    "ethereum": "ETHUSDT",
    "binancecoin": "BNBUSDT",
    "solana": "SOLUSDT",
    "ripple": "XRPUSDT",
    "usd-coin": "USDCUSDT",
    "cardano": "ADAUSDT",
    "avalanche-2": "AVAXUSDT",
    "dogecoin": "DOGEUSDT",
    "the-open-network": "TONUSDT",
    "polkadot": "DOTUSDT",
    "shiba-inu": "SHIBUSDT",
    "sui": "SUIUSDT",
    "near": "NEARUSDT",
    "chainlink": "LINKUSDT",
    "uniswap": "UNIUSDT",
    "pepe": "PEPEUSDT",
    "litecoin": "LTCUSDT",
    "aptos": "APTUSDT",
    "render-token": "RENDERUSDT",
    "fetch-ai": "FETUSDT",
    "bittensor": "TAOUSDT",
    "monero": "XMRUSDT",
    "stellar": "XLMUSDT",
    "algorand": "ALGOUSDT",
    "vechain": "VETUSDT",
    "tron": "TRXUSDT",
    "polygon-ecosystem-token": "POLUSDT",
    "fantom": "FTMUSDT",
    "arbitrum": "ARBUSDT",
    "optimism": "OPUSDT",
    "hedera-hashgraph": "HBARUSDT",
    "cosmos": "ATOMUSDT",
    "injective-protocol": "INJUSDT",
    "floki": "FLOKIUSDT",
    "bonk": "BONKUSDT",
    "sei-network": "SEIUSDT",
    "stacks": "STXUSDT",
    "filecoin": "FILUSDT",
    "maker": "MKRUSDT",
    "aave": "AAVEUSDT",
    "quant-network": "QNTUSDT",
    "the-graph": "GRTUSDT",
    "gala": "GALAUSDT",
    "chiliz": "CHZUSDT",
    "immutable-x": "IMXUSDT",
    "thorchain": "RUNEUSDT",
    "worldcoin-wld": "WLDUSDT",
    "bitcoin-cash": "BCHUSDT",
    "ethereum-classic": "ETCUSDT",
    "internet-computer": "ICPUSDT",
    "hedera": "HBARUSDT",
    "injective": "INJUSDT",
    "sei": "SEIUSDT",
    "celestia": "TIAUSDT",
    "mantle": "MNTUSDT",
    "the-open-network-ton": "TONUSDT",
}

# أزواج إضافية للعملات الجديدة والشهيرة (السعر اللحظي من Binance).
# أي زوج غير متاح على Binance بيرجع تلقائياً لـ CoinGecko من غير ما يعطّل الباقي.
BINANCE_PAIRS.update({
    "bitcoin-cash": "BCHUSDT", "ethereum-classic": "ETCUSDT", "internet-computer": "ICPUSDT",
    "theta-token": "THETAUSDT", "eos": "EOSUSDT", "tezos": "XTZUSDT", "neo": "NEOUSDT",
    "iota": "IOTAUSDT", "kava": "KAVAUSDT", "zilliqa": "ZILUSDT", "enjincoin": "ENJUSDT",
    "basic-attention-token": "BATUSDT", "decentraland": "MANAUSDT", "the-sandbox": "SANDUSDT",
    "axie-infinity": "AXSUSDT", "zcash": "ZECUSDT", "dash": "DASHUSDT",
    "compound-governance-token": "COMPUSDT", "curve-dao-token": "CRVUSDT",
    "synthetix-network-token": "SNXUSDT", "yearn-finance": "YFIUSDT", "sushi": "SUSHIUSDT",
    "pancakeswap-token": "CAKEUSDT", "1inch": "1INCHUSDT", "band-protocol": "BANDUSDT",
    "api3": "API3USDT", "uma": "UMAUSDT", "lido-dao": "LDOUSDT", "rocket-pool": "RPLUSDT",
    "blur": "BLURUSDT", "pendle": "PENDLEUSDT", "gmx": "GMXUSDT", "dydx": "DYDXUSDT",
    "hyperliquid": "HYPEUSDT", "akash-network": "AKTUSDT", "arweave": "ARUSDT",
    "helium": "HNTUSDT", "iotex": "IOTXUSDT", "ocean-protocol": "OCEANUSDT",
    "singularitynet": "AGIXUSDT", "ondo-finance": "ONDOUSDT", "ethena": "ENAUSDT",
    "jito-governance-token": "JTOUSDT", "jupiter-exchange-solana": "JUPUSDT",
    "pyth-network": "PYTHUSDT", "wormhole": "WUSDT", "starknet": "STRKUSDT",
    "zetachain": "ZETAUSDT", "dymension": "DYMUSDT", "altlayer": "ALTUSDT",
    "manta-network": "MANTAUSDT", "pixel": "PIXELUSDT", "portal": "PORTALUSDT",
    "aevo": "AEVOUSDT", "ether-fi": "ETHFIUSDT", "renzo": "REZUSDT",
    "omni-network": "OMNIUSDT", "saga-2": "SAGAUSDT", "tensor": "TNSRUSDT",
    "dogwifcoin": "WIFUSDT", "book-of-meme": "BOMEUSDT", "memecoin": "MEMEUSDT",
    "first-digital-usd": "FDUSDUSDT", "dai": "DAIUSDT",
    # دفعة إضافية (كلها مفحوصة على Binance بحالة TRADING)
    "apecoin": "APEUSDT", "ethereum-name-service": "ENSUSDT", "ravencoin": "RVNUSDT",
    "siacoin": "SCUSDT", "nervos-network": "CKBUSDT", "oasis-network": "ROSEUSDT",
    "tellor": "TRBUSDT", "space-id": "IDUSDT", "liquity": "LQTYUSDT",
    "ssv-network": "SSVUSDT", "raydium": "RAYUSDT", "ordinals": "ORDIUSDT",
    "1000sats": "1000SATSUSDT", "neiro": "NEIROUSDT", "act-i": "ACTUSDT",
    "turbo": "TURBOUSDT", "notcoin": "NOTUSDT", "beam-2": "BEAMXUSDT",
    "eigenlayer": "EIGENUSDT", "scroll": "SCRUSDT", "zksync": "ZKUSDT",
    "layerzero": "ZROUSDT", "lista-dao": "LISTAUSDT", "io-net": "IOUSDT",
    "dogs": "DOGSUSDT", "hamster-kombat": "HMSTRUSDT", "xai-blockchain": "XAIUSDT",
    "solayer": "LAYERUSDT", "berachain": "BERAUSDT", "movement": "MOVEUSDT",
    "magic": "MAGICUSDT", "arkham": "ARKMUSDT", "mask-network": "MASKUSDT",
    "moonbeam": "GLMRUSDT", "celer-network": "CELRUSDT", "coti": "COTIUSDT",
    "civic": "CVCUSDT", "dia": "DIAUSDT", "skale": "SKLUSDT",
    "numeraire": "NMRUSDT", "kyber-network-crystal": "KNCUSDT", "bancor": "BNTUSDT",
    "dodo": "DODOUSDT", "celo": "CELOUSDT", "trust-wallet-token": "TWTUSDT",
    "safe-pal": "SFPUSDT", "venus": "XVSUSDT", "santos-fc-fan-token": "SANTOSUSDT",
    "amp-token": "AMPUSDT", "audius": "AUDIOUSDT", "coin98": "C98USDT",
    "osmosis": "OSMOUSDT", "spell-token": "SPELLUSDT", "lisk": "LSKUSDT",
    "astar": "ASTRUSDT", "holotoken": "HOTUSDT", "harmony": "ONEUSDT",
    "ontology": "ONTUSDT", "wax": "WAXPUSDT", "decred": "DCRUSDT",
    "digibyte": "DGBUSDT", "wrapped-bitcoin": "WBTCUSDT", "golem": "GLMUSDT",
    "superfarm": "SUPERUSDT", "bella-protocol": "BELUSDT",
    "alpine-f1-team-fan-token": "ALPINEUSDT", "ac-milan-fan-token": "ACMUSDT",
    "juventus-fan-token": "JUVUSDT", "paris-saint-germain-fan-token": "PSGUSDT",
    "og-fan-token": "OGUSDT", "as-roma-fan-token": "ASRUSDT", "city-coin": "CITYUSDT",
})

# ------------------------------------------------------------------
# أسهم حقيقية مُرمّزة على Binance (xStocks) — نفس أسهم السوق الأمريكي،
# سعر لحظي بالـ USDT وشموع من Binance زي العملات بالظبط.
# الرمز ده (AAPLB) بيتمي عن رمز Yahoo (AAPL) عشان يقدروا يظهروا مع بعض.
# ------------------------------------------------------------------
BINANCE_STOCK_PAIRS: dict[str, str] = {
    "AAPLB": "AAPLBUSDT",
    "TSLAB": "TSLABUSDT",
    "NVDAB": "NVDABUSDT",
    "MSFTB": "MSFTBUSDT",
    "GOOGLB": "GOOGLBUSDT",
    "AMZNB": "AMZNBUSDT",
    "METAB": "METABUSDT",
    "COINB": "COINBUSDT",
    "MSTRB": "MSTRBUSDT",
    "HOODB": "HOODBUSDT",
    "NFLXB": "NFLXBUSDT",
    "AMDB": "AMDBUSDT",
    "INTCB": "INTCBUSDT",
    "ORCLB": "ORCLBUSDT",
    "CRMB": "CRMBUSDT",
    "PLTRB": "PLTRBUSDT",
    "BABAB": "BABABUSDT",
    "PYPLB": "PYPLBUSDT",
    "QQQB": "QQQBUSDT",
    "SPYB": "SPYBUSDT",
    "ADBEB": "ADBEBUSDT",
    "AVGOB": "AVGOBUSDT",
    "QCOMB": "QCOMBUSDT",
    "TSMB": "TSMBUSDT",
    "IBMB": "IBMBUSDT",
    "GSB": "GSBUSDT",
    "LLYB": "LLYBUSDT",
    "MUB": "MUBUSDT",
    "SMCIB": "SMCIBUSDT",
    "ARMB": "ARMBUSDT",
    "AMCB": "AMCBUSDT",
    "GMEB": "GMEBUSDT",
    "ZMB": "ZMBUSDT",
}


def binance_stock_name(symbol: str) -> str:
    """اسم الشركة من رمز Yahoo المقابل (AAPLB → Apple Inc.)."""
    base = str(symbol).upper()
    if base.endswith("B"):
        base = base[:-1]
    return MARKET_NAMES.get(base, base)


def is_binance_stock(symbol: str) -> bool:
    """السهم ده بيتسعر لحظياً من Binance ولا من Yahoo؟"""
    return str(symbol).upper() in BINANCE_STOCK_PAIRS

# أسماء ورموز العملات (ثابتة عشان تظهر فوراً وبنفس الترتيب المطلوب)
CRYPTO_NAMES: dict[str, tuple[str, str]] = {
    "bitcoin": ("Bitcoin", "BTC"),
    "ethereum": ("Ethereum", "ETH"),
    "tether": ("Tether", "USDT"),
    "binancecoin": ("BNB", "BNB"),
    "solana": ("Solana", "SOL"),
    "ripple": ("XRP", "XRP"),
    "usd-coin": ("USDC", "USDC"),
    "cardano": ("Cardano", "ADA"),
    "avalanche-2": ("Avalanche", "AVAX"),
    "dogecoin": ("Dogecoin", "DOGE"),
    "the-open-network": ("Toncoin", "TON"),
    "polkadot": ("Polkadot", "DOT"),
    "shiba-inu": ("Shiba Inu", "SHIB"),
    "sui": ("Sui", "SUI"),
    "near": ("NEAR Protocol", "NEAR"),
    "chainlink": ("Chainlink", "LINK"),
    "uniswap": ("Uniswap", "UNI"),
    "pepe": ("Pepe", "PEPE"),
    "litecoin": ("Litecoin", "LTC"),
    "aptos": ("Aptos", "APT"),
    "render-token": ("Render", "RENDER"),
    "fetch-ai": ("Artificial Superintelligence", "FET"),
    "bittensor": ("Bittensor", "TAO"),
    "kaspa": ("Kaspa", "KAS"),
    "monero": ("Monero", "XMR"),
    "stellar": ("Stellar", "XLM"),
    "algorand": ("Algorand", "ALGO"),
    "vechain": ("VeChain", "VET"),
    "tron": ("TRON", "TRX"),
    "polygon-ecosystem-token": ("Polygon", "POL"),
    "fantom": ("Fantom", "FTM"),
    "arbitrum": ("Arbitrum", "ARB"),
    "optimism": ("Optimism", "OP"),
    "hedera-hashgraph": ("Hedera", "HBAR"),
    "cosmos": ("Cosmos", "ATOM"),
    "injective-protocol": ("Injective", "INJ"),
    "floki": ("FLOKI", "FLOKI"),
    "bonk": ("Bonk", "BONK"),
    "sei-network": ("Sei", "SEI"),
    "stacks": ("Stacks", "STX"),
    "filecoin": ("Filecoin", "FIL"),
    "maker": ("Maker", "MKR"),
    "aave": ("Aave", "AAVE"),
    "quant-network": ("Quant", "QNT"),
    "the-graph": ("The Graph", "GRT"),
    "gala": ("Gala", "GALA"),
    "chiliz": ("Chiliz", "CHZ"),
    "immutable-x": ("Immutable", "IMX"),
    "thorchain": ("THORChain", "RUNE"),
    "worldcoin-wld": ("Worldcoin", "WLD"),
    "bitcoin-cash": ("Bitcoin Cash", "BCH"),
    "ethereum-classic": ("Ethereum Classic", "ETC"),
    "internet-computer": ("Internet Computer", "ICP"),
    "celestia": ("Celestia", "TIA"),
    "mantle": ("Mantle", "MNT"),
    "portal": ("Portal", "PORTAL"),
}


class ProviderError(RuntimeError):
    """خطأ في جلب البيانات من مزوّد خارجي."""


@dataclass
class Quote:
    """سعر أصل واحد بصيغة موحّدة للواجهة."""

    kind: str  # stock | crypto
    symbol: str
    name: str
    price: float
    currency: str = "USD"
    prev_close: float | None = None
    change: float | None = None
    change_pct: float | None = None
    low: float | None = None
    high: float | None = None
    volume: float | None = None  # حجم التداول 24س (بوحدة الأصل الأساسي)
    quote_volume: float | None = None  # حجم التداول 24س (بوحدة التسعير USDT)
    spark: list[float] = field(default_factory=list)
    image: str | None = None
    exchange: str | None = None
    market_state: str | None = None
    source: str = ""
    quote_ts: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        change = self.change
        change_pct = self.change_pct
        if change is None and self.prev_close:
            change = self.price - self.prev_close
        if change_pct is None and self.prev_close:
            change_pct = (self.price - self.prev_close) / self.prev_close * 100 if self.prev_close else None
        return {
            "kind": self.kind,
            "symbol": self.symbol,
            "name": self.name,
            "price": round(float(self.price), 8),
            "currency": self.currency,
            "prev_close": round(float(self.prev_close), 8) if self.prev_close else None,
            "change": round(float(change), 8) if change is not None else None,
            "change_pct": round(float(change_pct), 4) if change_pct is not None else None,
            "low": round(float(self.low), 8) if self.low else None,
            "high": round(float(self.high), 8) if self.high else None,
            "volume": round(float(self.volume), 8) if self.volume else None,
            "quote_volume": round(float(self.quote_volume), 2) if self.quote_volume else None,
            "spark": [round(float(v), 8) for v in self.spark],
            "image": self.image,
            "exchange": self.exchange,
            "market_state": self.market_state,
            "source": self.source,
            "quote_ts": self.quote_ts,
        }


# ---------------------------------------------------------------------------
# أدوات مساعدة
# ---------------------------------------------------------------------------
_SESSION = requests.Session()
_SESSION.headers.update({"User-Agent": USER_AGENT})


def _get(url: str, params: dict[str, Any] | None = None, headers: dict[str, str] | None = None) -> requests.Response:
    try:
        response = _SESSION.get(url, params=params, headers=headers, timeout=HTTP_TIMEOUT)
    except requests.RequestException as exc:
        raise ProviderError(f"تعذّر الوصول للشبكة: {exc.__class__.__name__}") from exc
    if response.status_code == 429:
        raise ProviderError("تجاوزنا حد الطلبات المسموح (Rate limit)، جرّب بعد شوية")
    if response.status_code >= 400:
        raise ProviderError(f"الخدمة ردّت بخطأ {response.status_code}")
    return response


def _clean_series(values: Iterable[Any]) -> list[float]:
    out: list[float] = []
    for value in values:
        try:
            number = float(value)
        except (TypeError, ValueError):
            continue
        if number != number or number in (float("inf"), float("-inf")):  # NaN / inf
            continue
        out.append(number)
    return out


def _downsample(values: Sequence[float], limit: int = SPARK_POINTS) -> list[float]:
    """تقليل عدد نقاط الرسم مع الحفاظ على شكل المنحنى (وأول/آخر نقطة)."""
    if len(values) <= limit:
        return [float(v) for v in values]
    step = (len(values) - 1) / (limit - 1)
    return [float(values[round(i * step)]) for i in range(limit)]


def _pct(price: float | None, prev: float | None) -> float | None:
    if not price or not prev:
        return None
    return (price - prev) / prev * 100


# ---------------------------------------------------------------------------
# yfinance (تحميل كسول: السيرفر يشتغل فوراً حتى لو المكتبة بطيئة/غير موجودة)
# ---------------------------------------------------------------------------
_YF: Any = None
_YF_TRIED = False
_YF_LOCK = threading.Lock()


def yfinance_module() -> Any:
    global _YF, _YF_TRIED
    if _YF_TRIED:
        return _YF
    with _YF_LOCK:
        if _YF_TRIED:
            return _YF
        _YF_TRIED = True
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                import yfinance as yf  # type: ignore

            try:  # حفظ كاش yfinance داخل المشروع بدل مجلد المستخدم
                CACHE_DIR.mkdir(parents=True, exist_ok=True)
                yf.set_tz_cache_location(str(CACHE_DIR / "yf"))
            except Exception:  # pragma: no cover - إصدارات قديمة
                pass
            _YF = yf
            log.info("yfinance متاح وجاهز للاستخدام")
        except Exception as exc:  # pragma: no cover
            log.warning("yfinance غير متاح (%s) — سنستخدم Yahoo HTTP API مباشرة", exc)
            _YF = None
    return _YF


# ---------------------------------------------------------------------------
# الأسهم
# ---------------------------------------------------------------------------
def normalize_stock_symbol(raw: str) -> str:
    symbol = (raw or "").strip().upper()
    if not symbol:
        raise ValueError("اكتب رمز السهم أولاً")
    if not STOCK_SYMBOL_RE.match(symbol):
        raise ValueError("رمز السهم غير صالح (حروف إنجليزية وأرقام فقط، مثال: AAPL)")
    return symbol


def fetch_stock(symbol: str) -> Quote:
    """جلب سعر سهم واحد: Yahoo Chart API (سريع وبيانات كاملة) ثم yfinance كخطة بديلة."""
    symbol = normalize_stock_symbol(symbol)
    errors: list[str] = []

    try:
        return _stock_via_yahoo(symbol)
    except Exception as exc:
        errors.append(f"yahoo: {exc}")
        log.debug("مسار Yahoo HTTP فشل في %s: %s", symbol, exc)

    if yfinance_module() is not None:
        try:
            return _stock_via_yfinance(symbol)
        except Exception as exc:
            errors.append(f"yfinance: {exc}")
            log.debug("yfinance فشل في %s: %s", symbol, exc)

    raise ProviderError(f"تعذّر جلب بيانات {symbol} — " + " | ".join(errors))


def _stock_via_yfinance(symbol: str) -> Quote:
    yf = yfinance_module()
    if yf is None:
        raise ProviderError("yfinance غير مثبّت")

    ticker = yf.Ticker(symbol)
    try:
        history = ticker.history(period="1mo", interval="1d", auto_adjust=False, timeout=12)
    except TypeError:  # إصدارات لا تدعم timeout
        history = ticker.history(period="1mo", interval="1d", auto_adjust=False)

    closes: list[float] = []
    if history is not None and not getattr(history, "empty", True) and "Close" in history:
        closes = _clean_series(history["Close"].tolist())
    if not closes:
        raise ProviderError("لا توجد بيانات تاريخية")

    price = closes[-1]
    prev_close = closes[-2] if len(closes) > 1 else None
    low = min(closes[-10:]) if len(closes) >= 2 else None
    high = max(closes[-10:]) if len(closes) >= 2 else None
    currency = "USD"

    try:
        fast = ticker.fast_info
        last = _safe_float(getattr(fast, "last_price", None))
        prev = _safe_float(getattr(fast, "previous_close", None))
        day_low = _safe_float(getattr(fast, "day_low", None))
        day_high = _safe_float(getattr(fast, "day_high", None))
        if last:
            price = last
        if prev:
            prev_close = prev
        if day_low:
            low = day_low
        if day_high:
            high = day_high
        currency = str(getattr(fast, "currency", None) or "USD").upper()
    except Exception:
        pass

    name = MARKET_NAMES.get(symbol) or resolve_stock_name(symbol, ticker=ticker)
    spark = _downsample(closes + ([price] if price != closes[-1] else []))
    return Quote(
        kind=kind_for_symbol(symbol),
        symbol=symbol,
        name=name,
        price=price,
        currency=currency,
        prev_close=prev_close,
        change=(price - prev_close) if prev_close else None,
        change_pct=_pct(price, prev_close),
        low=low,
        high=high,
        spark=spark,
        exchange=getattr(getattr(ticker, "fast_info", None), "exchange", None),
        source="yfinance",
    )


def _stock_via_yahoo(symbol: str) -> Quote:
    params = {"range": "1mo", "interval": "1d", "includePrePost": "false"}
    response = _get(YAHOO_CHART_URL.format(symbol=requests.utils.quote(symbol, safe="^=-.")),
                    params=params, headers=YAHOO_HEADERS)
    payload = response.json() or {}
    chart = payload.get("chart") or {}
    if chart.get("error"):
        message = (chart["error"] or {}).get("description") or "رمز غير معروف"
        raise ProviderError(message)
    results = chart.get("result") or []
    if not results:
        raise ProviderError("لا توجد نتائج")

    result = results[0]
    meta = result.get("meta") or {}
    quotes = ((result.get("indicators") or {}).get("quote") or [{}])[0]
    closes = _clean_series(quotes.get("close") or [])

    price = _safe_float(meta.get("regularMarketPrice"))
    # close الأخير = سعر اليوم، وقبله = إغلاق الجلسة السابقة (تغيّر يومي صحيح)
    prev_close = None
    if len(closes) >= 2:
        prev_close = closes[-2]
    prev_close = prev_close or _safe_float(meta.get("previousClose"))
    if price is None:
        price = closes[-1] if closes else None
    if price is None:
        raise ProviderError("السعر غير متاح حالياً")

    lows = _clean_series(quotes.get("low") or [])
    highs = _clean_series(quotes.get("high") or [])
    last_low = lows[-1] if lows else None
    last_high = highs[-1] if highs else None
    day_low = _safe_float(meta.get("regularMarketDayLow")) or last_low
    day_high = _safe_float(meta.get("regularMarketDayHigh")) or last_high
    if day_low and day_high and day_low > day_high:
        day_low, day_high = day_high, day_low
    stock_kind = kind_for_symbol(symbol)
    name = friendly_name(
        stock_kind, symbol, MARKET_NAMES.get(symbol) or meta.get("longName") or meta.get("shortName")
    )

    return Quote(
        kind=stock_kind,
        symbol=symbol,
        name=str(name),
        price=price,
        currency=str(meta.get("currency") or "USD").upper(),
        prev_close=prev_close,
        change=(price - prev_close) if prev_close else None,
        change_pct=_pct(price, prev_close),
        low=day_low,
        high=day_high,
        spark=_downsample(closes + ([price] if closes and price != closes[-1] else [])),
        exchange=meta.get("fullExchangeName") or meta.get("exchangeName"),
        market_state=meta.get("marketState"),
        source="yahoo",
    )


def _safe_float(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return number


# --- أسهم وسلع: طلبات Yahoo مجمّعة (20 رمز كحد أقصى للطلب) -----------------
_detail_cache: dict[str, dict[str, Any]] = {}
_detail_lock = threading.Lock()
_detail_pool: ThreadPoolExecutor | None = None
_detail_pool_lock = threading.Lock()

YAHOO_SPARK_CHUNK = 20


def kind_for_symbol(symbol: str) -> str:
    """تصنيف الرمز: سلعة/معدن ولا سهم."""
    return "commodity" if symbol in KNOWN_COMMODITIES or symbol.endswith("=F") else "stock"


def friendly_name(kind: str, symbol: str, candidate: Any = None) -> str:
    """اسم عرض لا يكرر الرمز أبداً: الاسم الحقيقي، وإلا اسم معروف، وإلا «الرمز · التصنيف»."""
    sym = str(symbol or "").strip()
    key = sym.upper()
    base = key.replace("=F", "") or key
    text = str(candidate or "").strip()
    if text and text.upper() not in {key, base}:
        return text
    if kind == "crypto":
        # العملات بتتحل من جداولها الخاصة بس — أسماء الأسهم لا تصلح لها (DASH ≠ DoorDash)
        known = CRYPTO_NAMES.get(sym.lower())
        if known:
            return known[0]
        meta = _coingecko_cache.get(sym) or {}
        for value in (meta.get("name"), (_load_persisted_meta().get(sym) or {}).get("name")):
            value = str(value or "").strip()
            if value and value.upper() not in {key, base}:
                return value
        return f"{base} · عملة رقمية"
    mapped = MARKET_NAMES.get(key) or MARKET_NAMES.get(base)
    if mapped and mapped.upper() not in {key, base}:
        return mapped
    label = {"crypto": "عملة رقمية", "commodity": "سلعة", "stock": "سهم"}.get(kind, "أصل")
    return f"{base} · {label}"


def _get_detail_pool() -> ThreadPoolExecutor:
    global _detail_pool
    with _detail_pool_lock:
        if _detail_pool is None:
            _detail_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="details")
        return _detail_pool


def warm_stock_details(symbols: Sequence[str], limit: int = 6) -> bool:
    """تحديث تفاصيل دفعة صغيرة (اسم/عملة/نطاق اليوم) من غير تعطيل حلقة الأسعار.

    يرجّع True لو لسه فيه رموز محتاجة تحديث.
    """
    now = time.time()
    with _detail_lock:
        pending = [
            symbol
            for symbol in symbols
            if symbol not in _detail_cache or now - _detail_cache[symbol].get("ts", 0) > DETAIL_TTL
        ]
    if not pending:
        return False

    batch = pending[:limit]
    pool = _get_detail_pool()
    futures = {pool.submit(_stock_via_yahoo, symbol): symbol for symbol in batch}
    done, _ = wait_futures(futures, timeout=20)
    for future in done:
        symbol = futures[future]
        try:
            quote = future.result()
        except Exception as exc:
            log.debug("تفاصيل %s غير متاحة: %s", symbol, exc)
            with _detail_lock:
                _detail_cache.setdefault(symbol, {"ts": now})
            continue
        with _detail_lock:
            _detail_cache[symbol] = {
                "name": quote.name,
                "currency": quote.currency,
                "exchange": quote.exchange,
                "low": quote.low,
                "high": quote.high,
                "market_state": quote.market_state,
                "ts": time.time(),
            }
    return len(pending) > len(batch)


def fetch_stocks(symbols: Sequence[str]) -> dict[str, Quote]:
    """أسعار الأسهم والسلع في طلبات Yahoo مجمّعة، مع مسار بديل لكل رمز عند الحاجة."""
    wanted = [normalize_stock_symbol(symbol) for symbol in symbols]
    if not wanted:
        return {}

    errors: list[str] = []
    quotes: dict[str, Quote] = {}

    try:
        quotes.update(_stocks_via_spark(wanted))
    except Exception as exc:
        errors.append(f"spark: {exc}")
        log.debug("Yahoo spark فشل: %s", exc)

    missing = [item for item in wanted if item not in quotes]
    if missing:
        pool = _get_detail_pool()
        futures = {pool.submit(fetch_stock, symbol): symbol for symbol in missing}
        done, _ = wait_futures(futures, timeout=25)
        for future in done:
            symbol = futures[future]
            try:
                quotes[symbol] = future.result()
            except Exception as exc:
                errors.append(f"{symbol}: {exc}")

    if not quotes:
        raise ProviderError("تعذّر جلب أسعار الأسهم — " + " | ".join(errors))
    return quotes


def _stocks_via_spark(symbols: Sequence[str]) -> dict[str, Quote]:
    """Yahoo بيرفض أكتر من 20 رمز في الطلب الواحد، فبنقسّم وننفّذ بالتوازي."""
    chunks = [symbols[index : index + YAHOO_SPARK_CHUNK] for index in range(0, len(symbols), YAHOO_SPARK_CHUNK)]
    quotes: dict[str, Quote] = {}

    if len(chunks) == 1:
        quotes.update(_spark_chunk(chunks[0]))
    else:
        with ThreadPoolExecutor(max_workers=min(4, len(chunks)), thread_name_prefix="spark") as pool:
            futures = [pool.submit(_spark_chunk, chunk) for chunk in chunks]
            for future in futures:
                try:
                    quotes.update(future.result())
                except Exception as exc:
                    log.debug("دفعة spark فشلت: %s", exc)

    if not quotes:
        raise ProviderError("مفيش بيانات من Yahoo")
    return quotes


def _spark_chunk(symbols: Sequence[str]) -> dict[str, Quote]:
    response = _get(
        YAHOO_SPARK_URL,
        params={
            "symbols": ",".join(symbols),
            "range": "1mo",
            "interval": "1d",
            "includePrePost": "false",
        },
        headers=YAHOO_HEADERS,
    )
    payload = response.json() or {}
    if not isinstance(payload, dict):
        raise ProviderError("رد غير متوقع من Yahoo")

    quotes: dict[str, Quote] = {}
    for symbol in symbols:
        row = payload.get(symbol)
        if not isinstance(row, dict):
            continue
        closes = _clean_series(row.get("close") or [])
        if not closes:
            continue

        price = closes[-1]
        if not price:
            price = _safe_float(row.get("fulldayPrice"))
        if not price:
            continue

        # إغلاق الجلسة السابقة = الشمعة قبل الأخيرة (بيضمن اتساق السعر مع نسبة التغيير)
        prev_close = closes[-2] if len(closes) >= 2 else _safe_float(row.get("previousClose"))
        if prev_close is None:
            daily_change = _safe_float(row.get("fulldayChange"))
            if daily_change is not None:
                prev_close = price - daily_change

        details = _detail_cache.get(symbol) or {}
        quotes[symbol] = Quote(
            kind=kind_for_symbol(symbol),
            symbol=symbol,
            name=details.get("name") or MARKET_NAMES.get(symbol, symbol),
            price=price,
            currency=details.get("currency") or "USD",
            prev_close=prev_close,
            change=(price - prev_close) if prev_close else None,
            change_pct=_pct(price, prev_close),
            low=details.get("low"),
            high=details.get("high"),
            spark=_downsample(closes + ([price] if price != closes[-1] else [])),
            exchange=details.get("exchange"),
            market_state=details.get("market_state"),
            source="yahoo-spark",
        )

    if not quotes:
        raise ProviderError("مفيش بيانات للرموز دي")
    return quotes


# --- أسماء الأسهم: قاموس محلي + كاش على القرص + استعلام محدود المدة ----------
_NAMES_LOCK = threading.Lock()
_NAMES: dict[str, str] | None = None
_NAME_INFLIGHT: set[str] = set()


def _load_names() -> dict[str, str]:
    global _NAMES
    with _NAMES_LOCK:
        if _NAMES is None:
            try:
                _NAMES = json.loads(META_FILE.read_text(encoding="utf-8")).get("stocks", {})
            except (OSError, ValueError):
                _NAMES = {}
        return _NAMES


def _save_names() -> None:
    names = _load_names()
    try:
        META_FILE.parent.mkdir(parents=True, exist_ok=True)
        META_FILE.write_text(json.dumps({"stocks": names}, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError:
        pass


def resolve_stock_name(symbol: str, ticker: Any = None) -> str:
    """اسم الشركة بدون تعطيل التحديث: أفضل جهد مع مهلة قصيرة جداً."""
    if symbol in KNOWN_STOCKS:
        return KNOWN_STOCKS[symbol]
    names = _load_names()
    if symbol in names:
        return names[symbol]

    key = symbol
    with _NAMES_LOCK:
        if key in _NAME_INFLIGHT:
            return symbol
        _NAME_INFLIGHT.add(key)

    box: dict[str, str] = {}

    def _worker() -> None:
        try:
            if ticker is not None:
                info = ticker.info or {}
            else:
                yf = yfinance_module()
                info = (yf.Ticker(symbol).info or {}) if yf else {}
            label = info.get("longName") or info.get("shortName") or ""
            if label:
                box["name"] = str(label)
        except Exception:
            pass

    thread = threading.Thread(target=_worker, name=f"name-{symbol}", daemon=True)
    thread.start()
    thread.join(3.0)

    with _NAMES_LOCK:
        _NAME_INFLIGHT.discard(key)
    name = box.get("name")
    if name:
        with _NAMES_LOCK:
            names[symbol] = name
        _save_names()
        return name
    return symbol


# ---------------------------------------------------------------------------
# العملات الرقمية
# ---------------------------------------------------------------------------
def normalize_crypto_id(raw: str) -> str:
    value = (raw or "").strip().lower()
    if not value:
        raise ValueError("اكتب اسم العملة أو رمزها")
    if not CRYPTO_ID_RE.match(value):
        raise ValueError("اسم العملة غير صالح (حروف إنجليزية صغيرة وأرقام، مثال: bitcoin)")
    return CRYPTO_SYMBOL_MAP.get(value, value)


# كاش ميتاداتا CoinGecko (الاسم/الصورة) — طلب واحد كل 30 دقيقة
_coingecko_cache: dict[str, dict[str, Any]] = {}
_coingecko_lock = threading.Lock()
_coingecko_last_call = 0.0
_coingecko_backoff_until = 0.0
COINGECKO_MIN_GAP = 12.0
COINGECKO_META_TTL = 1800.0

# ميتاداتا محفوظة على القرص: الأيقونات والأسماء بتفضل موجودة حتى لو CoinGecko rate-limit
_persisted_meta: dict[str, dict[str, Any]] | None = None
_persisted_lock = threading.RLock()
_persisted_dirty = False

# رسوم العملات من Binance klines (مستقلة عن CoinGecko تماماً)
_klines_cache: dict[str, tuple[list[float], float]] = {}
_klines_lock = threading.Lock()
KLINES_TTL = 300.0

# أزواج Binance اللي رجّعت خطأ (اتشالت مؤقتاً) عشان ما نكسرش الطلب كل مرة
_bad_pairs: dict[str, float] = {}
BAD_PAIR_TTL = 3600.0
# Binance بيمنع سيرفرات استضافة كتير جغرافياً (HTTP 451). بنقفل عليه فترة قصيرة
# عشان مانبعتش طلبات مرفوضة كل ثانية، وبنطبع تحذير واحد بس في اللوج.
BINANCE_BLOCK_SECONDS = 900.0
_binance_blocked_until = 0.0

# كاش الأسعار الناجحة آخر مرة (ذاكرة السيرفر) — بيغطي فترات فشل كل المصادر
# عشان الأسعار ما تختفيش ولا تتحول لـ«بيانات قديمة» من أول دورة فاشلة.
_crypto_live_cache: dict[str, tuple[Quote, float]] = {}
_crypto_cache_lock = threading.Lock()
CRYPTO_CACHE_TTL = 180.0  # نستخدم آخر سعر محفوظ لحد 3 دقايق لو كل المصادر فشلت

# كاش لقطات تيكر المصادر البديلة (كلها في طلب واحد) — نمنع ضرب المزوّد كل دورة
_spot_snapshot_cache: dict[str, tuple[dict[str, dict[str, Any]], float]] = {}
SPOT_SNAPSHOT_TTL = 5.0


def _load_persisted_meta() -> dict[str, dict[str, Any]]:
    global _persisted_meta
    with _persisted_lock:
        if _persisted_meta is None:
            try:
                raw = json.loads(CRYPTO_META_FILE.read_text(encoding="utf-8"))
                _persisted_meta = raw if isinstance(raw, dict) else {}
            except (OSError, ValueError):
                _persisted_meta = {}
        return _persisted_meta


def _save_persisted_meta() -> None:
    global _persisted_dirty
    with _persisted_lock:
        if not _persisted_dirty or _persisted_meta is None:
            return
        try:
            CRYPTO_META_FILE.parent.mkdir(parents=True, exist_ok=True)
            CRYPTO_META_FILE.write_text(
                json.dumps(_persisted_meta, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            _persisted_dirty = False
        except OSError as exc:
            log.debug("تعذّر حفظ ميتاداتا العملات: %s", exc)


def _remember_meta(coin_id: str, entry: dict[str, Any]) -> None:
    """حفظ الاسم/الرمز/الأيقونة على القرص عشان تفضل موجودة بعد إعادة التشغيل."""
    global _persisted_dirty
    if not entry.get("image"):
        return
    with _persisted_lock:
        data = _load_persisted_meta()
        current = data.get(coin_id) or {}
        if current.get("image") == entry["image"] and current.get("name") == entry.get("name"):
            return
        data[coin_id] = {
            "name": entry.get("name") or current.get("name") or "",
            "symbol": entry.get("symbol") or current.get("symbol") or "",
            "image": entry["image"],
        }
        _persisted_dirty = True


def _fetch_klines(pair: str) -> list[float]:
    response = _get(
        BINANCE_KLINES,
        params={"symbol": pair, "interval": "1h", "limit": "48"},
        headers=BINANCE_HEADERS,
    )
    rows = response.json()
    if not isinstance(rows, list):
        raise ProviderError("رد غير متوقع من Binance klines")
    closes = _clean_series([row[4] for row in rows if isinstance(row, list) and len(row) > 4])
    spark = _downsample(closes)
    with _klines_lock:
        _klines_cache[pair] = (spark, time.time())
    return spark


def _cached_sparks(pairs: dict[str, str]) -> dict[str, list[float]]:
    """الرسوم المتاحة في الكاش بس (من غير أي طلب شبكة — عشان السعر ما يتأخرش)."""
    with _klines_lock:
        return {
            coin_id: _klines_cache[pair][0]
            for coin_id, pair in pairs.items()
            if pair in _klines_cache and _klines_cache[pair][0]
        }


def warm_crypto_sparks(pairs: dict[str, str], limit: int = 4) -> bool:
    """تحميل رسوم دفعة صغيرة كل مرة (في الخلفية) بدون تعطيل تحديث الأسعار."""
    now = time.time()
    with _klines_lock:
        pending = [
            (coin_id, pair)
            for coin_id, pair in pairs.items()
            if not (_klines_cache.get(pair) and now - _klines_cache[pair][1] < KLINES_TTL)
        ]
    if not pending:
        return False

    for _, pair in pending[:limit]:
        try:
            _fetch_klines(pair)
        except Exception as exc:
            log.debug("klines %s فشلت: %s", pair, exc)
            with _klines_lock:
                _klines_cache[pair] = ([], now)
    return len(pending) > limit


def fetch_crypto(ids: Sequence[str]) -> dict[str, Quote]:
    """أسعار العملات بتعدد مصادر: Binance (أساسي) → OKX → Bybit → CoinGecko،
    مع كاش آخر سعر ناجح عشان التحديث ما يتوقفش ولا يتحوّل لـ«بيانات قديمة» فجأة."""
    wanted: list[str] = []
    for item in ids:
        coin_id = normalize_crypto_id(item)
        if coin_id not in wanted:
            wanted.append(coin_id)
    if not wanted:
        return {}

    # الميتاداتا (الاسم/الصورة) مش شرط للسعر — نجيبها بس لو ناقصة
    _ensure_crypto_meta(wanted)

    quotes: dict[str, Quote] = {}
    errors: list[str] = []
    # كل عملة ليها زوج Binance (حتى اللي مش في الخريطة الثابتة) عشان السعر والرسم يبقوا لحظيين
    pairs: dict[str, str] = {}
    for coin_id in wanted:
        pair = crypto_pair(coin_id)
        if pair:
            pairs[coin_id] = pair
    sparks = _cached_sparks(pairs) if pairs else {}

    # 1) Binance — المصدر الأساسي السريع
    if pairs:
        try:
            quotes.update(_crypto_via_binance(pairs))
        except Exception as exc:
            errors.append(f"binance: {exc}")
            log.debug("Binance فشل (%s) — هنروح لـ OKX", exc)

    # 2) OKX — أول مصدر بديل لكل العملات الناقصة
    missing_pairs = {cid: pair for cid, pair in pairs.items() if cid not in quotes}
    if missing_pairs:
        try:
            quotes.update(_crypto_via_okx(missing_pairs, sparks))
        except Exception as exc:
            errors.append(f"okx: {exc}")
            log.debug("OKX فشل (%s) — هنروح لـ Bybit", exc)

    # 3) Bybit — مصدر بديل تاني
    missing_pairs = {cid: pair for cid, pair in pairs.items() if cid not in quotes}
    if missing_pairs:
        try:
            quotes.update(_crypto_via_bybit(missing_pairs, sparks))
        except Exception as exc:
            errors.append(f"bybit: {exc}")
            log.debug("Bybit فشل (%s)", exc)

    # 4) CoinGecko — للعملات اللي مش متاحة على منصات الأسعار (محترم للـ rate limit)
    missing = [cid for cid in wanted if cid not in quotes]
    if missing:
        try:
            rows = _coingecko_markets(missing)
        except ProviderError as exc:
            rows = {}
            errors.append(f"coingecko: {exc}")
        for coin_id, row in rows.items():
            price = row.get("price")
            if price is None:
                continue
            quotes[coin_id] = _crypto_quote(
                coin_id,
                price=price,
                change=row.get("change"),
                change_pct=row.get("change_pct"),
                low=row.get("low"),
                high=row.get("high"),
                quote_volume=row.get("quote_volume"),
                source="coingecko",
            )

    now = time.time()
    live_ids = set(quotes.keys())  # اللي اتجابت من مصدر حيّ في الدورة دي
    # 5) كاش آخر سعر ناجح لأي عملة لسه ناقصة (بس بحد أقصى CRYPTO_CACHE_TTL)
    with _crypto_cache_lock:
        for coin_id in [cid for cid in wanted if cid not in quotes]:
            entry = _crypto_live_cache.get(coin_id)
            if entry and now - entry[1] < CRYPTO_CACHE_TTL:
                quotes[coin_id] = entry[0]  # Quote.quote_ts محفوظ = عمره الحقيقي
        # نحدّث الكاش بالأسعار الحيّة الجديدة بس (مش المأخوذة من الكاش)
        for coin_id in live_ids:
            _crypto_live_cache[coin_id] = (quotes[coin_id], now)

    if not quotes:
        raise ProviderError("تعذّر جلب أسعار العملات الرقمية — " + " | ".join(errors))
    return quotes


def fetch_binance_stocks(symbols: Sequence[str]) -> dict[str, Quote]:
    """أسهم Binance المُرمّزة (xStocks): سعر لحظي بالـ USDT في طلب واحد."""
    wanted = [str(item).upper() for item in dict.fromkeys(symbols) if is_binance_stock(item)]
    if not wanted:
        return {}
    pairs = {symbol: BINANCE_STOCK_PAIRS[symbol] for symbol in wanted}
    rows = _binance_rows(list(dict.fromkeys(pairs.values())))
    by_pair = {pair: symbol for symbol, pair in pairs.items()}
    quotes: dict[str, Quote] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        symbol = by_pair.get(str(row.get("symbol") or ""))
        if not symbol:
            continue
        price = _safe_float(row.get("lastPrice"))
        if price is None:
            continue
        quotes[symbol] = Quote(
            kind="stock",
            symbol=symbol,
            name=binance_stock_name(symbol),
            price=float(price),
            currency="USDT",
            change=_safe_float(row.get("priceChange")),
            change_pct=_safe_float(row.get("priceChangePercent")),
            low=_safe_float(row.get("lowPrice")),
            high=_safe_float(row.get("highPrice")),
            volume=_safe_float(row.get("volume")),
            quote_volume=_safe_float(row.get("quoteVolume")),
            exchange="BINANCE",
            source="binance",
        )
    if not quotes:
        raise ProviderError("Binance ما رجّعش أسعار الأسهم المُرمّزة")
    return quotes


CANDLE_INTERVALS: dict[str, dict[str, Any]] = {
    "1m": {"binance": "1m", "yahoo": ("1m", "1d"), "ttl": 15},
    "15m": {"binance": "15m", "yahoo": ("15m", "5d"), "ttl": 30},
    "30m": {"binance": "30m", "yahoo": ("30m", "1mo"), "ttl": 45},
    "1h": {"binance": "1h", "yahoo": ("60m", "1mo"), "ttl": 60},
    "4h": {"binance": "4h", "yahoo": ("60m", "3mo"), "ttl": 120},
    "1d": {"binance": "1d", "yahoo": ("1d", "1y"), "ttl": 300},
    "1w": {"binance": "1w", "yahoo": ("1wk", "2y"), "ttl": 600},
}

_candles_cache: dict[tuple[str, str, str, int], tuple[list[dict[str, Any]], float]] = {}
_candles_lock = threading.Lock()

# ثواني كل فريم — تُستخدم لحساب نافذة التحميل التاريخي (pagination)
CANDLE_STEP_SECONDS: dict[str, int] = {
    "1m": 60, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400, "1d": 86400, "1w": 604800,
}
# أقصى نافذة تاريخية يقبلها Yahoo لكل فريم (تقريب آمن)
_YAHOO_MAX_SPAN = {"1m": 6 * 86400, "15m": 55 * 86400, "30m": 55 * 86400,
                   "60m": 700 * 86400, "1d": 3200 * 86400, "1wk": 6000 * 86400}


def fetch_candles(kind: str, symbol: str, interval: str = "1h", limit: int = 150,
                  end: int | None = None) -> list[dict[str, Any]]:
    """شموع OHLC حقيقية: Binance للعملات، Yahoo للأسهم والسلع — مع كاش قصير.

    end (ثواني Unix) يطلب الشموع الأقدم قبل هذا الوقت — أساس التمرير التاريخي.
    """
    spec = CANDLE_INTERVALS.get(interval) or CANDLE_INTERVALS["1h"]
    limit = max(20, min(int(limit), 500))
    end_ts = int(end) if isinstance(end, int) and end > 0 else None
    cache_key = (kind, symbol, interval, end_ts or 0)
    now = time.time()
    with _candles_lock:
        hit = _candles_cache.get(cache_key)
        if hit and now - hit[1] < spec["ttl"]:
            return hit[0]

    if kind == "crypto":
        candles = crypto_candles(symbol, interval, limit, end_ts)
    elif is_binance_stock(symbol):
        candles = _binance_pair_candles(
            BINANCE_STOCK_PAIRS[symbol.upper()], spec["binance"], limit, end_ts
        )
    else:
        candles = _yahoo_candles(symbol, spec["yahoo"], limit, end_ts)

    with _candles_lock:
        _candles_cache[cache_key] = (candles, now)
        if len(_candles_cache) > 512:
            oldest = sorted(_candles_cache.items(), key=lambda kv: kv[1][1])[:128]
            for old_key, _ in oldest:
                _candles_cache.pop(old_key, None)
    return candles


# ---- زوج Binance لأي عملة: الخريطة الثابتة أولاً، وبعدها التيكر من ميتاداتا CoinGecko ----
_coin_pair_cache: dict[str, str] = {}
_coin_pair_lock = threading.Lock()


def coin_symbol(coin_id: str) -> str:
    """تيكر العملة المتوقع (BTC / APE / ...) من الجداول الثابتة أو ميتاداتا CoinGecko."""
    if coin_id in CRYPTO_NAMES:
        return CRYPTO_NAMES[coin_id][1]
    meta = _coingecko_cache.get(coin_id) or {}
    persisted = _load_persisted_meta().get(coin_id) or {}
    symbol = str(meta.get("symbol") or persisted.get("symbol") or "").upper().strip()
    if symbol:
        return symbol
    return "".join(ch for ch in str(coin_id).upper() if ch.isalnum())[:10]


def crypto_pair(coin_id: str) -> str | None:
    """زوج USDT على Binance للعملة، أو None لو مش ممكن تحديد رمز صالح."""
    fixed = BINANCE_PAIRS.get(coin_id)
    if fixed:
        return fixed
    with _coin_pair_lock:
        cached = _coin_pair_cache.get(coin_id)
    if cached:
        return cached
    symbol = coin_symbol(coin_id)
    if not symbol or not symbol.isalnum():
        return None
    return f"{symbol}USDT"


def _cache_coin_pair(coin_id: str, pair: str) -> None:
    if coin_id in BINANCE_PAIRS:
        return
    with _coin_pair_lock:
        _coin_pair_cache[coin_id] = pair


def _forget_coin_pair(coin_id: str) -> None:
    if coin_id in BINANCE_PAIRS:
        return
    with _coin_pair_lock:
        _coin_pair_cache.pop(coin_id, None)


def _binance_candles(coin_id: str, tf: str, limit: int, end: int | None = None) -> list[dict[str, Any]]:
    pair = crypto_pair(coin_id)
    if not pair:
        raise ProviderError("مفيش شموع للعملة دي على Binance")
    rows = _binance_pair_candles(pair, tf, limit, end)
    _cache_coin_pair(coin_id, pair)
    return rows


OKX_CANDLES = "https://www.okx.com/api/v5/market/candles"
BYBIT_KLINE = "https://api.bybit.com/v5/market/kline"
COINGECKO_OHLC = "https://api.coingecko.com/api/v3/coins/{coin_id}/ohlc"
_OKX_BARS = {"1m": "1m", "15m": "15m", "30m": "30m", "1h": "1H", "4h": "4H", "1d": "1D", "1w": "1W"}
_BYBIT_BARS = {"1m": "1", "15m": "15", "30m": "30", "1h": "60", "4h": "240", "1d": "D", "1w": "W"}
_COINGECKO_OHLC_DAYS = {"1m": 1, "15m": 1, "30m": 1, "1h": 7, "4h": 30, "1d": 90, "1w": 365}


def _okx_candles(coin_id: str, interval: str, limit: int) -> list[dict[str, Any]]:
    """شموع OKX كبديل لما يكون الزوج مش على Binance."""
    symbol = coin_symbol(coin_id)
    if not symbol:
        raise ProviderError("مفيش رمز للعملة دي")
    response = _get(
        OKX_CANDLES,
        params={"instId": f"{symbol}-USDT", "bar": _OKX_BARS.get(interval, "1H"),
                "limit": str(max(20, min(int(limit), 300)))},
        headers=OKX_HEADERS,
    )
    payload = response.json() or {}
    rows = payload.get("data") or []
    candles: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, list) or len(row) < 6:
            continue
        o, h, l, c = (_safe_float(row[i]) for i in (1, 2, 3, 4))
        if None in (o, h, l, c):
            continue
        candles.append({"t": int(row[0]) // 1000, "o": o, "h": h, "l": l, "c": c,
                        "v": _safe_float(row[5]) or 0.0})
    if not candles:
        raise ProviderError("OKX ما رجّعش شموع")
    candles.sort(key=lambda row: row["t"])
    return candles


def _bybit_candles(coin_id: str, interval: str, limit: int) -> list[dict[str, Any]]:
    """شموع Bybit — بتغطي عملات كتير مش متاحة على OKX/Binance."""
    symbol = coin_symbol(coin_id)
    if not symbol:
        raise ProviderError("مفيش رمز للعملة دي")
    response = _get(
        BYBIT_KLINE,
        params={"category": "spot", "symbol": f"{symbol}USDT",
                "interval": _BYBIT_BARS.get(interval, "60"),
                "limit": str(max(20, min(int(limit), 500)))},
        headers=BYBIT_HEADERS,
    )
    payload = response.json() or {}
    rows = (payload.get("result") or {}).get("list") or []
    candles: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, list) or len(row) < 6:
            continue
        o, h, l, c = (_safe_float(row[i]) for i in (1, 2, 3, 4))
        if None in (o, h, l, c):
            continue
        candles.append({"t": int(row[0]) // 1000, "o": o, "h": h, "l": l, "c": c,
                        "v": _safe_float(row[5]) or 0.0})
    if not candles:
        raise ProviderError("Bybit ما رجّعش شموع")
    candles.sort(key=lambda row: row["t"])
    return candles


def _coingecko_candles(coin_id: str, interval: str, limit: int) -> list[dict[str, Any]]:
    """آخر ملاذ: شموع OHLC من CoinGecko نفس المصدر اللي جاب اسم/لوجو العملة."""
    days = _COINGECKO_OHLC_DAYS.get(interval, 7)
    response = _get(
        COINGECKO_OHLC.format(coin_id=requests.utils.quote(str(coin_id), safe="")),
        params={"vs_currency": "usd", "days": str(days)},
        headers=COINGECKO_HEADERS,
    )
    rows = response.json() or []
    candles: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, list) or len(row) < 5:
            continue
        o, h, l, c = (_safe_float(row[i]) for i in (1, 2, 3, 4))
        if None in (o, h, l, c):
            continue
        candles.append({"t": int(row[0]) // 1000, "o": o, "h": h, "l": l, "c": c, "v": 0.0})
    if not candles:
        raise ProviderError("CoinGecko ما رجّعش شموع")
    candles.sort(key=lambda row: row["t"])
    return candles[-max(20, min(int(limit), 500)):]


def crypto_candles(coin_id: str, interval: str, limit: int, end: int | None = None) -> list[dict[str, Any]]:
    """شموع أي عملة: Binance (بالزوج الثابت أو المستنتج) ← OKX ← CoinGecko."""
    spec = CANDLE_INTERVALS.get(interval) or CANDLE_INTERVALS["1h"]
    errors: list[str] = []
    pair = crypto_pair(coin_id)
    if pair:
        try:
            rows = _binance_pair_candles(pair, spec["binance"], limit, end)
            _cache_coin_pair(coin_id, pair)
            return rows
        except Exception as exc:
            errors.append(f"binance: {exc}")
            _forget_coin_pair(coin_id)
    for source, handler in (("okx", _okx_candles), ("bybit", _bybit_candles),
                            ("coingecko", _coingecko_candles)):
        try:
            return handler(coin_id, interval, limit)
        except Exception as exc:
            errors.append(f"{source}: {exc}")
    raise ProviderError("تعذّر جلب شموع العملة — " + " | ".join(errors))


def _binance_pair_candles(pair: str, tf: str, limit: int, end: int | None = None) -> list[dict[str, Any]]:
    params = {"symbol": pair, "interval": tf, "limit": str(limit)}
    if end:
        params["endTime"] = str(int(end) * 1000)
    response = _get(
        BINANCE_KLINES,
        params=params,
        headers=BINANCE_HEADERS,
    )
    rows = response.json()
    if not isinstance(rows, list):
        raise ProviderError("رد غير متوقع من Binance klines")
    candles: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, list) or len(row) < 6:
            continue
        o, h, l, c, v = (_safe_float(row[i]) for i in (1, 2, 3, 4, 5))
        if None in (o, h, l, c):
            continue
        candles.append({"t": int(row[0]) // 1000, "o": o, "h": h, "l": l, "c": c, "v": v or 0.0})
    if not candles:
        raise ProviderError("مفيش شموع متاحة")
    return candles


def _yahoo_candles(symbol: str, tf_range: tuple[str, str], limit: int,
                   end: int | None = None) -> list[dict[str, Any]]:
    tf, rng = tf_range
    params: dict[str, Any] = {"interval": tf, "includePrePost": "false"}
    if end:
        step = {"1m": 60, "15m": 900, "30m": 1800, "60m": 3600, "1d": 86400, "1wk": 604800}.get(tf, 3600)
        span = min(step * limit * 2, _YAHOO_MAX_SPAN.get(tf, 700 * 86400))
        params["period1"] = str(int(end) - span)
        params["period2"] = str(int(end))
    else:
        params["range"] = rng
    response = _get(
        YAHOO_CHART_URL.format(symbol=requests.utils.quote(symbol, safe="^=-.")),
        params=params,
        headers=YAHOO_HEADERS,
    )
    payload = response.json() or {}
    chart = payload.get("chart") or {}
    if chart.get("error"):
        message = (chart["error"] or {}).get("description") or "رمز غير معروف"
        raise ProviderError(message)
    result = (chart.get("result") or [{}])[0]
    stamps = result.get("timestamp") or []
    quote = ((result.get("indicators") or {}).get("quote") or [{}])[0]
    opens, highs, lows, closes, volumes = (
        quote.get("open") or [], quote.get("high") or [], quote.get("low") or [],
        quote.get("close") or [], quote.get("volume") or [],
    )
    candles: list[dict[str, Any]] = []
    for i, stamp in enumerate(stamps):
        try:
            o, h, l, c = float(opens[i]), float(highs[i]), float(lows[i]), float(closes[i])
        except (TypeError, ValueError, IndexError):
            continue
        if o != o or h != h or l != l or c != c:
            continue
        try:
            v = float(volumes[i])
        except (TypeError, ValueError, IndexError):
            v = 0.0
        candles.append({"t": int(stamp), "o": o, "h": h, "l": l, "c": c, "v": v})
    if not candles:
        raise ProviderError("مفيش شموع متاحة للسهم ده")
    return candles[-limit:]


def _binance_rows(pairs: list[str]) -> list[dict]:
    """طلب أسعار Binance، ولو فيه زوج غير صالح بنقسّم الطلب لحد ما نعزل الرمز الغلط."""
    global _binance_blocked_until
    if time.time() < _binance_blocked_until:
        # حظر جغرافي مسجّل — بنروح للمصادر البديلة بهدوء بدون طلب فاشل جديد
        raise ProviderError("Binance محجوب جغرافياً (451) — بنستخدم المصدر البديل")
    params = {"symbols": json.dumps(pairs, separators=(",", ":"))}
    try:
        response = _get(BINANCE_TICKER, params=params, headers=BINANCE_HEADERS)
    except ProviderError as exc:
        message = str(exc)
        if "451" in message:
            _binance_blocked_until = time.time() + BINANCE_BLOCK_SECONDS
            log.info(
                "Binance ردّ بـ 451 (حظر جغرافي) — هنستخدم المصادر البديلة %d دقيقة",
                int(BINANCE_BLOCK_SECONDS / 60),
            )
            raise ProviderError("Binance محجوب جغرافياً (451) — بنستخدم المصدر البديل") from exc
        if "400" in message and len(pairs) > 1:
            middle = len(pairs) // 2
            return _binance_rows(pairs[:middle]) + _binance_rows(pairs[middle:])
        if "400" in message:
            _bad_pairs[pairs[0]] = time.time()
            log.info("زوج Binance غير متاح: %s", pairs[0])
            return []
        raise
    rows = response.json()
    if not isinstance(rows, list):
        raise ProviderError("رد غير متوقع من Binance")
    return rows


def _crypto_via_binance(pairs: dict[str, str]) -> dict[str, Quote]:
    """سعر لحظي لكل العملات في طلب واحد (Binance Spot) + رسوم من الكاش."""
    now = time.time()
    usable = [
        pair
        for pair in dict.fromkeys(pairs.values())
        if now - _bad_pairs.get(pair, 0) > BAD_PAIR_TTL
    ]
    if not usable:
        raise ProviderError("مفيش أزواج متاحة على Binance")

    rows = _binance_rows(usable)
    sparks = _cached_sparks(pairs)
    by_pair = {pair: coin_id for coin_id, pair in pairs.items()}
    quotes: dict[str, Quote] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        coin_id = by_pair.get(str(row.get("symbol") or ""))
        if not coin_id:
            continue
        price = _safe_float(row.get("lastPrice"))
        # زوج متوقف/مش متداول بيرجّع 0 — نسقطه عشان العملة تروح لـ CoinGecko بدل ما السعر يظهر صفر
        if not price or price <= 0:
            continue
        quotes[coin_id] = _crypto_quote(
            coin_id,
            price=price,
            change=_safe_float(row.get("priceChange")),
            change_pct=_safe_float(row.get("priceChangePercent")),
            low=_safe_float(row.get("lowPrice")),
            high=_safe_float(row.get("highPrice")),
            volume=_safe_float(row.get("volume")),
            quote_volume=_safe_float(row.get("quoteVolume")),
            spark=sparks.get(coin_id),
            source="binance",
        )
    if not quotes:
        raise ProviderError("Binance ما رجّعش أسعار")
    return quotes


def _okx_snapshot() -> dict[str, dict[str, Any]]:
    """كل أزواج OKX الفورية في طلب واحد، مفهرسة بالزوج من غير شرطة (BTCUSDT)."""
    now = time.time()
    hit = _spot_snapshot_cache.get("okx")
    if hit and now - hit[1] < SPOT_SNAPSHOT_TTL:
        return hit[0]
    response = _get(OKX_TICKERS, params={"instType": "SPOT"}, headers=OKX_HEADERS)
    payload = response.json() or {}
    if str(payload.get("code")) not in ("0", ""):
        raise ProviderError(f"OKX: {payload.get('msg') or 'رد غير متوقع'}")
    out: dict[str, dict[str, Any]] = {}
    for row in payload.get("data") or []:
        inst = str(row.get("instId") or "")
        if not inst.endswith("-USDT"):
            continue
        out[inst.replace("-", "")] = row  # "BTC-USDT" -> "BTCUSDT"
    _spot_snapshot_cache["okx"] = (out, now)
    return out


def _bybit_snapshot() -> dict[str, dict[str, Any]]:
    """كل أزواج Bybit الفورية في طلب واحد، مفهرسة بالزوج (BTCUSDT)."""
    now = time.time()
    hit = _spot_snapshot_cache.get("bybit")
    if hit and now - hit[1] < SPOT_SNAPSHOT_TTL:
        return hit[0]
    response = _get(BYBIT_TICKERS, params={"category": "spot"}, headers=BYBIT_HEADERS)
    payload = response.json() or {}
    if int(payload.get("retCode") or 0) != 0:
        raise ProviderError(f"Bybit: {payload.get('retMsg') or 'رد غير متوقع'}")
    rows = (payload.get("result") or {}).get("list") or []
    out: dict[str, dict[str, Any]] = {}
    for row in rows:
        symbol = str(row.get("symbol") or "")
        if symbol:
            out[symbol] = row
    _spot_snapshot_cache["bybit"] = (out, now)
    return out


def _crypto_via_okx(pairs: dict[str, str], sparks: dict[str, list[float]]) -> dict[str, Quote]:
    """مسار احتياطي أول: أسعار العملات من OKX (طلب واحد لكل الأزواج)."""
    snapshot = _okx_snapshot()
    quotes: dict[str, Quote] = {}
    for coin_id, pair in pairs.items():
        row = snapshot.get(pair)
        if not row:
            continue
        last = _safe_float(row.get("last"))
        if not last or last <= 0:
            continue
        open24 = _safe_float(row.get("open24h"))
        change = (last - open24) if open24 else None
        change_pct = ((last - open24) / open24 * 100) if open24 else None
        quotes[coin_id] = _crypto_quote(
            coin_id,
            price=last,
            change=change,
            change_pct=change_pct,
            low=_safe_float(row.get("low24h")),
            high=_safe_float(row.get("high24h")),
            volume=_safe_float(row.get("vol24h")),
            quote_volume=_safe_float(row.get("volCcy24h")),
            spark=sparks.get(coin_id),
            source="okx",
        )
    if not quotes:
        raise ProviderError("OKX ما رجّعش أسعار")
    return quotes


def _crypto_via_bybit(pairs: dict[str, str], sparks: dict[str, list[float]]) -> dict[str, Quote]:
    """مسار احتياطي تاني: أسعار العملات من Bybit (طلب واحد لكل الأزواج)."""
    snapshot = _bybit_snapshot()
    quotes: dict[str, Quote] = {}
    for coin_id, pair in pairs.items():
        row = snapshot.get(pair)
        if not row:
            continue
        last = _safe_float(row.get("lastPrice"))
        if not last or last <= 0:
            continue
        prev = _safe_float(row.get("prevPrice24h"))
        pct = _safe_float(row.get("price24hPcnt"))
        change = (last - prev) if prev else None
        change_pct = (pct * 100) if pct is not None else ((last - prev) / prev * 100 if prev else None)
        quotes[coin_id] = _crypto_quote(
            coin_id,
            price=last,
            change=change,
            change_pct=change_pct,
            low=_safe_float(row.get("lowPrice24h")),
            high=_safe_float(row.get("highPrice24h")),
            volume=_safe_float(row.get("volume24h")),
            quote_volume=_safe_float(row.get("turnover24h")),
            spark=sparks.get(coin_id),
            source="bybit",
        )
    if not quotes:
        raise ProviderError("Bybit ما رجّعش أسعار")
    return quotes


def _crypto_quote(
    coin_id: str,
    *,
    price: float,
    change: float | None = None,
    change_pct: float | None = None,
    low: float | None = None,
    high: float | None = None,
    volume: float | None = None,
    quote_volume: float | None = None,
    spark: list[float] | None = None,
    source: str = "",
) -> Quote:
    meta = _coingecko_cache.get(coin_id) or {}
    persisted = _load_persisted_meta().get(coin_id) or {}
    if coin_id in CRYPTO_NAMES:  # أسماء ثابتة للأصول المعروفة (Toncoin/TON مثلًا)
        name, symbol = CRYPTO_NAMES[coin_id]
    else:
        name = meta.get("name") or persisted.get("name") or coin_id.replace("-", " ").title()
        symbol = meta.get("symbol") or persisted.get("symbol") or ""
        if not symbol:
                                # احتياط: نستخرج التيكر من زوج Binance (apecoin → APEUSDT → APE)
            pair = crypto_pair(coin_id) or ""
            symbol = pair[:-4] if pair.endswith("USDT") else coin_id[:6]
        symbol = str(symbol).upper()
    spark_values = spark if spark is not None else list(meta.get("spark") or [])
    return Quote(
        kind="crypto",
        symbol=symbol,
        name=friendly_name("crypto", coin_id, name),
        price=float(price),
        currency="USD",
        change=change,
        change_pct=change_pct,
        low=low,
        high=high,
        volume=volume,
        quote_volume=quote_volume,
        spark=spark_values,
        image=meta.get("image") or persisted.get("image"),
        source=source,
    )


def _ensure_crypto_meta(ids: Sequence[str]) -> None:
    now = time.time()
    stale = [
        coin_id
        for coin_id in ids
        if now - (_coingecko_cache.get(coin_id) or {}).get("ts", 0) > COINGECKO_META_TTL
    ]
    if not stale:
        return
    try:
        _coingecko_markets(stale, force=True)
    except ProviderError as exc:
        log.debug("ميتاداتا العملات غير متاحة: %s", exc)


def _coingecko_markets(ids: Sequence[str], *, force: bool = False) -> dict[str, dict[str, Any]]:
    global _coingecko_last_call, _coingecko_backoff_until

    now = time.time()
    if now < _coingecko_backoff_until:
        return {}
    with _coingecko_lock:
        if not force and now - _coingecko_last_call < COINGECKO_MIN_GAP:
            return {}
        _coingecko_last_call = now

    params = {
        "vs_currency": "usd",
        "ids": ",".join(dict.fromkeys(ids)),
        "order": "market_cap_desc",
        "sparkline": "true",
        "price_change_percentage": "24h",
        "per_page": str(max(1, len(ids))),
        "page": "1",
    }
    try:
        response = _get(COINGECKO_MARKETS, params=params, headers=COINGECKO_HEADERS)
        rows = response.json() or []
    except (ProviderError, ValueError) as exc:
        _coingecko_backoff_until = now + 60
        raise ProviderError(f"CoinGecko: {exc}") from exc

    if not isinstance(rows, list):
        _coingecko_backoff_until = now + 60
        raise ProviderError("رد غير متوقع من CoinGecko")

    parsed: dict[str, dict[str, Any]] = {}
    with _coingecko_lock:
        for row in rows:
            if not isinstance(row, dict):
                continue
            coin_id = str(row.get("id") or "")
            if not coin_id:
                continue
            spark_raw = ((row.get("sparkline_in_7d") or {}).get("price")) or []
            entry = {
                "price": _safe_float(row.get("current_price")),
                "change": _safe_float(row.get("price_change_24h")),
                "change_pct": _safe_float(row.get("price_change_percentage_24h")),
                "low": _safe_float(row.get("low_24h")),
                "high": _safe_float(row.get("high_24h")),
                "quote_volume": _safe_float(row.get("total_volume")),
                "name": str(row.get("name") or ""),
                "symbol": str(row.get("symbol") or "").upper(),
                "image": row.get("image"),
                "spark": _downsample(_clean_series(spark_raw)[-48:]),
                "ts": now,
            }
            _coingecko_cache[coin_id] = {**_coingecko_cache.get(coin_id, {}), **entry}
            parsed[coin_id] = entry
            _remember_meta(coin_id, entry)
    _save_persisted_meta()
    return parsed


def search_crypto(query: str) -> str:
    """تحويل ما يكتبه المستخدم (BTC / bitcoin / بيتكوين) إلى معرّف CoinGecko."""
    text = (query or "").strip().lower()
    if not text:
        raise ValueError("اكتب اسم العملة أو رمزها")
    if text in CRYPTO_SYMBOL_MAP:
        return CRYPTO_SYMBOL_MAP[text]
    if text in CRYPTO_NAMES:  # معرّف معروف من غير أي طلب خارجي
        return text
    if CRYPTO_ID_RE.match(text):
        # جرّب البحث للحصول على المعرّف الصحيح (مثلاً "ripple")
        try:
            response = _get(COINGECKO_SEARCH, params={"query": text}, headers=COINGECKO_HEADERS)
            coins = (response.json() or {}).get("coins") or []
            if coins:
                exact = [c for c in coins if str(c.get("symbol", "")).lower() == text or str(c.get("id", "")).lower() == text]
                pick = (exact or coins)[0]
                if pick.get("id"):
                    return str(pick["id"])
        except ProviderError:
            pass
        return text
    raise ValueError("اسم العملة غير صالح")


def resolve_asset(kind: str, raw: str) -> tuple[str, Quote]:
    """توحيد إدخال المستخدم إلى (رمز مخزّن, Quote) لاستخدامه في الإضافة."""
    if kind in {"stock", "commodity"}:
        symbol = normalize_stock_symbol(raw)
        if is_binance_stock(symbol):
            quotes = fetch_binance_stocks([symbol])
            quote = quotes.get(symbol)
            if quote is None:
                raise ProviderError("السهم ده مش متاح على Binance حالياً")
            return symbol, quote
        return symbol, fetch_stock(symbol)
    if kind == "crypto":
        coin_id = search_crypto(raw)
        quotes = fetch_crypto([coin_id])
        quote = quotes.get(coin_id)
        if quote is None:
            raise ValueError("مش لاقي عملة بالاسم/الرمز ده")
        return coin_id, quote
    raise ValueError("نوع الأصل غير معروف")


# فريمات الشارت اللي بتتطلب أول ما المستخدم يفتح الأصل — بنجهّزها عند الإضافة
PRIME_INTERVALS: tuple[str, ...] = ("15m", "1h", "1d")


def prime_asset(kind: str, symbol: str, intervals: Sequence[str] = PRIME_INTERVALS,
                limit: int = 500) -> dict[str, Any]:
    """تهيئة أصل جديد: شموع OHLC لفريمات الشارت + Sparkline من نفس الشموع.

    الشموع بتتحفظ في كاش fetch_candles، والرسم المصغر في كاش العملات،
    فأول فتح للكارت/الشارت بيلاقي بيانات جاهزة من غير انتظار.
    """
    candles_by_tf: dict[str, list[dict[str, Any]]] = {}
    for interval in intervals:
        try:
            rows = fetch_candles(kind, symbol, interval, limit)
        except Exception as exc:
            log.debug("تهيئة شموع %s (%s) فشلت: %s", symbol, interval, exc)
            continue
        if rows:
            candles_by_tf[interval] = rows

    base = candles_by_tf.get("1h") or candles_by_tf.get("15m") or candles_by_tf.get("1d")
    spark: list[float] = []
    if base:
        spark = _downsample([row["c"] for row in base[-48:]])
        if kind == "crypto":
            pair = crypto_pair(symbol)
            if pair:
                with _klines_lock:
                    _klines_cache[pair] = (spark, time.time())
    return {
        "intervals": {tf: len(rows) for tf, rows in candles_by_tf.items()},
        "spark": spark,
    }
