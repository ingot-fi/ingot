# 12-minute Ingot maker security and integration review

- Audience: Quant desk engineers, solver teams, and Aave v3 liquidity providers evaluating Ingot (`QueueRFQ` and `AaveV3MakerVault`).
- Status: Pre-launch (not deployed on Ethereum mainnet). Internal v1 and adversarial v2 reviews are complete and patched. External third-party human review is pending before live mainnet funds.
- Scope freeze: See [ADR-0001](adr/0001-v1-core-scope.md). Frozen `v1-core` is `909` SLOC (`1,611` SLOC including `v1.1` extension adapters).

## 1. The architecture in four sentences

- `QueueRFQ` (`8,782 B` runtime, zero external dependencies, immutable, no owner, no upgrade proxy) settles atomic swaps between a seller's exit-queue claim ticket and a maker's signed EIP-712 or EIP-1271 discount bid.
- Makers pay `0.00 bps` fee. Sellers pay the immutable `2.00 bps` (`200 cbp`) protocol fee (`sellerPayout + fee == grossPayout <= faceValue`).
- The singleton has no withdraw path and holds no protocol-controlled funds. Keep 100% of idle `WETH`/`USDC` earning supply APR inside your own `AaveV3MakerVault` (only your Safe can withdraw). Only the exact shortfall pulls from Aave inside `onQueueRFQFill()` during an atomic fill.
- Either the ticket lands at your `ticketRecipient` and payment settles inside one Ethereum transaction, or the whole transaction reverts.

## 2. The four paths that move your funds

Read these first across `909` SLOC of frozen `v1-core`:

1. `QueueRFQ._consumeBid()` (`contracts/src/QueueRFQ.sol`). Verifies `bid.deadline`, `minValidNonce[maker]`, `isNonceCancelled[maker][nonce]`, subtraction-guarded cumulative budget `filledFaceValue[bHash]`, and EIP-712 low-`s` ECDSA or strict 32-byte EIP-1271 (`200k` gas cap, `N-05`). No token transfer runs unless `bid.maker` authorized `digest`.
2. `QueueRFQ._fillBid()`. Transfers the exit-queue ticket from `msg.sender` to `bid.recipient` before calling `onQueueRFQFill()`. `AaveV3MakerVault` asserts `adapterAllowed[adapter]` and `getClaimInfo(ticketId).owner == ticketRecipient` (`N-04`).
3. `AaveV3MakerVault.onQueueRFQFill()` (`contracts/src/maker/AaveV3MakerVault.sol`). Gated by `msg.sender == queueRFQ`, `!paused`, `adapterAllowed`, `ticketRecipient`, `maxPerFill[token]`, and linear-refill `maxPerPeriod[token]` (`setMaxPerPeriod` settles elapsed usage at the previous rate before updating the cap). Withdraws exact shortfall from Aave v3 (`pulled >= shortfall`) and grants bounded `safeApprove(queueRFQ, amountDue)`.
4. `QueueRFQ._settleTokens()`. Pulls `sellerPayout` directly to `payoutRecipient` (forbidding `address(0)`, `bid.maker`, and `address(QueueRFQ)`) and `fee` directly to `feeRecipient`, checking recipient balance deltas to reject fee-on-transfer tokens.

## 3. Hardened risk controls (internal v1 and v2 reviews)

