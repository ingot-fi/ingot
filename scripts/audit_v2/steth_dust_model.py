#!/usr/bin/env python3
"""
Audit v2 — does LidoWithdrawalAdapter.requestAndFillStETHBatch ever revert on stETH share-rounding dust (L-04)?

Models Lido stETH exactly:
    balanceOf(a)            = shares[a] * TP // TS
    transfer(from,to,amt)   moves  amt * TS // TP  shares; requires shares[from] >= that ("BALANCE_EXCEEDED")
    WithdrawalQueue._requestWithdrawal pulls each chunk with stETH.transferFrom(adapter, queue, amount)
and replays LidoWithdrawalAdapter.sol:155-199 including pre-existing dust shares left in the adapter.

Usage:  python scripts/audit_v2/steth_dust_model.py [--trials 300000] [--seed 11]
Exit code is non-zero if any transfer in the modelled flow can revert.
"""
from __future__ import annotations
import argparse, random, sys

ETH = 10**18
MAX_REQ = 1_000 * ETH
MIN_REQ = 100
MAX_CHUNKS = 20


class BalanceExceeded(Exception):
    pass


class StETH:
    def __init__(self, tp: int, ts: int):
        self.tp, self.ts = tp, ts
        self.shares: dict[str, int] = {}

    def shares_of_amount(self, amt: int) -> int:
        return amt * self.ts // self.tp

    def balance(self, a: str) -> int:
        return self.shares.get(a, 0) * self.tp // self.ts

    def transfer(self, frm: str, to: str, amt: int) -> int:
        sh = self.shares_of_amount(amt)
        if self.shares.get(frm, 0) < sh:
            raise BalanceExceeded(f"{frm} has {self.shares.get(frm, 0)} shares, needs {sh} for {amt} wei")
        self.shares[frm] = self.shares.get(frm, 0) - sh
        self.shares[to] = self.shares.get(to, 0) + sh
        return sh


