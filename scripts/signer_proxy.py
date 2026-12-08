#!/usr/bin/env python3
"""
Ingot policy-enforcing remote EIP-712 signer proxy for `maker_bot.py` (`SIGNER_URL`).

Holds zero private keys. Independently recomputes the canonical EIP-712 digest for
`QueueBid` (`Ingot` v1) and `CancelBid` (`IngotRelay` v1), rejects blind or out-of-policy
requests, delegates signing to an external HSM/KMS backend, enforces EIP-2 low-S, and
verifies the recovered signer matches `SIGNER_ADDRESS` before returning HTTP 200.

Supported backends:
  - `web3signer`      Ethereum JSON-RPC `eth_signTypedData_v4` (Web3Signer, Clef, MPC RPC)
  - `web3signer-rest` ConsenSys Web3Signer `/api/v1/eth1/sign/{identifier}` REST endpoint
  - `aws-kms`         AWS KMS `Sign` (`ECC_SECG_P256K1`, `ECDSA_SHA_256`, `MessageType=DIGEST`)
                      using stdlib AWS SigV4 (no boto3 required)

Example (AWS KMS):
  AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... SIGNER_AUTH_TOKEN=... \\
  python scripts/signer_proxy.py \\
    --backend aws-kms \\
    --kms-key-id arn:aws:kms:us-east-1:123456789012:key/... \\
    --aws-region us-east-1 \\
    --signer-address 0xYourKmsDerivedAddress \\
    --chain-id 1 \\
    --rfq 0xDC2D00E7afe13017F712E0fC4c3A7fE53566b7dd \\
    --allowed-maker 0xYourAaveV3MakerVault \\
    --allowed-recipient 0xYourSafe \\
    --min-discount-cbp 10 \\
    --max-discount-cbp 25000 \\
    --max-face-eth 1000 \\
    --max-total-face-eth 5000 \\
    --max-ttl-sec 300
"""
from __future__ import annotations

import argparse
import base64
import datetime
import hashlib
import hmac
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable

from eth_account import Account

sys.path.insert(0, str(Path(__file__).resolve().parent))
import queue_quoter as qq  # noqa: E402

SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
SECP256K1N_HALF = qq.SECP256K1N_HALF
MAX_BODY_BYTES = 16_384
USER_AGENT = "IngotSignerProxy/1.0"

_HEX32_RE = re.compile(r"^0x[0-9a-fA-F]{64}$")
_SIG_RE = re.compile(r"^0x[0-9a-fA-F]{130}$")
_PUBKEY_RE = re.compile(r"^(0x)?[0-9a-fA-F]{64,130}$")
_DEC_UINT_RE = re.compile(r"^(0|[1-9][0-9]*)$")

_QUEUE_BID_KEYS = frozenset({
    "maker",
    "recipient",
    "adapter",
    "payoutToken",
    "discountCbp",
    "maxQueuePos",
    "minFaceValue",
    "maxFaceValue",
    "maxTotalFace",
    "deadline",
    "nonce",
    "requireSafe",
    "allowClaimable",
    "useCallback",
})
_CANCEL_BID_KEYS = frozenset({"bidHash", "issuedAt"})


class PolicyError(ValueError):
    """Raised when an incoming signing request violates policy or EIP-712 integrity."""


class SignerBackendError(RuntimeError):
    """Raised when an upstream KMS/HSM backend fails or produces an invalid signature."""


@dataclass(frozen=True)
class SignerPolicy:
    chain_id: int
    verifying_contract: str
    signer_address: str
    allowed_maker: str
    allowed_recipient: str | None = None
    allowed_adapters: frozenset[str] = frozenset()
    allowed_payout_tokens: frozenset[str] = frozenset()
    min_discount_cbp: int = 1
    max_discount_cbp: int = 50_000
    max_face_wei: int = 10_000 * 10**18
    max_total_face_wei: int = 50_000 * 10**18
    max_ttl_sec: int = 300
    max_cancel_skew_sec: int = 120
    require_safe_only: bool = True
    forbid_claimable: bool = True
    auth_token: str = ""


