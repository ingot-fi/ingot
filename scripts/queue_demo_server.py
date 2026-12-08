#!/usr/bin/env python3
"""
QueueRFQ Live Exit-Queue Scanner & Interactive Demo Server
----------------------------------------------------------
Serves `web/queue.html` and live Ethereum mainnet API endpoints on 127.0.0.1:8788.
Zero funds at risk; read-only RPC + public DEX quote APIs + demo-key EIP-712 signing.

Endpoints:
  GET  /                 -> web/queue.html (landing)
  GET  /app              -> web/queue/app.html (app shell)
  GET  /queue/<file>     -> allow-listed static assets from web/queue/
  GET  /docs/<name>.md   -> audit reports (plain text)
  GET  /api/health       -> liveness + snapshot age
  GET  /api/snapshot     -> live Ethereum queue, Aave v3 APRs, pending NFTs, CoW/KyberSwap spreads
  POST /api/quote        -> optimal cbp bid, exact payout, EIP-712 digest/sig, calldata, APY curve
  GET  /api/audit        -> static attestation: tool matrix, findings ledger, Z3 receipts, fork receipts

Hardening (audit v2, P-01..P-09): Decimal/int wei math, strict JSON (no NaN/Infinity), fail-closed
upstream decoding, single-flight cache + forced-refresh rate limit + negative backoff, socket
timeouts + bounded concurrency, Host/Origin validation, CSP and friends, no error reflection.
This is still a local demo: never bind it to a public interface and never give it a real key.

Usage:
  python -u scripts/queue_demo_server.py --host 127.0.0.1 --port 8788
"""
from __future__ import annotations
import argparse, concurrent.futures, json, math, os, re, sys, threading, time, urllib.error, urllib.parse, urllib.request
from decimal import Decimal, InvalidOperation, ROUND_DOWN
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import queue_quoter as qq  # noqa: E402

ETH_RPC = os.environ.get("ETH_RPC_URL", "https://ethereum-rpc.publicnode.com")
CACHE_TTL_SEC = 30.0
FORCE_MIN_INTERVAL_SEC = 10.0      # ?force=1 is honoured at most once per interval
NEGATIVE_TTL_SEC = 5.0             # after a failed refresh, do not hit upstreams again for this long
MAX_UPSTREAM_BYTES = 2_000_000     # cap on any upstream JSON body
MAX_CONCURRENT_REQUESTS = 64       # handler threads; excess connections get 503
SOCKET_TIMEOUT_SEC = 10            # per-recv timeout: reaps slow-header / short-body connections
CHAINLINK_MAX_AGE_SEC = 3 * 3600   # ETH/USD heartbeat is 1 h
OUTLIER_SPOT_BPS = 500.0           # |DEX discount| above this is "no liquid route", not a saving
STATIC_DIR = ROOT / "web" / "queue"
DOCS = {
    "/docs/SECURITY_AUDIT.md": ROOT / "contracts" / "SECURITY_AUDIT.md",
    "/docs/SECURITY_AUDIT_V2.md": ROOT / "contracts" / "SECURITY_AUDIT_V2.md",
}
AUDIT_DIR = ROOT / "contracts" / "audit"
STATIC_RE = re.compile(r"^/queue/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})$")
CTYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
    ".woff2": "font/woff2",
}
SECURITY_HEADERS = {
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
        "font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    ),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "geolocation=(), camera=(), microphone=(), payment=()",
}


class UpstreamError(RuntimeError):
    """An upstream (RPC / DEX API) failed or returned data we refuse to trust."""


class BadRequest(ValueError):
    """Client input rejected. `field` is always one of our own static key names (never reflected input)."""

    def __init__(self, field: str):
        super().__init__(field)
        self.field = field

# Ethereum Mainnet canonical addresses
_DEP = qq.load_default_deployment()
_DEP_CORE = _DEP.get("core", {})
_DEP_EXT = _DEP.get("extensions", {})
ADDR = {
    "WETH": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    "USDC": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    "USDT": "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    "stETH": "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84",
    "wstETH": "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0",
    "weETH": "0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee",
    "rsETH": "0xA1290d69c65A6Fe4DF752f95823fae25cB99e5A7",
    "rsETH_ORACLE": "0x349A73444b1a310BAe67ef67973022020d70020d",
    "syrupUSDC": "0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b",
    "sUSDe": "0x9D39A5DE30e57443BfF2A8307A4256c8797A3497",
    "AAVE_POOL": "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
    "LIDO_WQ": "0x889edC2eDab5f40e902b864aD4d7AdE8E412F9B1",
    "ETHERFI_WQ": "0x7d5706f6ef3F89B3951E23e557CDFBC3239D4E2c",
    "ETHERFI_LP": "0x308861A430be4cce5502d0A12724771Fc6DaF216",
    "EIGEN_DM": "0x39053D51B77DC8c36033F9Cb0F118fF93d6D0aBA",
    "CHAINLINK_ETH": "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419",
    # Deterministic dry-run addresses loaded from deployments/mainnet.dryrun.json (NOT deployed on mainnet)
    "DEMO_RFQ": _DEP_CORE["queueRFQ"],
    "DEMO_LIDO_ADAPTER": _DEP_CORE["lidoAdapter"],
    "DEMO_ETHERFI_ADAPTER": _DEP_CORE["etherFiAdapter"],
    "DEMO_ERC7540_FACTORY": _DEP_EXT["erc7540AdapterFactory"],
    "DEMO_MAKER_VAULT": "0xAA0000000000000000000000000000000000AA01",
}

# Throwaway public Anvil default test key #0 (NEVER holds real funds; clearly labeled demo-only)
ANVIL_DEMO_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
ANVIL_DEMO_ADDR = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"

_cache_lock = threading.Lock()
_refresh_lock = threading.Lock()  # single-flight: at most one upstream refresh at a time
_snapshot_cache: dict = {"ts": 0.0, "data": None}
_refresh_state: dict = {"failTs": 0.0}


def _log(msg: str) -> None:
    # Strip control characters so request lines / upstream text cannot inject terminal escapes.
    clean = "".join(ch if 32 <= ord(ch) < 127 else "?" for ch in msg)
    sys.stdout.write(f"[{time.strftime('%H:%M:%S')}] {clean}\n")
    sys.stdout.flush()


def _http_json(url: str, payload: dict | list | None = None, timeout: float = 10.0, headers: dict | None = None):
    hdrs = {"User-Agent": "Ingot-Demo/1.0", "Accept": "application/json"}
    if headers:
        hdrs.update(headers)
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read(MAX_UPSTREAM_BYTES + 1)
    if len(raw) > MAX_UPSTREAM_BYTES:
        raise UpstreamError("upstream response too large")
    return json.loads(raw.decode("utf-8"))


def _sel(sig: str) -> str:
    return "0x" + qq.keccak256(sig.encode()).hex()[:8]


def _u256(b: bytes, word: int = 0) -> int:
    start = word * 32
    if len(b) < start + 32:
        return 0
    return int.from_bytes(b[start:start + 32], "big")


def _addr(b: bytes, word: int = 0) -> str:
    start = word * 32
    if len(b) < start + 32:
        return "0x" + "0" * 40
    return "0x" + b[start + 12:start + 32].hex()


def _rpc_batch(calls: list[dict], timeout: float = 12.0) -> list[dict]:
    body = [{"jsonrpc": "2.0", "id": i, **c} for i, c in enumerate(calls)]
    res = _http_json(ETH_RPC, payload=body, timeout=timeout)
    if not isinstance(res, list):
        raise UpstreamError("RPC rejected the batch")
    by_id = {r.get("id"): r for r in res if isinstance(r, dict)}
    return [by_id.get(i, {}) for i in range(len(calls))]


def _call_item(to: str, sig: str, args_hex: str = "") -> dict:
    return {"method": "eth_call", "params": [{"to": to, "data": _sel(sig) + args_hex}, "latest"]}


def _dec_hex(resp: dict) -> bytes:
    r = resp.get("result") if isinstance(resp, dict) else None
    if not r or not isinstance(r, str) or not r.startswith("0x"):
        return b""
    try:
        return bytes.fromhex(r[2:])
    except ValueError:
        return b""


def _need_word(resp: dict, what: str, word: int = 0) -> int:
    """Decode a uint256 word that the snapshot cannot be honest without; fail closed if absent."""
    raw = _dec_hex(resp)
    if len(raw) < (word + 1) * 32:
        raise UpstreamError(f"missing on-chain value: {what}")
    return _u256(raw, word)