def run_batch(tp: int, ts: int, user_amount: int, adapter_dust_shares: int) -> dict:
    """Returns outcome of one requestAndFillStETHBatch call. Raises BalanceExceeded if any transfer reverts."""
    st = StETH(tp, ts)
    st.shares["adapter"] = adapter_dust_shares
    # give the user exactly enough shares to own `user_amount` (+ slack so the pull itself is legal)
    st.shares["user"] = st.shares_of_amount(user_amount) + 2
    bal_before = st.balance("adapter")
    st.transfer("user", "adapter", user_amount)                 # stETH.safeTransferFrom(msg.sender, this, amt)
    received = st.balance("adapter") - bal_before
    if received < MIN_REQ:
        return {"skipped": "AmountTooSmall"}
    n_full, rem = divmod(received, MAX_REQ)
    n_chunks = n_full + 1 if rem >= MIN_REQ else n_full
    if n_chunks > MAX_CHUNKS:
        return {"skipped": "BatchTooLarge"}
    amounts = [MAX_REQ] * n_full + ([rem] if rem >= MIN_REQ else [])
    queued_total = sum(amounts)
    allowance = queued_total                                     # stETH.safeApprove(lidoQueue, queuedTotal)
    for a in amounts:                                            # lidoQueue.requestWithdrawals(...)
        assert allowance >= a
        allowance -= a
        st.transfer("adapter", "queue", a)
    refund = received - queued_total
    refund_shares = None
    if refund > 0:                                               # stETH.safeTransfer(msg.sender, received - queuedTotal)
        refund_shares = st.transfer("adapter", "user", refund)
    return {
        "received": received,
        "short_vs_requested": user_amount - received,
        "refund": refund,
        "refund_shares": refund_shares,
        "left_shares": st.shares["adapter"] - adapter_dust_shares,      # NEW dust added by this call
        "left_balance": st.balance("adapter") - bal_before,
        "allowance_left": allowance,
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--trials", type=int, default=300_000)
    ap.add_argument("--seed", type=int, default=11)
    args = ap.parse_args()
    rng = random.Random(args.seed)

    reverts: list[str] = []
    agg = {"runs": 0, "refunds": 0, "refunds_moving_zero_shares": 0, "max_left_balance": 0, "max_left_shares": 0,
           "max_short": 0, "max_allowance_left": 0, "skipped": 0}

    def one(tp, ts, amt, dust, tag):
        try:
            r = run_batch(tp, ts, amt, dust)
        except BalanceExceeded as e:
            reverts.append(f"[{tag}] TP={tp} TS={ts} amt={amt} dust={dust}: {e}")
            return
        if "skipped" in r:
            agg["skipped"] += 1
            return
        agg["runs"] += 1
        if r["refund"] > 0:
            agg["refunds"] += 1
            if r["refund_shares"] == 0:
                agg["refunds_moving_zero_shares"] += 1
        agg["max_left_balance"] = max(agg["max_left_balance"], r["left_balance"])
        agg["max_left_shares"] = max(agg["max_left_shares"], r["left_shares"])
        agg["max_short"] = max(agg["max_short"], r["short_vs_requested"])
        agg["max_allowance_left"] = max(agg["max_allowance_left"], r["allowance_left"])

    # 1) mainnet-realistic pools (TP ~ 1e24..1e25 wei, rate 1.0 .. 1.3)
    for _ in range(args.trials):
        ts = rng.randint(10**24, 10**25)
        tp = ts + rng.randint(0, ts * 3 // 10)
        k = rng.randint(0, 20)
        amt = k * MAX_REQ + rng.choice((rng.randint(-150, 150), rng.randint(0, MAX_REQ), rng.randint(0, 10**6)))
        if amt <= 0:
            amt = rng.randint(1, 300)
        one(tp, ts, amt, rng.choice((0, 0, 1, 2, 3, rng.randint(0, 1000))), "mainnet-like")

    # 2) exhaustive k*1000 stETH +/- {0..150} wei at the live-ish rate, every small dust level
    ts0 = 7_531_902_774_113_355_871_209_441
    tp0 = 9_204_771_530_286_611_942_337_109      # ~1.2221 stETH per share
    for k in range(0, 21):
        for delta in range(-150, 151):
            amt = k * MAX_REQ + delta
            if amt <= 0:
                continue
            for dust in (0, 1, 2, 3):
                one(tp0, ts0, amt, dust, "exhaustive")

    # 3) degenerate tiny pools (not reachable on mainnet; stresses the rounding algebra)
    for _ in range(args.trials // 3):
        ts = rng.randint(1, 10**6)
        tp = ts + rng.randint(0, ts * 3 // 10)
        one(tp, ts, rng.randint(1, 5 * 10**6), rng.randint(0, 50), "tiny-pool")

    print(f"modelled batch calls executed: {agg['runs']:,} (skipped as AmountTooSmall/BatchTooLarge: {agg['skipped']:,})")
    print(f"transfers that would revert BALANCE_EXCEEDED: {len(reverts)}")
    for r in reverts[:10]:
        print("  REVERT", r)
    print(f"dust-refund transfers (1..99 wei): {agg['refunds']:,}; of those moving 0 shares (refund is a no-op): "
          f"{agg['refunds_moving_zero_shares']:,}")
    print(f"max NEW stETH dust a single call strands in the adapter: {agg['max_left_balance']} wei "
          f"({agg['max_left_shares']} shares)")
    print(f"max (requested - received) on the inbound pull: {agg['max_short']} wei")
    print(f"max unspent stETH allowance to the Lido queue after a call: {agg['max_allowance_left']} wei")
    print("RESULT:", "REVERT POSSIBLE" if reverts else "no revert path; L-04 '1 wei refund reverts' hypothesis REFUTED")
    sys.exit(1 if reverts else 0)


if __name__ == "__main__":
    main()
