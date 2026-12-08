# ADR-0001: Freeze v1-core review and launch scope

- Status: Accepted
- Date: 2026-12-07

## Context

The repository holds both Ethereum staking withdrawal adapters (`Lido unstETH`, `ether.fi WithdrawRequestNFT`) and generalized clone-factory adapters (`ERC-7540`, Maple V2 Syrup). Including the clone factories in the initial review nearly doubles the audited Solidity footprint (`1,611` SLOC vs `909` SLOC).

## Decision

Split Solidity contracts into two release tiers.

`v1-core` (`909` SLOC, frozen for initial external review and default deploy):

- `contracts/src/QueueRFQ.sol`
- `contracts/src/adapters/LidoWithdrawalAdapter.sol`
- `contracts/src/adapters/EtherFiWithdrawalAdapter.sol`
- `contracts/src/maker/AaveV3MakerVault.sol`
- `contracts/src/interfaces/`

`v1.1` extensions (`702` SLOC, retained and tested in CI, excluded from `v1-core` deploy by default):

- `contracts/src/adapters/ERC7540CloneFactory.sol`
- `contracts/src/adapters/MapleSyrupAdapter.sol`

`contracts/script/DeployQueueRFQ.s.sol` deploys only `v1-core` unless `DEPLOY_EXTENSIONS=true` is set.

## Consequences

- Initial external review stays bounded to `909` SLOC with zero external dependencies.
- `v1.1` clone factories remain compiled and covered by Foundry unit, invariant, and fork tests without gating `v1-core` launch.
- Deploying `v1.1` later requires no migration of `QueueRFQ` because adapters are stateless and referenced per bid.
