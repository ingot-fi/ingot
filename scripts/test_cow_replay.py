#!/usr/bin/env python3
"""Unit tests for `scripts/cow_replay.py`."""
from __future__ import annotations

from decimal import Decimal
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import unittest

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
import cow_replay as cr  # noqa: E402
import queue_quoter as qq  # noqa: E402

ADAPTER = "0x536def043e8f4C4D717e046EF9ca93E2d1330fF9"
MAKER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
RECIPIENT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
FIXED_DEADLINE = 1_800_000_300


def _find_cast() -> str | None:
    found = shutil.which("cast")
    if found:
        return found
    candidate = Path.home() / ".foundry" / "bin" / ("cast.exe" if os.name == "nt" else "cast")
    return str(candidate) if candidate.is_file() else None


class TestCowReplay(unittest.TestCase):
    def _make_input(
        self,
        *,
        face_wei: int,
        dex_out_wei: int,
        discount_cbp: int = 1000,
        protocol_fee_cbp: int = 200,
        slack_wei: int = 0,
        signature: bytes | None = None,
        maker_data: bytes = b"",
    ) -> cr.ReplayInput:
        bid = cr.build_default_bid(
            adapter=ADAPTER,
            face_wei=face_wei,
            discount_cbp=discount_cbp,
            maker=MAKER,
            recipient=RECIPIENT,
            max_queue_pos=200_000,
            deadline=FIXED_DEADLINE,
            nonce=7,
            use_callback=True,
        )
        sig = bytes.fromhex("11" * 32 + "22" * 32 + "1b") if signature is None else signature
        return cr.ReplayInput(
            face_wei=face_wei,
            dex_out_wei=dex_out_wei,
            discount_cbp=discount_cbp,
            protocol_fee_cbp=protocol_fee_cbp,
            rounding_slack_wei=slack_wei,
            source="offline-dex-out",
            adapter=ADAPTER,
            bid=bid,
            signature=sig,
            maker_data=maker_data,
        )

    def test_ingot_beats_dex_exact_integer_surplus(self) -> None:
        face_wei = 100 * cr.WEI_PER_ETH
        dex_out_wei = qq.to_base_units(Decimal("99.75"), 18)
        res = cr.evaluate_replay(self._make_input(face_wei=face_wei, dex_out_wei=dex_out_wei, discount_cbp=1000))

        expected_gross = 99_900_000_000_000_000_000
        expected_fee = 20_000_000_000_000_000
        expected_seller = 99_880_000_000_000_000_000
        expected_surplus = expected_seller - dex_out_wei

        self.assertEqual(res.gross_wei, expected_gross)
        self.assertEqual(res.fee_wei, expected_fee)
        self.assertEqual(res.seller_out_wei, expected_seller)
        self.assertEqual(res.surplus_wei, expected_surplus)
        self.assertEqual(expected_surplus, 130_000_000_000_000_000)
        self.assertTrue(res.ingot_wins)
        self.assertTrue(res.invariant_holds)
        self.assertEqual(res.surplus_vs_face_bps, Decimal("13.00"))
        self.assertEqual(res.surplus_bps, Decimal("13.03"))

    def test_dex_beats_ingot_negative_surplus(self) -> None:
        face_wei = 100 * cr.WEI_PER_ETH
        dex_out_wei = qq.to_base_units(Decimal("99.95"), 18)
        res = cr.evaluate_replay(self._make_input(face_wei=face_wei, dex_out_wei=dex_out_wei, discount_cbp=1000))

        self.assertEqual(res.seller_out_wei, 99_880_000_000_000_000_000)
        self.assertEqual(res.surplus_wei, -70_000_000_000_000_000)
        self.assertFalse(res.ingot_wins)
        self.assertTrue(res.invariant_holds)
        self.assertEqual(cr.format_eth(res.surplus_wei), "-0.07")
        self.assertLess(res.surplus_bps, Decimal("0"))

    def test_tie_is_not_ingot_win(self) -> None:
        face_wei = 100 * cr.WEI_PER_ETH
        dex_out_wei = 99_880_000_000_000_000_000
        res = cr.evaluate_replay(self._make_input(face_wei=face_wei, dex_out_wei=dex_out_wei, discount_cbp=1000))
        self.assertEqual(res.surplus_wei, 0)
        self.assertFalse(res.ingot_wins)
        self.assertTrue(res.invariant_holds)

    def test_conservation_and_rounding_across_odd_wei(self) -> None:
        cases = [
            (100, 0, 200),
            (101, 1, 200),
            (1_000_001, 333, 200),
            (123_456_789_012_345_678_901, 1_234, 200),
            (999_999_999_999_999_999_999, 9_999, 500),
            (77_777_777_777_777_777_777, 15, 0),
        ]
        for face_wei, discount_cbp, fee_cbp in cases:
            res = cr.evaluate_replay(
                self._make_input(
                    face_wei=face_wei,
                    dex_out_wei=face_wei,
                    discount_cbp=discount_cbp,
                    protocol_fee_cbp=fee_cbp,
                )
            )
            self.assertTrue(res.invariant_holds)
            self.assertEqual(res.seller_out_wei + res.fee_wei, res.gross_wei)
            self.assertLessEqual(res.gross_wei, face_wei)
            if fee_cbp > 0:
                self.assertGreaterEqual(res.fee_wei * qq.CBP_DENOM, face_wei * fee_cbp)
                self.assertLess((res.fee_wei - 1) * qq.CBP_DENOM, face_wei * fee_cbp)
            self.assertLessEqual(res.gross_wei * qq.CBP_DENOM, face_wei * (qq.CBP_DENOM - discount_cbp))

    def test_dex_discount_bps_exact_floor(self) -> None:
        face_wei = 250 * cr.WEI_PER_ETH
        out = cr.dex_out_from_discount_bps(face_wei, Decimal("18.5"))
        self.assertEqual(out, 249_537_500_000_000_000_000)

    def test_abi_calldata_selector_layout_and_cast_decode(self) -> None:
        face_wei = 50 * cr.WEI_PER_ETH
        maker_data = bytes.fromhex("deadbeefcafebabe")
        inp = self._make_input(
            face_wei=face_wei,
            dex_out_wei=49 * cr.WEI_PER_ETH,
            discount_cbp=850,
            slack_wei=4,
            maker_data=maker_data,
        )
        res = cr.evaluate_replay(inp)
        calldata_hex = res.interaction["callData"]
        raw = bytes.fromhex(calldata_hex[2:])

        self.assertEqual(res.interaction["target"], ADAPTER)
        self.assertEqual(res.interaction["value"], "0")
        expected_sel = qq.keccak256(cr.REQUEST_AND_FILL_STETH_SIG.encode("ascii"))[:4]
        self.assertEqual(raw[:4], expected_sel)
        body = raw[4:]
        self.assertEqual(len(body) % 32, 0)
        # 18 head words + (1 len + 3 sig words for 65 bytes) + (1 len + 1 makerData word for 8 bytes) = 24 words
        self.assertEqual(len(body), 24 * 32)
        self.assertEqual(int.from_bytes(body[0:32], "big"), face_wei)
        self.assertEqual(int.from_bytes(body[15 * 32 : 16 * 32], "big"), 18 * 32)
        self.assertEqual(int.from_bytes(body[16 * 32 : 17 * 32], "big"), res.seller_out_wei - 4)
        self.assertEqual(int.from_bytes(body[17 * 32 : 18 * 32], "big"), 22 * 32)

        cast_bin = _find_cast()
        if cast_bin is not None:
            sig_proc = subprocess.run(
                [cast_bin, "sig", cr.REQUEST_AND_FILL_STETH_SIG],
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(sig_proc.stdout.strip().lower(), "0x" + expected_sel.hex())

            dec_proc = subprocess.run(
                [cast_bin, "calldata-decode", cr.REQUEST_AND_FILL_STETH_SIG, calldata_hex],
                capture_output=True,
                text=True,
                check=True,
            )
            lines = [line.strip() for line in dec_proc.stdout.strip().splitlines() if line.strip()]
            self.assertEqual(len(lines), 5)
            self.assertTrue(lines[0].startswith(str(face_wei)))
            self.assertIn(MAKER.lower(), lines[1].lower())
            self.assertIn(ADAPTER.lower(), lines[1].lower())
            self.assertIn("850", lines[1])
            self.assertIn("true", lines[1])
            self.assertEqual(lines[2].lower(), "0x" + inp.signature.hex())
            self.assertTrue(lines[3].startswith(str(res.min_seller_payout_wei)))
            self.assertEqual(lines[4].lower(), "0xdeadbeefcafebabe")

    def test_cli_json_output_exits_zero(self) -> None:
        proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "cow_replay.py"),
                "--face-eth",
                "100",
                "--dex-discount-bps",
                "25",
                "--discount-cbp",
                "1000",
                "--deadline",
                str(FIXED_DEADLINE),
                "--json",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        data = json.loads(proc.stdout)
        for key in (
            "dexOutEth",
            "ingotSellerOutEth",
            "feeEth",
            "surplusEth",
            "surplusBps",
            "ingotWins",
            "invariantHolds",
            "interaction",
        ):
            self.assertIn(key, data)
        self.assertEqual(data["dexOutEth"], "99.75")
        self.assertEqual(data["ingotSellerOutEth"], "99.88")
        self.assertEqual(data["feeEth"], "0.02")
        self.assertEqual(data["surplusEth"], "0.13")
        self.assertTrue(data["ingotWins"])
        self.assertTrue(data["invariantHolds"])
        self.assertEqual(data["interaction"]["value"], "0")
        self.assertTrue(data["interaction"]["callData"].startswith("0x"))

    def test_cli_live_cow_unreachable_fails_cleanly(self) -> None:
        proc = subprocess.run(
            [
                sys.executable,
                str(SCRIPT_DIR / "cow_replay.py"),
                "--face-eth",
                "10",
                "--live-cow",
                "--cow-api-url",
                "http://127.0.0.1:1/quote",
                "--timeout",
                "1",
            ],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("error:", proc.stderr)


if __name__ == "__main__":
    unittest.main()
