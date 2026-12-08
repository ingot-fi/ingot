# Contributing

## Repository layout

- `contracts/` holds the zero-dependency Solidity codebase (`QueueRFQ`, adapters, `AaveV3MakerVault`, Foundry tests, and deploy script).
- `rfq-relay/` holds the zero-key Cloudflare Worker RFQ relay (Durable Objects, D1, KV).
- `solver-sdk/` holds `@ingot-fi/solver-sdk` for CoW Protocol solvers and aggregators.
- `scripts/` holds Python quoting, maker bot, remote signer proxy (`signer_proxy.py`), formal verification (`verify_math_z3.py`), and audit scripts (`audit_v2/`).
- `maker-kit/` holds the Docker runtime for maker desks.
- `site/` holds the static website deployed to `https://ingot.fi`.
- `deployments/` holds single-source-of-truth deployment address manifests.
- `docs/` holds architecture decision records (`adr/`), operations runbook, and maker review notes.
- `web/` holds the local demo interface served by `scripts/queue_demo_server.py`.

## Before opening a pull request

Run the checks for every area you touch:

```bash
cd contracts && forge test && forge fmt --check
cd rfq-relay && npm run typecheck && npm test && npm run deploy:dry
cd solver-sdk && npm run typecheck && npm test && npm run build
python scripts/verify_math_z3.py
python scripts/audit_v2/verify_yul_fidelity.py --bv-timeout 0
python scripts/audit_v2/poc_python_layer.py
python scripts/test_signer_proxy.py
```

## Conventions

- Keep `rfq-relay` strictly zero-key (`P-07`). Never add private keys or signing endpoints to the Worker.
- Keep `deployments/*.json` as the single source of truth for contract addresses.
- Open a pull request against `main` using `type(scope): subject` titles (one concern per PR).
- Follow `docs/adr/0001-v1-core-scope.md` before changing frozen `v1-core` contracts.
