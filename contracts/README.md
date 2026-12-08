# Ingot Solidity contracts (`QueueRFQ`)

Stateless, immutable, zero-dependency Solidity `0.8.28` RFQ protocol clearing asynchronous DeFi exit queues (`Lido unstETH`, `ether.fi WithdrawRequestNFT`, plus `v1.1` extension adapters for `ERC-7540` vaults and Maple V2 Syrup pools). The singleton has no withdraw path and holds no protocol-controlled funds.

Makers keep 100% of idle `WETH`/`USDC` earning yield inside Aave v3 via self-custodied `AaveV3MakerVault` contracts and unwind just-in-time inside `onQueueRFQFill()` only when a signed EIP-712 or EIP-1271 centi-basis-point (`cbp`, `1 bp = 100 cbp`) bid settles.

Status: Internal v1 and adversarial v2 reviews are complete and patched. External third-party human review is pending. Do not deploy to Ethereum mainnet with real funds before external sign-off. See [SECURITY_AUDIT_V2.md](./SECURITY_AUDIT_V2.md) and [docs/adr/0001-v1-core-scope.md](../docs/adr/0001-v1-core-scope.md).

## Highlights

- **Frozen `v1-core` scope:** `909` SLOC across `QueueRFQ.sol`, `LidoWithdrawalAdapter.sol`, `EtherFiWithdrawalAdapter.sol`, `AaveV3MakerVault.sol`, and `interfaces/`. Zero external dependencies. Default launch fee is `protocolFeeCbp = 200` (`2.00 bps` seller, `0.00 bps` maker; immutable `MAX_FEE_CBP = 500`).
- **`v1.1` extension adapters (`702` SLOC, total repo `1,611` SLOC):** `ERC7540CloneFactory.sol` (`294` SLOC) and `MapleSyrupAdapter.sol` (`408` SLOC). Deployed only when `DEPLOY_EXTENSIONS=true`.
- **`168 / 168` Foundry tests passing across `22` suites (`0` failed, `0` skipped):** `134` unit, fuzz, attack, review, accepted-risk, edge-case, and stateful invariant tests (`256` runs x `32` depth = `8,192` calls, `0` reverts) plus `34` pinned Ethereum mainnet fork tests.
- **Verification receipts:**
  - **Slither `0.11.6`:** zero unresolved High or Medium findings.
  - **Z3 SMT (`scripts/verify_math_z3.py`):** `14 / 14` theorems proved (`UNSAT`) on the integer model over `[0, 2^256 - 1]`.
  - **Yul equivalence (`scripts/audit_v2/verify_yul_fidelity.py`):** `1,101,695` cases against exact floor/ceil, `0` mismatches.
  - **Python regression (`scripts/audit_v2/poc_python_layer.py`):** `0` vulnerable across `10` checks.
  - **`forge lint`:** exit `0`.

## Contracts (`contracts/src/`)

| Contract | Tier | SLOC | Runtime Size | Purpose |
|---|---|---:|---:|---|
| `QueueRFQ.sol` | `v1-core` | `363` | `8,782 B` | Immutable stateless RFQ clearing singleton (EIP-712 `"Ingot"`, strict 32-byte EIP-1271 with 200k gas cap, EIP-1153 lock, 512-bit `_mulDivDown`/`_mulDivUp`, balance-delta check) |
| `adapters/LidoWithdrawalAdapter.sol` | `v1-core` | `198` | `9,186 B` | Secondary `unstETH` fills plus 1-TX `requestAndFillStETH`, `requestAndFillWstETH`, and `requestAndFillStETHBatch` (`MAX_BATCH_CHUNKS = 20`, dust refund, `M-01`/`N-02`/`R-06` guards) |
| `adapters/EtherFiWithdrawalAdapter.sol` | `v1-core` | `90` | `3,131 B` | `WithdrawRequestNFT` adapter (`M-02` slashing cap, finalized `getClaimableAmount()`, bounded 32-byte `paused()`/`pausedUntil()` checks across NFT, LP, and `eETH`) |
| `maker/AaveV3MakerVault.sol` | `v1-core` | `201` | `9,485 B` | Self-custodied `IERC1271` + `IQueueMakerCallback` vault with 2-step ownership, rotatable `signer`, adapter allow-list, `maxPerFill`, and linear-refill `maxPerPeriod` settled on cap updates |
| `interfaces/` | `v1-core` | `57` | n/a | `IERC20Minimal.sol` (`30`), `IQueueAdapter.sol` (`14`), `IQueueMakerCallback.sol` (`13`) |
| `adapters/ERC7540CloneFactory.sol` | `v1.1` | `294` | `13,621 B` factory / `10,026 B` adapter / `2,064 B` clone | Vault-pinned `ERC7540QueueAdapter` + `ERC7540AdapterFactory` + 45-byte EIP-1167 clones (`H-01`, `M-04`, `M-05`, `N-01`, `N-03`, `N-09`, `R-18`) |
| `adapters/MapleSyrupAdapter.sol` | `v1.1` | `408` | `17,071 B` factory / `13,204 B` adapter / `1,578 B` clone | Dedicated Maple V2 Syrup pool adapter (`syrupUSDC`, `syrupUSDT`, `syrupUSDG`) with 2-arg `requestRedeem`, push-payout sweep, manual redeem fallback, and health checks (`N-10`) |

## Dry-run addresses (`deployments/mainnet.dryrun.json`)

Simulated via `forge script script/DeployQueueRFQ.s.sol` with placeholder `FEE_RECIPIENT=0x000000000000000000000000000000000000FEE1`, `PROTOCOL_FEE_CBP=200`, salt `keccak256("Ingot.v1.mainnet")` (not deployed on mainnet, `$0` spent):

- `v1-core` dry-run (`6,599,475` gas): `QueueRFQ` `0xDC2D00E7afe13017F712E0fC4c3A7fE53566b7dd`, `LidoWithdrawalAdapter` `0x536def043e8f4C4D717e046EF9ca93E2d1330fF9`, `EtherFiWithdrawalAdapter` `0xA6af3908778121414EF29d0d0eA66CD5cE859502`.
- `DEPLOY_EXTENSIONS=true` dry-run (`16,163,082` gas): adds `ERC7540AdapterFactory` `0xe82Fe52cccAC590233A540893f15Ac857BC5456F` and `MapleSyrupAdapterFactory` `0xc46Dc6EbA0AEdB43b31511EeB8Ed33f7d1409a56`.

Final mainnet addresses depend on the production Safe `FEE_RECIPIENT`.

## Quick commands (PowerShell)

```powershell
# 1. Run full 168-test Foundry suite (unit, fuzz, attack, invariant, fork)
Set-Location contracts
forge test --summary

# 2. Run Slither static analysis
python -m slither . --exclude-dependencies --filter-paths "test/|script/"

# 3. Run Z3 proofs and Yul differential equivalence
Set-Location ..
python scripts/verify_math_z3.py
python scripts/audit_v2/verify_yul_fidelity.py --bv-timeout 0

# 4. Dry-run CREATE2 deployment (v1-core only; NO --broadcast, spends $0)
Set-Location contracts
$env:FEE_RECIPIENT = "0x000000000000000000000000000000000000FEE1"
$env:DEPLOY_EXTENSIONS = "false"
forge script script/DeployQueueRFQ.s.sol --rpc-url https://ethereum-rpc.publicnode.com

# 5. Launch the local demo UI (development only; never expose publicly)
Set-Location ..
python -u scripts/queue_demo_server.py --host 127.0.0.1 --port 8788
```