| Threat | Defense |
|---|---|
| Arbitrary-payer pull | Strict EIP-712 (`"Ingot"`) or EIP-1271 signature check bound to `bid.maker` before any transfer. |
| Compromised hot quoting key | `owner` (Safe, two-step transfer) is separate from rotatable `signer`. Bounded by `maxPerFill`, linear-refill 24h `maxPerPeriod`, `adapterAllowed`, one-way signer `pause()`, `cancelNonce`, and owner `setMinValidNonce`. |
| Cross-protocol EIP-1271 replay | `AaveV3MakerVault.isValidSignature` returns `0xffffffff` unless `msg.sender == queueRFQ` (`N-06`). Off-chain `eth_call` checks must pass `from: queueRFQ`. |
| Pre-fill slashing or negative rebase | `LidoWithdrawalAdapter` caps unfinalized claims at `min(nominal, getPooledEthByShares)` (`M-01`) and finalized claims at `min(nominal, getClaimableEther)` (`N-02`). `EtherFiWithdrawalAdapter` uses `getClaimableAmount()` when finalized and `min(nominal, amountForShare) - fee` while pending (`M-02`), plus bounded 32-byte `paused()` and `pausedUntil()` checks (`N-08`, `R-05`, `R-19`). |
| Auto-claim stranding (`v1.1` adapters) | `ERC7540TicketClone.sweep()` and `MapleSyrupTicketClone.sweep()` recover assets pushed into clones plus `maxRedeem()` rounding fallback (`N-01`, `R-18`). |
| Reentrancy | EIP-1153 `tload`/`tstore` transient locks across `QueueRFQ`, `LidoWithdrawalAdapter`, `ERC7540QueueAdapter`, and `MapleSyrupAdapter`. |
| Free option around oracle reports | Short quote TTLs (`16` to `300` s enforced by `rfq-relay`), automatic relay book pauses during Lido `AccountingOracle` report windows (`N-14`), and signed `DELETE /v1/bids/:hash` cancels when `maker_bot.py` breakers trip. |

## 4. Residual risks every maker must price in

1. Post-fill slashing or upstream insolvency. Once you buy an unfinalized ticket, later slashing before finalization is your risk. Keep spot depeg circuit breakers enabled (`--max-depeg-bps 120`).
2. Duration variance. If Beacon exit queues lengthen from `3.5d` to `10d`, realized APR drops proportionally while ETH principal stays nominal unless slashed.
3. Aave v3 full utilization. If Aave liquidity is temporarily empty, `aavePool.withdraw` reverts atomically and your `aWETH`/`aUSDC` stays untouched.
4. Manual native ETH recycling. Lido and ether.fi settle in native `ETH`. `scripts/maker_bot.py` scans and prints finalized Lido request IDs, but does not execute claim transactions automatically. Run your own scoped Safe role or claim runner to execute `claimWithdrawals -> WETH.deposit -> AavePool.supply`.
5. Remote signer requirement. Per [ADR-0003](adr/0003-remote-maker-signer.md), `maker-kit/docker-compose.yml` does not accept plaintext private keys. Live mainnet quoting requires an external HTTP signer configured via `SIGNER_URL`.
6. Maple `syrupUSDC` adapter separation. Maple V2 is not ERC-7540 (`N-10`). Do not point `ERC7540QueueAdapter` at Maple pools; use the dedicated `MapleSyrupAdapter` (`v1.1` extension).

## 5. Recommended `$0`-risk pilot

1. Run shadow mode locally (no private key, no transactions, live mainnet circuit breakers and hypothetical quotes):
   ```bash
   python scripts/maker_bot.py --shadow --once --vault 0xYOUR_EIP55_VAULT_OR_SAFE --target-apr 12.0 --max-per-fill-eth 25 --max-eth 100
   ```
2. Verify source and tests independently:
   - `cd contracts && forge test --summary` (`168/168` across `22` suites, including `34` mainnet fork tests and `8,192` invariant calls)
   - `python scripts/verify_math_z3.py` (`14/14` integer model theorems proved)
   - `python scripts/audit_v2/verify_yul_fidelity.py --bv-timeout 0` (`1,101,695` cases, `0` mismatches)
   - `cd rfq-relay && npm run typecheck && npm test` (zero-key Cloudflare Worker relay)
   - Read [SECURITY_AUDIT_V2.md](../contracts/SECURITY_AUDIT_V2.md)
3. First live cap (only after external third-party review sign-off). Deploy `AaveV3MakerVault` with your Safe as `owner` and `ticketRecipient`, a separate KMS-backed signer behind `SIGNER_URL`, `adapterAllowed[lidoAdapter] = true`, `maxPerFill[WETH] = 10 ether`, `maxPerPeriod[WETH] = 50 ether`, and `ttl = 120s`.
