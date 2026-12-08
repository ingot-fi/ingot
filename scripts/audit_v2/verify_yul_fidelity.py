#!/usr/bin/env python3
"""
Audit v2 — fidelity check between QueueRFQ._mulDivDown/_mulDivUp (Yul) and the math the Z3 suite proves.

  (i)   EVM-exact Python port of the Yul (every op masked to 256 bits, EVM div/mulmod-by-zero semantics,
        explicit revert conditions) differential-tested against exact integer floor/ceil.
  (ii)  Concrete evaluation of `yul_mul_div_down_bv` from scripts/verify_math_z3.py. That function is the only
        bit-accurate BitVec model of the Yul in the proof suite and `run_all()` never calls it (dead code).
  (iii) An honest attempt at a universally quantified BitVec proof of the Yul model (expected: UNKNOWN).

Usage:  python scripts/audit_v2/verify_yul_fidelity.py [--random 1000000] [--bv-timeout 120] [--seed 7]
Exit code is non-zero on any mismatch in (i) or (ii). (iii) never affects the exit code.
"""
from __future__ import annotations
import argparse, random, sys, time
from pathlib import Path

M = 1 << 256
MASK = M - 1
D = 1_000_000


class EvmRevert(Exception):
    pass


def _mulmod(x: int, y: int, m: int) -> int:
    return 0 if m == 0 else (x * y) % m


def _div(a: int, b: int) -> int:
    return 0 if b == 0 else a // b


def _sub(a: int, b: int) -> int:
    return (a - b) & MASK


def _mul(a: int, b: int) -> int:
    return (a * b) & MASK


def _add(a: int, b: int) -> int:
    return (a + b) & MASK


def yul_mul_div_down(x: int, y: int, d: int) -> int:
    """Statement-for-statement port of QueueRFQ.sol:374-402."""
    mm = _mulmod(x, y, MASK)                    # mulmod(x, y, not(0))
    prod0 = _mul(x, y)
    prod1 = _sub(_sub(mm, prod0), 1 if mm < prod0 else 0)
    if not (d > prod1):                          # if iszero(gt(d, prod1)) { revert(0, 0) }
        raise EvmRevert("d <= prod1")
    z = 0
    if prod1 == 0:
        z = _div(prod0, d)
    if prod1 != 0:
        rem = _mulmod(x, y, d)
        prod1 = _sub(prod1, 1 if rem > prod0 else 0)
        prod0 = _sub(prod0, rem)
        twos = d & _sub(0, d)
        d = _div(d, twos)
        prod0 = _div(prod0, twos)
        twos = _add(_div(_sub(0, twos), twos), 1)
        prod0 = prod0 | _mul(prod1, twos)
        inv = _mul(3, d) ^ 2
        for _ in range(6):
            inv = _mul(inv, _sub(2, _mul(d, inv)))
        z = _mul(prod0, inv)
    return z


def yul_mul_div_up(x: int, y: int, d: int) -> int:
    """Statement-for-statement port of QueueRFQ.sol:405-413."""
    z = yul_mul_div_down(x, y, d)
    if _mulmod(x, y, d):
        if not (z < MASK):                       # if iszero(lt(z, not(0))) { revert(0, 0) }
            raise EvmRevert("ceil overflow")
        z = _add(z, 1)
    return z


def ref_down(x: int, y: int, d: int):
    """Exact spec: floor(x*y/d) if it fits uint256 AND the Yul's own precondition (hi word < d) holds."""
    p = x * y
    if d == 0 or (p >> 256) >= d:
        return None
    return p // d


def ref_up(x: int, y: int, d: int):
    q = ref_down(x, y, d)
    if q is None:
        return None
    if (x * y) % d:
        if q == MASK:
            return None
        return q + 1
    return q


