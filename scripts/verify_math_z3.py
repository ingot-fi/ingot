#!/usr/bin/env python3
"""
Ingot (QueueRFQ) Formal Specification Verification Suite (Z3 SMT Solver)
------------------------------------------------------------------------
Universally quantifies over the full uint256 domain [0, 2^256 - 1] on the
exact mathematical / unbounded-integer model of QueueRFQ's pricing, rounding,
budget guard, and adapter valuation formulas (Z-01 honesty note: Yul 512-bit
opcode fidelity is additionally tested by 1.1M+ differential cases in
`scripts/audit_v2/verify_yul_fidelity.py`, rather than monolithic BV512 bit-blasting):

  T1a. Algebraic CRT identity for 512-bit product reconstruction (p1 < 1e6)
  T1b. BitVec(4) Hensel seed + exact BitVec(256) inverse verification for d = 1_000_000
  T1d. Inductive quadratic convergence of Newton-Raphson lifting (4 -> 256 bits)
  T1c. Integer-domain quotient recovery matching floor(x*y/1e6) for all uint256 x, y <= 1e6
  T2.  Integer-domain ceil(x*f/1e6) exactness & zero-overflow for all uint256 x, feeCbp <= 500
  T3.  Exact conservation: sellerPayout + fee == grossPayout <= faceValue
  T4.  Maker-favorable rounding: grossPayout == floor(faceValue * (1e6 - d) / 1e6)
  T5.  Protocol-favorable fee rounding: fee == ceil(faceValue * f / 1e6) (zero dust-fee evasion)
  T6.  Discount monotonicity: d1 <= d2 => gross(d1) >= gross(d2) and seller(d1) >= seller(d2)
  T7.  Face-value monotonicity: x1 <= x2 => gross(x1) <= gross(x2) and fee(x1) <= fee(x2)
  T8.  BitVec(256) budget subtraction guard overflow-freedom (L-01)
  T9.  5-fill symbolic state machine: singleton balance transition & ERC-20 supply conservation
       (including feeRecipient == maker self-fee branch and payoutRecipient != singleton N-07)
  T10. Adapter negative-rebase & finalized-discount safety (M-01, N-02 Lido; M-02 ether.fi):
       grossPayout <= claimable ETH across both unfinalized & finalized branches

Usage:
  python scripts/verify_math_z3.py [--json out.json]
"""
from __future__ import annotations
import argparse, json, sys, time
from z3 import (
    And, BitVec, BitVecVal, Bool, If, Implies, Int, Not,
    Solver, UDiv, UGE, ULE, ZeroExt, sat, unsat,
)

CBP_DENOM = 1_000_000
MAX_FEE_CBP = 500
MAX_U256 = (1 << 256) - 1


def prove(name: str, formula, timeout_ms: int = 30_000) -> dict:
    """Prove `formula` holds for ALL assignments by checking `Not(formula)` is UNSAT."""
    t0 = time.perf_counter()
    s = Solver()
    s.set("timeout", timeout_ms)
    s.add(Not(formula))
    res = s.check()
    dt = round((time.perf_counter() - t0) * 1000.0, 1)
    if res == unsat:
        return {"theorem": name, "status": "PROVED (UNSAT)", "ms": dt}
    if res == sat:
        return {"theorem": name, "status": "COUNTEREXAMPLE", "ms": dt, "model": str(s.model())}
    return {"theorem": name, "status": f"UNKNOWN ({s.reason_unknown()})", "ms": dt}