@dataclass(frozen=True)
class ValidatedRequest:
    primary_type: str
    digest: bytes
    preimage: bytes
    typed_data: dict


def validate_http_url(url: str, label: str) -> str:
    parsed = urllib.parse.urlparse(url)
    is_local = parsed.hostname in ("127.0.0.1", "localhost")
    if parsed.scheme != "https" and not (parsed.scheme == "http" and is_local):
        raise ValueError(f"{label} must use https:// (or http://localhost for local tests)")
    if not parsed.netloc:
        raise ValueError(f"{label} missing host")
    return url.rstrip("/")


def _parse_uint(value: object, label: str, max_value: int = qq.UINT256_MAX) -> int:
    if isinstance(value, bool):
        raise PolicyError(f"{label} must not be boolean")
    if isinstance(value, int):
        out = value
    elif isinstance(value, str) and _DEC_UINT_RE.match(value):
        out = int(value, 10)
    else:
        raise PolicyError(f"{label} must be a canonical unsigned integer")
    if out < 0 or out > max_value:
        raise PolicyError(f"{label} out of range")
    return out


def _parse_bool(value: object, label: str) -> bool:
    if not isinstance(value, bool):
        raise PolicyError(f"{label} must be boolean")
    return value


def _parse_addr(value: object, label: str) -> str:
    try:
        return qq.require_strict_eip55(value, label)
    except ValueError as exc:
        raise PolicyError(str(exc)) from exc


