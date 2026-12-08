#!/usr/bin/env python3
"""
Ingot Zero-Key Claim Transaction Builder (Safe Transaction Builder JSON)
------------------------------------------------------------------------
Scans finalized withdrawal claims owned by a maker's `ticketRecipient` Safe and
builds deterministic, unsigned Safe Transaction Builder batch JSON (`version: 1.0`).

Zero private keys, zero signing, zero transaction broadcast.

Supported queues:
  - Lido `unstETH`: queries `getWithdrawalRequests(owner)`, filters finalized unclaimed IDs,
    fetches exact `findCheckpointHints` and `getClaimableEther` on chain, and emits:
      1. `LidoWithdrawalQueue.claimWithdrawals(uint256[],uint256[])`
      2. Optional `--recycle-aave`: `WETH.deposit{value: totalClaimable}()`
      3. Optional `--recycle-aave`: `WETH.approve(AavePool, totalClaimable)`
      4. Optional `--recycle-aave`: `AavePool.supply(WETH, totalClaimable, vault, 0)`
  - Explicit ticket claim calldata (`--erc7540-adapter` or `--maple-adapter` with `--ticket-ids`):
    emits `adapter.claim(uint256 ticketId, address receiver)` calls.

Usage (read-only check against Ethereum mainnet):
  python scripts/claim_builder.py --recipient 0xYourSafe --vault 0xYourVault --recycle-aave --out safe_batch.json
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import queue_quoter as qq  # noqa: E402

ETH_RPC_DEFAULT = "https://ethereum-rpc.publicnode.com"
LIDO_WQ = "0x889edC2eDab5f40e902b864aD4d7AdE8E412F9B1"
WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"
AAVE_POOL = "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2"
USER_AGENT = "IngotClaimBuilder/1.0"


def _sel(sig: str) -> bytes:
    return qq.keccak256(sig.encode())[:4]


def _u256(v: int) -> bytes:
    return qq._enc_u256(v)


def _addr(a: str) -> bytes:
    return qq._enc_addr(a)


def _encode_u256_array(vals: list[int]) -> bytes:
    return _u256(len(vals)) + b"".join(_u256(v) for v in vals)


def encode_claim_withdrawals(request_ids: list[int], hints: list[int]) -> str:
    if len(request_ids) != len(hints):
        raise ValueError("request_ids and hints length mismatch")
    arr1 = _encode_u256_array(request_ids)
    arr2 = _encode_u256_array(hints)
    off1 = 64
    off2 = 64 + len(arr1)
    return "0x" + (_sel("claimWithdrawals(uint256[],uint256[])") + _u256(off1) + _u256(off2) + arr1 + arr2).hex()


def encode_weth_deposit() -> str:
    return "0x" + _sel("deposit()").hex()


def encode_erc20_approve(spender: str, amount: int) -> str:
    return "0x" + (_sel("approve(address,uint256)") + _addr(spender) + _u256(amount)).hex()


def encode_aave_supply(asset: str, amount: int, on_behalf_of: str, referral_code: int = 0) -> str:
    return "0x" + (
        _sel("supply(address,uint256,address,uint16)")
        + _addr(asset)
        + _u256(amount)
        + _addr(on_behalf_of)
        + _u256(referral_code)
    ).hex()


def encode_adapter_claim(ticket_id: int, receiver: str) -> str:
    return "0x" + (_sel("claim(uint256,address)") + _u256(ticket_id) + _addr(receiver)).hex()


def _rpc(rpc: str, method: str, params: list, timeout: float = 12.0):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(
        rpc,
        data=body,
        headers={"Content-Type": "application/json", "User-Agent": USER_AGENT},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        j = json.loads(r.read(4_000_000).decode())
    if "error" in j:
        raise RuntimeError(str(j["error"]))
    return j["result"]


def _eth_call(rpc: str, to: str, data_hex: str) -> bytes:
    res = _rpc(rpc, "eth_call", [{"to": to, "data": data_hex}, "latest"])
    if not isinstance(res, str) or not res.startswith("0x"):
        raise RuntimeError("Malformed eth_call result")
    return bytes.fromhex(res[2:])


def _decode_u256_array(raw: bytes, what: str) -> list[int]:
    if len(raw) < 64:
        raise RuntimeError(f"Truncated array return for {what}")
    offset = int.from_bytes(raw[0:32], "big")
    if offset + 32 > len(raw):
        raise RuntimeError(f"Invalid array offset for {what}")
    n = int.from_bytes(raw[offset : offset + 32], "big")
    start = offset + 32
    if start + n * 32 > len(raw):
        raise RuntimeError(f"Truncated array body for {what}")
    return [int.from_bytes(raw[start + i * 32 : start + (i + 1) * 32], "big") for i in range(n)]


def fetch_finalized_lido_tickets(rpc: str, owner: str) -> dict:
    """Return sorted finalized unclaimed Lido request IDs, checkpoint hints, and exact wei claimable."""
    fin_raw = _eth_call(rpc, LIDO_WQ, "0x" + _sel("getLastFinalizedRequestId()").hex())
    last_cp_raw = _eth_call(rpc, LIDO_WQ, "0x" + _sel("getLastCheckpointIndex()").hex())
    if len(fin_raw) < 32 or len(last_cp_raw) < 32:
        raise RuntimeError("Truncated Lido queue metadata")
    last_finalized = int.from_bytes(fin_raw[:32], "big")
    last_cp = int.from_bytes(last_cp_raw[:32], "big")

    reqs_raw = _eth_call(rpc, LIDO_WQ, "0x" + (_sel("getWithdrawalRequests(address)") + _addr(owner)).hex())
    all_ids = _decode_u256_array(reqs_raw, "getWithdrawalRequests")
    ready_ids = sorted(rid for rid in all_ids if 0 < rid <= last_finalized)
    if not ready_ids or last_cp == 0:
        return {
            "lastFinalizedId": last_finalized,
            "lastCheckpointIndex": last_cp,
            "ownedCount": len(all_ids),
            "readyIds": [],
            "hints": [],
            "claimableWeiEach": [],
            "totalClaimableWei": 0,
        }

    # findCheckpointHints(uint256[] _requestIds, uint256 _firstIndex, uint256 _lastIndex)
    arr = _encode_u256_array(ready_ids)
    hints_cd = "0x" + (
        _sel("findCheckpointHints(uint256[],uint256,uint256)") + _u256(96) + _u256(1) + _u256(last_cp) + arr
    ).hex()
    hints = _decode_u256_array(_eth_call(rpc, LIDO_WQ, hints_cd), "findCheckpointHints")

    # getClaimableEther(uint256[] _requestIds, uint256[] _hints)
    arr_h = _encode_u256_array(hints)
    claim_cd = "0x" + (
        _sel("getClaimableEther(uint256[],uint256[])") + _u256(64) + _u256(64 + len(arr)) + arr + arr_h
    ).hex()
    claimable = _decode_u256_array(_eth_call(rpc, LIDO_WQ, claim_cd), "getClaimableEther")

    return {
        "lastFinalizedId": last_finalized,
        "lastCheckpointIndex": last_cp,
        "ownedCount": len(all_ids),
        "readyIds": ready_ids,
        "hints": hints,
        "claimableWeiEach": claimable,
        "totalClaimableWei": sum(claimable),
    }


def build_safe_batch(
    chain_id: int,
    safe_address: str,
    transactions: list[dict],
    description: str,
) -> dict:
    return {
        "version": "1.0",
        "chainId": str(chain_id),
        "createdAt": int(time.time() * 1000),
        "meta": {
            "name": "Ingot Maker Claim Batch",
            "description": description,
            "txBuilderVersion": "1.16.5",
            "createdFromSafeAddress": safe_address,
        },
        "transactions": transactions,
    }


def build_lido_transactions(
    ready_ids: list[int],
    hints: list[int],
    total_claimable_wei: int,
    recycle_vault: str | None = None,
) -> list[dict]:
    if not ready_ids:
        return []
    txs = [
        {
            "to": LIDO_WQ,
            "value": "0",
            "data": encode_claim_withdrawals(ready_ids, hints),
            "contractMethod": None,
            "contractInputsValues": None,
        }
    ]
    if recycle_vault and total_claimable_wei > 0:
        txs.extend(
            [
                {
                    "to": WETH,
                    "value": str(total_claimable_wei),
                    "data": encode_weth_deposit(),
                    "contractMethod": None,
                    "contractInputsValues": None,
                },
                {
                    "to": WETH,
                    "value": "0",
                    "data": encode_erc20_approve(AAVE_POOL, total_claimable_wei),
                    "contractMethod": None,
                    "contractInputsValues": None,
                },
                {
                    "to": AAVE_POOL,
                    "value": "0",
                    "data": encode_aave_supply(WETH, total_claimable_wei, recycle_vault, 0),
                    "contractMethod": None,
                    "contractInputsValues": None,
                },
            ]
        )
    return txs


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Build unsigned Safe Transaction Builder JSON for Ingot maker claims")
    ap.add_argument("--rpc", default=os.environ.get("ETH_RPC_URL", ETH_RPC_DEFAULT))
    ap.add_argument("--chain-id", type=int, default=1)
    ap.add_argument("--recipient", required=True, help="Ticket owner Safe address (EIP-55)")
    ap.add_argument("--vault", default="", help="AaveV3MakerVault address to receive recycled aWETH (EIP-55)")
    ap.add_argument("--recycle-aave", action="store_true", help="Append WETH.deposit + approve + AavePool.supply")
    ap.add_argument("--adapter", default="", help="Optional ERC-7540 or Maple adapter address (EIP-55)")
    ap.add_argument("--ticket-ids", default="", help="Comma-separated uint256 ticket IDs for --adapter")
    ap.add_argument("--out", default="", help="Optional output file path for Safe JSON")
    args = ap.parse_args(argv)

    try:
        recipient = qq.require_strict_eip55(args.recipient, "--recipient")
        vault = qq.require_strict_eip55(args.vault, "--vault") if args.vault else None
        adapter = qq.require_strict_eip55(args.adapter, "--adapter") if args.adapter else None
        if args.recycle_aave and not vault:
            raise ValueError("--recycle-aave requires --vault")
        if args.chain_id <= 0:
            raise ValueError("--chain-id must be positive")
    except ValueError as exc:
        print(json.dumps({"error": "invalid_config", "message": str(exc)}), file=sys.stderr)
        return 2

    txs: list[dict] = []
    summary: dict = {"recipient": recipient, "chainId": args.chain_id}

    if adapter:
        raw_ids = [s.strip() for s in args.ticket_ids.split(",") if s.strip()]
        if not raw_ids or not all(s.isdigit() for s in raw_ids):
            print(json.dumps({"error": "invalid_ticket_ids"}), file=sys.stderr)
            return 2
        ids = [int(s) for s in raw_ids]
        for tid in ids:
            txs.append(
                {
                    "to": adapter,
                    "value": "0",
                    "data": encode_adapter_claim(tid, recipient),
                    "contractMethod": None,
                    "contractInputsValues": None,
                }
            )
        summary["adapterClaims"] = {"adapter": adapter, "ticketIds": ids}
        desc = f"Claim {len(ids)} Ingot adapter tickets on {adapter}"
    else:
        lido = fetch_finalized_lido_tickets(args.rpc, recipient)
        txs.extend(
            build_lido_transactions(
                lido["readyIds"],
                lido["hints"],
                lido["totalClaimableWei"],
                recycle_vault=vault if args.recycle_aave else None,
            )
        )
        summary["lido"] = {
            "lastFinalizedId": lido["lastFinalizedId"],
            "ownedCount": lido["ownedCount"],
            "readyIds": lido["readyIds"],
            "totalClaimableWei": str(lido["totalClaimableWei"]),
            "recycleVault": vault if args.recycle_aave else None,
        }
        desc = f"Claim {len(lido['readyIds'])} finalized Lido unstETH tickets"

    batch = build_safe_batch(args.chain_id, recipient, txs, desc)
    output = {"summary": summary, "safeBatch": batch}
    rendered = json.dumps(output, indent=2)
    if args.out:
        Path(args.out).write_text(json.dumps(batch, indent=2) + "\n", encoding="utf-8")
    print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
