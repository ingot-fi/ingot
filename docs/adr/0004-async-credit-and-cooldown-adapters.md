# ADR-0004: Async credit and cooldown adapters for v1.1+

- Status: Proposed
- Date: 2026-12-08

## Context

Per ADR-0001, `v1-core` (`909` SLOC) freezes `QueueRFQ` and Ethereum staking withdrawal NFT adapters (`LidoWithdrawalAdapter` and `EtherFiWithdrawalAdapter`). Other high-value exit queues do not mint transferable ERC-721 claim tickets. Asynchronous `ERC-7540` vaults, Maple V2 Syrup credit pools, Ethena `sUSDe` 7-day cooldown silos, and EigenLayer withdrawal delays bind pending exits to `msg.sender` or `controller` addresses and must be supported without modifying `QueueRFQ`.

## Decision

Expand protocol coverage solely through standalone, stateless adapters implementing `IQueueAdapter` (`getClaimInfo`, `transferClaim`) bound to the existing `QueueRFQ` singleton via `bid.adapter`.

For non-transferable address-bound queues, isolate every withdrawal request inside its own `EIP-1167` minimal proxy clone controlled exclusively by an adapter pinned to one immutable target contract:

- **ERC-7540 vaults (implemented in `v1.1`).** `ERC7540QueueAdapter` (`contracts/src/adapters/ERC7540CloneFactory.sol`) pins one immutable `vault`, holds one request per `ERC7540TicketClone`, supports partial epoch settlements without burning remaining shares, sweeps auto-claimed assets, and guards claims with transient reentrancy locks.
- **Maple V2 Syrup pools (implemented in `v1.1`).** `MapleSyrupAdapter` (`contracts/src/adapters/MapleSyrupAdapter.sol`) assigns one `MapleSyrupTicketClone` per `requestRedeem`, exposes no `removeShares` or `removeSharesById` cancellation call, supports automatic push-payout sweeps and delegate manual withdrawals, and prices `faceValue` conservatively against `unrealizedLosses()` and `IMapleGlobals` pause state.
- **Ethena `sUSDe` 7-day cooldown silo (planned `v1.1+`).** Deploy one clone per `cooldownShares` or `cooldownAssets` call so each ticket holds a single non-cancelable `cooldownEnd` timestamp (`queuePosition = cooldownEnd`), flips `isClaimable` at maturity, sets `isSafe` false when cooldown or unstake is disabled, and routes `unstake` `USDe` directly to the current ticket owner.
- **EigenLayer withdrawal delays (planned `v1.1+`).** Deploy one clone per `queueWithdrawals` call recording the `withdrawalRoot` and claimable block (`queuePosition = startBlock + minWithdrawalDelayBlocks`), check slashing and pause state in `isSafe`, cap `faceValue` by post-slash withdrawable shares, and settle via `completeQueuedWithdrawal` to the current ticket owner.

Every `v1.1+` adapter must enforce four invariants before deployment:

1. Restrict `transferClaim` exclusively to the immutable `QueueRFQ` singleton.
2. Bind `target` vault or pool immutably at clone-adapter deployment to prevent fake-vault substitution.
3. Omit seller cancellation functions and arbitrary external calls from ticket clones.
4. Compute `faceValue` as the lower bound of claimable underlying after slashing, bad debt, or exit fees.

## Consequences

- `QueueRFQ` (`909` SLOC `v1-core`) never upgrades or migrates; makers opt into each new adapter explicitly through EIP-712 `bid.adapter` and `AaveV3MakerVault.setAdapterAllowed`.
- One `EIP-1167` clone per request adds minimal proxy deployment gas on entry (~45k-60k gas) in exchange for strict request isolation and non-cancelable maker settlement.
- Each planned cooldown adapter (`sUSDe`, EigenLayer) ships on its own external review and fork-test schedule without delaying `v1-core` or earlier `v1.1` adapters.