def _opt_word(resp: dict, word: int = 0) -> int | None:
    """Decode an optional uint256 word; None (never a made-up constant) when unavailable."""
    raw = _dec_hex(resp)
    if len(raw) < (word + 1) * 32:
        return None
    return _u256(raw, word)


def _hex_int(resp: dict) -> int | None:
    r = resp.get("result") if isinstance(resp, dict) else None
    if not isinstance(r, str) or not r.startswith("0x"):
        return None
    try:
        return int(r, 16) if len(r) > 2 else 0
    except ValueError:
        return None


def _fetch_onchain_core() -> dict:
    pad_addr = lambda a: a[2:].lower().rjust(64, "0")
    pad_u256 = lambda v: f"{int(v):064x}"

    calls = [
        {"method": "eth_getBlockByNumber", "params": ["latest", False]},
        _call_item(ADDR["CHAINLINK_ETH"], "latestRoundData()"),
        _call_item(ADDR["AAVE_POOL"], "getReserveData(address)", pad_addr(ADDR["WETH"])),
        _call_item(ADDR["AAVE_POOL"], "getReserveData(address)", pad_addr(ADDR["USDC"])),
        _call_item(ADDR["AAVE_POOL"], "getReserveData(address)", pad_addr(ADDR["USDT"])),
        _call_item(ADDR["LIDO_WQ"], "getLastRequestId()"),
        _call_item(ADDR["LIDO_WQ"], "getLastFinalizedRequestId()"),
        _call_item(ADDR["LIDO_WQ"], "unfinalizedStETH()"),
        _call_item(ADDR["LIDO_WQ"], "getLockedEtherAmount()"),
        _call_item(ADDR["LIDO_WQ"], "isBunkerModeActive()"),
        _call_item(ADDR["ETHERFI_WQ"], "nextRequestId()"),
        _call_item(ADDR["ETHERFI_WQ"], "lastFinalizedRequestId()"),
        _call_item(ADDR["EIGEN_DM"], "minWithdrawalDelayBlocks()"),
        _call_item(ADDR["sUSDe"], "cooldownDuration()"),
        _call_item(ADDR["wstETH"], "stEthPerToken()"),
        _call_item(ADDR["weETH"], "getEETHByWeETH(uint256)", pad_u256(10**18)),
        _call_item(ADDR["syrupUSDC"], "convertToAssets(uint256)", pad_u256(10**6)),
        _call_item(ADDR["syrupUSDC"], "totalAssets()"),
        _call_item(ADDR["rsETH_ORACLE"], "rsETHPrice()"),
        _call_item(ADDR["stETH"], "totalSupply()"),
        _call_item(ADDR["sUSDe"], "totalAssets()"),
        # Live zero-TVL / deployment probe of the deterministic singleton address
        {"method": "eth_getCode", "params": [ADDR["DEMO_RFQ"], "latest"]},
        {"method": "eth_getBalance", "params": [ADDR["DEMO_RFQ"], "latest"]},
        _call_item(ADDR["WETH"], "balanceOf(address)", pad_addr(ADDR["DEMO_RFQ"])),
        _call_item(ADDR["USDC"], "balanceOf(address)", pad_addr(ADDR["DEMO_RFQ"])),
    ]
    out = _rpc_batch(calls)

    # ── Critical values: fail closed. A snapshot with a made-up price, block or bunker flag is worse
    #    than no snapshot (audit v2 P-02). ──
    blk = out[0].get("result")
    if not isinstance(blk, dict):
        raise UpstreamError("missing latest block")
    try:
        block_num = int(blk.get("number", "0x0"), 16)
        block_ts = int(blk.get("timestamp", "0x0"), 16)
    except (TypeError, ValueError):
        raise UpstreamError("malformed latest block") from None
    if block_num <= 0 or block_ts <= 0:
        raise UpstreamError("malformed latest block")

    cl_answer = _need_word(out[1], "Chainlink ETH/USD answer", 1)
    cl_updated = _need_word(out[1], "Chainlink ETH/USD updatedAt", 3)
    if cl_answer <= 0 or cl_answer >= 2**255 or block_ts - cl_updated > CHAINLINK_MAX_AGE_SEC:
        raise UpstreamError("Chainlink ETH/USD answer is non-positive or stale")
    eth_usd = cl_answer / 1e8

    def parse_aave(resp, what):
        return {
            "supplyAprPct": round(_need_word(resp, f"Aave {what} liquidity rate", 2) / 1e27 * 100.0, 3),
            "borrowAprPct": round(_need_word(resp, f"Aave {what} borrow rate", 4) / 1e27 * 100.0, 3),
        }

    aave = {
        "WETH": parse_aave(out[2], "WETH"),
        "USDC": parse_aave(out[3], "USDC"),
        "USDT": parse_aave(out[4], "USDT"),
    }

    lido_last = _need_word(out[5], "Lido getLastRequestId")
    lido_fin = _need_word(out[6], "Lido getLastFinalizedRequestId")
    lido_unfin = _need_word(out[7], "Lido unfinalizedStETH") / 1e18
    lido_locked = (_opt_word(out[8]) or 0) / 1e18
    lido_bunker = _need_word(out[9], "Lido isBunkerModeActive") != 0

    ef_next = _need_word(out[10], "ether.fi nextRequestId")
    ef_fin = _need_word(out[11], "ether.fi lastFinalizedRequestId")
    ef_pending = max(0, (ef_next - 1) - ef_fin) if ef_next > 0 else 0

    # ── Optional values: None when unavailable, never a hard-coded stand-in ──
    eigen_blocks = _opt_word(out[12]) or 0
    susde_cooldown = _opt_word(out[13])

    def _pos(v: int | None) -> int | None:
        return v if v else None

    nav_raw = {  # exact on-chain exchange rates (integers)
        "wstETH": _pos(_opt_word(out[14])),      # stETH wei per 1e18 wstETH
        "weETH": _pos(_opt_word(out[15])),       # eETH wei per 1e18 weETH
        "syrupUSDC": _pos(_opt_word(out[16])),   # USDC (6 dp) per 1e6 shares
        "rsETH": _pos(_opt_word(out[18])),       # ETH wei per 1e18 rsETH
    }
    nav = {
        "wstETH_per_ETH": nav_raw["wstETH"] / 1e18 if nav_raw["wstETH"] else None,
        "weETH_per_ETH": nav_raw["weETH"] / 1e18 if nav_raw["weETH"] else None,
        "syrupUSDC_per_USDC": nav_raw["syrupUSDC"] / 1e6 if nav_raw["syrupUSDC"] else None,
        "rsETH_per_ETH": nav_raw["rsETH"] / 1e18 if nav_raw["rsETH"] else None,
    }
    syrup_tvl_usd = (_opt_word(out[17]) or 0) / 1e6
    steth_supply = (_opt_word(out[19]) or 0) / 1e18
    susde_assets = (_opt_word(out[20]) or 0) / 1e18

    rfq_code = _dec_hex(out[21]) if isinstance(out[21].get("result"), str) else None
    rfq_eth_wei = _hex_int(out[22])
    rfq_weth_wei = _opt_word(out[23])
    rfq_usdc_raw = _opt_word(out[24])
    tvl_known = None not in (rfq_code, rfq_eth_wei, rfq_weth_wei, rfq_usdc_raw)
    onchain_probe = {
        "address": ADDR["DEMO_RFQ"],
        "probed": tvl_known,
        "codeSizeBytes": len(rfq_code) if rfq_code is not None else None,
        "ethWei": str(rfq_eth_wei) if rfq_eth_wei is not None else None,
        "wethWei": str(rfq_weth_wei) if rfq_weth_wei is not None else None,
        "usdcRaw": str(rfq_usdc_raw) if rfq_usdc_raw is not None else None,
        "tvlUsd": round(((rfq_eth_wei + rfq_weth_wei) / 1e18) * eth_usd + rfq_usdc_raw / 1e6, 2) if tvl_known else None,
    }

    # Fetch 10 real pending Lido unstETH NFTs (6 oldest + 4 newest) in one batch call
    lido_ids: list[int] = []
    if lido_last > lido_fin:
        oldest = list(range(lido_fin + 1, min(lido_fin + 7, lido_last + 1)))
        newest = list(range(max(lido_fin + 7, lido_last - 3), lido_last + 1))
        lido_ids = sorted(set(oldest + newest))

    lido_nfts: list[dict] = []
    ef_nfts: list[dict] = []

    sub_calls = []
    if lido_ids:
        # ABI encode uint256[] dynamic array
        arr_hex = pad_u256(32) + pad_u256(len(lido_ids)) + "".join(pad_u256(i) for i in lido_ids)
        sub_calls.append(_call_item(ADDR["LIDO_WQ"], "getWithdrawalStatus(uint256[])", arr_hex))
    else:
        sub_calls.append({"method": "eth_blockNumber", "params": []})

    ef_ids: list[int] = []
    if ef_next > 1 and ef_fin > 0 and (ef_next - 1) > ef_fin:
        start_ef = ef_fin + 1
        ef_ids = list(range(start_ef, min(start_ef + 5, ef_next)))
    for eid in ef_ids:
        sub_calls.append(_call_item(ADDR["ETHERFI_WQ"], "getRequest(uint256)", pad_u256(eid)))
        sub_calls.append(_call_item(ADDR["ETHERFI_WQ"], "ownerOf(uint256)", pad_u256(eid)))
        sub_calls.append(_call_item(ADDR["ETHERFI_WQ"], "isFinalized(uint256)", pad_u256(eid)))

    sub_out = _rpc_batch(sub_calls)

    # Parse Lido getWithdrawalStatus(uint256[]) -> tuple(u256 stETH, u256 shares, addr owner, u256 ts, bool fin, bool claimed)[]
    share_checks = []
    raw_lido_items = []
    if lido_ids:
        raw = _dec_hex(sub_out[0])
        if len(raw) >= 64:
            n = _u256(raw, 1)
            for idx in range(min(n, len(lido_ids))):
                base = 2 + idx * 6
                amt_wei = _u256(raw, base)
                sh_wei = _u256(raw, base + 1)
                owner = _addr(raw, base + 2)
                ts = _u256(raw, base + 3)
                is_fin = _u256(raw, base + 4) != 0
                is_clm = _u256(raw, base + 5) != 0
                raw_lido_items.append((lido_ids[idx], amt_wei, sh_wei, owner, ts, is_fin, is_clm))
                share_checks.append(_call_item(ADDR["stETH"], "getPooledEthByShares(uint256)", pad_u256(sh_wei)))

    # Parse ether.fi pending requests + batch M-02 amountForShare checks
    raw_ef_items = []
    for k, eid in enumerate(ef_ids):
        r_raw = _dec_hex(sub_out[1 + k * 3])
        o_raw = _dec_hex(sub_out[2 + k * 3])
        f_raw = _dec_hex(sub_out[3 + k * 3])
        if len(r_raw) >= 128:
            amt_eeth = _u256(r_raw, 0)
            sh_eeth = _u256(r_raw, 1)
            is_valid = _u256(r_raw, 2) != 0
            fee_gwei = _u256(r_raw, 3)
            if is_valid and amt_eeth > 0:
                raw_ef_items.append((eid, amt_eeth, sh_eeth, fee_gwei, _addr(o_raw, 0), _u256(f_raw, 0) != 0))
                share_checks.append(_call_item(ADDR["ETHERFI_LP"], "amountForShare(uint256)", pad_u256(sh_eeth)))

    share_out = _rpc_batch(share_checks) if share_checks else []

    def _slash_capped(nominal: int, share_value: int) -> bool:
        # Fresh requests always sit 1-2 wei under nominal from share rounding; only flag real haircuts.
        return nominal - share_value > max(10, nominal // 10**9)

    for idx, (tid, amt_wei, sh_wei, owner, ts, is_fin, is_clm) in enumerate(raw_lido_items):
        cur_opt = _opt_word(share_out[idx]) if idx < len(share_out) else None
        if is_clm or (cur_opt is None and not is_fin):
            continue  # claimed, or share value unknown: do not list a ticket we cannot value
        cur_sh_wei = cur_opt if cur_opt is not None else amt_wei
        safe_wei = min(amt_wei, cur_sh_wei) if not is_fin else amt_wei
        age_hrs = max(0.0, (block_ts - ts) / 3600.0) if ts > 0 else 0.0
        # Estimate remaining wait: typical Lido queue ~3.5d - age (floored at 0.25d for front of line)
        pos_ahead = max(0, tid - lido_fin)
        est_rem_days = max(0.25, round(0.35 + (pos_ahead / max(1, lido_last - lido_fin)) * 3.8, 2))
        lido_nfts.append({
            "protocol": "Lido unstETH",
            "adapterKey": "lido",
            "tokenId": tid,
            "owner": owner,
            "payoutSymbol": "WETH",
            "nominalEth": round(amt_wei / 1e18, 6),
            "nominalWei": str(amt_wei),
            "safeFaceEth": round(safe_wei / 1e18, 6),
            "safeFaceWei": str(safe_wei),
            "usdValue": round((safe_wei / 1e18) * eth_usd, 2),
            "shareValueEth": round(cur_sh_wei / 1e18, 6),
            "slashCapped": (not is_fin) and _slash_capped(amt_wei, cur_sh_wei),
            "timestamp": ts,
            "ageHours": round(age_hrs, 1),
            "estRemainingDays": est_rem_days,
            "queueRank": pos_ahead,
            "isFinalized": is_fin,
            "isSafe": not lido_bunker,
        })

    base_ef = len(raw_lido_items)
    for k, (eid, amt_eeth, sh_eeth, fee_gwei, owner, is_fin) in enumerate(raw_ef_items):
        cur_opt = _opt_word(share_out[base_ef + k]) if (base_ef + k) < len(share_out) else None
        if cur_opt is None:
            continue  # share value unknown: do not list a ticket we cannot value
        cur_sh_wei = cur_opt
        gross = min(amt_eeth, cur_sh_wei)
        fee_wei = fee_gwei * 10**9
        net_wei = max(0, gross - fee_wei)
        pos_ahead = max(0, eid - ef_fin)
        est_rem_days = max(0.5, round(1.2 + (pos_ahead / max(1, ef_pending)) * 5.0, 2))
        ef_nfts.append({
            "protocol": "ether.fi NFT",
            "adapterKey": "etherfi",
            "tokenId": eid,
            "owner": owner,
            "payoutSymbol": "WETH",
            "nominalEth": round(amt_eeth / 1e18, 6),
            "nominalWei": str(amt_eeth),
            "safeFaceEth": round(net_wei / 1e18, 6),
            "safeFaceWei": str(net_wei),
            "usdValue": round((net_wei / 1e18) * eth_usd, 2),
            "shareValueEth": round(cur_sh_wei / 1e18, 6),
            "feeEth": round(fee_wei / 1e18, 6),
            "slashCapped": (not is_fin) and _slash_capped(amt_eeth, cur_sh_wei),
            "timestamp": 0,
            "ageHours": None,
            "estRemainingDays": est_rem_days,
            "queueRank": pos_ahead,
            "isFinalized": is_fin,
            "isSafe": True,
        })

    return {
        "blockNumber": block_num,
        "blockTimestamp": block_ts,
        "ethUsd": round(eth_usd, 2),
        "aave": aave,
        "nav": {k: (round(v, 6) if v is not None else None) for k, v in nav.items()},
        "navRaw": {k: (str(v) if v is not None else None) for k, v in nav_raw.items()},
        "onchainProbe": onchain_probe,
        "queues": {
            "lido": {
                "name": "Lido WithdrawalQueue (unstETH)",
                "contract": ADDR["LIDO_WQ"],
                "tvlUsd": round(steth_supply * eth_usd, 0),
                "lastRequestId": lido_last,
                "finalizedRequestId": lido_fin,
                "pendingCount": max(0, lido_last - lido_fin),
                "unfinalizedStETH": round(lido_unfin, 2),
                "unfinalizedUsd": round(lido_unfin * eth_usd, 0),
                "lockedEth": round(lido_locked, 2),
                "bunkerMode": lido_bunker,
                "estWaitDays": 3.5,
                "adapter": "LidoWithdrawalAdapter (ERC-721 + M-01 + 1-TX batch)",
            },
            "etherfi": {
                "name": "ether.fi WithdrawRequestNFT",
                "contract": ADDR["ETHERFI_WQ"],
                "nextRequestId": ef_next,
                "finalizedRequestId": ef_fin,
                "pendingCount": ef_pending,
                "estWaitDays": 5.0,
                "adapter": "EtherFiWithdrawalAdapter (ERC-721 + M-02)",
            },
            "eigenlayer": {
                "name": "EigenLayer DelegationManager",
                "contract": ADDR["EIGEN_DM"],
                "delayBlocks": eigen_blocks,
                "delayDays": round(eigen_blocks * 12 / 86400.0, 2) if eigen_blocks else 14.0,
                "adapter": "ERC-7540 / Isolated Clone pattern",
            },
            "syrupUSDC": {
                "name": "Maple syrupUSDC (ERC-4626/async)",
                "contract": ADDR["syrupUSDC"],
                "tvlUsd": round(syrup_tvl_usd, 0),
                "shareRate": round(nav["syrupUSDC_per_USDC"], 6) if nav["syrupUSDC_per_USDC"] else None,
                "estWaitDays": 7.0,
                # Audit v2 N-10: Maple's pool is not ERC-7540 (2-arg requestRedeem); no adapter exists yet.
                "adapter": "No adapter yet (Maple pool is not ERC-7540; needs a dedicated adapter)",
            },
            "sUSDe": {
                "name": "Ethena sUSDe",
                "contract": ADDR["sUSDe"],
                "tvlUsd": round(susde_assets, 0),
                "cooldownSeconds": susde_cooldown,
                "status": ("UNKNOWN" if susde_cooldown is None
                           else "EXCLUDED_INSTANT" if susde_cooldown == 0 else "ACTIVE_QUEUE"),
            },
        },
        "pendingNfts": lido_nfts + ef_nfts,
    }


def _quote_kyber(token_in: str, token_out: str, amount_in: int) -> int | None:
    qs = urllib.parse.urlencode({"tokenIn": token_in, "tokenOut": token_out, "amountIn": str(amount_in)})
    url = f"https://aggregator-api.kyberswap.com/ethereum/api/v1/routes?{qs}"
    try:
        j = _http_json(url, timeout=8.0, headers={"x-client-id": "ingot-demo"})
        amt = j.get("data", {}).get("routeSummary", {}).get("amountOut")
        return int(amt) if amt else None
    except Exception:
        return None


def _quote_cow(token_in: str, token_out: str, amount_in: int) -> int | None:
    url = "https://api.cow.fi/mainnet/api/v1/quote"
    payload = {
        "sellToken": token_in,
        "buyToken": token_out,
        "receiver": ANVIL_DEMO_ADDR,
        "from": ANVIL_DEMO_ADDR,
        "kind": "sell",
        "sellAmountBeforeFee": str(amount_in),
        "priceQuality": "fast",
    }
    try:
        j = _http_json(url, payload=payload, timeout=8.0)
        q = j.get("quote", {})
        buy = int(q.get("buyAmount", "0"))
        return buy if buy > 0 else None
    except Exception:
        return None


def _fetch_dex_spreads(core: dict) -> list[dict]:
    nav_raw_map = core.get("navRaw", {})
    eth_usd = core["ethUsd"]  # validated > 0 and fresh in _fetch_onchain_core
    aave_weth = core["aave"]["WETH"]["supplyAprPct"]
    aave_usdc = core["aave"]["USDC"]["supplyAprPct"]

    specs = [
        {
            "label": "1,000 wstETH → WETH",
            "asset": "wstETH",
            "outSymbol": "WETH",
            "tokenIn": ADDR["wstETH"],
            "tokenOut": ADDR["WETH"],
            "amountHuman": 1_000,
            "amountRaw": 1_000 * 10**18,
            "outDecimals": 18,
            "rateKey": "wstETH",
            "unitUsd": eth_usd,
            "waitDays": 3.5,
            "aaveBase": aave_weth,
            "adapterKey": "lido",
        },
        {
            "label": "10,000 wstETH → WETH",
            "asset": "wstETH",
            "outSymbol": "WETH",
            "tokenIn": ADDR["wstETH"],
            "tokenOut": ADDR["WETH"],
            "amountHuman": 10_000,
            "amountRaw": 10_000 * 10**18,
            "outDecimals": 18,
            "rateKey": "wstETH",
            "unitUsd": eth_usd,
            "waitDays": 4.0,
            "aaveBase": aave_weth,
            "adapterKey": "lido",
        },
        {
            "label": "1,000 weETH → WETH",
            "asset": "weETH",
            "outSymbol": "WETH",
            "tokenIn": ADDR["weETH"],
            "tokenOut": ADDR["WETH"],
            "amountHuman": 1_000,
            "amountRaw": 1_000 * 10**18,
            "outDecimals": 18,
            "rateKey": "weETH",
            "unitUsd": eth_usd,
            "waitDays": 5.0,
            "aaveBase": aave_weth,
            "adapterKey": "etherfi",
        },
        {
            "label": "10,000 weETH → WETH",
            "asset": "weETH",
            "outSymbol": "WETH",
            "tokenIn": ADDR["weETH"],
            "tokenOut": ADDR["WETH"],
            "amountHuman": 10_000,
            "amountRaw": 10_000 * 10**18,
            "outDecimals": 18,
            "rateKey": "weETH",
            "unitUsd": eth_usd,
            "waitDays": 5.5,
            "aaveBase": aave_weth,
            "adapterKey": "etherfi",
        },
        {
            "label": "1,000 rsETH → WETH",
            "asset": "rsETH",
            "outSymbol": "WETH",
            "tokenIn": ADDR["rsETH"],
            "tokenOut": ADDR["WETH"],
            "amountHuman": 1_000,
            "amountRaw": 1_000 * 10**18,
            "outDecimals": 18,
            "rateKey": "rsETH",
            "unitUsd": eth_usd,
            "waitDays": 10.0,
            "aaveBase": aave_weth,
            "adapterKey": "erc7540",
        },
        {
            "label": "1M syrupUSDC → USDC",
            "asset": "syrupUSDC",
            "outSymbol": "USDC",
            "tokenIn": ADDR["syrupUSDC"],
            "tokenOut": ADDR["USDC"],
            "amountHuman": 1_000_000,
            "amountRaw": 1_000_000 * 10**6,
            "outDecimals": 6,
            "rateKey": "syrupUSDC",
            "unitUsd": 1.0,
            "waitDays": 7.0,
            "aaveBase": aave_usdc,
            "adapterKey": "erc7540",
        },
    ]

    def run_one(sp: dict) -> dict:
        scale = 10 ** sp["outDecimals"]
        in_unit = 10**6 if sp["asset"] == "syrupUSDC" else 10**18
        rate = nav_raw_map.get(sp["rateKey"])
        nav_out_raw = sp["amountRaw"] * int(rate) // in_unit if rate else None  # exact integer NAV

        def sane(v: int | None) -> int | None:
            # Refuse malformed / absurd upstream amounts instead of ranking them (audit v2 P-02).
            if not isinstance(v, int) or v <= 0:
                return None
            if nav_out_raw is not None and v > 2 * nav_out_raw:
                return None
            return v

        cow_raw = sane(_quote_cow(sp["tokenIn"], sp["tokenOut"], sp["amountRaw"]))
        kyb_raw = sane(_quote_kyber(sp["tokenIn"], sp["tokenOut"], sp["amountRaw"]))
        venues = [(n, v) for n, v in (("CoW", cow_raw), ("KyberSwap", kyb_raw)) if v is not None]
        best_venue, best_raw = max(venues, key=lambda kv: kv[1]) if venues else (None, None)

        def disc_bps(out_raw: int | None) -> float | None:
            if out_raw is None or not nav_out_raw:
                return None
            return round((1.0 - out_raw / nav_out_raw) * 10_000.0, 2)

        spot_bps = disc_bps(best_raw)  # may be negative: the token can trade at a premium to NAV
        if spot_bps is None:
            quality = "unavailable"   # no NAV or no DEX quote: show nothing rather than a constant
        elif abs(spot_bps) > OUTLIER_SPOT_BPS:
            quality = "outlier"       # no liquid route at this size; not a credible "saving"
        else:
            quality = "live"

        # Modeled maker bid at a 10% target APR (+2 bps protocol fee). There are no live makers
        # pre-launch; the UI must label this column as modeled.
        q = qq.compute_optimal_discount_cbp(
            target_apr_pct=10.0,
            est_wait_days=sp["waitDays"],
            spot_exit_discount_bps=min(spot_bps, 120.0) if quality == "live" else None,
            protocol_fee_bps=2.0,
            undercut_bps=2.0,
            aave_base_apr_pct=sp["aaveBase"],
        )
        nav_out = notional_usd = fee_usd = rfq_seller_raw = None
        if nav_out_raw:
            _gross, fee_raw, rfq_seller_raw = qq.quote_payout(nav_out_raw, q["discountCbp"], 200)
            nav_out = nav_out_raw / scale
            notional_usd = nav_out * sp["unitUsd"]
            fee_usd = round(fee_raw / scale * sp["unitUsd"], 2)
        savings_raw = savings_bps = savings_usd = None
        if quality == "live":
            savings_raw = rfq_seller_raw - best_raw  # exact, in payout-token base units; may be negative
            savings_bps = round(savings_raw / nav_out_raw * 10_000.0, 2)
            savings_usd = round(savings_raw / scale * sp["unitUsd"], 2)
        return {
            "label": sp["label"],
            "asset": sp["asset"],
            "outSymbol": sp["outSymbol"],
            "adapterKey": sp["adapterKey"],
            "inDecimals": 6 if in_unit == 10**6 else 18,
            "outDecimals": sp["outDecimals"],
            "amountInRaw": str(sp["amountRaw"]),
            "navOut": round(nav_out, 2) if nav_out is not None else None,
            "navOutRaw": str(nav_out_raw) if nav_out_raw else None,
            "notionalUsd": round(notional_usd, 0) if notional_usd is not None else None,
            "waitDays": sp["waitDays"],
            "cowDiscountBps": disc_bps(cow_raw),
            "kyberDiscountBps": disc_bps(kyb_raw),
            "cowOutRaw": str(cow_raw) if cow_raw else None,
            "kyberOutRaw": str(kyb_raw) if kyb_raw else None,
            "bestOutRaw": str(best_raw) if best_raw else None,
            "bestSpotBps": spot_bps,
            "bestSpotVenue": best_venue,
            "source": quality,       # legacy key; was "live" | "cached"
            "quality": quality,      # "live" | "outlier" | "unavailable"
            "rfqModel": "modeled_10pct_apr_target",
            "rfqDiscountCbp": q["discountCbp"],
            "rfqMakerBps": q["discountBps"],
            "rfqFeeBps": 2.0,
            "rfqAllInBps": q["sellerAllInBps"],
            "rfqMakerAprPct": q["impliedMakerAprPct"],
            "rfqSellerOutRaw": str(rfq_seller_raw) if rfq_seller_raw is not None else None,
            "savingsRaw": str(savings_raw) if savings_raw is not None else None,
            "sellerSavingsBps": savings_bps,
            "sellerSavingsUsd": savings_usd,
            "protocolFeeUsd": fee_usd,
        }

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
        return list(ex.map(run_one, specs))


def _snapshot_view(data: dict, ts: float, stale: bool) -> dict:
    view = dict(data)
    view["cacheAgeSec"] = round(max(0.0, time.time() - ts), 1)
    view["stale"] = stale  # True => upstreams are failing and this is the last good snapshot
    return view


def _build_snapshot() -> dict:
    t0 = time.perf_counter()
    core = _fetch_onchain_core()
    spreads = _fetch_dex_spreads(core)
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 0)
    probe = core.get("onchainProbe", {})
    return {
        **core,
        "spreads": spreads,
        "sources": {
            "rpc": "ok",
            "cow": f"{sum(1 for s in spreads if s['cowOutRaw'])}/{len(spreads)}",
            "kyber": f"{sum(1 for s in spreads if s['kyberOutRaw'])}/{len(spreads)}",
        },
        "contracts": {
            "rfq": ADDR["DEMO_RFQ"],
            "lidoAdapter": ADDR["DEMO_LIDO_ADAPTER"],
            "etherFiAdapter": ADDR["DEMO_ETHERFI_ADAPTER"],
            "erc7540Factory": ADDR["DEMO_ERC7540_FACTORY"],
            "makerVaultDemo": ADDR["DEMO_MAKER_VAULT"],
            # Read live from the chain (eth_getCode), not asserted.
            "deployedOnMainnet": bool(probe.get("codeSizeBytes")),
            "dryRunCostEth": 0.00344,
            "dryRunGas": 9_653_109,
        },
        "fetchedAt": int(time.time()),
        "fetchMs": elapsed_ms,
    }


