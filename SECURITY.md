# Security policy

## Reporting a vulnerability

Report suspected security vulnerabilities privately to `security@ingot.fi`. Do not open public GitHub issues for undisclosed vulnerabilities.

Include the affected contract or package path, reproduction steps, impact assessment, and any suggested fix. We acknowledge receipt within 48 hours and coordinate a private remediation timeline before public disclosure.

## Review status

Ingot contracts have completed internal v1 and adversarial v2 security reviews, Z3 formal verification (`14/14` properties proved), and Yul differential equivalence checks (`1,101,695` cases, `0` mismatches). External third-party human review is pending before live mainnet deployment.

Do not deploy to Ethereum mainnet with real funds until external review sign-off is published.

## Scope

In scope for frozen `v1-core` review (`docs/adr/0001-v1-core-scope.md`):

- `contracts/src/QueueRFQ.sol`
- `contracts/src/adapters/LidoWithdrawalAdapter.sol`
- `contracts/src/adapters/EtherFiWithdrawalAdapter.sol`
- `contracts/src/maker/AaveV3MakerVault.sol`
- `contracts/src/interfaces/`

Out of `v1-core` freeze (`v1.1` extension adapters):

- `contracts/src/adapters/ERC7540CloneFactory.sol`
- `contracts/src/adapters/MapleSyrupAdapter.sol`

Infrastructure and tooling:

- `rfq-relay/` (zero-key Cloudflare Worker quote relay; never holds signing keys)
- `solver-sdk/` (`@ingot-fi/solver-sdk` zero-trust quote verifier and calldata builder)
- `scripts/maker_bot.py` and `maker-kit/` (must use remote `SIGNER_URL` for live mainnet bids)
- `scripts/queue_demo_server.py` is strictly for local development and must never be exposed publicly.
