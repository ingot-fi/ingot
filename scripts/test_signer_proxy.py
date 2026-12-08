#!/usr/bin/env python3
"""Unit and end-to-end HTTP tests for `scripts/signer_proxy.py`."""
from __future__ import annotations

import base64
import datetime
import json
import os
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from eth_account import Account

sys.path.insert(0, str(Path(__file__).resolve().parent))
import maker_bot as mb  # noqa: E402
import queue_quoter as qq  # noqa: E402
import signer_proxy as sp  # noqa: E402

# Deterministic Foundry Anvil test key #0 (publicly known, never used on mainnet).
TEST_PRIVKEY = "0x" + "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
TEST_ACCT = Account.from_key(TEST_PRIVKEY)
OTHER_PRIVKEY = "0x" + "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"

RFQ = "0xDC2D00E7afe13017F712E0fC4c3A7fE53566b7dd"
MAKER = qq.to_checksum("0x1111111111111111111111111111111111111111")
RECIPIENT = qq.to_checksum("0x2222222222222222222222222222222222222222")
ADAPTER = "0x536def043e8f4C4D717e046EF9ca93E2d1330fF9"
WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"
NOW = 1_800_000_000
TOKEN = "test-bearer-token-0123456789abcdef"


def _encode_der_int(val: int) -> bytes:
    raw = val.to_bytes((val.bit_length() + 7) // 8, "big")
    if raw[0] & 0x80:
        raw = b"\x00" + raw
    return bytes([0x02, len(raw)]) + raw


def encode_der_sig(r: int, s: int) -> bytes:
    body = _encode_der_int(r) + _encode_der_int(s)
    return bytes([0x30, len(body)]) + body


def sample_bid(deadline: int = NOW + 120, discount_cbp: int = 1200) -> dict:
    return {
        "maker": MAKER,
        "recipient": RECIPIENT,
        "adapter": ADAPTER,
        "payoutToken": WETH,
        "discountCbp": discount_cbp,
        "maxQueuePos": 150_000,
        "minFaceValue": 5 * 10**18,
        "maxFaceValue": 25 * 10**18,
        "maxTotalFace": 100 * 10**18,
        "deadline": deadline,
        "nonce": 42,
        "requireSafe": True,
        "allowClaimable": False,
        "useCallback": True,
    }


def sample_policy() -> sp.SignerPolicy:
    return sp.SignerPolicy(
        chain_id=1,
        verifying_contract=RFQ,
        signer_address=TEST_ACCT.address,
        allowed_maker=MAKER,
        allowed_recipient=RECIPIENT,
        allowed_adapters=frozenset({ADAPTER.lower()}),
        allowed_payout_tokens=frozenset({WETH.lower()}),
        min_discount_cbp=10,
        max_discount_cbp=25_000,
        max_face_wei=100 * 10**18,
        max_total_face_wei=500 * 10**18,
        max_ttl_sec=300,
        max_cancel_skew_sec=120,
        require_safe_only=True,
        forbid_claimable=True,
        auth_token=TOKEN,
    )


def _start_server(srv: ThreadingHTTPServer) -> threading.Thread:
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return t


class SignerProxyTests(unittest.TestCase):
    def test_der_parsing_and_high_s_normalization(self) -> None:
        bid = sample_bid()
        digest = qq.hash_digest(1, RFQ, bid)
        _, sig_hex = qq.sign_digest_hex(digest, TEST_PRIVKEY)
        raw = bytes.fromhex(sig_hex[2:])
        r = int.from_bytes(raw[:32], "big")
        s_low = int.from_bytes(raw[32:64], "big")
        s_high = sp.SECP256K1_N - s_low
        self.assertGreater(s_high, sp.SECP256K1N_HALF)

        der_high = encode_der_sig(r, s_high)
        pr, ps = sp.parse_der_ecdsa_sig(der_high)
        self.assertEqual((pr, ps), (r, s_high))

        final_sig = sp.finalize_rs_signature(digest, pr, ps, TEST_ACCT.address)
        self.assertEqual(final_sig, sig_hex.lower())

        # Trailing bytes and non-minimal padding must fail closed.
        with self.assertRaises(sp.SignerBackendError):
            sp.parse_der_ecdsa_sig(der_high + b"\x00")
        bad_pad = bytes([0x30, 0x07, 0x02, 0x02, 0x00, 0x01, 0x02, 0x01, 0x01])
        with self.assertRaises(sp.SignerBackendError):
            sp.parse_der_ecdsa_sig(bad_pad)
        # Wrong signer address must fail closed.
        other_addr = Account.from_key(OTHER_PRIVKEY).address
        with self.assertRaises(sp.SignerBackendError):
            sp.finalize_rs_signature(digest, r, s_low, other_addr)

    def test_policy_rejections(self) -> None:
        pol = sample_policy()
        bid = sample_bid()
        digest = "0x" + qq.hash_digest(1, RFQ, bid).hex()
        td = qq.build_eip712_typed_data(1, RFQ, bid)
        base = {
            "chainId": 1,
            "verifyingContract": RFQ,
            "domain": td["domain"],
            "types": td["types"],
            "primaryType": "QueueBid",
            "message": td["message"],
            "digest": digest,
        }
        vreq = sp.validate_and_hash_request(base, pol, now_sec=NOW)
        self.assertEqual("0x" + vreq.digest.hex(), digest)

        # Tampered digest (blind signing attempt).
        bad = json.loads(json.dumps(base))
        bad["digest"] = "0x" + "11" * 32
        with self.assertRaises(sp.PolicyError):
            sp.validate_and_hash_request(bad, pol, now_sec=NOW)

        # Wrong chainId, verifyingContract, maker, adapter, discount, TTL, requireSafe, allowClaimable.
        cases = [
            lambda b: b.update({"chainId": 10}),
            lambda b: b["domain"].update({"verifyingContract": MAKER}),
            lambda b: b.update({"primaryType": "Permit"}),
            lambda b: b["message"].update({"maker": RECIPIENT}),
            lambda b: b["message"].update({"adapter": WETH}),
            lambda b: b["message"].update({"discountCbp": 25_001}),
            lambda b: b["message"].update({"discountCbp": 5}),
            lambda b: b["message"].update({"deadline": NOW + 301}),
            lambda b: b["message"].update({"deadline": NOW}),
            lambda b: b["message"].update({"requireSafe": False}),
            lambda b: b["message"].update({"allowClaimable": True}),
            lambda b: b["message"].update({"extra": 1}),
        ]
        for mutate in cases:
            mutated = json.loads(json.dumps(base))
            mutate(mutated)
            with self.assertRaises(sp.PolicyError):
                sp.validate_and_hash_request(mutated, pol, now_sec=NOW)

        # CancelBid valid and skewed.
        bid_hash = "0x" + qq.hash_bid(bid).hex()
        ctd = qq.build_cancel_eip712_typed_data(1, RFQ, bid_hash, NOW - 10)
        cdig = "0x" + qq.hash_cancel_bid_digest(1, RFQ, bid_hash, NOW - 10).hex()
        cancel_body = {
            "chainId": 1,
            "verifyingContract": RFQ,
            "domain": ctd["domain"],
            "types": ctd["types"],
            "primaryType": "CancelBid",
            "message": ctd["message"],
            "digest": cdig,
        }
        cvreq = sp.validate_and_hash_request(cancel_body, pol, now_sec=NOW)
        self.assertEqual("0x" + cvreq.digest.hex(), cdig)

        skewed = json.loads(json.dumps(cancel_body))
        skewed["message"]["issuedAt"] = str(NOW - 500)
        skewed["digest"] = "0x" + qq.hash_cancel_bid_digest(1, RFQ, bid_hash, NOW - 500).hex()
        with self.assertRaises(sp.PolicyError):
            sp.validate_and_hash_request(skewed, pol, now_sec=NOW)

    def test_sigv4_headers_format(self) -> None:
        hdrs = sp.sign_aws_sigv4_headers(
            endpoint_url="https://kms.us-east-1.amazonaws.com/",
            region="us-east-1",
            target="TrentService.Sign",
            body_bytes=b'{"KeyId":"k"}',
            access_key="AKIAEXAMPLE",
            secret_key="secret-example",
            session_token="tok-example",
            now_utc=datetime.datetime(2026, 12, 8, 1, 0, 0, tzinfo=datetime.timezone.utc),
        )
        self.assertEqual(hdrs["X-Amz-Date"], "20261208T010000Z")
        self.assertIn("Credential=AKIAEXAMPLE/20261208/us-east-1/kms/aws4_request", hdrs["Authorization"])
        self.assertIn("SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target", hdrs["Authorization"])

    def test_end_to_end_aws_kms_and_maker_bot_client(self) -> None:
        captured: dict = {}

        class MockKms(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:
                n = int(self.headers["Content-Length"])
                body = json.loads(self.rfile.read(n).decode())
                captured["auth"] = self.headers.get("Authorization", "")
                captured["target"] = self.headers.get("X-Amz-Target", "")
                digest = base64.b64decode(body["Message"])
                _, sig_hex = qq.sign_digest_hex(digest, TEST_PRIVKEY)
                raw = bytes.fromhex(sig_hex[2:])
                r = int.from_bytes(raw[:32], "big")
                s_high = sp.SECP256K1_N - int.from_bytes(raw[32:64], "big")
                resp = json.dumps({"Signature": base64.b64encode(encode_der_sig(r, s_high)).decode()}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/x-amz-json-1.1")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

        kms_srv = ThreadingHTTPServer(("127.0.0.1", 0), MockKms)
        _start_server(kms_srv)
        kms_url = f"http://127.0.0.1:{kms_srv.server_port}"

        pol = sample_policy()
        backend = sp.make_aws_kms_backend(
            key_id="alias/ingot-maker",
            region="us-east-1",
            signer_address=TEST_ACCT.address,
            endpoint_url=kms_url,
        )
        proxy = sp.create_server("127.0.0.1", 0, "aws-kms", pol, backend, now_fn=lambda: NOW)
        _start_server(proxy)
        proxy_url = f"http://127.0.0.1:{proxy.server_port}/sign"

        old_env = {k: os.environ.get(k) for k in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "SIGNER_AUTH_TOKEN")}
        os.environ["AWS_ACCESS_KEY_ID"] = "AKIATEST"
        os.environ["AWS_SECRET_ACCESS_KEY"] = "SECRETTEST"
        os.environ["SIGNER_AUTH_TOKEN"] = TOKEN
        try:
            bid = sample_bid()
            td = qq.build_eip712_typed_data(1, RFQ, bid)
            digest = qq.hash_digest(1, RFQ, bid)
            sig = mb.sign_with_remote_signer(proxy_url, td, "0x" + digest.hex())
            _, expected_sig = qq.sign_digest_hex(digest, TEST_PRIVKEY)
            self.assertEqual(sig, expected_sig.lower())
            self.assertEqual(captured["target"], "TrentService.Sign")
            self.assertTrue(captured["auth"].startswith("AWS4-HMAC-SHA256 "))

            # Missing/bad bearer token -> 401.
            os.environ["SIGNER_AUTH_TOKEN"] = "wrong-token"
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                mb.sign_with_remote_signer(proxy_url, td, "0x" + digest.hex())
            self.assertEqual(ctx.exception.code, 401)

            # Oversized payload -> 413.
            req = urllib.request.Request(
                proxy_url,
                data=b" " * (sp.MAX_BODY_BYTES + 1),
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {TOKEN}"},
                method="POST",
            )
            with self.assertRaises(urllib.error.HTTPError) as ctx2:
                urllib.request.urlopen(req, timeout=4)
            self.assertEqual(ctx2.exception.code, 413)
        finally:
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
            proxy.shutdown()
            proxy.server_close()
            kms_srv.shutdown()
            kms_srv.server_close()

    def test_web3signer_rpc_and_rest_backends(self) -> None:
        class MockW3S(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:
                n = int(self.headers["Content-Length"])
                body = json.loads(self.rfile.read(n).decode())
                if self.path.startswith("/api/v1/eth1/sign/"):
                    preimage = bytes.fromhex(body["data"][2:])
                    digest = qq.keccak256(preimage)
                    _, sig_hex = qq.sign_digest_hex(digest, TEST_PRIVKEY)
                    resp = sig_hex.encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/plain")
                    self.send_header("Content-Length", str(len(resp)))
                    self.end_headers()
                    self.wfile.write(resp)
                    return
                td = body["params"][1]
                msg = td["message"]
                bid = {k: (int(v) if isinstance(v, str) and v.isdigit() else v) for k, v in msg.items()}
                digest = qq.hash_digest(1, RFQ, bid)
                _, sig_hex = qq.sign_digest_hex(digest, TEST_PRIVKEY)
                # Return v as 0/1 to verify normalization to 27/28.
                raw = bytearray.fromhex(sig_hex[2:])
                raw[64] -= 27
                resp = json.dumps({"jsonrpc": "2.0", "id": 1, "result": "0x" + raw.hex()}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), MockW3S)
        _start_server(srv)
        url = f"http://127.0.0.1:{srv.server_port}"
        try:
            pol = sample_policy()
            bid = sample_bid()
            td = qq.build_eip712_typed_data(1, RFQ, bid)
            digest = qq.hash_digest(1, RFQ, bid)
            vreq = sp.validate_and_hash_request({
                "chainId": 1,
                "verifyingContract": RFQ,
                "domain": td["domain"],
                "types": td["types"],
                "primaryType": "QueueBid",
                "message": td["message"],
                "digest": "0x" + digest.hex(),
            }, pol, now_sec=NOW)
            _, expected_sig = qq.sign_digest_hex(digest, TEST_PRIVKEY)

            rpc_fn = sp.make_web3signer_rpc_backend(url, TEST_ACCT.address)
            self.assertEqual(rpc_fn(vreq), expected_sig.lower())

            rest_fn = sp.make_web3signer_rest_backend(url, "0x" + "ab" * 32, TEST_ACCT.address)
            self.assertEqual(rest_fn(vreq), expected_sig.lower())
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