def boundary_vectors():
    xs = {0, 1, 2, 63, 64, 65, D - 1, D, D + 1, 15625, 15624, 15626,
          (1 << 64) - 1, 1 << 64, (1 << 128) - 1, 1 << 128, (1 << 128) + 1,
          (1 << 236) - 1, 1 << 236, (1 << 236) + 1,        # 2^236 * 1e6 straddles 2^256
          (1 << 255) - 1, 1 << 255, (1 << 255) + 1}
    xs |= {MASK - k for k in range(0, 70)}
    xs |= {MASK - D - k for k in (-2, -1, 0, 1, 2)}
    xs |= {MASK // D + k for k in (-2, -1, 0, 1, 2)}      # x*1e6 right at the 2^256 carry
    xs |= {(MASK // k) + j for k in (2, 3, 500, 999_999) for j in (-1, 0, 1)}
    ys = {0, 1, 2, 199, 200, 201, 499, 500, 501, 15625, 64, 999_000, 999_998, 999_999, 1_000_000}
    return sorted(x for x in xs if 0 <= x <= MASK), sorted(ys)


def check_pair(x: int, y: int, d: int, stats: dict) -> list[str]:
    errs = []
    for name, impl, ref in (("down", yul_mul_div_down, ref_down), ("up", yul_mul_div_up, ref_up)):
        want = ref(x, y, d)
        try:
            got = impl(x, y, d)
        except EvmRevert:
            got = None
        if got != want:
            errs.append(f"{name}: x={x:#x} y={y} d={d} got={got} want={want}")
    hi = (x * y) >> 256
    stats["prod1_zero" if hi == 0 else "prod1_nonzero"] += 1
    if ref_down(x, y, d) is None:
        stats["reverts"] += 1
    return errs


def run_differential(n_random: int, seed: int) -> tuple[dict, list[str]]:
    rng = random.Random(seed)
    stats = {"prod1_zero": 0, "prod1_nonzero": 0, "reverts": 0, "cases": 0}
    errs: list[str] = []
    xs, ys = boundary_vectors()
    for x in xs:
        for y in ys:
            errs += check_pair(x, y, D, stats)
            stats["cases"] += 1
    for _ in range(n_random):
        # half the samples sit in [2^236, 2^256) so the 512-bit (prod1 != 0) path is exercised as often as the fast path
        bits = rng.randint(237, 256) if rng.random() < 0.5 else rng.randint(0, 256)
        x = rng.getrandbits(bits) if bits else 0
        y = rng.randint(0, D) if rng.random() < 0.9 else rng.choice((0, 1, 200, 500, D - 1, D))
        errs += check_pair(x, y, D, stats)
        stats["cases"] += 1
    # Bonus: the Yul is generic in d; the contract only ever passes d = 1e6, but exercise arbitrary d too.
    for _ in range(max(1, n_random // 10)):
        x = rng.getrandbits(rng.randint(1, 256))
        y = rng.getrandbits(rng.randint(1, 256))
        d = rng.getrandbits(rng.randint(1, 256)) or 1
        errs += check_pair(x, y, d, stats)
        stats["cases"] += 1
    return stats, errs


def run_dead_bv_model() -> tuple[int, list[str], bool | None]:
    """(ii) Evaluate verify_math_z3.yul_mul_div_down_bv on concrete boundary vectors."""
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    import inspect
    import verify_math_z3 as vz
    from z3 import BitVecVal, simplify

    if not hasattr(vz, "yul_mul_div_down_bv"):
        return 0, [], None
    called_by_run_all = "yul_mul_div_down_bv(" in inspect.getsource(vz.run_all)
    xs, ys = boundary_vectors()
    errs, n = [], 0
    for x in xs:
        for y in ys:
            want = ref_down(x, y, D)
            z_bv, p1_bv = vz.yul_mul_div_down_bv(BitVecVal(x, 256), BitVecVal(y, 256), D)
            p1 = simplify(p1_bv).as_long()
            if p1 != (x * y) >> 256:
                errs.append(f"bv prod1: x={x:#x} y={y} got={p1} want={(x * y) >> 256}")
            if want is not None:
                got = simplify(z_bv).as_long()
                if got != want:
                    errs.append(f"bv z: x={x:#x} y={y} got={got} want={want}")
            n += 1
    return n, errs, called_by_run_all


def yul_bv(x, y, d_const: int, w: int):
    """Width-parametric bit-accurate BitVec model of the Yul (w-bit words, 2w-bit reference product)."""
    from z3 import BitVecVal, Extract, If, UDiv, UGT, ULT, URem, ZeroExt
    d = BitVecVal(d_const, w)
    one, zero = BitVecVal(1, w), BitVecVal(0, w)
    prod2w = ZeroExt(w, x) * ZeroExt(w, y)
    mm = Extract(w - 1, 0, URem(prod2w, BitVecVal((1 << w) - 1, 2 * w)))
    prod0 = x * y
    prod1 = (mm - prod0) - If(ULT(mm, prod0), one, zero)
    fast = UDiv(prod0, d)
    rem = Extract(w - 1, 0, URem(prod2w, BitVecVal(d_const, 2 * w)))
    p1 = prod1 - If(UGT(rem, prod0), one, zero)
    p0 = prod0 - rem
    twos = d & (-d)
    d_odd = UDiv(d, twos)
    p0 = UDiv(p0, twos)
    twos_inv = UDiv(-twos, twos) + one
    p0 = p0 | (p1 * twos_inv)
    inv = (BitVecVal(3, w) * d_odd) ^ BitVecVal(2, w)
    for _ in range(6):
        inv = inv * (BitVecVal(2, w) - d_odd * inv)
    slow = p0 * inv
    return If(prod1 == zero, fast, slow), prod1, prod2w


def try_bv_proof(w: int, timeout_s: int) -> dict:
    """(iii) forall x, y <= 1e6 : prod1 < d  and  yul(x, y, 1e6) == floor(x*y / 1e6), over w-bit words."""
    from z3 import And, BitVec, BitVecVal, Extract, Not, Solver, UDiv, ULE, ULT, sat, unsat
    x, y = BitVec(f"x{w}", w), BitVec(f"y{w}", w)
    z, prod1, prod2w = yul_bv(x, y, D, w)
    ref = Extract(w - 1, 0, UDiv(prod2w, BitVecVal(D, 2 * w)))
    goal = And(ULT(prod1, BitVecVal(D, w)), z == ref)
    s = Solver()
    s.set("timeout", timeout_s * 1000)
    s.add(ULE(y, BitVecVal(D, w)))
    s.add(Not(goal))
    t0 = time.perf_counter()
    res = s.check()
    dt = round(time.perf_counter() - t0, 1)
    if res == unsat:
        status = "PROVED (UNSAT)"
    elif res == sat:
        status = f"COUNTEREXAMPLE {s.model()}"
    else:
        status = f"UNKNOWN ({s.reason_unknown()})"
    return {"width": w, "status": status, "seconds": dt}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--random", type=int, default=1_000_000)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--bv-timeout", type=int, default=120, help="seconds per BitVec proof attempt; 0 skips (iii)")
    args = ap.parse_args()
    failed = False

    t0 = time.perf_counter()
    stats, errs = run_differential(args.random, args.seed)
    print(f"(i)  EVM-exact Yul port vs exact floor/ceil: {stats['cases']:,} cases in {time.perf_counter() - t0:.1f}s")
    print(f"     prod1 == 0 branch: {stats['prod1_zero']:,} | prod1 != 0 branch: {stats['prod1_nonzero']:,} "
          f"| expected-revert cases: {stats['reverts']:,}")
    print(f"     mismatches: {len(errs)}")
    for e in errs[:10]:
        print("     MISMATCH", e)
    failed |= bool(errs)

    t0 = time.perf_counter()
    n, bv_errs, called = run_dead_bv_model()
    if called is None:
        print("(ii) verify_math_z3.yul_mul_div_down_bv: removed (Z-01 resolved; no dead BV model)")
    else:
        print(f"(ii) verify_math_z3.yul_mul_div_down_bv on {n:,} concrete boundary vectors "
              f"in {time.perf_counter() - t0:.1f}s: mismatches {len(bv_errs)}")
        print(f"     referenced by run_all(): {called}  -> "
              f"{'in use' if called else 'DEAD CODE: no theorem in the 14/14 suite quantifies over this model'}")
    for e in bv_errs[:10]:
        print("     MISMATCH", e)
    failed |= bool(bv_errs)

    if args.bv_timeout > 0:
        print("(iii) universally quantified BitVec proof attempts of the Yul model (y <= 1e6):")
        for w, t in ((32, min(60, args.bv_timeout)), (256, args.bv_timeout)):
            r = try_bv_proof(w, t)
            print(f"     width {r['width']:>3}: {r['status']}  ({r['seconds']}s, limit {t}s)")

    print("RESULT:", "MISMATCH FOUND" if failed else "Yul port and BV model agree with exact floor/ceil on all tested inputs")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