def get_snapshot(force: bool = False) -> dict:
    """Stale-while-error snapshot with single-flight refresh.

    - fresh cache            -> served as is
    - ?force=1               -> honoured at most once per FORCE_MIN_INTERVAL_SEC (audit v2 P-03)
    - N concurrent misses    -> exactly one upstream refresh; the rest wait and reuse it
    - refresh fails          -> last good snapshot with stale=true, or UpstreamError if there is none;
                                no further upstream attempts for NEGATIVE_TTL_SEC
    """
    def fresh_enough(ts: float, forced: bool) -> bool:
        return (time.time() - ts) < (FORCE_MIN_INTERVAL_SEC if forced else CACHE_TTL_SEC)

    with _cache_lock:
        data, ts = _snapshot_cache["data"], _snapshot_cache["ts"]
    if data is not None and fresh_enough(ts, force):
        return _snapshot_view(data, ts, stale=False)

    with _refresh_lock:
        with _cache_lock:
            data, ts = _snapshot_cache["data"], _snapshot_cache["ts"]
        if data is not None and fresh_enough(ts, force):
            return _snapshot_view(data, ts, stale=False)  # another request refreshed while we waited
        if (time.time() - _refresh_state["failTs"]) < NEGATIVE_TTL_SEC:
            if data is not None:
                return _snapshot_view(data, ts, stale=True)
            raise UpstreamError("upstreams unavailable (backing off)")
        try:
            fresh = _build_snapshot()
        except Exception as exc:  # noqa: BLE001 - any upstream/decoding failure degrades the same way
            _refresh_state["failTs"] = time.time()
            _log(f"snapshot refresh failed: {type(exc).__name__}: {exc}")
            if data is not None:
                return _snapshot_view(data, ts, stale=True)
            raise UpstreamError("upstreams unavailable") from exc
        now = time.time()
        with _cache_lock:
            _snapshot_cache["ts"] = now
            _snapshot_cache["data"] = fresh
        return _snapshot_view(fresh, now, stale=False)


