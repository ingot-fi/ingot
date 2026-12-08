# ADR-0003: Require remote HTTP signer for live mainnet quoting

- Status: Accepted
- Date: 2026-12-07

## Context

Passing a raw private key via `docker-compose.yml` environment variables exposes hot quoting keys in process listings, container inspect output, crash dumps, and orchestration backups. Internal adversarial review v2 (section 5.5) flagged raw environment keys as unacceptable for production maker desks.

## Decision

- Omit plaintext private-key environment variables from `maker-kit/docker-compose.yml`.
- Require `--signer-url` / `SIGNER_URL` (an external HTTPS EIP-712 signing service with optional `SIGNER_AUTH_TOKEN` bearer authentication) for live mainnet bidding in `scripts/maker_bot.py`.
- Keep `--shadow` as the default container mode (zero keys, zero on-chain writes).
- Gate `--unsafe-env-key` to non-mainnet chains (`chainId != 1`) for local integration tests.
- Provide `scripts/signer_proxy.py` as a zero-key policy proxy for Web3Signer (`eth_signTypedData_v4` and ETH1 REST) and AWS KMS (`ECC_SECG_P256K1`).

## Consequences

- Makers on Ethereum mainnet must run a remote signer (`Web3Signer`, `AWS KMS`, `Turnkey`, or equivalent HSM gateway) before switching from `--shadow` to `--live`.
- Hot quoting keys never reside in the quoting container's memory or environment.
- Local and testnet integration tests can still run without external KMS infrastructure.