def validate_and_hash_request(
    payload: object,
    policy: SignerPolicy,
    now_sec: int | None = None,
) -> ValidatedRequest:
    """Validate structure, policy bounds, and EIP-712 digest without trusting caller hash."""
    if not isinstance(payload, dict):
        raise PolicyError("body must be a JSON object")

    now = int(time.time()) if now_sec is None else now_sec
    primary_type = payload.get("primaryType")
    domain = payload.get("domain")
    message = payload.get("message")
    claimed_digest = payload.get("digest")

    if not isinstance(domain, dict) or not isinstance(message, dict):
        raise PolicyError("domain and message must be objects")
    if not isinstance(claimed_digest, str) or not _HEX32_RE.match(claimed_digest):
        raise PolicyError("digest must be 0x + 64 hex chars")

    top_chain = _parse_uint(payload.get("chainId"), "chainId", qq.UINT256_MAX)
    dom_chain = _parse_uint(domain.get("chainId"), "domain.chainId", qq.UINT256_MAX)
    if top_chain != policy.chain_id or dom_chain != policy.chain_id:
        raise PolicyError("chainId mismatch")

    top_rfq = _parse_addr(payload.get("verifyingContract"), "verifyingContract")
    dom_rfq = _parse_addr(domain.get("verifyingContract"), "domain.verifyingContract")
    expected_rfq = policy.verifying_contract.lower()
    if top_rfq.lower() != expected_rfq or dom_rfq.lower() != expected_rfq:
        raise PolicyError("verifyingContract mismatch")

    if primary_type == "QueueBid":
        if domain.get("name") != "Ingot" or domain.get("version") != "1":
            raise PolicyError("invalid QueueBid EIP-712 domain")
        if frozenset(message.keys()) != _QUEUE_BID_KEYS:
            raise PolicyError("QueueBid message keys mismatch")

        bid = {
            "maker": _parse_addr(message["maker"], "message.maker"),
            "recipient": _parse_addr(message["recipient"], "message.recipient"),
            "adapter": _parse_addr(message["adapter"], "message.adapter"),
            "payoutToken": _parse_addr(message["payoutToken"], "message.payoutToken"),
            "discountCbp": _parse_uint(message["discountCbp"], "message.discountCbp", qq.UINT32_MAX),
            "maxQueuePos": _parse_uint(message["maxQueuePos"], "message.maxQueuePos"),
            "minFaceValue": _parse_uint(message["minFaceValue"], "message.minFaceValue"),
            "maxFaceValue": _parse_uint(message["maxFaceValue"], "message.maxFaceValue"),
            "maxTotalFace": _parse_uint(message["maxTotalFace"], "message.maxTotalFace"),
            "deadline": _parse_uint(message["deadline"], "message.deadline"),
            "nonce": _parse_uint(message["nonce"], "message.nonce"),
            "requireSafe": _parse_bool(message["requireSafe"], "message.requireSafe"),
            "allowClaimable": _parse_bool(message["allowClaimable"], "message.allowClaimable"),
            "useCallback": _parse_bool(message["useCallback"], "message.useCallback"),
        }

        if bid["maker"].lower() != policy.allowed_maker.lower():
            raise PolicyError("maker not permitted by policy")
        if policy.allowed_recipient and bid["recipient"].lower() != policy.allowed_recipient.lower():
            raise PolicyError("recipient not permitted by policy")
        if policy.allowed_adapters and bid["adapter"].lower() not in policy.allowed_adapters:
            raise PolicyError("adapter not permitted by policy")
        if policy.allowed_payout_tokens and bid["payoutToken"].lower() not in policy.allowed_payout_tokens:
            raise PolicyError("payoutToken not permitted by policy")
        if bid["discountCbp"] < policy.min_discount_cbp or bid["discountCbp"] > policy.max_discount_cbp:
            raise PolicyError("discountCbp outside policy bounds")
        if bid["discountCbp"] >= qq.CBP_DENOM:
            raise PolicyError("discountCbp >= CBP_DENOM")
        if bid["minFaceValue"] == 0 or bid["minFaceValue"] > bid["maxFaceValue"]:
            raise PolicyError("invalid min/max face value")
        if bid["maxFaceValue"] > policy.max_face_wei:
            raise PolicyError("maxFaceValue exceeds policy cap")
        if bid["maxTotalFace"] < bid["maxFaceValue"] or bid["maxTotalFace"] > policy.max_total_face_wei:
            raise PolicyError("maxTotalFace outside policy bounds")
        if bid["deadline"] <= now or bid["deadline"] > now + policy.max_ttl_sec:
            raise PolicyError("deadline outside policy TTL window")
        if policy.require_safe_only and not bid["requireSafe"]:
            raise PolicyError("requireSafe must be true")
        if policy.forbid_claimable and bid["allowClaimable"]:
            raise PolicyError("allowClaimable must be false")

        dom_sep = qq.domain_separator(policy.chain_id, policy.verifying_contract)
        struct_hash = qq.hash_bid(bid)
        preimage = b"\x19\x01" + dom_sep + struct_hash
        digest = qq.keccak256(preimage)
        if claimed_digest.lower() != "0x" + digest.hex():
            raise PolicyError("digest does not match canonical QueueBid EIP-712 hash")

        typed_data = qq.build_eip712_typed_data(policy.chain_id, policy.verifying_contract, bid)
        return ValidatedRequest("QueueBid", digest, preimage, typed_data)

    if primary_type == "CancelBid":
        if domain.get("name") != "IngotRelay" or domain.get("version") != "1":
            raise PolicyError("invalid CancelBid EIP-712 domain")
        if frozenset(message.keys()) != _CANCEL_BID_KEYS:
            raise PolicyError("CancelBid message keys mismatch")

        bid_hash = message["bidHash"]
        if not isinstance(bid_hash, str) or not _HEX32_RE.match(bid_hash):
            raise PolicyError("message.bidHash must be bytes32")
        issued_at = _parse_uint(message["issuedAt"], "message.issuedAt")
        if abs(issued_at - now) > policy.max_cancel_skew_sec:
            raise PolicyError("CancelBid issuedAt skew exceeds policy limit")

        dom_sep = qq.relay_cancel_domain_separator(policy.chain_id, policy.verifying_contract)
        struct_hash = qq.keccak256(
            qq.CANCEL_BID_TYPEHASH + bytes.fromhex(bid_hash[2:]) + qq._enc_u256(issued_at)
        )
        preimage = b"\x19\x01" + dom_sep + struct_hash
        digest = qq.keccak256(preimage)
        if claimed_digest.lower() != "0x" + digest.hex():
            raise PolicyError("digest does not match canonical CancelBid EIP-712 hash")

        typed_data = qq.build_cancel_eip712_typed_data(
            policy.chain_id, policy.verifying_contract, bid_hash.lower(), issued_at
        )
        return ValidatedRequest("CancelBid", digest, preimage, typed_data)

    raise PolicyError("unsupported primaryType")