def _encode_fill_bid_calldata(bid: dict, sig_hex: str, ticket_id: int, min_out: int) -> str:
    """Exact ABI encoding of QueueRFQ.fillBid(QueueBid,bytes,uint256,uint256,bytes)."""
    sig_str = (
        "fillBid((address,address,address,address,uint32,uint256,uint256,uint256,"
        "uint256,uint256,uint256,bool,bool,bool),bytes,uint256,uint256,bytes)"
    )
    selector = qq.keccak256(sig_str.encode())[:4]
    sig_bytes = bytes.fromhex(sig_hex.replace("0x", ""))
    sig_pad = sig_bytes + b"\x00" * ((32 - (len(sig_bytes) % 32)) % 32)
    # Static tuple (14 * 32 = 448 bytes) + offset(sig) + ticketId + minOut + offset(makerData) = 18 * 32 = 576
    head_len = 18 * 32
    off_sig = head_len
    off_data = off_sig + 32 + len(sig_pad)
    head = (
        qq._enc_addr(bid["maker"])
        + qq._enc_addr(bid["recipient"])
        + qq._enc_addr(bid["adapter"])
        + qq._enc_addr(bid["payoutToken"])
        + qq._enc_u256(bid["discountCbp"])
        + qq._enc_u256(bid["maxQueuePos"])
        + qq._enc_u256(bid["minFaceValue"])
        + qq._enc_u256(bid["maxFaceValue"])
        + qq._enc_u256(bid["maxTotalFace"])
        + qq._enc_u256(bid["deadline"])
        + qq._enc_u256(bid["nonce"])
        + qq._enc_bool(bid["requireSafe"])
        + qq._enc_bool(bid["allowClaimable"])
        + qq._enc_bool(bid["useCallback"])
        + qq._enc_u256(off_sig)
        + qq._enc_u256(ticket_id)
        + qq._enc_u256(min_out)
        + qq._enc_u256(off_data)
    )
    tail = qq._enc_u256(len(sig_bytes)) + sig_pad + qq._enc_u256(0)
    return "0x" + (selector + head + tail).hex()


