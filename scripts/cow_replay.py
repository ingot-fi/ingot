#!/usr/bin/env python3
"""
CoW Protocol surplus replay tool for Ingot Lido stETH -> WETH exits.

Compares a realized or quoted DEX output against an atomic
`LidoWithdrawalAdapter.requestAndFillStETH` fill using exact `QueueRFQ.quotePayout`
integer math (floor gross, ceil 200 cbp fee), and emits exact ABI-encoded
`GPv2Settlement` interaction JSON (`{ target, value: "0", callData }`).
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import json
from pathlib import Path
import re
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent))
import queue_quoter as qq  # noqa: E402

WEI_PER_ETH = 10**18
MAX_FEE_CBP = 500
MIN_STETH_PER_REQUEST = 100
MAX_STETH_PER_REQUEST = 1_000 * WEI_PER_ETH

STETH_MAINNET = "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84"
COW_SETTLEMENT_MAINNET = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41"
COW_QUOTE_URL_DEFAULT = "https://api.cow.fi/mainnet/api/v1/quote"

DEFAULT_MAKER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
DEFAULT_RECIPIENT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
DEFAULT_SIGNATURE_HEX = "0x" + ("11" * 32) + ("22" * 32) + "1b"

REQUEST_AND_FILL_STETH_SIG = (
    "requestAndFillStETH("
    "uint256,"
    "(address,address,address,address,uint32,uint256,uint256,uint256,uint256,uint256,uint256,bool,bool,bool),"
    "bytes,"
    "uint256,"
    "bytes)"
)
REQUEST_AND_FILL_STETH_SELECTOR = qq.keccak256(REQUEST_AND_FILL_STETH_SIG.encode("ascii"))[:4]
APPROVE_SELECTOR = qq.keccak256(b"approve(address,uint256)")[:4]

_HEX_BYTES_RE = re.compile(r"^0x([0-9a-fA-F]{2})*$")


class CowQuoteError(RuntimeError):
    """Raised when the CoW Protocol quote endpoint cannot return a valid buyAmount."""


@dataclass(frozen=True)
class ReplayInput:
    face_wei: int
    dex_out_wei: int
    discount_cbp: int
    protocol_fee_cbp: int
    rounding_slack_wei: int
    source: str
    adapter: str
    bid: dict
    signature: bytes
    maker_data: bytes


@dataclass(frozen=True)
class ReplayResult:
    source: str
    face_wei: int
    dex_out_wei: int
    gross_wei: int
    fee_wei: int
    seller_out_wei: int
    min_seller_payout_wei: int
    surplus_wei: int
    surplus_bps: Decimal
    surplus_vs_face_bps: Decimal
    discount_cbp: int
    protocol_fee_cbp: int
    ingot_wins: bool
    invariant_holds: bool
    single_request_cap_exceeded: bool
    bid_hash: str
    bid: dict
    interaction: dict[str, str]
    approve_interaction: dict[str, str]


def parse_hex_bytes(value: str, label: str) -> bytes:
    if not isinstance(value, str) or not _HEX_BYTES_RE.match(value):
        raise ValueError(f"{label} must be 0x-prefixed even-length hex bytes")
    return bytes.fromhex(value[2:])


def parse_positive_decimal(raw: str, label: str) -> Decimal:
    try:
        val = Decimal(raw)
    except InvalidOperation as exc:
        raise ValueError(f"{label} must be a decimal number") from exc
    if not val.is_finite() or val <= 0:
        raise ValueError(f"{label} must be finite and greater than zero")
    return val


def parse_nonneg_decimal(raw: str, label: str) -> Decimal:
    try:
        val = Decimal(raw)
    except InvalidOperation as exc:
        raise ValueError(f"{label} must be a decimal number") from exc
    if not val.is_finite() or val < 0:
        raise ValueError(f"{label} must be finite and non-negative")
    return val


def format_eth(wei: int) -> str:
    sign = "-" if wei < 0 else ""
    mag = abs(wei)
    whole, frac = divmod(mag, WEI_PER_ETH)
    frac_str = f"{frac:018d}".rstrip("0") or "0"
    return f"{sign}{whole}.{frac_str}"


def format_bps(numerator_wei: int, denominator_wei: int) -> Decimal:
    if denominator_wei <= 0:
        raise ValueError("denominator_wei must be positive")
    val = (Decimal(numerator_wei) * Decimal(10_000)) / Decimal(denominator_wei)
    return val.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def dex_out_from_discount_bps(face_wei: int, discount_bps: Decimal) -> int:
    if not discount_bps.is_finite() or discount_bps < 0 or discount_bps >= Decimal(10_000):
        raise ValueError("dex discount bps must be in [0, 10000)")
    keep = Decimal(10_000) - discount_bps
    num, den = keep.as_integer_ratio()
    return (face_wei * num) // (den * 10_000)


def _pad32(data: bytes) -> bytes:
    rem = len(data) % 32
    return data if rem == 0 else data + (b"\x00" * (32 - rem))


def _encode_dynamic_bytes(data: bytes) -> bytes:
    return qq._enc_u256(len(data)) + _pad32(data)


def encode_approve_calldata(spender: str, amount: int) -> str:
    payload = APPROVE_SELECTOR + qq._enc_addr(spender) + qq._enc_u256(amount)
    return "0x" + payload.hex()


def encode_request_and_fill_steth(
    steth_amount: int,
    bid: dict,
    signature: bytes,
    min_seller_payout: int,
    maker_data: bytes = b"",
) -> str:
    """ABI-encode `LidoWithdrawalAdapter.requestAndFillStETH` calldata.

    `QueueRFQ.QueueBid` contains 14 static fields, so ABI rules inline all 14 words
    directly inside the 18-word head section (offset `0x240` for `signature`).
    """
    if isinstance(bid["discountCbp"], bool) or not isinstance(bid["discountCbp"], int):
        raise TypeError("discountCbp must be an int")
    if not 0 <= bid["discountCbp"] <= qq.UINT32_MAX:
        raise ValueError("discountCbp out of uint32 range")

    bid_words = (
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
    )
    sig_tail = _encode_dynamic_bytes(signature)
    maker_tail = _encode_dynamic_bytes(maker_data)

    head_size = 18 * 32
    sig_offset = head_size
    maker_data_offset = head_size + len(sig_tail)

    calldata = (
        REQUEST_AND_FILL_STETH_SELECTOR
        + qq._enc_u256(steth_amount)
        + bid_words
        + qq._enc_u256(sig_offset)
        + qq._enc_u256(min_seller_payout)
        + qq._enc_u256(maker_data_offset)
        + sig_tail
        + maker_tail
    )
    return "0x" + calldata.hex()


def fetch_cow_quote_wei(
    face_wei: int,
    sell_token: str = STETH_MAINNET,
    buy_token: str = qq.WETH,
    api_url: str = COW_QUOTE_URL_DEFAULT,
    timeout: float = 10.0,
) -> int:
    payload = {
        "sellToken": sell_token,
        "buyToken": buy_token,
        "receiver": COW_SETTLEMENT_MAINNET,
        "from": COW_SETTLEMENT_MAINNET,
        "kind": "sell",
        "sellAmountBeforeFee": str(face_wei),
        "priceQuality": "fast",
    }
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        api_url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "IngotCowReplay/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(2_000_000).decode("utf-8")
    except urllib.error.HTTPError as exc:
        detail = exc.read(512).decode("utf-8", errors="replace").strip()
        raise CowQuoteError(f"CoW API HTTP {exc.code}: {detail}") from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise CowQuoteError(f"CoW API unreachable: {exc}") from exc

    try:
        parsed = json.loads(raw)
        buy_str = parsed["quote"]["buyAmount"]
        buy_wei = int(buy_str)
    except (ValueError, KeyError, TypeError) as exc:
        raise CowQuoteError("CoW API returned malformed quote payload") from exc

    if buy_wei <= 0:
        raise CowQuoteError("CoW API returned non-positive buyAmount")
    return buy_wei


def build_default_bid(
    *,
    adapter: str,
    face_wei: int,
    discount_cbp: int,
    maker: str = DEFAULT_MAKER,
    recipient: str = DEFAULT_RECIPIENT,
    payout_token: str = qq.WETH,
    max_queue_pos: int = 10**9,
    deadline: int | None = None,
    nonce: int = 1,
    require_safe: bool = True,
    allow_claimable: bool = False,
    use_callback: bool = False,
) -> dict:
    return {
        "maker": qq.require_strict_eip55(maker, "maker"),
        "recipient": qq.require_strict_eip55(recipient, "recipient"),
        "adapter": qq.require_strict_eip55(adapter, "adapter"),
        "payoutToken": qq.require_strict_eip55(payout_token, "payoutToken"),
        "discountCbp": discount_cbp,
        "maxQueuePos": max_queue_pos,
        "minFaceValue": MIN_STETH_PER_REQUEST,
        "maxFaceValue": max(face_wei, MIN_STETH_PER_REQUEST),
        "maxTotalFace": max(face_wei, MIN_STETH_PER_REQUEST),
        "deadline": int(time.time()) + 300 if deadline is None else deadline,
        "nonce": nonce,
        "requireSafe": require_safe,
        "allowClaimable": allow_claimable,
        "useCallback": use_callback,
    }


def evaluate_replay(inp: ReplayInput) -> ReplayResult:
    gross_wei, fee_wei, seller_out_wei = qq.quote_payout(
        inp.face_wei,
        inp.discount_cbp,
        inp.protocol_fee_cbp,
    )
    invariant_holds = (seller_out_wei + fee_wei == gross_wei) and (gross_wei <= inp.face_wei)
    min_seller_payout_wei = max(0, seller_out_wei - inp.rounding_slack_wei)
    surplus_wei = seller_out_wei - inp.dex_out_wei
    surplus_bps = format_bps(surplus_wei, inp.dex_out_wei)
    surplus_vs_face_bps = format_bps(surplus_wei, inp.face_wei)
    call_data = encode_request_and_fill_steth(
        inp.face_wei,
        inp.bid,
        inp.signature,
        min_seller_payout_wei,
        inp.maker_data,
    )
    approve_call_data = encode_approve_calldata(inp.adapter, inp.face_wei)
    bid_hash = "0x" + qq.hash_bid(inp.bid).hex()
    return ReplayResult(
        source=inp.source,
        face_wei=inp.face_wei,
        dex_out_wei=inp.dex_out_wei,
        gross_wei=gross_wei,
        fee_wei=fee_wei,
        seller_out_wei=seller_out_wei,
        min_seller_payout_wei=min_seller_payout_wei,
        surplus_wei=surplus_wei,
        surplus_bps=surplus_bps,
        surplus_vs_face_bps=surplus_vs_face_bps,
        discount_cbp=inp.discount_cbp,
        protocol_fee_cbp=inp.protocol_fee_cbp,
        ingot_wins=surplus_wei > 0,
        invariant_holds=invariant_holds,
        single_request_cap_exceeded=inp.face_wei > MAX_STETH_PER_REQUEST,
        bid_hash=bid_hash,
        bid=inp.bid,
        interaction={
            "target": inp.adapter,
            "value": "0",
            "callData": call_data,
        },
        approve_interaction={
            "target": STETH_MAINNET,
            "value": "0",
            "callData": approve_call_data,
        },
    )


def result_to_dict(res: ReplayResult) -> dict:
    return {
        "source": res.source,
        "faceEth": format_eth(res.face_wei),
        "dexOutEth": format_eth(res.dex_out_wei),
        "ingotGrossOutEth": format_eth(res.gross_wei),
        "ingotSellerOutEth": format_eth(res.seller_out_wei),
        "feeEth": format_eth(res.fee_wei),
        "surplusEth": format_eth(res.surplus_wei),
        "surplusBps": float(res.surplus_bps),
        "surplusVsFaceBps": float(res.surplus_vs_face_bps),
        "ingotWins": res.ingot_wins,
        "invariantHolds": res.invariant_holds,
        "singleRequestCapExceeded": res.single_request_cap_exceeded,
        "discountCbp": res.discount_cbp,
        "protocolFeeCbp": res.protocol_fee_cbp,
        "faceWei": str(res.face_wei),
        "dexOutWei": str(res.dex_out_wei),
        "grossWei": str(res.gross_wei),
        "feeWei": str(res.fee_wei),
        "ingotSellerOutWei": str(res.seller_out_wei),
        "minSellerPayoutWei": str(res.min_seller_payout_wei),
        "surplusWei": str(res.surplus_wei),
        "bidHash": res.bid_hash,
        "bid": qq.format_bid_wire(res.bid),
        "interaction": res.interaction,
        "interactions": [res.approve_interaction, res.interaction],
    }


def format_human(res: ReplayResult) -> str:
    sign = "+" if res.surplus_wei > 0 else ""
    lines = [
        f"Source:             {res.source}",
        f"Face (stETH):       {format_eth(res.face_wei)} ETH ({res.face_wei} wei)",
        f"DEX out (WETH):     {format_eth(res.dex_out_wei)} ETH",
        f"Ingot seller out:   {format_eth(res.seller_out_wei)} ETH (discount {res.discount_cbp} cbp)",
        f"Protocol fee:       {format_eth(res.fee_wei)} ETH ({res.protocol_fee_cbp} cbp)",
        f"Surplus:            {sign}{format_eth(res.surplus_wei)} ETH ({sign}{res.surplus_bps} bps vs DEX)",
        f"Ingot wins:         {res.ingot_wins}",
        f"Invariant holds:    {res.invariant_holds}",
        f"Interaction target: {res.interaction['target']}",
        f"Interaction data:   {res.interaction['callData'][:18]}... ({(len(res.interaction['callData']) - 2) // 2} bytes)",
    ]
    if res.single_request_cap_exceeded:
        lines.append("Note:               amount exceeds 1,000 stETH single request cap; use requestAndFillStETHBatch on chain")
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    dep = qq.load_default_deployment()
    default_adapter = dep["core"]["lidoAdapter"]
    default_fee_cbp = int(dep.get("protocolFeeCbp", 200))

    ap = argparse.ArgumentParser(
        description="Replay a stETH -> WETH CoW Protocol trade against Ingot LidoWithdrawalAdapter.requestAndFillStETH"
    )
    ap.add_argument("--face-eth", required=True, help="Input stETH face amount in ETH (exact decimal)")

    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dex-out-eth", help="Realized or quoted DEX WETH output in ETH (exact decimal)")
    mode.add_argument("--dex-discount-bps", help="Benchmark DEX discount below 1:1 face in bps (exact decimal)")
    mode.add_argument("--live-cow", action="store_true", help="Fetch a live quote from api.cow.fi mainnet")

    ap.add_argument("--discount-cbp", type=int, default=1000, help="Ingot maker discount in cbp (1 bp = 100 cbp)")
    ap.add_argument("--fee-cbp", type=int, default=default_fee_cbp, help="QueueRFQ protocol fee in cbp (0..500)")
    ap.add_argument("--slack-wei", type=int, default=0, help="Rounding slack subtracted from minSellerPayout")
    ap.add_argument("--adapter", default=default_adapter, help="LidoWithdrawalAdapter address (EIP-55)")
    ap.add_argument("--maker", default=DEFAULT_MAKER, help="Maker address in QueueBid (EIP-55)")
    ap.add_argument("--recipient", default=DEFAULT_RECIPIENT, help="Ticket recipient address in QueueBid (EIP-55)")
    ap.add_argument("--max-queue-pos", type=int, default=10**9, help="QueueBid maxQueuePos")
    ap.add_argument("--deadline", type=int, default=None, help="QueueBid unix deadline (default: now + 300)")
    ap.add_argument("--nonce", type=int, default=1, help="QueueBid nonce")
    ap.add_argument("--use-callback", action="store_true", help="Set QueueBid.useCallback = true")
    ap.add_argument("--signature", default=DEFAULT_SIGNATURE_HEX, help="0x-prefixed EIP-712/EIP-1271 signature bytes")
    ap.add_argument("--maker-data", default="0x", help="0x-prefixed callback makerData bytes")
    ap.add_argument("--cow-api-url", default=COW_QUOTE_URL_DEFAULT, help="Override CoW quote endpoint URL")
    ap.add_argument("--timeout", type=float, default=10.0, help="HTTP timeout seconds for --live-cow")
    ap.add_argument("--json", action="store_true", dest="as_json", help="Emit JSON output")
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    try:
        face_dec = parse_positive_decimal(args.face_eth, "--face-eth")
        face_wei = qq.to_base_units(face_dec, 18)
        if face_wei < MIN_STETH_PER_REQUEST:
            raise ValueError(f"--face-eth must be at least {MIN_STETH_PER_REQUEST} wei")
        if not 0 <= args.discount_cbp < qq.CBP_DENOM:
            raise ValueError("--discount-cbp must be in [0, 999999]")
        if not 0 <= args.fee_cbp <= MAX_FEE_CBP:
            raise ValueError(f"--fee-cbp must be in [0, {MAX_FEE_CBP}]")
        if args.slack_wei < 0:
            raise ValueError("--slack-wei must be >= 0")
        if args.max_queue_pos < 0 or args.nonce < 0:
            raise ValueError("--max-queue-pos and --nonce must be >= 0")
        if args.deadline is not None and args.deadline < 0:
            raise ValueError("--deadline must be >= 0")
        if args.timeout <= 0:
            raise ValueError("--timeout must be > 0")

        adapter = qq.require_strict_eip55(args.adapter, "--adapter")
        signature = parse_hex_bytes(args.signature, "--signature")
        maker_data = parse_hex_bytes(args.maker_data, "--maker-data")

        if args.live_cow:
            dex_out_wei = fetch_cow_quote_wei(face_wei, api_url=args.cow_api_url, timeout=args.timeout)
            source = "cow-live-api"
        elif args.dex_out_eth is not None:
            dex_dec = parse_positive_decimal(args.dex_out_eth, "--dex-out-eth")
            dex_out_wei = qq.to_base_units(dex_dec, 18)
            if dex_out_wei <= 0:
                raise ValueError("--dex-out-eth must be at least 1 wei")
            source = "offline-dex-out"
        else:
            bps_dec = parse_nonneg_decimal(args.dex_discount_bps, "--dex-discount-bps")
            dex_out_wei = dex_out_from_discount_bps(face_wei, bps_dec)
            if dex_out_wei <= 0:
                raise ValueError("--dex-discount-bps produced zero dexOutWei")
            source = "offline-dex-discount"

        bid = build_default_bid(
            adapter=adapter,
            face_wei=face_wei,
            discount_cbp=args.discount_cbp,
            maker=args.maker,
            recipient=args.recipient,
            max_queue_pos=args.max_queue_pos,
            deadline=args.deadline,
            nonce=args.nonce,
            use_callback=args.use_callback,
        )
        res = evaluate_replay(
            ReplayInput(
                face_wei=face_wei,
                dex_out_wei=dex_out_wei,
                discount_cbp=args.discount_cbp,
                protocol_fee_cbp=args.fee_cbp,
                rounding_slack_wei=args.slack_wei,
                source=source,
                adapter=adapter,
                bid=bid,
                signature=signature,
                maker_data=maker_data,
            )
        )
    except (ValueError, TypeError, CowQuoteError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if args.as_json:
        print(json.dumps(result_to_dict(res), indent=2))
    else:
        print(format_human(res))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
