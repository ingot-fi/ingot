# ADR-0002: Launch with immutable 200 cbp seller fee

- Status: Accepted
- Date: 2026-12-07

## Context

`QueueRFQ` is immutable with no admin role, no proxy, and no fee setter (`MAX_FEE_CBP = 500`, where `1 bp = 100 cbp`). Deploying at `0` cbp permanently fixes protocol revenue at zero for that singleton address, while redeploying later breaks solver integrations and EIP-712 domain separators.

## Decision

Set the default `PROTOCOL_FEE_CBP` in `contracts/script/DeployQueueRFQ.s.sol` to `200` (`2.00 bps`), deducted from seller proceeds (`ceil` rounding). Makers pay `0.00 bps`.

## Consequences

- Every fill enforces `sellerPayout + protocolFee == grossPayout <= faceValue` with exact 512-bit integer arithmetic.
- Makers quote zero-fee net discounts (`grossPayout`) with no fee accounting overhead.
- Changing the fee later requires deploying a new `QueueRFQ` singleton and migrating off-chain callers.
- Mainnet deployment requires a Safe multisig address for `FEE_RECIPIENT`.