def _read_der_int(buf: bytes, offset: int) -> tuple[int, int]:
    if offset + 2 > len(buf) or buf[offset] != 0x02:
        raise SignerBackendError("invalid DER INTEGER tag")
    length = buf[offset + 1]
    if length == 0 or length >= 0x80:
        raise SignerBackendError("invalid DER INTEGER length")
    end = offset + 2 + length
    if end > len(buf):
        raise SignerBackendError("truncated DER INTEGER")
    raw = buf[offset + 2:end]
    if raw[0] & 0x80:
        raise SignerBackendError("negative DER INTEGER")
    if length > 1 and raw[0] == 0x00 and not (raw[1] & 0x80):
        raise SignerBackendError("non-minimal DER INTEGER padding")
    val = int.from_bytes(raw, "big", signed=False)
    if val <= 0 or val >= SECP256K1_N:
        raise SignerBackendError("ECDSA scalar out of secp256k1 order range")
    return val, end


def parse_der_ecdsa_sig(der: bytes) -> tuple[int, int]:
    """Parse strict ASN.1 DER `SEQUENCE { INTEGER r, INTEGER s }` produced by AWS KMS / HSMs."""
    if len(der) < 8 or der[0] != 0x30:
        raise SignerBackendError("invalid DER SEQUENCE tag")
    seq_len = der[1]
    if seq_len >= 0x80 or 2 + seq_len != len(der):
        raise SignerBackendError("invalid DER SEQUENCE length")
    r, pos = _read_der_int(der, 2)
    s, end = _read_der_int(der, pos)
    if end != len(der):
        raise SignerBackendError("trailing bytes in DER signature")
    return r, s


def _recover_address(digest: bytes, r: int, s: int, v: int) -> str:
    sig_bytes = r.to_bytes(32, "big") + s.to_bytes(32, "big") + bytes([v])
    recover_fn = getattr(Account, "_recover_hash", None)
    if recover_fn is None:
        raise SignerBackendError("eth_account recovery helper unavailable")
    return str(recover_fn(digest, signature=sig_bytes))


def finalize_rs_signature(digest: bytes, r: int, s: int, expected_signer: str) -> str:
    """Enforce EIP-2 low-S and find recovery id v in {27, 28} matching `expected_signer`."""
    if not (1 <= r < SECP256K1_N and 1 <= s < SECP256K1_N):
        raise SignerBackendError("ECDSA scalar out of range")
    low_s = SECP256K1_N - s if s > SECP256K1N_HALF else s
    target = expected_signer.lower()
    for v in (27, 28):
        try:
            recovered = _recover_address(digest, r, low_s, v)
        except Exception:
            continue
        if recovered.lower() == target:
            sig = r.to_bytes(32, "big") + low_s.to_bytes(32, "big") + bytes([v])
            return "0x" + sig.hex()
    raise SignerBackendError("recovered address does not match configured signer")


def normalize_65byte_sig(digest: bytes, sig_hex: str, expected_signer: str) -> str:
    """Validate and low-S normalize a 65-byte hex signature against `expected_signer`."""
    if not isinstance(sig_hex, str) or not _SIG_RE.match(sig_hex):
        raise SignerBackendError("upstream returned non-65-byte signature")
    raw = bytes.fromhex(sig_hex[2:])
    r = int.from_bytes(raw[0:32], "big")
    s = int.from_bytes(raw[32:64], "big")
    v = raw[64]
    if v in (0, 1):
        v += 27
    if v not in (27, 28):
        raise SignerBackendError("upstream returned invalid recovery byte")
    return finalize_rs_signature(digest, r, s, expected_signer)


