#!/usr/bin/env python3
"""
Ingot Off-Chain EIP-712 Maker Quoter
------------------------------------
Computes optimal uncommitted centi-basis-point (`cbp`, 1 bp = 100 cbp) discount bids
against live Ethereum mainnet withdrawal queues (Lido unstETH, ether.fi WithdrawRequestNFT,
and ERC-7540 vaults), cross-checking Aave v3 base yield and CoW Protocol spot exit slippage.

Zero funds are locked in QueueRFQ; makers park 100% of capital in Aave v3 via AaveV3MakerVault.
EIP-712 domain/struct hashing matches `contracts/src/QueueRFQ.sol` byte-for-byte.

Usage:
  python scripts/queue_quoter.py --live --demo-key --target-apy 10.0 --max-eth 500
"""
from __future__ import annotations
import argparse, json, math, os, re, time, urllib.request, urllib.error
from decimal import Decimal, ROUND_DOWN
from pathlib import Path

try:
    from Crypto.Hash import keccak as _pycrypto_keccak
    def keccak256(data: bytes) -> bytes:
        k = _pycrypto_keccak.new(digest_bits=256)
        k.update(data)
        return k.digest()
except Exception:
    # Pure-Python Keccak-256 fallback (Ethereum pre-NIST 0x01 padding)
    _RC = [
        0x0000000000000001,0x0000000000008082,0x800000000000808A,0x8000000080008000,
        0x000000000000808B,0x0000000080000001,0x8000000080008081,0x8000000000008009,
        0x000000000000008A,0x0000000000000088,0x0000000080008009,0x000000008000000A,
        0x000000008000808B,0x000000000000008B,0x0000000000008089,0x0000000000008003,
        0x0000000000008002,0x0000000000000080,0x000000000000800A,0x800000008000000A,
        0x8000000080008081,0x8000000000008080,0x0000000080000001,0x8000000080008008,
    ]
    _ROT = [[0,36,3,41,18],[1,44,10,45,2],[62,6,43,15,61],[28,55,25,21,56],[27,20,39,8,14]]
    _M64 = (1 << 64) - 1
    def _rol(x: int, n: int) -> int:
        return ((x << n) | (x >> (64 - n))) & _M64
    def keccak256(data: bytes) -> bytes:
        rate = 136
        pad = rate - (len(data) % rate)
        buf = data + (b"\x81" if pad == 1 else b"\x01" + b"\x00" * (pad - 2) + b"\x80")
        S = [[0] * 5 for _ in range(5)]
        for off in range(0, len(buf), rate):
            blk = buf[off:off + rate]
            for i in range(rate // 8):
                S[i % 5][i // 5] ^= int.from_bytes(blk[i * 8:(i + 1) * 8], "little")
            for rc in _RC:
                C = [S[x][0] ^ S[x][1] ^ S[x][2] ^ S[x][3] ^ S[x][4] for x in range(5)]
                D = [C[(x - 1) % 5] ^ _rol(C[(x + 1) % 5], 1) for x in range(5)]
                for x in range(5):
                    for y in range(5):
                        S[x][y] ^= D[x]
                B = [[0] * 5 for _ in range(5)]
                for x in range(5):
                    for y in range(5):
                        B[y][(2 * x + 3 * y) % 5] = _rol(S[x][y], _ROT[x][y])
                for x in range(5):
                    for y in range(5):
                        S[x][y] = B[x][y] ^ ((~B[(x + 1) % 5][y] & _M64) & B[(x + 2) % 5][y])
                S[0][0] ^= rc
        return b"".join(S[i % 5][i // 5].to_bytes(8, "little") for i in range(4))

CBP_DENOM = 1_000_000
SECP256K1N_HALF = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0

EIP712_DOMAIN_TYPEHASH = keccak256(
    b"EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
)
NAME_HASH = keccak256(b"Ingot")
VERSION_HASH = keccak256(b"1")
RELAY_NAME_HASH = keccak256(b"IngotRelay")
RELAY_VERSION_HASH = keccak256(b"1")
CANCEL_BID_TYPEHASH = keccak256(b"CancelBid(bytes32 bidHash,uint256 issuedAt)")
BID_TYPEHASH = keccak256(
    b"QueueBid("
    b"address maker,"
    b"address recipient,"
    b"address adapter,"
    b"address payoutToken,"
    b"uint32 discountCbp,"
    b"uint256 maxQueuePos,"
    b"uint256 minFaceValue,"
    b"uint256 maxFaceValue,"
    b"uint256 maxTotalFace,"
    b"uint256 deadline,"
    b"uint256 nonce,"
    b"bool requireSafe,"
    b"bool allowClaimable,"
    b"bool useCallback)"
)

ETH_RPC_DEFAULT = "https://ethereum-rpc.publicnode.com"
WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"
USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
AAVE_POOL = "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2"
LIDO_WQ = "0x889edC2eDab5f40e902b864aD4d7AdE8E412F9B1"
ETHERFI_WQ = "0x7d5706f6ef3F89B3951E23e557CDFBC3239D4E2c"


_ADDR_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")
UINT256_MAX = (1 << 256) - 1
UINT32_MAX = (1 << 32) - 1


ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
_FALLBACK_DEPLOYMENT = {
    "chainId": 1,
    "protocolFeeCbp": 200,
    "core": {
        "queueRFQ": "0xDC2D00E7afe13017F712E0fC4c3A7fE53566b7dd",
        "lidoAdapter": "0x536def043e8f4C4D717e046EF9ca93E2d1330fF9",
        "etherFiAdapter": "0xA6af3908778121414EF29d0d0eA66CD5cE859502",
    },
    "extensions": {
        "erc7540AdapterFactory": "0xe82Fe52cccAC590233A540893f15Ac857BC5456F",
        "mapleSyrupAdapterFactory": "0xc46Dc6EbA0AEdB43b31511EeB8Ed33f7d1409a56",
    },
}


def load_default_deployment() -> dict:
    """Load canonical dry-run deployment manifest (`deployments/mainnet.dryrun.json`)."""
    manifest = Path(__file__).resolve().parent.parent / "deployments" / "mainnet.dryrun.json"
    if manifest.is_file():
        return json.loads(manifest.read_text(encoding="utf-8"))
    return _FALLBACK_DEPLOYMENT


def to_checksum(a: str) -> str:
    """EIP-55 checksum encoding."""
    body = a[2:].lower()
    digest = keccak256(body.encode()).hex()
    return "0x" + "".join(c.upper() if int(digest[i], 16) >= 8 else c for i, c in enumerate(body))


def require_strict_eip55(a: str, label: str = "address") -> str:
    """Require a non-zero, strictly EIP-55 checksummed 20-byte Ethereum address."""
    if not isinstance(a, str) or not _ADDR_RE.match(a):
        raise ValueError(f"{label}: expected 0x + 40 hex chars")
    if a != to_checksum(a):
        raise ValueError(f"{label}: must be strictly EIP-55 checksummed (expected {to_checksum(a)})")
    if a.lower() == ZERO_ADDRESS:
        raise ValueError(f"{label}: zero address forbidden")
    return a


def _enc_addr(a: str) -> bytes:
    # Strict: exactly 0x + 40 hex. Mixed-case input must carry a valid EIP-55 checksum, so a
    # single mistyped character in a maker / recipient / adapter address is caught before signing.
    if not isinstance(a, str) or not _ADDR_RE.match(a):
        raise ValueError("Bad address: expected 0x + 40 hex chars")
    body = a[2:]
    if body != body.lower() and body != body.upper() and a != to_checksum(a):
        raise ValueError("Bad address: EIP-55 checksum mismatch")
    return b"\x00" * 12 + bytes.fromhex(body)


def _enc_u256(v: int) -> bytes:
    # No silent coercion: 1.9 must not become 1, "12" must not become 12, True must not become 1.
    if isinstance(v, bool) or not isinstance(v, int):
        raise TypeError("uint256 field must be an int")
    if v < 0 or v > UINT256_MAX:
        raise ValueError("uint256 out of range")
    return v.to_bytes(32, "big", signed=False)


def _enc_bool(b: bool) -> bytes:
    if not isinstance(b, bool):  # the string "false" is truthy; refuse anything that is not a bool
        raise TypeError("bool field must be a bool")
    return _enc_u256(1 if b else 0)


def to_base_units(amount, decimals: int = 18) -> int:
    """Exact decimal -> integer base units (wei). Never routes through binary floats."""
    d = amount if isinstance(amount, Decimal) else Decimal(str(amount))
    if not d.is_finite() or d < 0:
        raise ValueError("amount must be a finite, non-negative decimal")
    return int((d * (Decimal(10) ** decimals)).to_integral_value(rounding=ROUND_DOWN))


def domain_separator(chain_id: int, verifying_contract: str) -> bytes:
    return keccak256(
        EIP712_DOMAIN_TYPEHASH + NAME_HASH + VERSION_HASH + _enc_u256(chain_id) + _enc_addr(verifying_contract)
    )


def hash_bid(bid: dict) -> bytes:
    if isinstance(bid["discountCbp"], bool) or not isinstance(bid["discountCbp"], int) \
            or not 0 <= bid["discountCbp"] <= UINT32_MAX:
        raise ValueError("discountCbp must be a uint32")
    return keccak256(
        BID_TYPEHASH
        + _enc_addr(bid["maker"])
        + _enc_addr(bid["recipient"])
        + _enc_addr(bid["adapter"])
        + _enc_addr(bid["payoutToken"])
        + _enc_u256(bid["discountCbp"])
        + _enc_u256(bid["maxQueuePos"])
        + _enc_u256(bid["minFaceValue"])
        + _enc_u256(bid["maxFaceValue"])
        + _enc_u256(bid["maxTotalFace"])
        + _enc_u256(bid["deadline"])
        + _enc_u256(bid["nonce"])
        + _enc_bool(bid["requireSafe"])
        + _enc_bool(bid["allowClaimable"])
        + _enc_bool(bid["useCallback"])
    )


def hash_digest(chain_id: int, verifying_contract: str, bid: dict) -> bytes:
    return keccak256(b"\x19\x01" + domain_separator(chain_id, verifying_contract) + hash_bid(bid))


def relay_cancel_domain_separator(chain_id: int, verifying_contract: str) -> bytes:
    return keccak256(
        EIP712_DOMAIN_TYPEHASH
        + RELAY_NAME_HASH
        + RELAY_VERSION_HASH
        + _enc_u256(chain_id)
        + _enc_addr(verifying_contract)
    )


def hash_cancel_bid_digest(chain_id: int, verifying_contract: str, bid_hash_hex: str, issued_at: int) -> bytes:
    if not isinstance(bid_hash_hex, str) or not re.match(r"^0x[0-9a-fA-F]{64}$", bid_hash_hex):
        raise ValueError("bidHash must be 0x + 64 hex chars")
    struct_hash = keccak256(CANCEL_BID_TYPEHASH + bytes.fromhex(bid_hash_hex[2:]) + _enc_u256(issued_at))
    return keccak256(b"\x19\x01" + relay_cancel_domain_separator(chain_id, verifying_contract) + struct_hash)


def build_cancel_eip712_typed_data(chain_id: int, verifying_contract: str, bid_hash_hex: str, issued_at: int) -> dict:
    return {
        "types": {
            "EIP712Domain": [
                {"name": "name", "type": "string"},
                {"name": "version", "type": "string"},
                {"name": "chainId", "type": "uint256"},
                {"name": "verifyingContract", "type": "address"},
            ],
            "CancelBid": [
                {"name": "bidHash", "type": "bytes32"},
                {"name": "issuedAt", "type": "uint256"},
            ],
        },
        "primaryType": "CancelBid",
        "domain": {
            "name": "IngotRelay",
            "version": "1",
            "chainId": chain_id,
            "verifyingContract": require_strict_eip55(verifying_contract, "verifyingContract"),
        },
        "message": {
            "bidHash": bid_hash_hex.lower(),
            "issuedAt": str(issued_at),
        },
    }


def format_bid_wire(bid: dict) -> dict:
    """Format QueueBid matching `rfq-relay` `validateSubmitBidBody` strictly (canonical decimal uint256 strings)."""
    return {
        "maker": require_strict_eip55(bid["maker"], "bid.maker"),
        "recipient": require_strict_eip55(bid["recipient"], "bid.recipient"),
        "adapter": require_strict_eip55(bid["adapter"], "bid.adapter"),
        "payoutToken": require_strict_eip55(bid["payoutToken"], "bid.payoutToken"),
        "discountCbp": int(bid["discountCbp"]),
        "maxQueuePos": str(int(bid["maxQueuePos"])),
        "minFaceValue": str(int(bid["minFaceValue"])),
        "maxFaceValue": str(int(bid["maxFaceValue"])),
        "maxTotalFace": str(int(bid["maxTotalFace"])),
        "deadline": int(bid["deadline"]),
        "nonce": str(int(bid["nonce"])),
        "requireSafe": bool(bid["requireSafe"]),
        "allowClaimable": bool(bid["allowClaimable"]),
        "useCallback": bool(bid["useCallback"]),
    }


def build_submit_bid_payload(chain_id: int, bid: dict, signature: str) -> dict:
    """Build exact `POST /v1/bids` body accepted by `rfq-relay` (zero extra keys)."""
    if isinstance(chain_id, bool) or not isinstance(chain_id, int) or chain_id <= 0:
        raise ValueError("chainId must be a positive integer")
    if not isinstance(signature, str) or not re.match(r"^0x([0-9a-fA-F]{2})+$", signature):
        raise ValueError("signature must be 0x hex bytes")
    return {
        "chainId": chain_id,
        "bid": format_bid_wire(bid),
        "signature": signature.lower(),
    }


def quote_payout(face_value: int, discount_cbp: int, protocol_fee_cbp: int = 200) -> tuple[int, int, int]:
    """Exact Python mirror of QueueRFQ.quotePayout (floor gross, ceil fee)."""
    if discount_cbp >= CBP_DENOM:
        raise ValueError("discountCbp >= CBP_DENOM")
    gross = (face_value * (CBP_DENOM - discount_cbp)) // CBP_DENOM
    fee = 0 if protocol_fee_cbp == 0 else (face_value * protocol_fee_cbp + CBP_DENOM - 1) // CBP_DENOM
    if fee > gross:
        raise ValueError("fee > gross")
    return gross, fee, gross - fee


def compute_optimal_discount_cbp(
    target_apr_pct: float,
    est_wait_days: float,
    spot_exit_discount_bps: float | None = None,
    protocol_fee_bps: float = 2.0,
    undercut_bps: float = 2.0,
    aave_base_apr_pct: float = 1.56,
) -> dict:
    """Compute maker discount (cbp) balancing target APR vs beating CoW/Curve spot exit."""
    floor_apr = max(target_apr_pct, aave_base_apr_pct + 0.50)
    raw_bps = (floor_apr / 100.0) * (est_wait_days / 365.0) * 10_000.0
    chosen_bps = raw_bps
    mode = "target_apr"
    if spot_exit_discount_bps is not None and spot_exit_discount_bps > (protocol_fee_bps + undercut_bps):
        # Seller pays discount + protocol_fee; beat spot exit by `undercut_bps`
        max_competitive_bps = spot_exit_discount_bps - protocol_fee_bps - undercut_bps
        if max_competitive_bps > raw_bps:
            # Capture half the surplus between target APR and spot discount
            chosen_bps = 0.5 * (raw_bps + max_competitive_bps)
            mode = "surplus_midpoint"
        else:
            chosen_bps = max(raw_bps, 0.5)
            mode = "target_apr_above_spot"
    cbp = max(1, min(950_000, int(round(chosen_bps * 100))))
    actual_bps = cbp / 100.0
    implied_apr_pct = (actual_bps / 10_000.0) * (365.0 / max(est_wait_days, 0.05)) * 100.0
    return {
        "discountCbp": cbp,
        "discountBps": round(actual_bps, 2),
        "sellerAllInBps": round(actual_bps + protocol_fee_bps, 2),
        "impliedMakerAprPct": round(implied_apr_pct, 2),
        "spreadOverAavePct": round(implied_apr_pct - aave_base_apr_pct, 2),
        "pricingMode": mode,
    }


def sign_digest_hex(digest: bytes, privkey_hex: str) -> tuple[str, str]:
    """Sign raw EIP-712 digest with strict low-s ECDSA (matches QueueRFQ._verifySignature)."""
    from eth_account import Account
    pk = privkey_hex if privkey_hex.startswith("0x") else "0x" + privkey_hex
    if len(digest) != 32:
        raise ValueError("digest must be 32 bytes")
    acct = Account.from_key(pk)
    # Public API first (eth-account >= 0.13); `_sign_hash` is private and may disappear.
    sign_hash = getattr(Account, "unsafe_sign_hash", None) or Account._sign_hash
    signed = sign_hash(digest, private_key=pk)
    # Explicit checks, not `assert`: asserts vanish under `python -O`.
    if signed.s > SECP256K1N_HALF:
        raise ValueError("high-s signature produced")
    if signed.v not in (27, 28):
        raise ValueError("unexpected recovery id")
    sig = signed.r.to_bytes(32, "big") + signed.s.to_bytes(32, "big") + bytes([signed.v])
    return acct.address, "0x" + sig.hex()


def build_eip712_typed_data(chain_id: int, verifying_contract: str, bid: dict) -> dict:
    """Standard EIP-712 JSON payload ready for MetaMask / Rabby / Safe / Foundry."""
    return {
        "types": {
            "EIP712Domain": [
                {"name": "name", "type": "string"},
                {"name": "version", "type": "string"},
                {"name": "chainId", "type": "uint256"},
                {"name": "verifyingContract", "type": "address"},
            ],
            "QueueBid": [
                {"name": "maker", "type": "address"},
                {"name": "recipient", "type": "address"},
                {"name": "adapter", "type": "address"},
                {"name": "payoutToken", "type": "address"},
                {"name": "discountCbp", "type": "uint32"},
                {"name": "maxQueuePos", "type": "uint256"},
                {"name": "minFaceValue", "type": "uint256"},
                {"name": "maxFaceValue", "type": "uint256"},
                {"name": "maxTotalFace", "type": "uint256"},
                {"name": "deadline", "type": "uint256"},
                {"name": "nonce", "type": "uint256"},
                {"name": "requireSafe", "type": "bool"},
                {"name": "allowClaimable", "type": "bool"},
                {"name": "useCallback", "type": "bool"},
            ],
        },
        "primaryType": "QueueBid",
        "domain": {
            "name": "Ingot",
            "version": "1",
            "chainId": chain_id,
            "verifyingContract": verifying_contract,
        },
        "message": {k: (str(v) if isinstance(v, int) and not isinstance(v, bool) and v > 2**32 else v) for k, v in bid.items()},
    }


def _eth_call(rpc: str, to: str, sig: str, args_hex: str = "") -> bytes:
    sel = "0x" + keccak256(sig.encode()).hex()[:8]
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_call", "params": [{"to": to, "data": sel + args_hex}, "latest"]}).encode()
    req = urllib.request.Request(rpc, data=body, headers={"Content-Type": "application/json", "User-Agent": "QueueQuoter/1.0"})
    with urllib.request.urlopen(req, timeout=12) as r:
        res = json.loads(r.read(2_000_000).decode())
    result = res.get("result") if isinstance(res, dict) else None
    if not isinstance(result, str) or not result.startswith("0x"):
        raise RuntimeError(f"RPC eth_call failed for {sig}")
    return bytes.fromhex(result[2:])


def _word(raw: bytes, index: int, what: str) -> int:
    """Fail closed: an empty / short eth_call result must never decode to 0 (e.g. bunker = False)."""
    if len(raw) < (index + 1) * 32:
        raise RuntimeError(f"RPC returned no data for {what}")
    return int.from_bytes(raw[index * 32:(index + 1) * 32], "big")


def fetch_live_lido_aave(rpc: str) -> dict:
    # NOTE: a single RPC is trusted here. A production quoter must cross-check >= 2 independent
    # providers before signing: `lidoLastId` feeds `maxQueuePos` (audit v2 P-10).
    aave_raw = _eth_call(rpc, AAVE_POOL, "getReserveData(address)", WETH[2:].lower().rjust(64, "0"))
    weth_sup_apr = _word(aave_raw, 2, "Aave WETH liquidity rate") / 1e27 * 100.0
    last_id = _word(_eth_call(rpc, LIDO_WQ, "getLastRequestId()"), 0, "Lido getLastRequestId")
    fin_id = _word(_eth_call(rpc, LIDO_WQ, "getLastFinalizedRequestId()"), 0, "Lido getLastFinalizedRequestId")
    unfin_eth = _word(_eth_call(rpc, LIDO_WQ, "unfinalizedStETH()"), 0, "Lido unfinalizedStETH") / 1e18
    bunker = _word(_eth_call(rpc, LIDO_WQ, "isBunkerModeActive()"), 0, "Lido isBunkerModeActive") != 0
    if last_id == 0 or fin_id > last_id:
        raise RuntimeError("implausible Lido queue ids from RPC")
    return {
        "aaveWethSupplyAprPct": round(weth_sup_apr, 3),
        "lidoLastId": last_id,
        "lidoFinalizedId": fin_id,
        "lidoPendingCount": max(0, last_id - fin_id),
        "lidoUnfinalizedStETH": round(unfin_eth, 2),
        "lidoBunkerMode": bunker,
    }


def main() -> None:
    dep = load_default_deployment()
    core = dep.get("core", {})
    ap = argparse.ArgumentParser(description="Ingot off-chain EIP-712 maker quoter")
    ap.add_argument("--rpc", default=ETH_RPC_DEFAULT)
    ap.add_argument("--chain-id", type=int, default=int(dep.get("chainId", 1)))
    ap.add_argument("--rfq", default=core["queueRFQ"])
    ap.add_argument("--adapter", default=core["lidoAdapter"])
    ap.add_argument("--maker-vault", default="", help="Optional AaveV3MakerVault address (sets useCallback=true)")
    ap.add_argument("--target-apy", type=float, default=10.0, help="Minimum target annualized APR (%)")
    ap.add_argument("--wait-days", type=float, default=3.5, help="Estimated queue clearance time in days")
    ap.add_argument("--spot-bps", type=float, default=18.0, help="Reference CoW/Curve spot exit discount (bps)")
    ap.add_argument("--max-eth", type=Decimal, default=Decimal(1000), help="Cumulative bid budget in ETH (exact decimal)")
    ap.add_argument("--ttl", type=int, default=300, help="Quote expiry seconds")
    ap.add_argument("--nonce", type=int, default=1)
    ap.add_argument("--live", action="store_true", help="Pull live Ethereum Lido queue & Aave v3 rate")
    ap.add_argument("--demo-key", action="store_true", help="Sign using a deterministic throwaway test key (never mainnet)")
    ap.add_argument("--allow-mainnet-signing", action="store_true",
                    help="Required to sign a chainId-1 bid with a key from MAKER_DEMO_PRIVKEY (i.e. not the public test key)")
    args = ap.parse_args()
    if not args.max_eth.is_finite() or args.max_eth <= 0:
        raise SystemExit("--max-eth must be a positive, finite decimal")
    if args.ttl <= 0 or args.nonce < 0:
        raise SystemExit("--ttl must be > 0 and --nonce >= 0")

    live = fetch_live_lido_aave(args.rpc) if args.live else {
        "aaveWethSupplyAprPct": 1.56,
        "lidoLastId": 144_135,
        "lidoFinalizedId": 143_579,
        "lidoPendingCount": 556,
        "lidoUnfinalizedStETH": 129_038.72,
        "lidoBunkerMode": False,
    }
    if live["lidoBunkerMode"]:
        raise SystemExit("ABORT: Lido bunker mode active — maker quoter paused safely.")

    pricing = compute_optimal_discount_cbp(
        target_apr_pct=args.target_apy,
        est_wait_days=args.wait_days,
        spot_exit_discount_bps=args.spot_bps,
        aave_base_apr_pct=live["aaveWethSupplyAprPct"],
    )

    anvil_key = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
    privkey = os.environ.get("MAKER_DEMO_PRIVKEY")
    if privkey and args.demo_key:
        raise SystemExit("Both --demo-key and MAKER_DEMO_PRIVKEY are set; refusing to guess which key signs.")
    if args.demo_key:
        # Public Foundry/Anvil default test key #0 (DO NOT use with real funds)
        privkey = anvil_key
    elif privkey and args.chain_id == 1 and not args.allow_mainnet_signing:
        # A key from the environment is presumed real. The discount below is driven by CLI
        # estimates (--wait-days, --spot-bps) and one unauthenticated RPC, so make mainnet opt-in.
        raise SystemExit("Refusing to sign a chainId-1 bid with MAKER_DEMO_PRIVKEY without --allow-mainnet-signing.")

    signer_addr = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
    if privkey:
        from eth_account import Account
        pk_norm = privkey if privkey.startswith("0x") else "0x" + privkey
        signer_addr = Account.from_key(pk_norm).address
    maker_addr = args.maker_vault or signer_addr
    bid = {
        "maker": maker_addr,
        "recipient": signer_addr,
        "adapter": args.adapter,
        "payoutToken": WETH,
        "discountCbp": pricing["discountCbp"],
        "maxQueuePos": int(live["lidoLastId"]) + 50,
        "minFaceValue": 10**18,
        "maxFaceValue": to_base_units(min(args.max_eth, Decimal(1000))),
        "maxTotalFace": to_base_units(args.max_eth),
        "deadline": int(time.time()) + args.ttl,
        "nonce": args.nonce,
        "requireSafe": True,
        "allowClaimable": False,
        "useCallback": bool(args.maker_vault),
    }

    b_hash = hash_bid(bid)
    digest = hash_digest(args.chain_id, args.rfq, bid)
    sig_hex = None
    if privkey:
        signer_addr, sig_hex = sign_digest_hex(digest, privkey)

    sample_face = 100 * 10**18
    gross, fee, seller_out = quote_payout(sample_face, bid["discountCbp"], 200)
    out = {
        "liveSnapshot": live,
        "pricing": pricing,
        "bid": bid,
        "bidHash": "0x" + b_hash.hex(),
        "digest": "0x" + digest.hex(),
        "signer": signer_addr,
        "signature": sig_hex,
        "sample100Eth": {
            "grossWeth": gross / 1e18,
            "protocolFeeWeth": fee / 1e18,
            "sellerReceivesWeth": seller_out / 1e18,
            "makerProfitEthAtClaim": (sample_face - gross) / 1e18,
        },
        "eip712TypedData": build_eip712_typed_data(args.chain_id, args.rfq, bid),
    }
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