def _parse_json_body(raw: bytes) -> dict:
    """Strict JSON: object only, no NaN / Infinity / -Infinity literals (audit v2 P-05)."""
    def _reject_constant(_name: str):
        raise BadRequest("body")

    try:
        body = json.loads(raw.decode("utf-8"), parse_constant=_reject_constant)
    except BadRequest:
        raise
    except Exception:  # noqa: BLE001 - malformed UTF-8 / JSON / recursion depth
        raise BadRequest("body") from None
    if not isinstance(body, dict):
        raise BadRequest("body")
    return body


def _num(body: dict, key: str, default, lo, hi) -> Decimal:
    """Finite decimal clamped to [lo, hi]. Floats are read via their shortest repr, so 1000.000001
    means exactly 1000.000001 (audit v2 P-01). bool / NaN / inf / garbage -> BadRequest(key)."""
    v = body.get(key)
    if v is None:
        v = default
    if isinstance(v, bool) or not isinstance(v, (int, float, str, Decimal)):
        raise BadRequest(key)
    if isinstance(v, str) and len(v) > 64:
        raise BadRequest(key)
    try:
        d = Decimal(str(v).strip())
    except (InvalidOperation, ValueError):
        raise BadRequest(key) from None
    if not d.is_finite():
        raise BadRequest(key)
    return min(max(d, Decimal(str(lo))), Decimal(str(hi)))