def sign_aws_sigv4_headers(
    *,
    endpoint_url: str,
    region: str,
    target: str,
    body_bytes: bytes,
    access_key: str,
    secret_key: str,
    session_token: str = "",
    now_utc: datetime.datetime | None = None,
) -> dict[str, str]:
    """Build AWS Signature Version 4 headers for KMS JSON RPC using Python stdlib only."""
    parsed = urllib.parse.urlparse(endpoint_url)
    host = parsed.netloc
    canonical_uri = parsed.path if parsed.path else "/"
    content_type = "application/x-amz-json-1.1"
    ts = now_utc or datetime.datetime.now(datetime.timezone.utc)
    amz_date = ts.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = ts.strftime("%Y%m%d")

    hdrs: dict[str, str] = {
        "content-type": content_type,
        "host": host,
        "x-amz-date": amz_date,
        "x-amz-target": target,
    }
    if session_token:
        hdrs["x-amz-security-token"] = session_token

    sorted_keys = sorted(hdrs.keys())
    canonical_headers = "".join(f"{k}:{hdrs[k].strip()}\n" for k in sorted_keys)
    signed_headers = ";".join(sorted_keys)
    payload_hash = hashlib.sha256(body_bytes).hexdigest()

    canonical_request = "\n".join([
        "POST",
        canonical_uri,
        "",
        canonical_headers,
        signed_headers,
        payload_hash,
    ])
    scope = f"{date_stamp}/{region}/kms/aws4_request"
    string_to_sign = "\n".join([
        "AWS4-HMAC-SHA256",
        amz_date,
        scope,
        hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
    ])

    def _hmac(key: bytes, msg: str) -> bytes:
        return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()

    k_date = _hmac(b"AWS4" + secret_key.encode("utf-8"), date_stamp)
    k_region = _hmac(k_date, region)
    k_service = _hmac(k_region, "kms")
    k_signing = _hmac(k_service, "aws4_request")
    signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

    out = {
        "Content-Type": content_type,
        "Host": host,
        "X-Amz-Date": amz_date,
        "X-Amz-Target": target,
        "Authorization": (
            f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        ),
        "User-Agent": USER_AGENT,
    }
    if session_token:
        out["X-Amz-Security-Token"] = session_token
    return out


