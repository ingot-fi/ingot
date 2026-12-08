# Ingot

Instant RFQ settlement for queued DeFi withdrawals on Ethereum (`stETH`, `eETH`, ERC-7540 vaults, and Maple Syrup pools).

## What is in this repository

- `contracts/` zero-dependency Solidity settlement singleton (`QueueRFQ`), withdrawal adapters, `AaveV3MakerVault`, Foundry tests, and CREATE2 deploy script.
- `rfq-relay/` zero-key Cloudflare Worker quote relay using Durable Objects (`BidBook`, `MakerGate`), D1, and KV (`wrangler.jsonc` for `relay.ingot.fi`, `wrangler.sepolia.jsonc` for `sepolia-relay.ingot.fi`).
- `sepolia-maker/` isolated Sepolia-only (`chainId 11155111`) EIP-1271 maker quoting Worker kept strictly outside `rfq-relay/` (`P-07`).
- `solver-sdk/` `@ingot-fi/solver-sdk` zero-trust EIP-712 quote verifier and calldata builder for CoW Protocol solvers and aggregators.
- `scripts/` holds Python quoting, maker bot (`maker_bot.py`), remote EIP-712 signer proxy (`signer_proxy.py`), unsigned Safe claim batch builder (`claim_builder.py`), Z3 formal verifier (`verify_math_z3.py`), and audit scripts (`audit_v2/`).
- `maker-kit/` pinned Docker setup and integration guide (`README.md`) for maker desks using shadow mode or a remote `SIGNER_URL` (`web3signer`, `web3signer-rest`, or `aws-kms`).
- `site/` static clearing-desk website deployed to `https://ingot.fi` via Cloudflare Workers Static Assets.
- `deployments/` canonical deployment manifests (`mainnet.dryrun.json`, live Sourcify-verified `sepolia.json` with genesis atomic EIP-1271 + JIT Aave v3 `BidFilled` tx [`0xcef9658a...bef4`](https://sepolia.etherscan.io/tx/0xcef9658afd4c763892b5cfd10056093a30077a65bf877be46a38b103c051bef4), `sepolia.dryrun.json`).
- `docs/` architecture decision records (`adr/`), operations runbook (`OPERATIONS_RUNBOOK.md`), and maker review notes (`MAKER_REVIEW.md`).
- `.github/workflows/ci.yml` GitHub Actions CI covering contracts, `rfq-relay`, `solver-sdk`, and Python checks.
- `web/` local demo interface served by `scripts/queue_demo_server.py` (development only).

## Review status

Contracts have completed internal v1 and adversarial v2 reviews, Z3 proofs (`14/14`), and Yul equivalence checks (`1,101,695` cases, `0` mismatches). External third-party human review is pending. Do not send real mainnet funds until an external report is published.

See [docs/adr/](docs/adr/README.md) for the frozen `v1-core` review boundary (`ADR-0001`), launch fee (`ADR-0002`), and maker remote signer rule (`ADR-0003`).

## Quick start

Contracts:

```bash
cd contracts
forge test
```

Cloudflare Worker relay:

```bash
cd rfq-relay
npm ci
npm run typecheck
npm test
npm run deploy:dry
```

Solver SDK:

```bash
cd solver-sdk
npm ci
npm run typecheck
npm test
npm run build
```

Maker bot (shadow mode, no key required):

```bash
python scripts/maker_bot.py --shadow --once
```

## Security and license

Report vulnerabilities to `security@ingot.fi`. See [SECURITY.md](SECURITY.md).

Licensed under the MIT License. See [LICENSE](LICENSE).
