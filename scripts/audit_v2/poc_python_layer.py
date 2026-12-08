#!/usr/bin/env python3
"""
Audit v2 — Python layer PoC / regression harness for the demo server.

Each check prints VULNERABLE or FIXED. Run against any copy of the scripts dir:

  python scripts/audit_v2/poc_python_layer.py                 # current tree
  python scripts/audit_v2/poc_python_layer.py --target <dir>  # e.g. a pre-patch snapshot

No network access is required: every upstream call is stubbed in-process, and the
HTTP checks talk only to a child server on 127.0.0.1.
"""
from __future__ import annotations
import argparse, importlib, json, socket, subprocess, sys, threading, time, urllib.error, urllib.request
from pathlib import Path

RESULTS: list[tuple[str, str, str]] = []


def record(check_id: str, vulnerable: bool, detail: str) -> None:
    RESULTS.append((check_id, "VULNERABLE" if vulnerable else "FIXED", detail))


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def http(port: int, method: str, path: str, body: bytes | None = None, headers: dict | None = None):
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


# ───────────────────────── in-process checks (upstreams stubbed) ─────────────────────────

def inproc_checks(target: Path) -> None:
    sys.path.insert(0, str(target))
    srv = importlib.import_module("queue_demo_server")

    # P-01  float -> wei precision
    exact = 1000_000001 * 10**12  # 1000.000001 ETH
    q = srv.build_quote({"adapter": "lido", "faceAmount": 1000.000001, "useCallback": False})
    got = int(q["payout"]["faceWei"])
    record("P-01a float faceAmount -> wei", got != exact, f"faceWei={got} expected={exact} (off by {got - exact} wei)")

    want = 999_999_999_999_999_999_999  # 1000 ETH - 1 wei, typical post-share-rounding Lido face
    q = srv.build_quote({"adapter": "lido", "faceWei": str(want), "faceAmount": 1000.0, "useCallback": False})
    got = int(q["payout"]["faceWei"])
    record("P-01b exact faceWei input honoured", got != want,
           f"faceWei={got} wanted={want}; minSellerPayout in calldata is derived from this value")

    # P-03  cache stampede / force amplification
    calls = {"n": 0}
    lock = threading.Lock()

    def fake_http_json(url, payload=None, timeout=10.0, headers=None):
        with lock:
            calls["n"] += 1
        time.sleep(0.15)
        if isinstance(payload, list):  # JSON-RPC batch: plausible block; every eth_call word = now
            now_word = f"{int(time.time()):064x}"  # also a fresh Chainlink `updatedAt`
            out = []
            for c in payload:
                if c.get("method") == "eth_getBlockByNumber":
                    res = {"number": "0x1", "timestamp": hex(int(time.time()))}
                elif c.get("method") in ("eth_blockNumber", "eth_getBalance"):
                    res = "0x1"
                elif c.get("method") == "eth_getCode":
                    res = "0x"
                else:
                    res = "0x" + now_word * 15
                out.append({"jsonrpc": "2.0", "id": c["id"], "result": res})
            return out
        return {}

    orig_http = srv._http_json
    srv._http_json = fake_http_json
    try:
        def hit(force: bool):
            try:
                srv.get_snapshot(force=force)
            except Exception:
                pass

        calls["n"] = 0
        ts = [threading.Thread(target=hit, args=(False,)) for _ in range(20)]
        [t.start() for t in ts]
        [t.join() for t in ts]
        cold = calls["n"]
        record("P-03a cold-cache stampede (20 concurrent GET /api/snapshot)", cold > 40,
               f"{cold} upstream requests for 20 clients (single-flight would be <= ~15)")

        calls["n"] = 0
        for _ in range(20):
            hit(True)
        forced = calls["n"]
        record("P-03b ?force=1 amplification (20 sequential)", forced > 40,
               f"{forced} upstream requests for 20 forced refreshes")
    finally:
        srv._http_json = orig_http

    # P-02  fail-open on upstream errors
    def err_http_json(url, payload=None, timeout=10.0, headers=None):
        if isinstance(payload, list):
            return [{"jsonrpc": "2.0", "id": c["id"], "error": {"code": -32000, "message": "rate limited"}} for c in payload]
        return {}

    srv._http_json = err_http_json
    if hasattr(srv, "_snapshot_cache"):
        srv._snapshot_cache.update({"ts": 0.0, "data": None})
    try:
        try:
            snap = srv.get_snapshot(force=True)
            lido = snap["queues"]["lido"]
            record("P-02 fail-open on RPC errors", True,
                   f"served ethUsd={snap['ethUsd']} nav={snap['nav']} bunkerMode={lido['bunkerMode']} "
                   f"spread[0]={snap['spreads'][0]['bestSpotBps']}bps source={snap['spreads'][0]['source']}")
        except Exception as exc:
            record("P-02 fail-open on RPC errors", False, f"refused to serve fabricated data: {type(exc).__name__}")
    finally:
        srv._http_json = orig_http