def make_web3signer_rpc_backend(
    upstream_url: str,
    signer_address: str,
    upstream_token: str = "",
    timeout_sec: float = 8.0,
) -> Callable[[ValidatedRequest], str]:
    base = validate_http_url(upstream_url, "--upstream-url")

    def _sign(vreq: ValidatedRequest) -> str:
        rpc_body = json.dumps({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_signTypedData_v4",
            "params": [signer_address, vreq.typed_data],
        }).encode("utf-8")
        headers = {"Content-Type": "application/json", "User-Agent": USER_AGENT}
        if upstream_token:
            headers["Authorization"] = f"Bearer {upstream_token}"
        req = urllib.request.Request(base, data=rpc_body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                data = json.loads(resp.read(16_384).decode("utf-8"))
        except Exception as exc:
            raise SignerBackendError("web3signer JSON-RPC request failed") from exc
        if not isinstance(data, dict) or data.get("error"):
            raise SignerBackendError("web3signer JSON-RPC returned error")
        return normalize_65byte_sig(vreq.digest, data.get("result"), signer_address)

    return _sign


def make_web3signer_rest_backend(
    upstream_url: str,
    identifier: str,
    signer_address: str,
    *,
    raw_digest: bool = False,
    upstream_token: str = "",
    timeout_sec: float = 8.0,
) -> Callable[[ValidatedRequest], str]:
    base = validate_http_url(upstream_url, "--upstream-url")
    if not _PUBKEY_RE.match(identifier):
        raise ValueError("--web3signer-id must be a hex secp256k1 public key or identifier")
    sign_url = f"{base}/api/v1/eth1/sign/{identifier}"

    def _sign(vreq: ValidatedRequest) -> str:
        # Sending the 66-byte EIP-712 preimage lets Web3Signer apply its default Keccak-256
        # across all versions. Set raw_digest=True to send the 32-byte digest with applyHash=false.
        body_obj = (
            {"data": "0x" + vreq.digest.hex(), "applyHash": False}
            if raw_digest
            else {"data": "0x" + vreq.preimage.hex()}
        )
        headers = {
            "Content-Type": "application/json",
            "Accept": "text/plain, application/json",
            "User-Agent": USER_AGENT,
        }
        if upstream_token:
            headers["Authorization"] = f"Bearer {upstream_token}"
        req = urllib.request.Request(
            sign_url, data=json.dumps(body_obj).encode("utf-8"), headers=headers, method="POST"
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                raw_text = resp.read(16_384).decode("utf-8").strip()
        except Exception as exc:
            raise SignerBackendError("web3signer REST request failed") from exc

        sig_hex = raw_text
        if raw_text.startswith("{"):
            parsed = json.loads(raw_text)
            sig_hex = parsed.get("signature", "") if isinstance(parsed, dict) else ""
        elif raw_text.startswith('"') and raw_text.endswith('"'):
            sig_hex = json.loads(raw_text)
        return normalize_65byte_sig(vreq.digest, sig_hex, signer_address)

    return _sign


def make_aws_kms_backend(
    *,
    key_id: str,
    region: str,
    signer_address: str,
    endpoint_url: str | None = None,
    timeout_sec: float = 8.0,
) -> Callable[[ValidatedRequest], str]:
    if not key_id.strip():
        raise ValueError("--kms-key-id is required for aws-kms backend")
    if not re.match(r"^[a-z0-9-]{4,32}$", region):
        raise ValueError("--aws-region has invalid format")
    url = validate_http_url(endpoint_url or f"https://kms.{region}.amazonaws.com/", "--kms-endpoint")

    def _sign(vreq: ValidatedRequest) -> str:
        access_key = os.environ.get("AWS_ACCESS_KEY_ID", "").strip()
        secret_key = os.environ.get("AWS_SECRET_ACCESS_KEY", "").strip()
        session_token = os.environ.get("AWS_SESSION_TOKEN", "").strip()
        if not access_key or not secret_key:
            raise SignerBackendError("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are required")

        body_bytes = json.dumps({
            "KeyId": key_id,
            "Message": base64.b64encode(vreq.digest).decode("ascii"),
            "MessageType": "DIGEST",
            "SigningAlgorithm": "ECDSA_SHA_256",
        }, separators=(",", ":")).encode("utf-8")

        headers = sign_aws_sigv4_headers(
            endpoint_url=url,
            region=region,
            target="TrentService.Sign",
            body_bytes=body_bytes,
            access_key=access_key,
            secret_key=secret_key,
            session_token=session_token,
        )
        req = urllib.request.Request(url, data=body_bytes, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                data = json.loads(resp.read(16_384).decode("utf-8"))
        except Exception as exc:
            raise SignerBackendError("AWS KMS Sign request failed") from exc

        sig_b64 = data.get("Signature") if isinstance(data, dict) else None
        if not isinstance(sig_b64, str):
            raise SignerBackendError("AWS KMS response missing Signature")
        try:
            der = base64.b64decode(sig_b64, validate=True)
        except Exception as exc:
            raise SignerBackendError("AWS KMS returned malformed base64 signature") from exc
        r, s = parse_der_ecdsa_sig(der)
        return finalize_rs_signature(vreq.digest, r, s, signer_address)

    return _sign


def create_server(
    host: str,
    port: int,
    backend_name: str,
    policy: SignerPolicy,
    sign_fn: Callable[[ValidatedRequest], str],
    now_fn: Callable[[], int] | None = None,
) -> ThreadingHTTPServer:
    clock = now_fn or (lambda: int(time.time()))

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:  # noqa: A002
            return

        def _send_json(self, status: int, body: dict) -> None:
            raw = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            if self.path == "/health":
                self._send_json(200, {
                    "ok": True,
                    "service": "ingot-signer-proxy",
                    "backend": backend_name,
                    "chainId": policy.chain_id,
                    "signer": policy.signer_address,
                    "authRequired": bool(policy.auth_token),
                })
                return
            self._send_json(404, {"error": "not_found"})

        def do_POST(self) -> None:
            if self.path not in ("/sign", "/"):
                self._send_json(404, {"error": "not_found"})
                return

            if policy.auth_token:
                auth = self.headers.get("Authorization", "")
                expected = f"Bearer {policy.auth_token}"
                if not hmac.compare_digest(auth.encode("utf-8"), expected.encode("utf-8")):
                    self._send_json(401, {"error": "unauthorized"})
                    return

            ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
            if ctype != "application/json":
                self._send_json(415, {"error": "unsupported_media_type"})
                return

            raw_len = self.headers.get("Content-Length", "")
            if not raw_len.isdigit():
                self._send_json(411, {"error": "length_required"})
                return
            length = int(raw_len, 10)
            if length == 0:
                self._send_json(400, {"error": "empty_body"})
                return
            if length > MAX_BODY_BYTES:
                self._send_json(413, {"error": "payload_too_large"})
                return

            try:
                body = json.loads(self.rfile.read(length).decode("utf-8"))
            except Exception:
                self._send_json(400, {"error": "invalid_json"})
                return

            try:
                vreq = validate_and_hash_request(body, policy, now_sec=clock())
            except PolicyError as exc:
                self._send_json(403, {"error": "policy_rejected", "reason": str(exc)})
                return

            try:
                sig_hex = sign_fn(vreq)
            except SignerBackendError as exc:
                self._send_json(502, {"error": "signer_backend_failed", "reason": str(exc)})
                return

            self._send_json(200, {
                "signature": sig_hex,
                "signer": policy.signer_address,
                "primaryType": vreq.primary_type,
                "digest": "0x" + vreq.digest.hex(),
            })

    return ThreadingHTTPServer((host, port), Handler)


def _parse_addr_list(raw: str, label: str) -> frozenset[str]:
    if not raw.strip():
        return frozenset()
    out = set()
    for part in raw.split(","):
        item = part.strip()
        if item:
            out.add(qq.require_strict_eip55(item, label).lower())
    return frozenset(out)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Ingot policy-enforcing remote EIP-712 signer proxy")
    ap.add_argument("--host", default=os.environ.get("SIGNER_HOST", "127.0.0.1"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("SIGNER_PORT", "8546")))
    ap.add_argument("--backend", required=True, choices=["web3signer", "web3signer-rest", "aws-kms"])
    ap.add_argument("--upstream-url", default=os.environ.get("UPSTREAM_SIGNER_URL", ""))
    ap.add_argument("--web3signer-id", default=os.environ.get("WEB3SIGNER_ID", ""))
    ap.add_argument("--web3signer-raw-digest", action="store_true")
    ap.add_argument("--kms-key-id", default=os.environ.get("AWS_KMS_KEY_ID", ""))
    ap.add_argument("--aws-region", default=os.environ.get("AWS_REGION", "us-east-1"))
    ap.add_argument("--kms-endpoint", default=os.environ.get("AWS_KMS_ENDPOINT", ""))
    ap.add_argument("--signer-address", required=True, help="Expected EIP-55 checksummed signing key address")
    ap.add_argument("--chain-id", type=int, default=int(os.environ.get("CHAIN_ID", "1")))
    ap.add_argument("--rfq", required=True, help="Pinned EIP-55 QueueRFQ verifyingContract address")
    ap.add_argument("--allowed-maker", required=True, help="Pinned EIP-55 QueueBid.maker (vault or EOA)")
    ap.add_argument("--allowed-recipient", default="", help="Optional pinned EIP-55 QueueBid.recipient")
    ap.add_argument("--allowed-adapters", default="", help="Optional comma-separated EIP-55 adapter allowlist")
    ap.add_argument("--allowed-payout-tokens", default="", help="Optional comma-separated EIP-55 token allowlist")
    ap.add_argument("--min-discount-cbp", type=int, default=1)
    ap.add_argument("--max-discount-cbp", type=int, default=50_000)
    ap.add_argument("--max-face-eth", default="10000")
    ap.add_argument("--max-total-face-eth", default="50000")
    ap.add_argument("--max-ttl-sec", type=int, default=300)
    ap.add_argument("--max-cancel-skew-sec", type=int, default=120)
    ap.add_argument("--allow-unsafe-claims", action="store_true")
    ap.add_argument("--allow-claimable", action="store_true")
    ap.add_argument("--allow-unauthenticated", action="store_true", help="Loopback dev only")
    args = ap.parse_args(argv)

    auth_token = os.environ.get("SIGNER_AUTH_TOKEN", "").strip()
    if not auth_token:
        if not args.allow_unauthenticated or args.host not in ("127.0.0.1", "localhost"):
            ap.error("SIGNER_AUTH_TOKEN env var is required (or pass --allow-unauthenticated on 127.0.0.1)")
    elif len(auth_token) < 16:
        ap.error("SIGNER_AUTH_TOKEN must be at least 16 characters")

    try:
        signer_addr = qq.require_strict_eip55(args.signer_address, "--signer-address")
        rfq_addr = qq.require_strict_eip55(args.rfq, "--rfq")
        maker_addr = qq.require_strict_eip55(args.allowed_maker, "--allowed-maker")
        recip_addr = qq.require_strict_eip55(args.allowed_recipient, "--allowed-recipient") if args.allowed_recipient else None
        adapters = _parse_addr_list(args.allowed_adapters, "--allowed-adapters")
        tokens = _parse_addr_list(args.allowed_payout_tokens, "--allowed-payout-tokens")
        max_face_wei = qq.to_base_units(args.max_face_eth, 18)
        max_total_wei = qq.to_base_units(args.max_total_face_eth, 18)
    except ValueError as exc:
        ap.error(str(exc))

    if args.min_discount_cbp < 0 or args.min_discount_cbp > args.max_discount_cbp or args.max_discount_cbp >= qq.CBP_DENOM:
        ap.error("invalid discount cbp policy range")
    if args.max_ttl_sec <= 0 or max_face_wei <= 0 or max_total_wei < max_face_wei:
        ap.error("invalid TTL or face cap policy")

    policy = SignerPolicy(
        chain_id=args.chain_id,
        verifying_contract=rfq_addr,
        signer_address=signer_addr,
        allowed_maker=maker_addr,
        allowed_recipient=recip_addr,
        allowed_adapters=adapters,
        allowed_payout_tokens=tokens,
        min_discount_cbp=args.min_discount_cbp,
        max_discount_cbp=args.max_discount_cbp,
        max_face_wei=max_face_wei,
        max_total_face_wei=max_total_wei,
        max_ttl_sec=args.max_ttl_sec,
        max_cancel_skew_sec=args.max_cancel_skew_sec,
        require_safe_only=not args.allow_unsafe_claims,
        forbid_claimable=not args.allow_claimable,
        auth_token=auth_token,
    )

    upstream_token = os.environ.get("UPSTREAM_SIGNER_TOKEN", "").strip()
    try:
        if args.backend == "web3signer":
            sign_fn = make_web3signer_rpc_backend(args.upstream_url, signer_addr, upstream_token)
        elif args.backend == "web3signer-rest":
            sign_fn = make_web3signer_rest_backend(
                args.upstream_url,
                args.web3signer_id,
                signer_addr,
                raw_digest=args.web3signer_raw_digest,
                upstream_token=upstream_token,
            )
        else:
            sign_fn = make_aws_kms_backend(
                key_id=args.kms_key_id,
                region=args.aws_region,
                signer_address=signer_addr,
                endpoint_url=args.kms_endpoint or None,
            )
    except ValueError as exc:
        ap.error(str(exc))

    server = create_server(args.host, args.port, args.backend, policy, sign_fn)
    print(json.dumps({
        "event": "signer_proxy_started",
        "host": args.host,
        "port": args.port,
        "backend": args.backend,
        "chainId": policy.chain_id,
        "signer": policy.signer_address,
        "authRequired": bool(policy.auth_token),
    }), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