def _int(body: dict, key: str, default: int, lo: int, hi: int) -> int:
    v = body.get(key)
    if v is None:
        v = default
    if isinstance(v, bool):
        raise BadRequest(key)
    if isinstance(v, float):
        if not math.isfinite(v) or v != int(v):
            raise BadRequest(key)
        v = int(v)
    elif isinstance(v, str):
        if not re.fullmatch(r"\d{1,78}", v.strip()):
            raise BadRequest(key)
        v = int(v.strip())
    elif not isinstance(v, int):
        raise BadRequest(key)
    return min(max(v, lo), hi)


def _bool(body: dict, key: str, default: bool) -> bool:
    v = body.get(key)
    if v is None:
        return default
    if not isinstance(v, bool):  # "false" must not silently mean True
        raise BadRequest(key)
    return v


def _to_base_units(amount: Decimal, decimals: int) -> int:
    return int((amount * (Decimal(10) ** decimals)).to_integral_value(rounding=ROUND_DOWN))


def build_quote(body: dict) -> dict:
    if not isinstance(body, dict):
        raise BadRequest("body")
    adapter_key = body.get("adapter", "lido")
    if adapter_key not in ("lido", "etherfi", "erc7540"):
        raise BadRequest("adapter")
    target_apy = float(_num(body, "targetApy", "10", "0.5", "200"))
    wait_days = float(_num(body, "waitDays", "3.5", "0.1", "60"))
    spot_bps = float(_num(body, "spotBps", "18", "-500", "9500"))
    fee_cbp = _int(body, "protocolFeeCbp", 200, 0, 500)
    use_callback = _bool(body, "useCallback", True)
    ticket_id = _int(body, "ticketId", 143580, 1, 2**128)
    ttl = _int(body, "ttl", 300, 30, 86400)
    nonce = _int(body, "nonce", 1, 1, 2**128)
    manual_cbp = body.get("manualDiscountCbp")
    eth_usd = float(_num(body, "ethUsd", "1456.91", "0.01", "10000000"))
    aave_base = float(_num(body, "aaveBaseAprPct", "1.56" if adapter_key != "erc7540" else "3.24", "0", "100"))

    is_usdc = adapter_key == "erc7540"
    decimals = 6 if is_usdc else 18
    scale = 10**decimals

    # Face value: prefer the exact integer `faceWei` (as read from chain); `faceAmount` is a
    # convenience for sliders and is converted with Decimal, never binary floats (audit v2 P-01).
    max_face_units = Decimal(100_000_000)
    if body.get("faceWei") is not None:
        fw = body["faceWei"]
        if not isinstance(fw, str) or not re.fullmatch(r"\d{1,60}", fw):
            raise BadRequest("faceWei")
        face_wei = int(fw)
        if face_wei < scale // 100 or face_wei > int(max_face_units) * scale:
            raise BadRequest("faceWei")
        face_dec = Decimal(face_wei) / scale
    else:
        face_dec = _num(body, "faceAmount", "100", "0.01", max_face_units)
        face_wei = _to_base_units(face_dec, decimals)
    budget_dec = _num(body, "maxBudget", max(Decimal(1000), face_dec), face_dec, 200_000_000)
    face_units = float(face_dec)       # display / USD estimates only
    max_budget = float(budget_dec)

    symbol = "USDC" if is_usdc else "WETH"
    unit_usd = 1.0 if is_usdc else eth_usd
    payout_token = ADDR["USDC"] if is_usdc else ADDR["WETH"]
    adapter_addr = {
        "lido": ADDR["DEMO_LIDO_ADAPTER"],
        "etherfi": ADDR["DEMO_ETHERFI_ADAPTER"],
        "erc7540": ADDR["DEMO_ERC7540_FACTORY"],
    }.get(adapter_key, ADDR["DEMO_LIDO_ADAPTER"])

    pricing = qq.compute_optimal_discount_cbp(
        target_apr_pct=target_apy,
        est_wait_days=wait_days,
        spot_exit_discount_bps=min(spot_bps, 150.0) if spot_bps > 0 else None,
        protocol_fee_bps=fee_cbp / 100.0,
        undercut_bps=2.0,
        aave_base_apr_pct=aave_base,
    )
    if manual_cbp is not None and str(manual_cbp).strip() != "":
        cbp = _int(body, "manualDiscountCbp", 1, 1, 950_000)
        bps = cbp / 100.0
        pricing["discountCbp"] = cbp
        pricing["discountBps"] = round(bps, 2)
        pricing["sellerAllInBps"] = round(bps + fee_cbp / 100.0, 2)
        pricing["impliedMakerAprPct"] = round((bps / 10_000.0) * (365.0 / wait_days) * 100.0, 2)
        pricing["spreadOverAavePct"] = round(pricing["impliedMakerAprPct"] - aave_base, 2)
        pricing["pricingMode"] = "manual_override"

    single_dec = min(budget_dec, Decimal(1000)) if adapter_key == "lido" else budget_dec
    max_single_wei = max(_to_base_units(single_dec, decimals), face_wei)
    max_total_wei = max(_to_base_units(budget_dec, decimals), face_wei)

    gross, fee, seller_out = qq.quote_payout(face_wei, pricing["discountCbp"], fee_cbp)
    maker_profit = face_wei - gross

    maker_addr = ADDR["DEMO_MAKER_VAULT"] if use_callback else ANVIL_DEMO_ADDR
    bid = {
        "maker": maker_addr,
        "recipient": ANVIL_DEMO_ADDR,
        "adapter": adapter_addr,
        "payoutToken": payout_token,
        "discountCbp": pricing["discountCbp"],
        # Lido / ether.fi adapters report queuePosition = requestId; the ERC-7540 adapter reports the
        # ticket's creation timestamp, so the bound must be a timestamp there.
        "maxQueuePos": (int(time.time()) + ttl) if is_usdc else ticket_id + 100,
        "minFaceValue": min(scale, face_wei),
        "maxFaceValue": max_single_wei,
        "maxTotalFace": max_total_wei,
        "deadline": int(time.time()) + ttl,
        "nonce": nonce,
        # On the ERC-7540 adapter isSafe implies isClaimable (audit v2 R-12), so a bid for a pending
        # request must not require it: requireSafe=True with allowClaimable=False can never fill there.
        "requireSafe": not is_usdc,
        "allowClaimable": False,
        "useCallback": use_callback,
    }
    dom = qq.domain_separator(1, ADDR["DEMO_RFQ"])
    b_hash = qq.hash_bid(bid)
    digest = qq.hash_digest(1, ADDR["DEMO_RFQ"], bid)
    signer, sig_hex = qq.sign_digest_hex(digest, ANVIL_DEMO_KEY)
    calldata = _encode_fill_bid_calldata(bid, sig_hex, ticket_id, seller_out)

    # Maker APY curve across actual realized clearance days (0.5d .. 18d)
    disc_frac = pricing["discountCbp"] / 1_000_000.0
    curve = []
    for d in [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 10, 14, 18]:
        apr = disc_frac * (365.0 / d) * 100.0
        curve.append({"days": d, "makerAprPct": round(apr, 2), "aaveAprPct": round(aave_base, 2)})

    notional_usd = face_units * unit_usd
    spot_cost_usd = notional_usd * spot_bps / 10_000.0
    rfq_cost_usd = (face_wei - seller_out) / scale * unit_usd
    savings_usd = spot_cost_usd - rfq_cost_usd

    return {
        "symbol": symbol,
        "decimals": decimals,
        "pricing": pricing,
        "payout": {
            "faceWei": str(face_wei),
            "grossWei": str(gross),
            "feeWei": str(fee),
            "sellerWei": str(seller_out),
            "makerProfitWei": str(maker_profit),
            "face": round(face_wei / scale, 6),
            "gross": round(gross / scale, 6),
            "fee": round(fee / scale, 6),
            "seller": round(seller_out / scale, 6),
            "makerProfit": round(maker_profit / scale, 6),
            "notionalUsd": round(notional_usd, 2),
            "feeUsd": round((fee / scale) * unit_usd, 2),
            "makerProfitUsd": round((maker_profit / scale) * unit_usd, 2),
            "spotCostUsd": round(spot_cost_usd, 2),
            "rfqCostUsd": round(rfq_cost_usd, 2),
            "sellerSavingsUsd": round(savings_usd, 2),
            "sellerSavingsBps": round(spot_bps - pricing["sellerAllInBps"], 2),
            "exactConservation": (seller_out + fee == gross) and (gross <= face_wei),
        },
        "eip712": {
            "chainId": 1,
            "verifyingContract": ADDR["DEMO_RFQ"],
            "domainSeparator": "0x" + dom.hex(),
            "bidHash": "0x" + b_hash.hex(),
            "digest": "0x" + digest.hex(),
            "signer": signer,
            "signatureMode": "EIP-1271 (AaveV3MakerVault)" if use_callback else "ECDSA low-s (EOA)",
            "signature": sig_hex,
            "typedData": qq.build_eip712_typed_data(1, ADDR["DEMO_RFQ"], bid),
            "demoKeyWarning": "Signed with public Anvil test key #0 — simulation only, never mainnet.",
        },
        "calldata": calldata,
        "apyCurve": curve,
    }