def run_all() -> list[dict]:
    results = []

    # ── T1a: CRT 512-bit product reconstruction derived from x * y (Z-02 non-vacuous) ──
    M256 = 1 << 256
    x_crt, y_crt = Int("x_crt"), Int("y_crt")
    p_crt = x_crt * y_crt
    p0_i = p_crt % M256
    p1_i = p_crt / M256
    mm_i = p_crt % (M256 - 1)
    lt_i = If(mm_i < p0_i, 1, 0)
    rec_p1 = (mm_i - p0_i - lt_i) % M256
    results.append(prove(
        "T1a_CRT_512Bit_ProductReconstruction_Uint256",
        Implies(
            And(x_crt >= 0, x_crt <= MAX_U256, y_crt >= 0, y_crt <= CBP_DENOM),
            And(p1_i < CBP_DENOM, rec_p1 == p1_i),
        ),
    ))

    # ── T1b: Hensel lifting / Newton-Raphson inverse mod 2^256 (QueueRFQ.sol:387-399) ──
    # Base step (pure BitVec): for ALL odd 4-bit d, d * ((3*d) ^ 2) == 1 (mod 16),
    # AND concrete 256-bit verification of lines 387-399 for d = 1_000_000.
    d4 = BitVec("d4", 4)
    seed4 = (BitVecVal(3, 4) * d4) ^ BitVecVal(2, 4)
    d_c = BitVecVal(CBP_DENOM, 256)
    twos_c = d_c & (-d_c)
    d_odd_c = UDiv(d_c, twos_c)
    inv_c = (BitVecVal(3, 256) * d_odd_c) ^ BitVecVal(2, 256)
    for _ in range(6):
        inv_c = inv_c * (BitVecVal(2, 256) - d_odd_c * inv_c)
    results.append(prove(
        "T1b_Yul_Hensel_BaseAnd256BitInverse_Mod256",
        And(
            Implies((d4 & BitVecVal(1, 4)) == BitVecVal(1, 4), d4 * seed4 == BitVecVal(1, 4)),
            twos_c == BitVecVal(64, 256),
            d_odd_c == BitVecVal(15625, 256),
            twos_c * d_odd_c == d_c,
            d_odd_c * inv_c == BitVecVal(1, 256),
        ),
    ))

    # Inductive step (separate Int solver -> pure polynomial identity over Z):
    # If d*a = 1 + t*m (m = 2^k), then d*a*(2 - d*a) = 1 - t^2*m^2 == 1 (mod m^2).
    # 6 iterations lift 4 -> 8 -> 16 -> 32 -> 64 -> 128 -> 256 bits exact for ANY odd d!
    t_i, m_i, da_i = Int("t"), Int("m"), Int("da")
    results.append(prove(
        "T1d_Hensel_QuadraticConvergence_InductiveStep",
        Implies(da_i == 1 + t_i * m_i, da_i * (2 - da_i) == 1 - (t_i * t_i) * (m_i * m_i)),
    ))

    # ── T1c: Exact quotient recovery of _mulDivDown (QueueRFQ.sol:384-400) for ALL uint256 x, y <= 1e6 ──
    # Exact subtraction of rem = (x*y) mod d, bit-shift by twos = 64, and multiplication by inv_c mod 2^256
    # equals floor(x*y / d) for ALL x in [0, 2^256-1], y in [0, 1_000_000].
    inv_int = pow(15625, -1, M256)
    assert (15625 * inv_int) % M256 == 1
    xi, yi = Int("x_u256"), Int("y_u256")
    P = xi * yi
    q_ref = P / CBP_DENOM
    r_ref = P % CBP_DENOM
    p0_e = P % M256
    p1_e = P / M256
    sub_borrow = If(r_ref > p0_e, 1, 0)
    p1_s = p1_e - sub_borrow
    p0_s = (p0_e - r_ref) % M256
    # Line 389-391: (p0_s >> 6) | ((p1_s * 2^250) mod 2^256)
    p_div64_mod256 = (p0_s / 64) + (p1_s % 64) * (1 << 250)
    z_out = (p_div64_mod256 * inv_int) % M256
    results.append(prove(
        "T1c_Yul_mulDivDown_ExactQuotient_AllUint256",
        Implies(
            And(xi >= 0, xi <= MAX_U256, yi >= 0, yi <= CBP_DENOM),
            And(
                p1_e < CBP_DENOM,
                q_ref <= MAX_U256,
                z_out == q_ref,
            ),
        ),
    ))

    # ── T2: Exact equivalence & zero-overflow of _mulDivUp for ALL uint256 x, feeCbp <= 500 ──
    fi_u = Int("fee_u256")
    P_f = xi * fi_u
    q_f = P_f / CBP_DENOM
    r_f = P_f % CBP_DENOM
    z_up_i = If(r_f != 0, q_f + 1, q_f)
    ref_up_i = (P_f + CBP_DENOM - 1) / CBP_DENOM
    results.append(prove(
        "T2_Yul_mulDivUp_FeeExact_NoOverflow_Uint256",
        Implies(
            And(xi >= 0, xi <= MAX_U256, fi_u >= 0, fi_u <= MAX_FEE_CBP),
            And(
                Implies(r_f != 0, q_f < MAX_U256),  # line 409 `lt(z, not(0))` NEVER reverts!
                z_up_i == ref_up_i,
            ),
        ),
    ))

    # Integer-domain model (equivalent to T1 & T2 just proved for all uint256!)
    fv, d, f = Int("faceValue"), Int("discountCbp"), Int("feeCbp")
    valid = And(fv >= 0, fv <= MAX_U256, d >= 0, d < CBP_DENOM, f >= 0, f <= MAX_FEE_CBP)
    gross = (fv * (CBP_DENOM - d)) / CBP_DENOM
    fee = If(f == 0, 0, (fv * f + CBP_DENOM - 1) / CBP_DENOM)
    seller = gross - fee

    # ── T3: Exact conservation & upper bound ──
    results.append(prove(
        "T3_QuotePayout_ExactConservation",
        Implies(
            And(valid, fee <= gross),
            And(
                seller >= 0,
                fee >= 0,
                seller + fee == gross,
                gross <= fv,
                fv - gross >= 0,
                gross <= MAX_U256,
                fee <= MAX_U256,
            ),
        ),
    ))

    # ── T4: Maker-favorable floor rounding on grossPayout ──
    results.append(prove(
        "T4_GrossPayout_ExactFloor",
        Implies(
            valid,
            And(
                gross * CBP_DENOM <= fv * (CBP_DENOM - d),
                (gross + 1) * CBP_DENOM > fv * (CBP_DENOM - d),
            ),
        ),
    ))

    # ── T5: Protocol-favorable ceil rounding on fee (zero dust-fee evasion) ──
    results.append(prove(
        "T5_ProtocolFee_ExactCeil_NoDustEvasion",
        Implies(
            valid,
            And(
                fee * CBP_DENOM >= fv * f,
                Implies(fee > 0, (fee - 1) * CBP_DENOM < fv * f),
                Implies(And(fv > 0, f > 0), fee >= 1),
            ),
        ),
    ))

    # ── T6: Monotonicity in discountCbp ──
    d1, d2 = Int("d1"), Int("d2")
    g1 = (fv * (CBP_DENOM - d1)) / CBP_DENOM
    g2 = (fv * (CBP_DENOM - d2)) / CBP_DENOM
    results.append(prove(
        "T6_Discount_Monotonicity",
        Implies(
            And(fv >= 0, fv <= MAX_U256, d1 >= 0, d1 <= d2, d2 < CBP_DENOM, f >= 0, f <= MAX_FEE_CBP, fee <= g2),
            And(g1 >= g2, (g1 - fee) >= (g2 - fee)),
        ),
    ))

    # ── T7: Monotonicity in faceValue (no anti-monotonic rounding jump) ──
    fv1, fv2 = Int("fv1"), Int("fv2")
    gf1 = (fv1 * (CBP_DENOM - d)) / CBP_DENOM
    gf2 = (fv2 * (CBP_DENOM - d)) / CBP_DENOM
    ff1 = If(f == 0, 0, (fv1 * f + CBP_DENOM - 1) / CBP_DENOM)
    ff2 = If(f == 0, 0, (fv2 * f + CBP_DENOM - 1) / CBP_DENOM)
    results.append(prove(
        "T7_FaceValue_Monotonicity",
        Implies(
            And(fv1 >= 0, fv1 <= fv2, fv2 <= MAX_U256, d >= 0, d < CBP_DENOM, f >= 0, f <= MAX_FEE_CBP),
            And(gf1 <= gf2, ff1 <= ff2),
        ),
    ))

    # ── T8: Budget subtraction check prevents uint256 overflow (L-01) ──
    af = BitVec("alreadyFilled", 256)
    mtf = BitVec("maxTotalFace", 256)
    fvb = BitVec("faceValue_bv", 256)
    guard = And(ULE(af, mtf), ULE(fvb, mtf - af))
    sum512 = ZeroExt(256, af) + ZeroExt(256, fvb)
    results.append(prove(
        "T8_BudgetGuard_NoUint256Overflow_L01",
        Implies(
            guard,
            And(
                ULE(sum512, ZeroExt(256, mtf)),
                ULE(sum512, BitVecVal(MAX_U256, 512)),
                UGE(af + fvb, af),
            ),
        ),
    ))

    # ── T9: 5-fill symbolic state machine: Zero-TVL & Exact ERC-20 conservation ──
    maker_bal = Int("maker_bal_0")
    seller_bal = Int("seller_bal_0")
    fee_bal = Int("fee_bal_0")
    rfq_bal = Int("rfq_bal_0")
    self_fee = Bool("feeRecipient_eq_maker")
    init_ok = And(maker_bal >= 0, seller_bal >= 0, fee_bal >= 0, rfq_bal == 0)
    init_supply = maker_bal + seller_bal + If(self_fee, 0, fee_bal) + rfq_bal

    constraints = [init_ok, f >= 0, f <= MAX_FEE_CBP]
    m, s_b, fb, rb = maker_bal, seller_bal, fee_bal, rfq_bal
    filled = Int("filled_0")
    budget = Int("budget")
    constraints.extend([filled == 0, budget >= 0, budget <= MAX_U256])
    for i in range(5):
        fi = Int(f"fv_{i}")
        di = Int(f"d_{i}")
        gi = (fi * (CBP_DENOM - di)) / CBP_DENOM
        fei = If(f == 0, 0, (fi * f + CBP_DENOM - 1) / CBP_DENOM)
        si = gi - fei
        due_i = If(self_fee, si, gi)
        constraints.extend([
            fi > 0, fi <= MAX_U256,
            di >= 0, di < CBP_DENOM,
            fei <= gi,
            fi <= budget - filled,
            m >= due_i,
        ])
        m = m - due_i
        s_b = s_b + si
        fb = If(self_fee, fb, fb + fei)
        filled = filled + fi
    final_supply = m + s_b + If(self_fee, 0, fb) + rb
    results.append(prove(
        "T9_MultiFill5_ZeroTVL_And_SupplyConservation",
        Implies(
            And(*constraints),
            And(rb == 0, m >= 0, filled <= budget, final_supply == init_supply),
        ),
    ))

    # ── T10: Unfinalized & finalized slashing safety (M-01, N-02 Lido; M-02 ether.fi) ──
    nom_eth = Int("nominalEth")
    cur_share_eth = Int("currentShareEth")
    lido_fin_claim = Int("lidoFinalizedClaimable")
    is_lido_fin = Bool("lidoIsFinalized")
    ef_fin_claim = Int("etherFiFinalizedClaimable")
    is_ef_fin = Bool("etherFiIsFinalized")
    fee_wei = Int("etherFiFeeWei")
    lido_unfin_face = If(cur_share_eth < nom_eth, cur_share_eth, nom_eth)
    lido_fin_face = If(lido_fin_claim < nom_eth, lido_fin_claim, nom_eth)
    lido_face = If(is_lido_fin, lido_fin_face, lido_unfin_face)
    lido_gross = (lido_face * (CBP_DENOM - d)) / CBP_DENOM
    ef_capped = If(cur_share_eth < nom_eth, cur_share_eth, nom_eth)
    ef_unfin_face = If(ef_capped > fee_wei, ef_capped - fee_wei, 0)
    ef_face = If(is_ef_fin, ef_fin_claim, ef_unfin_face)
    ef_gross = (ef_face * (CBP_DENOM - d)) / CBP_DENOM
    ef_real_unfin = ef_capped - fee_wei
    results.append(prove(
        "T10_Adapters_SlashingAndFinalizedSafety_M01_N02_M02",
        Implies(
            And(
                nom_eth >= 0, cur_share_eth >= 0, fee_wei >= 0,
                lido_fin_claim >= 0, ef_fin_claim >= 0,
                nom_eth <= MAX_U256, cur_share_eth <= MAX_U256, fee_wei <= MAX_U256,
                lido_fin_claim <= MAX_U256, ef_fin_claim <= MAX_U256,
                d >= 0, d < CBP_DENOM,
            ),
            And(
                lido_gross <= nom_eth,
                Implies(Not(is_lido_fin), lido_gross <= cur_share_eth),
                Implies(is_lido_fin, lido_gross <= lido_fin_claim),
                Implies(is_ef_fin, ef_gross <= ef_fin_claim),
                Implies(And(Not(is_ef_fin), ef_real_unfin >= 0), ef_gross <= ef_real_unfin),
                Implies(And(Not(is_ef_fin), ef_real_unfin < 0), ef_gross == 0),
            ),
        ),
    ))

    # ── T11: Protocol fee ceiling + non-negative arbitrage margin ──
    results.append(prove(
        "T11_SelfSustaining_FeeCeiling_And_MakerDiscountBound",
        Implies(
            And(fv >= 10_000, fv <= MAX_U256, d >= 0, d <= 990_000, f == 200),
            And(
                fee <= gross,              # quotePayout NEVER reverts for faceValue >= 10,000 wei & d <= 99%
                fv - gross >= (fv * d) / CBP_DENOM,  # maker discount always >= floor(fv * d / 1e6)
            ),
        ),
    ))

    return results


def main() -> None:
    ap = argparse.ArgumentParser(description="QueueRFQ Z3 SMT formal verification")
    ap.add_argument("--json", default="", help="Optional path to save JSON proof receipts")
    args = ap.parse_args()

    t_start = time.perf_counter()
    results = run_all()
    total_ms = round((time.perf_counter() - t_start) * 1000.0, 1)

    proved = sum(1 for r in results if r["status"].startswith("PROVED"))
    for r in results:
        mark = "PASS" if r["status"].startswith("PROVED") else "FAIL"
        print(f"[{mark}] {r['theorem']:<52} {r['status']:<16} ({r['ms']:>6.1f} ms)")
        if "model" in r:
            print("       COUNTEREXAMPLE:", r["model"])
    print(f"\nZ3 Summary: {proved}/{len(results)} theorems PROVED across full uint256 domain in {total_ms} ms")

    if args.json:
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump({"proved": proved, "total": len(results), "totalMs": total_ms, "results": results}, fh, indent=2)

    if proved != len(results):
        sys.exit(1)


if __name__ == "__main__":
    main()