# ───────────────────────── black-box HTTP checks (child server) ─────────────────────────

def http_checks(target: Path) -> None:
    port = free_port()
    proc = subprocess.Popen(
        [sys.executable, "-u", str(target / "queue_demo_server.py"), "--port", str(port)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        for _ in range(60):
            try:
                if http(port, "GET", "/api/health")[0] == 200:
                    break
            except Exception:
                time.sleep(0.1)
        else:
            raise SystemExit("server did not start")

        # P-05  NaN / Infinity
        code, _, body = http(port, "POST", "/api/quote", b'{"ethUsd": NaN, "faceAmount": Infinity}',
                             {"Content-Type": "application/json"})
        record("P-05 NaN/Infinity accepted and echoed as invalid JSON", code == 200 and b"NaN" in body,
               f"HTTP {code}; body contains NaN literal: {b'NaN' in body}")

        # P-06a security headers
        _, hdrs, _ = http(port, "GET", "/api/health")
        low = {k.lower() for k in hdrs}
        missing = [h for h in ("content-security-policy", "x-content-type-options", "x-frame-options", "referrer-policy")
                   if h not in low]
        record("P-06a security headers", bool(missing), f"missing: {missing or 'none'}")

        # P-06b Host validation (DNS rebinding)
        code, _, _ = http(port, "GET", "/api/health", headers={"Host": "attacker.example"})
        record("P-06b Host header not validated (DNS rebinding)", code == 200, f"HTTP {code} for Host: attacker.example")

        # P-06c reflected input in error body
        marker = "<img src=x onerror=alert(1)>"
        code, _, body = http(port, "POST", "/api/quote", json.dumps({"faceAmount": marker}).encode(),
                             {"Content-Type": "application/json"})
        record("P-06c attacker-controlled string reflected in error body", marker.encode() in body,
               f"HTTP {code}; reflected: {marker.encode() in body}")

        # P-04  slow-header connections pin threads forever
        socks = []
        for _ in range(30):
            s = socket.create_connection(("127.0.0.1", port))
            s.sendall(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Slow: ")
            socks.append(s)
        time.sleep(13)
        closed = 0
        for s in socks:
            s.settimeout(0.2)
            try:
                if s.recv(1) == b"":
                    closed += 1
            except (socket.timeout, BlockingIOError):
                pass
            except OSError:
                closed += 1
            s.close()
        record("P-04 Slowloris: idle half-open requests never reaped", closed < 30,
               f"{closed}/30 stalled connections closed by server after 13 s")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--target", default=str(Path(__file__).resolve().parent.parent),
                    help="directory containing queue_demo_server.py + queue_quoter.py")
    args = ap.parse_args()
    target = Path(args.target).resolve()
    inproc_checks(target)
    http_checks(target)
    width = max(len(r[0]) for r in RESULTS)
    for cid, status, detail in RESULTS:
        print(f"[{status:<10}] {cid:<{width}}  {detail}")
    vuln = sum(1 for r in RESULTS if r[1] == "VULNERABLE")
    print(f"\n{vuln} vulnerable / {len(RESULTS)} checks  (target: {target})")
    sys.exit(1 if vuln else 0)


if __name__ == "__main__":
    main()