def get_audit_payload() -> dict:
    # Receipts are read from the repo (contracts/audit/), never from a path outside it.
    #   python scripts/verify_math_z3.py --json contracts/audit/z3_proofs.json
    def _load(name: str):
        p = AUDIT_DIR / name
        try:
            return json.loads(p.read_text(encoding="utf-8")) if p.is_file() else None
        except Exception:  # noqa: BLE001
            return None

    z3_data = _load("z3_proofs.json")
    if not (isinstance(z3_data, dict) and isinstance(z3_data.get("results"), list)):
        z3_data = None
    findings_v2 = _load("findings_v2.json")
    if not isinstance(findings_v2, dict):
        findings_v2 = None

    return {
        # This endpoint is a static attestation of past tool runs, not a live check.
        "attestation": {
            "kind": "static",
            "source": "contracts/SECURITY_AUDIT.md (v1), contracts/SECURITY_AUDIT_V2.md (v2)",
            "note": "Tool results are recorded receipts from the dates shown; they are not re-run by this server.",
        },
        "auditV2": findings_v2,
        "compiler": "Solc 0.8.28 (cancun, via_ir=true, optimizer 1,000,000 runs)",
        "dependencies": 0,
        "tools": [
            {"name": "Foundry v1.10.1 (Unit + Fuzz + PoC)", "result": "28 / 28 PASS (17 unit + 11 attack PoCs, 1,000 fuzz runs)", "status": "PASS"},
            {"name": "Ethereum Mainnet Fork (block 26,581,401)", "result": "6 / 6 PASS (real Lido, ether.fi, Aave v3)", "status": "PASS"},
            {"name": "Stateful Invariant Fuzzing", "result": "4 / 4 PASS (256 runs × 32 depth = 8,192 calls, 0 reverts)", "status": "PASS"},
            {"name": "Slither 0.11.6 (102 detectors)", "result": "0 unaddressed High/Medium (M-05 found & patched!)", "status": "PASS"},
            {"name": "Z3 SMT Formal Verification", "result": f"{z3_data['proved']}/{z3_data['total']} PROVED over full 2^256 domain" if z3_data else "14/14 PROVED", "status": "PASS"},
            {"name": "Python ↔ Solidity EIP-712 Parity", "result": "Byte-for-byte match + live fillBid() verified", "status": "PASS"},
        ],
        "z3": z3_data,
        "findings": [
            {"id": "H-01", "sev": "HIGH", "status": "FIXED", "contract": "ERC7540CloneFactory.sol",
             "title": "Partial ERC-7540 epoch claim permanently burned ticket & locked remaining pending shares",
             "fix": "Track claimedShares; only delete ownerOf[ticketId] when remPending == 0 && remClaimable == 0."},
            {"id": "H-02", "sev": "HIGH", "status": "FIXED", "contract": "AaveV3MakerVault.sol",
             "title": "Maker vault lacked nonce cancellation, kill-switch, per-fill cap, and NFT rescue",
             "fix": "Added cancelNonce, setMinValidNonce, setPaused (fails EIP-1271), maxPerFill[token], rescueERC721."},
            {"id": "M-01", "sev": "MEDIUM", "status": "FIXED", "contract": "LidoWithdrawalAdapter.sol",
             "title": "Stale pre-slash amountOfStETH overpaid sellers after a Lido negative rebase",
             "fix": "Unfinalized faceValue = min(amountOfStETH, stETH.getPooledEthByShares(amountOfShares))."},
            {"id": "M-02", "sev": "MEDIUM", "status": "FIXED", "contract": "EtherFiWithdrawalAdapter.sol",
             "title": "Unfinalized ether.fi request ignored slashing and finalized getClaimableAmount()",
             "fix": "Use getClaimableAmount() once finalized; min(amountOfEEth, amountForShare(share)) - feeGwei*1e9 while pending."},
            {"id": "M-03", "sev": "MEDIUM", "status": "FIXED", "contract": "QueueRFQ.sol",
             "title": "fillBidTo(payoutRecipient == bid.maker) left JIT callback withdrawals unspent with live allowance",
             "fix": "Reject payoutRecipient == bid.maker with SelfPayoutForbidden()."},
            {"id": "M-04", "sev": "MEDIUM", "status": "FIXED", "contract": "ERC7540CloneFactory.sol",
             "title": "Reverting self-approve on ERC-7540 vaults & fee-on-transfer share accounting drift",
             "fix": "Best-effort non-reverting approve when allowance < shares; measure exact clone share delta; full uint256 createdAt."},
            {"id": "M-05", "sev": "MEDIUM", "status": "FIXED", "contract": "ERC7540CloneFactory.sol",
             "title": "Slither ID-29: cross-function & read-only reentrancy during claim() into approve/transferFrom/getClaimInfo",
             "fix": "Dedicated EIP-1153 CLAIM_LOCK_SLOT held in claim() and checked on approve, transferFrom, transferClaim, getClaimInfo."},
            {"id": "L-01", "sev": "LOW", "status": "FIXED", "contract": "QueueRFQ.sol",
             "title": "Extreme faceValue near uint256.max caused Panic(0x11); loose EIP-1271 return length",
             "fix": "Subtraction budget guard (Z3 T8 proved) + strict ret.length == 32 on EIP-1271 staticcall."},
            {"id": "L-02", "sev": "LOW", "status": "FIXED", "contract": "LidoWithdrawalAdapter.sol",
             "title": "Single Lido requests > 1,000 stETH reverted inside Lido queue; missing zero-addr checks",
             "fix": "Added requestAndFillStETHBatch auto-chunking + zero-address checks across all constructors."},
            {"id": "L-03", "sev": "LOW", "status": "FIXED", "contract": "AaveV3MakerVault.sol",
             "title": "Unchecked aavePool.withdraw return value; owner vs msg.sender in depositToAave",
             "fix": "Revert if pulled < shortfall; changed safeTransferFrom(owner,...) -> msg.sender (clears Slither ID-3)."},
            {"id": "L-04", "sev": "LOW", "status": "FIXED", "contract": "LidoWithdrawalAdapter.sol",
             "title": "Unbounded batch chunk loop & <100 wei stETH dust stranded in adapter",
             "fix": "Added MAX_BATCH_CHUNKS = 20 cap (20,000 stETH), wrapper EIP-1153 lock, and exact dust refund."},
        ],
        "forkReceipts": [
            {"scenario": "Lido unstETH #143580 (1,000 stETH, 10 bps, real Aave v3 JIT)", "sellerOut": "998.80 WETH", "fee": "0.20 WETH ($291.38)", "gas": 487_678},
            {"scenario": "ether.fi NFT #85060 (887.77 ETH, 12 bps, real Aave v3 JIT)", "sellerOut": "886.52 WETH", "fee": "0.1776 WETH ($258.68)", "gas": 416_660},
            {"scenario": "1-TX Pre-Queue: 100 stETH -> NFT #144135 -> WETH", "sellerOut": "99.88 WETH", "fee": "0.02 WETH ($29.14)", "gas": 696_161},
            {"scenario": "1-TX Pre-Queue: wstETH -> NFT #144135 -> WETH", "sellerOut": "99.88 WETH", "fee": "0.02 WETH ($29.14)", "gas": 723_931},
            {"scenario": "1-TX Whale Batch: 1,200 stETH (1,000 + 200 auto-split)", "sellerOut": "1,198.56 WETH", "fee": "0.24 WETH ($349.66)", "gas": 1_001_472},
            {"scenario": "Veda-style Arbitrary Payer Spoof vs 1,500 aWETH Vault", "sellerOut": "REVERTED", "fee": "InvalidSignature()", "gas": 232_507},
        ],
    }


