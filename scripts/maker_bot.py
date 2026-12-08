#!/usr/bin/env python3
"""
Ingot Maker Bot (Shadow Mode + Circuit Breakers + Claimable Ticket Scanner)
---------------------------------------------------------------------------
Maker onboarding bot with fail-closed circuit breakers:
  - Runs in `$0`-risk `--shadow` mode by default (no transactions, no signing keys).
  - Enforces 4 automatic safety checks before quoting:
      1. Lido `isBunkerModeActive()` == false
      2. Lido `isPaused()` == false
      3. Aave v3 WETH utilization (variable + stable debt) <= `--max-aave-util` (default 92%)
      4. 1-unit `wstETH` DEX spot depeg <= `--max-depeg-bps` (default 120 bp) vs oracle NAV
  - Scans maker's owned Lido `unstETH` NFTs for finalized requests and logs manual
    `claimWithdrawals` -> `WETH.deposit` -> `aavePool.supply` recycle instructions.
    (Note: this bot does NOT submit claim transactions automatically.)
  - Publishes signed `POST /v1/bids` quotes to `rfq-relay` in `--live` mode using a remote
    HTTP signer (`--signer-url` / `SIGNER_URL`, per ADR-0003 and Security Audit v2 section 5.5),
    and sends signed `DELETE /v1/bids/:hash` cancellations when a circuit breaker trips.
  - Local env-var signing (`--unsafe-env-key`) is strictly restricted to non-mainnet chains
    (`--chain-id != 1`).

Usage (single safe shadow tick against live Ethereum mainnet):
  python scripts/maker_bot.py --shadow --once --vault 0x0000000000000000000000000000000000000001
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import queue_quoter as qq  # noqa: E402

ETH_RPC_DEFAULT = "https://ethereum-rpc.publicnode.com"
WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"
WSTETH = "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0"
AAVE_POOL = "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2"
LIDO_WQ = "0x889edC2eDab5f40e902b864aD4d7AdE8E412F9B1"
USER_AGENT = "IngotMakerBot/1.0"
SIG_HEX_RE = re.compile(r"^0x[0-9a-fA-F]{130}$")


def _sel(sig: str) -> str:
    return "0x" + qq.keccak256(sig.encode()).hex()[:8]


def _rpc(rpc: str, method: str, params: list, timeout: float = 10.0):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(
        rpc,
        data=body,
        headers={"Content-Type": "application/json", "User-Agent": USER_AGENT},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        j = json.loads(r.read(2_000_000).decode())
    if "error" in j:
        raise RuntimeError(str(j["error"]))
    return j["result"]


def _call(rpc: str, to: str, sig: str, arg_hex: str = "") -> bytes:
    r = _rpc(rpc, "eth_call", [{"to": to, "data": _sel(sig) + arg_hex}, "latest"])
    if not isinstance(r, str) or not r.startswith("0x"):
        raise RuntimeError(f"RPC eth_call malformed result for {sig}")
    return bytes.fromhex(r[2:])


def _word(b: bytes, w: int, what: str) -> int:
    """Fail closed on short/empty ABI return data so errors never decode as 0 / False."""
    if len(b) < (w + 1) * 32:
        raise RuntimeError(f"RPC returned truncated data for {what}")
    return int.from_bytes(b[w * 32 : (w + 1) * 32], "big")


def _addr(b: bytes, w: int, what: str) -> str:
    if len(b) < (w + 1) * 32:
        raise RuntimeError(f"RPC returned truncated address for {what}")
    return qq.to_checksum("0x" + b[w * 32 + 12 : (w + 1) * 32].hex())


def _kyber_out(token_in: str, token_out: str, amount_wei: int) -> int | None:
    qs = urllib.parse.urlencode({"tokenIn": token_in, "tokenOut": token_out, "amountIn": str(amount_wei)})
    req = urllib.request.Request(
        f"https://aggregator-api.kyberswap.com/ethereum/api/v1/routes?{qs}",
        headers={"User-Agent": USER_AGENT, "x-client-id": "ingot-maker-bot"},
    )
    try:
        with urllib.request.urlopen(req, timeout=8.0) as r:
            j = json.loads(r.read(1_000_000).decode())
        a = j.get("data", {}).get("routeSummary", {}).get("amountOut")
        return int(a) if a else None
    except Exception as exc:
        print(f"[IngotMakerBot] WARN kyber quote unavailable: {exc}", file=sys.stderr, flush=True)
        return None


def _validate_http_url(url: str, label: str) -> str:
    parsed = urllib.parse.urlparse(url)
    is_local = parsed.hostname in ("127.0.0.1", "localhost")
    if parsed.scheme != "https" and not (parsed.scheme == "http" and is_local):
        raise ValueError(f"{label} must use https:// (or http://localhost for local tests)")
    return url.rstrip("/")


def sign_with_remote_signer(signer_url: str, typed_data: dict, digest_hex: str) -> str:
    """Request EIP-712 signature from an external KMS/HSM/Web3Signer HTTP service."""
    payload = {
        "chainId": typed_data["domain"]["chainId"],
        "verifyingContract": typed_data["domain"]["verifyingContract"],
        "domain": typed_data["domain"],
        "types": typed_data["types"],
        "primaryType": typed_data["primaryType"],
        "message": typed_data["message"],
        "digest": digest_hex,
    }
    headers = {"Content-Type": "application/json", "User-Agent": USER_AGENT}
    token = os.environ.get("SIGNER_AUTH_TOKEN", "")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(signer_url, data=json.dumps(payload).encode(), headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=8.0) as r:
        body = json.loads(r.read(16_384).decode())
    sig = body.get("signature") if isinstance(body, dict) else None
    if not isinstance(sig, str) or not SIG_HEX_RE.match(sig):
        raise RuntimeError("Remote signer returned invalid 65-byte signature")
    return sig.lower()


def sign_payload(args, typed_data: dict, digest_bytes: bytes) -> str:
    digest_hex = "0x" + digest_bytes.hex()
    if args.signer_url:
        return sign_with_remote_signer(args.signer_url, typed_data, digest_hex)
    if args.unsafe_env_key:
        if args.chain_id == 1:
            raise RuntimeError("Refusing --unsafe-env-key on Ethereum mainnet (chainId 1); use --signer-url")
        pk = os.environ.get("MAKER_SIGNER_PRIVKEY", "")
        if not pk:
            raise RuntimeError("--unsafe-env-key requires MAKER_SIGNER_PRIVKEY environment variable")
        _, sig_hex = qq.sign_digest_hex(digest_bytes, pk)
        return sig_hex.lower()
    raise RuntimeError("Live mode requires --signer-url / SIGNER_URL (ADR-0003)")


def cancel_live_bid(args, bid_hash: str, issued_at: int) -> int:
    """Send signed off-chain DELETE /v1/bids/:hash to withdraw the previous quote on breaker trip."""
    digest_bytes = qq.hash_cancel_bid_digest(args.chain_id, args.rfq, bid_hash, issued_at)
    typed_data = qq.build_cancel_eip712_typed_data(args.chain_id, args.rfq, bid_hash, issued_at)
    sig_hex = sign_payload(args, typed_data, digest_bytes)
    req = urllib.request.Request(
        f"{args.relay_url}/v1/bids/{bid_hash}",
        headers={
            "X-Signature": sig_hex,
            "X-Issued-At": str(issued_at),
            "User-Agent": USER_AGENT,
        },
        method="DELETE",
    )
    with urllib.request.urlopen(req, timeout=8.0) as r:
        r.read(4096)
        return r.status


def check_circuit_breakers(rpc: str, max_aave_util_pct: float, max_depeg_bps: float) -> dict:
    """Fail-closed safety checks. Any tripped breaker halts quoting immediately."""
    tripped: list[str] = []

    # 1. Lido bunker mode and pause state
    bunker = _word(_call(rpc, LIDO_WQ, "isBunkerModeActive()"), 0, "lido.isBunkerModeActive") != 0
    if bunker:
        tripped.append("LIDO_BUNKER_ACTIVE")
    lido_paused = _word(_call(rpc, LIDO_WQ, "isPaused()"), 0, "lido.isPaused") != 0
    if lido_paused:
        tripped.append("LIDO_QUEUE_PAUSED")

    # 2. Aave v3 WETH utilization = (stableDebt + variableDebt) / (availableWETH + stableDebt + variableDebt)
    res = _call(rpc, AAVE_POOL, "getReserveData(address)", WETH[2:].lower().rjust(64, "0"))
    supply_apr = _word(res, 2, "aave.currentLiquidityRate") / 1e27 * 100.0
    a_weth = _addr(res, 8, "aave.aTokenAddress")
    s_debt_weth = _addr(res, 9, "aave.stableDebtTokenAddress")
    v_debt_weth = _addr(res, 10, "aave.variableDebtTokenAddress")
    avail_weth = _word(_call(rpc, WETH, "balanceOf(address)", a_weth[2:].lower().rjust(64, "0")), 0, "weth.balanceOf")
    s_debt = (
        _word(_call(rpc, s_debt_weth, "totalSupply()"), 0, "stableDebt.totalSupply")
        if s_debt_weth.lower() != qq.ZERO_ADDRESS
        else 0
    )
    v_debt = _word(_call(rpc, v_debt_weth, "totalSupply()"), 0, "variableDebt.totalSupply")
    debt_weth = s_debt + v_debt
    denom = avail_weth + debt_weth
    util_pct = (debt_weth / denom * 100.0) if denom > 0 else 100.0
    if util_pct > max_aave_util_pct:
        tripped.append(f"AAVE_WETH_UTIL_{util_pct:.1f}%_GT_{max_aave_util_pct:.1f}%")

    # 3. 1-unit wstETH baseline depeg check vs stEthPerToken() oracle NAV
    nav_wsteth = _word(_call(rpc, WSTETH, "stEthPerToken()"), 0, "wstETH.stEthPerToken")
    spot_1_wsteth = _kyber_out(WSTETH, WETH, 10**18)
    depeg_1_bps = None
    if nav_wsteth == 0 or spot_1_wsteth is None:
        tripped.append("SPOT_DEPEG_ORACLE_UNAVAILABLE")
    else:
        depeg_1_bps = (1.0 - spot_1_wsteth / nav_wsteth) * 10_000.0
        if depeg_1_bps > max_depeg_bps:
            tripped.append(f"WSTETH_DEPEG_{depeg_1_bps:.1f}BP_GT_{max_depeg_bps:.1f}BP")

    # Reference whale exit slippage (1,000 wstETH)
    spot_1k_wsteth = _kyber_out(WSTETH, WETH, 1_000 * 10**18)
    whale_spot_bps = (
        (1.0 - spot_1k_wsteth / (1_000 * nav_wsteth)) * 10_000.0 if (spot_1k_wsteth and nav_wsteth) else None
    )

    last_id = _word(_call(rpc, LIDO_WQ, "getLastRequestId()"), 0, "lido.getLastRequestId")
    fin_id = _word(_call(rpc, LIDO_WQ, "getLastFinalizedRequestId()"), 0, "lido.getLastFinalizedRequestId")
    unfin_eth = _word(_call(rpc, LIDO_WQ, "unfinalizedStETH()"), 0, "lido.unfinalizedStETH") / 1e18
    if last_id == 0 or fin_id > last_id:
        raise RuntimeError("Implausible Lido request IDs returned by RPC")

    return {
        "safe": len(tripped) == 0,
        "tripped": tripped,
        "lidoBunker": bunker,
        "lidoPaused": lido_paused,
        "lidoLastId": last_id,
        "lidoFinalizedId": fin_id,
        "lidoPendingCount": max(0, last_id - fin_id),
        "lidoUnfinalizedStETH": round(unfin_eth, 2),
        "aaveWethSupplyAprPct": round(supply_apr, 3),
        "aaveWethUtilPct": round(util_pct, 2),
        "aaveWethAvailableEth": round(avail_weth / 1e18, 1),
        "aWethAddress": a_weth,
        "wstEthSpot1UnitDepegBps": round(depeg_1_bps, 2) if depeg_1_bps is not None else None,
        "wstEthSpot1kBps": round(whale_spot_bps, 2) if whale_spot_bps is not None else None,
    }


def check_finalized_lido_claims(rpc: str, recipient: str, fin_id: int) -> list[int]:
    """Read recipient's owned Lido unstETH request IDs that are finalized and ready to claim."""
    raw = _call(rpc, LIDO_WQ, "getWithdrawalRequests(address)", recipient[2:].lower().rjust(64, "0"))
    if len(raw) < 64:
        return []
    n = _word(raw, 1, "lido.getWithdrawalRequests.length")
    ready = []
    for i in range(n):
        rid = _word(raw, 2 + i, f"lido.getWithdrawalRequests[{i}]")
        if 0 < rid <= fin_id:
            ready.append(rid)
    return ready