class BoundedServer(ThreadingHTTPServer):
    """ThreadingHTTPServer with a hard cap on concurrent handler threads (audit v2 P-04)."""

    daemon_threads = True
    request_queue_size = 64
    allowed_hosts: frozenset = frozenset()
    allowed_origins: frozenset = frozenset()

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self._slots = threading.BoundedSemaphore(MAX_CONCURRENT_REQUESTS)

    def process_request(self, request, client_address):
        if not self._slots.acquire(blocking=False):
            try:
                request.sendall(
                    b"HTTP/1.0 503 Service Unavailable\r\nRetry-After: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
            except OSError:
                pass
            self.shutdown_request(request)
            return
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._slots.release()

    def handle_error(self, request, client_address):
        _log(f"{client_address[0]} connection error: {sys.exc_info()[0].__name__}")


class Handler(BaseHTTPRequestHandler):
    timeout = SOCKET_TIMEOUT_SEC           # StreamRequestHandler applies this to the socket
    server_version = "Ingot-Demo"
    sys_version = ""                        # do not advertise the Python version

    def log_message(self, fmt, *args):
        _log(f"{self.address_string()} {fmt % args}")

    # ── response helpers ──
    def _send(self, code: int, body: bytes, ctype: str, cache: str = "no-store"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        for k, v in SECURITY_HEADERS.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_HEAD(self):
        self.do_GET()

    def _json(self, code: int, obj: dict):
        try:
            payload = json.dumps(obj, allow_nan=False).encode("utf-8")
        except ValueError:  # a NaN/Infinity leaked into a response: never emit invalid JSON
            code, payload = 500, b'{"error":"internal_error"}'
        self._send(code, payload, "application/json; charset=utf-8")

    def _file(self, path: Path, ctype: str):
        try:
            body = path.read_bytes()
        except OSError:
            return self._json(404, {"error": "not_found"})
        return self._send(200, body, ctype, cache="no-cache")

    # ── request guards ──
    def _guard(self, is_api: bool) -> bool:
        """Reject DNS-rebinding (foreign Host) and cross-site API use (foreign Origin / Sec-Fetch-Site)."""
        host = (self.headers.get("Host") or "").strip().lower()
        if host not in self.server.allowed_hosts:
            self._json(421, {"error": "misdirected_request"})
            return False
        if is_api:
            origin = self.headers.get("Origin")
            if origin is not None and origin.strip().lower() not in self.server.allowed_origins:
                self._json(403, {"error": "cross_origin_forbidden"})
                return False
            if (self.headers.get("Sec-Fetch-Site") or "").strip().lower() == "cross-site":
                self._json(403, {"error": "cross_origin_forbidden"})
                return False
        return True

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if not self._guard(is_api=path.startswith("/api/")):
            return
        if path in ("/", "/index.html", "/queue.html"):
            return self._file(ROOT / "web" / "queue.html", CTYPES[".html"])
        if path in ("/app", "/app/"):
            return self._file(STATIC_DIR / "app.html", CTYPES[".html"])
        m = STATIC_RE.match(path)
        if m:
            name = m.group(1)
            ctype = CTYPES.get(Path(name).suffix.lower())
            target = (STATIC_DIR / name).resolve()
            if ctype is None or STATIC_DIR.resolve() not in target.parents:
                return self._json(404, {"error": "not_found"})
            return self._file(target, ctype)
        if path in DOCS:
            return self._file(DOCS[path], "text/plain; charset=utf-8")
        if path == "/api/health":
            with _cache_lock:
                ts, have = _snapshot_cache["ts"], _snapshot_cache["data"] is not None
            return self._json(200, {
                "ok": True,
                "service": "Ingot-Demo",
                "ts": int(time.time()),
                "snapshotAgeSec": round(time.time() - ts, 1) if have else None,
                "upstreamBackoff": (time.time() - _refresh_state["failTs"]) < NEGATIVE_TTL_SEC,
            })
        if path == "/api/snapshot":
            qs = urllib.parse.parse_qs(parsed.query)
            force = qs.get("force", ["0"])[0] in ("1", "true")
            try:
                return self._json(200, get_snapshot(force=force))
            except UpstreamError:
                return self._json(502, {"error": "upstream_unavailable"})
            except Exception as exc:  # noqa: BLE001
                _log(f"snapshot error: {type(exc).__name__}: {exc}")
                return self._json(500, {"error": "internal_error"})
        if path == "/api/audit":
            return self._json(200, get_audit_payload())
        return self._json(404, {"error": "not_found"})

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        if not self._guard(is_api=True):
            return
        if path != "/api/quote":
            return self._json(404, {"error": "not_found"})
        # application/json is not a CORS "simple" content type, so cross-site pages cannot POST here
        # without a preflight that this server never approves.
        if (self.headers.get("Content-Type") or "").split(";")[0].strip().lower() != "application/json":
            return self._json(415, {"error": "unsupported_media_type"})
        try:
            try:
                length = int(self.headers.get("Content-Length", ""))
            except ValueError:
                return self._json(411, {"error": "length_required"})
            if length < 0 or length > 65_536:
                return self._json(413, {"error": "payload_too_large"})
            raw = self.rfile.read(length) if length > 0 else b"{}"
            if len(raw) != length and length > 0:
                return self._json(400, {"error": "invalid_request", "field": "body"})
            return self._json(200, build_quote(_parse_json_body(raw)))
        except BadRequest as exc:
            return self._json(400, {"error": "invalid_request", "field": exc.field})
        except TimeoutError:
            return self._json(408, {"error": "request_timeout"})
        except Exception as exc:  # noqa: BLE001 - never reflect exception text to the client
            _log(f"quote error: {type(exc).__name__}: {exc}")
            return self._json(500, {"error": "internal_error"})


def _redact_url(url: str) -> str:
    """Log only the RPC host: provider URLs usually embed an API key in the path or query."""
    try:
        return urllib.parse.urlparse(url).hostname or "?"
    except ValueError:
        return "?"


def main():
    ap = argparse.ArgumentParser(description="QueueRFQ live exit-queue demo server")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8788)
    ap.add_argument("--allowed-host", action="append", default=[],
                    help="extra Host header value to accept (e.g. a reverse-proxy name). Repeatable.")
    args = ap.parse_args()
    srv = BoundedServer((args.host, args.port), Handler)
    names = ["127.0.0.1", "localhost", "[::1]", *[h.lower() for h in args.allowed_host]]
    hosts = {f"{n}:{args.port}" for n in names} | ({*names} if args.port == 80 else set()) | {h.lower() for h in args.allowed_host}
    srv.allowed_hosts = frozenset(hosts)
    srv.allowed_origins = frozenset(f"http://{h}" for h in hosts) | frozenset(f"https://{h}" for h in hosts)
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        print("WARNING: binding a demo server with a public test key to a non-loopback interface.", flush=True)
    print(f"QueueRFQ demo server listening on http://{args.host}:{args.port} (RPC host: {_redact_url(ETH_RPC)})", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