def notify_webhook(url: str, text: str) -> None:
    if not url:
        return
    try:
        payload = json.dumps({"content": text, "text": text}).encode()
        req = urllib.request.Request(
            url,
            data=payload,
            headers={"Content-Type": "application/json", "User-Agent": USER_AGENT},
        )
        urllib.request.urlopen(req, timeout=5.0).read(1024)
    except Exception as exc:
        print(f"[IngotMakerBot] WARN webhook delivery failed: {exc}", file=sys.stderr, flush=True)


def run_tick(args, nonce: int, last_live_bid_hash: str | None = None) -> tuple[dict, str | None]:
    ts = int(time.time())
    state = check_circuit_breakers(args.rpc, args.max_aave_util, args.max_depeg_bps)
    vault_aweth_wei = _word(
        _call(args.rpc, state["aWethAddress"], "balanceOf(address)", args.vault[2:].lower().rjust(64, "0")),
        0,
        "aWeth.balanceOf",
    )
    vault_aweth = float(Decimal(vault_aweth_wei) / Decimal(10**18))
    claimable_ids = check_finalized_lido_claims(args.rpc, args.recipient, state["lidoFinalizedId"])

    if not state["safe"]:
        ev: dict = {
            "ts": ts,
            "mode": "shadow" if args.shadow else "live",
            "action": "HALT_QUOTING",
            "reason": state["tripped"],
            "state": state,
            "readyToClaimIds": claimable_ids,
        }
        if not args.shadow and args.relay_url and last_live_bid_hash:
            try:
                ev["cancelledBidHash"] = last_live_bid_hash
                ev["cancelStatus"] = cancel_live_bid(args, last_live_bid_hash, ts)
                last_live_bid_hash = None
            except Exception as exc:
                ev["cancelError"] = str(exc)
        notify_webhook(args.webhook_url, f"[IngotMakerBot] HALT: {', '.join(state['tripped'])}")
        return ev, last_live_bid_hash

    pricing = qq.compute_optimal_discount_cbp(
        target_apr_pct=args.target_apr,
        est_wait_days=args.wait_days,
        spot_exit_discount_bps=state["wstEthSpot1kBps"],
        protocol_fee_bps=args.protocol_fee_cbp / 100.0,
        undercut_bps=1.5,
        aave_base_apr_pct=state["aaveWethSupplyAprPct"],
    )
    cap_eth = Decimal(str(args.max_eth))
    per_fill_eth = Decimal(str(min(args.max_per_fill_eth, args.max_eth)))
    min_eth = Decimal(str(args.min_eth))
    scale = Decimal(10**18)

    bid = {
        "maker": args.vault,
        "recipient": args.recipient,
        "adapter": args.adapter,
        "payoutToken": WETH,
        "discountCbp": pricing["discountCbp"],
        "maxQueuePos": state["lidoLastId"] + 25,
        "minFaceValue": int(min_eth * scale),
        "maxFaceValue": int(per_fill_eth * scale),
        "maxTotalFace": int(cap_eth * scale),
        "deadline": ts + args.ttl,
        "nonce": nonce,
        "requireSafe": True,
        "allowClaimable": False,
        "useCallback": True,
    }
    b_hash = "0x" + qq.hash_bid(bid).hex()
    digest_bytes = qq.hash_digest(args.chain_id, args.rfq, bid)
    digest = "0x" + digest_bytes.hex()

    sample_wei = int(per_fill_eth * scale)
    gross, fee, _seller_out = qq.quote_payout(sample_wei, bid["discountCbp"], args.protocol_fee_cbp)
    profit_eth = float(Decimal(sample_wei - gross) / scale)

    result: dict = {
        "ts": ts,
        "mode": "shadow" if args.shadow else "live",
        "action": "SHADOW_QUOTE" if args.shadow else "POST_QUOTE",
        "circuitBreakers": "ALL_GREEN",
        "state": state,
        "vaultAWethBalance": round(vault_aweth, 4),
        "pricing": pricing,
        "bidHash": b_hash,
        "digest": digest,
        "bidSummary": {
            "discountCbp": bid["discountCbp"],
            "minEth": args.min_eth,
            "maxPerFillEth": float(per_fill_eth),
            "maxTotalEth": float(cap_eth),
            "ttlSec": args.ttl,
            "nonce": nonce,
            "protocolFeeCbp": args.protocol_fee_cbp,
            "sampleProfitEth": round(profit_eth, 6),
        },
        "readyToClaimLidoIds": claimable_ids,
        "manualRecycleSteps": (
            f"claimWithdrawals({claimable_ids}, hints) -> WETH.deposit() -> AavePool.supply(WETH, amt, {args.vault}, 0)"
            if claimable_ids
            else "none pending finalization"
        ),
    }

    new_live_hash = last_live_bid_hash
    if not args.shadow and args.relay_url:
        typed_data = qq.build_eip712_typed_data(args.chain_id, args.rfq, bid)
        sig_hex = sign_payload(args, typed_data, digest_bytes)
        payload = qq.build_submit_bid_payload(args.chain_id, bid, sig_hex)
        req = urllib.request.Request(
            f"{args.relay_url}/v1/bids",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json", "User-Agent": USER_AGENT},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=8.0) as r:
            result["relayStatus"] = r.status
            r.read(4096)
        new_live_hash = b_hash

    return result, new_live_hash


def parse_args(argv: list[str] | None = None):
    dep = qq.load_default_deployment()
    core = dep.get("core", {})
    ap = argparse.ArgumentParser(description="Ingot maker bot (--shadow default = $0 risk)")
    ap.add_argument("--rpc", default=os.environ.get("ETH_RPC_URL", ETH_RPC_DEFAULT))
    ap.add_argument("--chain-id", type=int, default=int(dep.get("chainId", 1)))
    ap.add_argument("--protocol-fee-cbp", type=int, default=int(dep.get("protocolFeeCbp", 200)))
    ap.add_argument("--rfq", default=core["queueRFQ"])
    ap.add_argument("--adapter", default=core["lidoAdapter"])
    ap.add_argument("--vault", required=True, help="Your AaveV3MakerVault address (EIP-55)")
    ap.add_argument("--recipient", default="", help="Ticket recipient address (defaults to --vault; ideally Safe)")
    ap.add_argument("--target-apr", type=float, default=10.0)
    ap.add_argument("--wait-days", type=float, default=3.5)
    ap.add_argument("--min-eth", type=float, default=5.0)
    ap.add_argument("--max-per-fill-eth", type=float, default=50.0)
    ap.add_argument("--max-eth", type=float, default=250.0)
    ap.add_argument("--ttl", type=int, default=120, help="Short quote TTL seconds (16..300)")
    ap.add_argument("--max-aave-util", type=float, default=92.0, help="Pause quoting if Aave WETH util > %")
    ap.add_argument("--max-depeg-bps", type=float, default=120.0, help="Pause quoting if 1-unit spot depeg > bps")
    ap.add_argument("--interval", type=int, default=30, help="Loop interval seconds")
    ap.add_argument("--relay-url", default=os.environ.get("RELAY_URL", ""), help="Production RFQ relay base URL")
    ap.add_argument("--signer-url", default=os.environ.get("SIGNER_URL", ""), help="Remote HTTP EIP-712 signer URL")
    ap.add_argument(
        "--unsafe-env-key",
        action="store_true",
        help="Allow local MAKER_SIGNER_PRIVKEY signing (forbidden on chainId 1)",
    )
    ap.add_argument("--webhook-url", default="", help="Optional Discord/Slack/Telegram bridge webhook")
    ap.add_argument("--shadow", action="store_true", default=True, help="Dry-run shadow mode ($0 risk, default)")
    ap.add_argument("--live", action="store_true", help="Sign via --signer-url and POST bids to --relay-url")
    ap.add_argument("--once", action="store_true", help="Run a single tick and exit non-zero on error")
    args = ap.parse_args(argv)
    if args.live:
        args.shadow = False

    # Validate addresses and bounds at the CLI boundary before any network call.
    args.rfq = qq.require_strict_eip55(args.rfq, "--rfq")
    args.adapter = qq.require_strict_eip55(args.adapter, "--adapter")
    args.vault = qq.require_strict_eip55(args.vault, "--vault")
    args.recipient = qq.require_strict_eip55(args.recipient or args.vault, "--recipient")
    if args.recipient.lower() == args.rfq.lower():
        raise ValueError("--recipient cannot equal --rfq (N-07)")
    if args.chain_id <= 0:
        raise ValueError("--chain-id must be positive")
    if not (0 <= args.protocol_fee_cbp <= 500):
        raise ValueError("--protocol-fee-cbp must be in [0, 500]")
    if args.ttl <= 15 or args.ttl > 300:
        raise ValueError("--ttl must be in (15, 300] seconds to satisfy relay bounds")
    if args.min_eth <= 0 or args.max_per_fill_eth <= 0 or args.max_eth <= 0:
        raise ValueError("--min-eth, --max-per-fill-eth, and --max-eth must be positive")
    if args.min_eth > min(args.max_per_fill_eth, args.max_eth):
        raise ValueError("--min-eth must be <= min(--max-per-fill-eth, --max-eth)")
    if args.interval < 1:
        raise ValueError("--interval must be >= 1")
    if args.relay_url:
        args.relay_url = _validate_http_url(args.relay_url, "--relay-url")
    if args.signer_url:
        args.signer_url = _validate_http_url(args.signer_url, "--signer-url")
    if not args.shadow and args.relay_url:
        if args.unsafe_env_key and args.chain_id == 1:
            raise ValueError("Refusing --unsafe-env-key on Ethereum mainnet (chainId 1); use --signer-url")
        if not args.signer_url and not args.unsafe_env_key:
            raise ValueError("--live with --relay-url requires --signer-url / SIGNER_URL")
    return args


def main() -> int:
    try:
        args = parse_args()
    except ValueError as exc:
        print(json.dumps({"ts": int(time.time()), "action": "INVALID_CONFIG", "error": str(exc)}), file=sys.stderr)
        return 2

    nonce = int(time.time())
    last_live_bid_hash: str | None = None
    while True:
        try:
            out, last_live_bid_hash = run_tick(args, nonce, last_live_bid_hash)
            print(json.dumps(out, indent=2), flush=True)
            nonce += 1
        except Exception as exc:
            print(json.dumps({"ts": int(time.time()), "action": "ERROR_FAIL_CLOSED", "error": str(exc)}), flush=True)
            if args.once:
                return 1
        if args.once:
            return 0
        time.sleep(args.interval)


if __name__ == "__main__":
    raise SystemExit(main())
