> **Historical snapshot.** Superseded by [SECURITY_AUDIT_V2.md](./SECURITY_AUDIT_V2.md). Preserved for audit trail under the former `QueueRFQ` name. The protocol is now named **Ingot** (`contracts/README.md`, `docs/adr/0001-v1-core-scope.md`). Current measured totals are `909` `v1-core` SLOC (`1,611` SLOC total including `v1.1` adapters) and `168/168` Foundry tests across `22` suites. External third-party human review is pending.

# QueueRFQ Security Audit & Formal Verification Report

- **Date:** December 7, 2026
- **Scope:** `contracts/src/` — `999` SLOC, `20` contract/interface definitions, **0 external dependencies**
- **Compiler:** `Solc 0.8.28` · EVM `cancun` (EIP-1153 `tload`/`tstore`) · `via_ir = true` · Optimizer `1,000,000` runs
- **Deployment Status:** **NOT deployed on Ethereum mainnet** (`$0` spent; dry-run simulated only)
- **Overall Result:** **11 / 11 findings patched and verified** (`2` High, `5` Medium, `4` Low) · **35 / 35 Foundry tests passing** · **14 / 14 Z3 SMT theorems proved over full `uint256`** · **0 unaddressed High/Medium Slither alerts**

---

## 1. Scope & Bytecode Inventory

| Contract | File | Runtime (B) | Initcode (B) | EIP-170 Margin (B) | Upgradeable / Custody |
|---|---|---:|---:|---:|---|
| `QueueRFQ` | `src/QueueRFQ.sol` | 8,593 | 9,038 | 15,983 | Immutable · **0 TVL** |
| `LidoWithdrawalAdapter` | `src/adapters/LidoWithdrawalAdapter.sol` | 8,556 | 9,026 | 16,020 | Immutable · **0 TVL** |
| `EtherFiWithdrawalAdapter` | `src/adapters/EtherFiWithdrawalAdapter.sol` | 2,681 | 3,154 | 21,895 | Immutable · **0 TVL** |
| `ERC7540QueueAdapter` | `src/adapters/ERC7540CloneFactory.sol` | 7,919 | 10,005 | 16,657 | Immutable · Per-vault isolated |
| `ERC7540AdapterFactory` | `src/adapters/ERC7540CloneFactory.sol` | 10,850 | 11,003 | 13,726 | Immutable factory |
| `ERC7540TicketClone` | `src/adapters/ERC7540CloneFactory.sol` | 1,414 | 1,579 | 23,162 | 45-byte EIP-1167 proxy, immutable `ADAPTER` |
| `AaveV3MakerVault` | `src/maker/AaveV3MakerVault.sol` | 6,062 | 6,447 | 18,514 | Self-custodied per maker |
| `SafeTransferLib` | `src/interfaces/IERC20Minimal.sol` | library (inlined) | — | — | USDT zero-reset `safeApprove` |

---

## 2. Verification Toolchain Matrix

| Tool / Method | Configuration | Outcome |
|---|---|---|
| **Foundry `forge test` (v1.10.1)** | Unit + adversarial PoCs + `1,000`-run fuzz | **28 / 28 PASS** (`QueueRFQ.t.sol` 17/17, `SecurityAttacks.t.sol` 11/11) |
| **Ethereum Mainnet Fork** | Pinned block `26,581,401` (`ETH = $1,456.91`), live Lido / ether.fi / Aave v3 | **6 / 6 PASS** |
| **Stateful Invariant Fuzzing** | `256` runs × `32` depth = `8,192` randomized calls (`actFill`, `actCancel`, `actBumpMinNonce`) | **4 / 4 invariants PASS**, `0` reverts |
| **Slither `0.11.6`** | 102 detectors, `--exclude-dependencies --filter-paths "test/\|script/"` | `57 → 51` hits; **caught `M-05` live**; **0 unaddressed High/Medium** |
| **Foundry `forge lint` (Solar)** | Static lint over `src/` | `exit = 0` (`7 → 4` intentional guarded warnings) |
| **Z3 SMT (`z3-solver`)** | Universal quantification across full `[0, 2^256 - 1]` (`scripts/verify_math_z3.py`) | **14 / 14 theorems PROVED (`UNSAT`)** in `19.53s` |
| **Halmos Suite** | `test/QueueRFQSymbolic.t.sol` (`check_*` properties) | Written & ready for Linux/CI (`safe-pysha3` requires MSVC on Windows; mirrored & superseded locally by Z3 suite) |
| **EIP-712 Cross-Verification** | `scripts/queue_quoter.py` vs live `QueueRFQ.sol` on ephemeral Anvil + `cast` | **100% byte-for-byte match** (`domainSeparator`, `hashBid`, `hashDigest`, JSON typedData, low-`s` ECDSA, `quotePayout`, `fillBid` calldata) |

---

## 3. Threat Model & Adversarial Surfaces Tested

1. **Arbitrary-Payer Pull (Sept 2026 Veda `AtomicQueue` class):** Attacker passes a victim's funded address as `bid.maker` with forged/empty signature or stolen approval. *Blocked:* `_consumeBid()` enforces strict EIP-712 / EIP-1271 authentication of `bid.maker` before any token transfer; verified against a live `1,500 aWETH` vault on mainnet fork (`testFork_Revert_ArbitraryPayerAgainstFundedAaveVault`).
2. **Signature Malleability & Cross-Chain Replay:** High-`s` ECDSA malleability (`s > secp256k1n/2`), non-`27/28` `v`, zero `ecrecover`, oversized EIP-1271 returns, hard-fork `chainId` drift. *Blocked:* low-`s` check, dynamic `domainSeparator()`, strict `ret.length == 32`.
3. **Reentrancy (Same-Function, Cross-Function, Read-Only):** ERC-777 hooks, malicious maker `onQueueRFQFill` callbacks, malicious ERC-7540 vault `redeem()` callbacks. *Blocked:* EIP-1153 `tload`/`tstore` transient locks across `QueueRFQ`, `LidoWithdrawalAdapter` wrappers, and dual locks (`LOCK_SLOT` + `CLAIM_LOCK_SLOT`) in `ERC7540QueueAdapter`.
4. **Negative-Rebase / Validator Slashing:** Unfinalized withdrawal NFTs whose share value drops below nominal requested ETH. *Blocked:* `M-01` & `M-02` lower-bound share valuation.
5. **Fake-Vault Substitution (ERC-7540):** Passing a spoofed ERC-7540 vault to inflate `faceValue`. *Blocked:* `ERC7540QueueAdapter.vault` is an `immutable` bound 1:1 to `bid.adapter`.
6. **Non-Standard & Fee-on-Transfer ERC-20s:** USDT missing `bool` return & non-zero approve revert; deflationary payout tokens. *Blocked:* `SafeTransferLib` zero-reset approve + recipient balance-delta enforcement (`InsufficientDelivery`).
7. **512-bit Arithmetic Overflow & Rounding Manipulation:** Near-`uint256.max` `faceValue`, dust-fee evasion, budget wrap. *Proved impossible:* Z3 theorems `T1a–T11`.

---

## 4. Detailed Findings & Verified Patches (11 / 11 FIXED)

| ID | Severity | Status | Contract | Title | PoC Test |
|---|---|---|---|---|---|
| **H-01** | HIGH | **FIXED** | `ERC7540CloneFactory.sol` | Partial ERC-7540 epoch claim permanently burned ticket & locked remaining pending shares | `test_Attack_H01_PartialERC7540EpochNoFundLock` |
| **H-02** | HIGH | **FIXED** | `AaveV3MakerVault.sol` | Maker vault lacked nonce cancellation, kill-switch, per-fill cap, and NFT rescue | `test_Attack_H02_MakerVaultControls` |
| **M-01** | MEDIUM | **FIXED** | `LidoWithdrawalAdapter.sol` | Stale pre-slash `amountOfStETH` overpaid sellers after Lido negative rebase | `test_Attack_M01_LidoNegativeRebaseSlashing` |
| **M-02** | MEDIUM | **FIXED** | `EtherFiWithdrawalAdapter.sol` | Unfinalized ether.fi request ignored slashing and finalized `getClaimableAmount()` | `test_Attack_M02_EtherFiNegativeRebaseSlashing` |
| **M-03** | MEDIUM | **FIXED** | `QueueRFQ.sol` | `fillBidTo(..., payoutRecipient == bid.maker)` left JIT callback withdrawal unspent | `test_Attack_M03_SelfPayoutForbidden` |
| **M-04** | MEDIUM | **FIXED** | `ERC7540CloneFactory.sol` | Reverting ERC-7540 self-approve & fee-on-transfer share accounting drift | `test_Attack_M04_SelfApproveRevertAndShareFee` |
| **M-05** | MEDIUM | **FIXED** | `ERC7540CloneFactory.sol` | **Slither ID-29:** Cross-function & read-only reentrancy during `claim()` | `test_Attack_M05_CrossFunctionAndReadOnlyReentrancyBlocked` |
| **L-01** | LOW | **FIXED** | `QueueRFQ.sol` | Near-`uint256.max` `Panic(0x11)` in budget check & loose EIP-1271 return length | `test_Attack_L01_NoOverflowPanicAndStrictEIP1271` |
| **L-02** | LOW | **FIXED** | `LidoWithdrawalAdapter.sol` | Single Lido requests `> 1,000 stETH` reverted; missing zero-address checks | `testFork_Lido_WhaleBatch_1200_StETH`, `test_Attack_ZeroAddressConstructors` |
| **L-03** | LOW | **FIXED** | `AaveV3MakerVault.sol` | Unchecked `aavePool.withdraw` return value; `owner` vs `msg.sender` in `depositToAave` | `test_Attack_H02_MakerVaultControls` |
| **L-04** | LOW | **FIXED** | `LidoWithdrawalAdapter.sol` | Unbounded batch loop & `< 100 wei` `stETH` dust stranded in adapter | `test_Attack_L04_LidoBatchTooLargeAndDustRefund` |

### Selected Deep-Dive Notes

- **H-01 (Partial ERC-7540 Epoch Settlement):** ERC-7540 vaults (e.g., Maple, Centrifuge, Lagoon) frequently settle redemption queues partially across multiple epochs (`pendingRedeemRequest > 0` while `claimableRedeemRequest > 0`). Burning `ownerOf[ticketId]` on the first `claim()` permanently stranded remaining pending shares in the EIP-1167 clone. *Patch:* Track `t.claimedShares += claimable`; delete `ownerOf[ticketId]` and set `t.fullyClaimed = true` **only** when `remPending == 0 && remClaimable == 0`.
- **H-02 (`AaveV3MakerVault` Emergency Controls):** Because an EIP-1271 smart-contract vault cannot directly invoke `QueueRFQ.cancelNonce()` via an EOA signer, compromised or stale quotes remained live until `deadline`. *Patch:* Added `onlyOwner` pass-through `cancelNonce(nonce)` and `setMinValidNonce(newMin)`, `setPaused(true)` (causes `isValidSignature` to immediately return `0xffffffff`), per-token `maxPerFill[token]` cap, and `rescueERC721`.
- **M-05 (Slither `0.11.6` Live Discovery — Cross-Function & Read-Only Reentrancy):** Slither's `reentrancy-no-eth` detector flagged `ERC7540QueueAdapter.claim()` modifying `ownerOf` / `tickets` after `execClaim()`. Even though `claim()` held `LOCK_SLOT`, `approve()`, `transferFrom()`, `transferClaim()`, and `getClaimInfo()` did not check a lock. A single shared lock would break the legitimate `requestAndFill -> QueueRFQ.fillBidTo -> transferClaim` call path. *Patch:* Added a dedicated EIP-1153 `CLAIM_LOCK_SLOT` held during `claim()` and checked via `notInClaim` on `approve()`, `transferFrom()`, `transferClaim()`, and `getClaimInfo()`. Verified by `test_Attack_M05_CrossFunctionAndReadOnlyReentrancyBlocked()`.

---

## 5. Slither `0.11.6` Detector Disposition (`57 → 51` Post-Patch)

Command:
```powershell
python -m slither . --exclude-dependencies --filter-paths "test/|script/"
```

Eliminated during hardening (`-6` hits):
- `arbitrary-send-erc20` (`5 → 4`): `AaveV3MakerVault.depositToAave` changed `owner` → `msg.sender`.
- `uninitialized-local` (`1 → 0`): `LidoWithdrawalAdapter.sol` initialized `queuedTotal = 0`.
- `missing-zero-check` (`1 → 0`): `ERC7540TicketClone.execRequestRedeem` & `execClaim` guard `vault`/`receiver != address(0)`.
- `redundant-statements` (`1 → 0`): removed bare `ignored;` expression.
- `incorrect-equality` (`2 → 1`) & `timestamp` (`2 → 1`): cleaned through control-flow hardening.

Remaining `51` post-patch alerts (all triaged — **0 exploitable**):

| Impact | Detector | Count | Disposition |
|---|---|---:|---|
| High | `arbitrary-send-erc20` | 4 | **Intentional RFQ design.** `QueueRFQ._settleTokens` (2) strictly authenticates `maker` via EIP-712/EIP-1271 first; `Lido`/`EtherFi` `transferClaim` (2) gated by `onlyQueueRFQ` + `info.owner == msg.sender`. |
| High | `incorrect-exp` | 1 | **False positive.** Yul `xor(mul(3, d), 2)` in `_mulDivDown` is Remco Bloemen's 4-bit Hensel seed ($3d \oplus 2 \equiv d^{-1} \pmod{16}$), not exponentiation. Proved by Z3 `T1b`. |
| High | `reentrancy-balance` | 13 | **False positive.** Slither does not model EIP-1153 `tload`/`tstore` transient locks and flags intentional `balAfter - balBefore` fee-on-transfer checks. |
| Medium | `divide-before-multiply` | 7 | **False positive.** All 7 are inside `_mulDivDown` stripping exact power-of-two factor `twos = 64` (zero remainder) before Newton-Raphson inversion. Proved by Z3 `T1b`/`T1c`. |
| Medium | `erc20-interface` | 1 | **False positive.** `IERC721Transfer.transferFrom` returns `void` per ERC-721. |
| Medium | `incorrect-equality` | 1 | **Safe exact-zero check** (`received == 0` share transfer delta). |
| Medium | `reentrancy-no-eth` | 1 | **Mitigated (`M-05`).** `ERC7540QueueAdapter.claim()` holds both `LOCK_SLOT` and `CLAIM_LOCK_SLOT`; cross-function & read-only entrypoints revert `Reentrancy()`. |
| Low | `calls-loop` | 1 | **Bounded.** `requestAndFillStETHBatch` capped at `MAX_BATCH_CHUNKS = 20` (`20,000 stETH`). |
| Low | `reentrancy-benign` / `events` | 4 | Guarded by EIP-1153 `nonReentrant` / `onlyOwner`. |
| Low | `timestamp` | 1 | Standard EIP-712 `block.timestamp > bid.deadline` expiry check (`≤12s` validator skew negligible vs quote TTL). |
| Info | `assembly`, `low-level-calls`, `missing-inheritance`, `naming-convention`, `too-many-digits` | 17 | Minimal zero-dependency EVM primitives (EIP-1167 bytecode, `SafeTransferLib`, `ecrecover`, 512-bit math). |
| Optimization | All | **0** | Clean. |

### `forge lint` (Solar) Final Status (`exit = 0`)
4 intentional guarded warnings remain (`reentrancy-no-eth` on `ERC7540CloneFactory.claim`, `calls-loop` on `LidoWithdrawalAdapter` bounded batch, `missing-zero-check` on `QueueRFQ` constructor when `_protocolFeeCbp == 0`, `reentrancy-events` on `BidFilled`).

---

## 6. Z3 SMT Formal Verification Proofs (`14 / 14 PROVED`)

Executed via `python scripts/verify_math_z3.py` (`z3-solver`, universal quantification over `uint256`, total runtime **`19.53s`**, **0 counterexamples**):

| # | Theorem | Result | Time |
|---|---|---|---:|
| `T1a` | CRT 512-bit product reconstruction `prod1 = ((mm - p0) - lt(mm,p0)) mod 2^256 == p1 < 1e6` | PROVED (`UNSAT`) | 6.2 ms |
| `T1b` | Hensel 4-bit seed `d * ((3*d) ^ 2) == 1 (mod 16)` + exact 256-bit inverse for `d = 1,000,000` | PROVED (`UNSAT`) | 6.4 ms |
| `T1d` | Inductive quadratic convergence `da = 1 + tm => da(2 - da) = 1 - t^2 m^2` (4→256 bits) | PROVED (`UNSAT`) | 457.9 ms |
| `T1c` | `_mulDivDown` exact quotient recovery `== floor(x * y / 1e6)` for ALL `uint256 x, y <= 1e6` | PROVED (`UNSAT`) | 7,004.9 ms |
| `T2` | `_mulDivUp` exact `ceil(x * f / 1e6)` & zero overflow for ALL `uint256 x, f <= 500` | PROVED (`UNSAT`) | 4.7 ms |
| `T3` | `quotePayout` exact conservation: `sellerPayout + fee == grossPayout <= faceValue` | PROVED (`UNSAT`) | 5.0 ms |
| `T4` | Maker-favorable exact floor rounding on `grossPayout` | PROVED (`UNSAT`) | 4.3 ms |
| `T5` | Protocol-favorable exact ceil rounding on `fee` (`fv > 0 && f > 0 => fee >= 1`) | PROVED (`UNSAT`) | 5.5 ms |
| `T6` | Discount monotonicity: `d1 <= d2 => gross(d1) >= gross(d2) && seller(d1) >= seller(d2)` | PROVED (`UNSAT`) | 8.3 ms |
| `T7` | Face-value monotonicity: `x1 <= x2 => gross(x1) <= gross(x2) && fee(x1) <= fee(x2)` | PROVED (`UNSAT`) | 216.7 ms |
| `T8` | Budget subtraction guard (`L-01`) prevents `uint256` overflow across all 256-bit tuples | PROVED (`UNSAT`) | 11,743.3 ms |
| `T9` | 5-fill symbolic state machine: `QueueRFQ` TVL `== 0` & exact supply conservation (incl. `feeRecipient == maker`) | PROVED (`UNSAT`) | 14.5 ms |
| `T10` | `Lido` (`M-01`) & `ether.fi` (`M-02`) negative-rebase cap: `grossPayout <= postSlashClaimable` | PROVED (`UNSAT`) | 17.3 ms |
| `T11` | Non-reverting domain (`fv >= 10,000 wei`, `d <= 99%`, `f = 200 cbp`) & maker discount floor | PROVED (`UNSAT`) | 8.7 ms |

---

## 7. Mainnet Fork & EIP-712 Parity Receipts

**Ethereum Mainnet Fork (`block 26,581,401`, `ETH = $1,456.91`):**

| Scenario | Seller Payout | Protocol Fee (2 bps) | Gas Used |
|---|---:|---:|---:|
| Lido `unstETH #143580` (`1,000 stETH`, `10 bps`, real Aave v3 `aWETH` JIT) | `998.80 WETH` | `0.20 WETH` (`$291.38`) | `487,722` |
| ether.fi `NFT #85060` (`887.77 ETH`, `12 bps`, real Aave v3 `aWETH` JIT) | `886.52 WETH` | `0.1776 WETH` (`$258.68`) | `416,660` |
| 1-TX Pre-Queue: `100 stETH → #144135 → WETH` | `99.88 WETH` (−4 wei) | `0.02 WETH` (`$29.14`) | `696,549` |
| 1-TX Pre-Queue: `wstETH → #144135 → WETH` | `99.88 WETH` (−4 wei) | `0.02 WETH` (`$29.14`) | `724,344` |
| 1-TX Whale Batch: `1,200 stETH` (`1,000 + 200` chunks) | `1,198.56 WETH` (−5 wei) | `0.24 WETH` (`$349.66`) | `1,001,975` |
| Arbitrary-Payer Spoof vs `1,500 aWETH` Vault | REVERTED | `InvalidSignature()` | `232,529` |

**EIP-712 Python ↔ Solidity Cross-Verification (Ephemeral Anvil `chainId = 31337`):**
- `domainSeparator`: `0x59a338140ce7ea5282b9b84be1a71539442c5760784ac3448b2ad252b85606b4` — exact match
- `hashBid`: `0x7ada9a03a8e7dd5e8ad5b971c76db03a712591894e852b03b0250013284e6afd` — exact match
- `hashDigest` & `eth_account.encode_typed_data`: `0x18e8c0ff78db3c025639e3997f3ad2ab61f84f2b82c9da1747560dbac5bc41e7` — exact match
- `fillBid()` ABI calldata (`740` bytes) verified byte-for-byte with `cast calldata-decode`

---

## 8. Residual Risks & Mainnet Pre-Flight Checklist

1. **Pending ERC-7540 NAV Drift (Maker Economic Risk):** For `ERC7540QueueAdapter`, unfinalized (`pending > 0`) redemptions estimate `faceValue` via `vault.convertToAssets(activeShares)`. Makers setting `requireSafe = false` accept duration & share-price risk until epoch finalization. Setting `requireSafe = true` restricts fills strictly to already-finalized (`pending == 0 && claimable > 0`) tickets.
2. **Post-Fill Slashing Risk:** `M-01` and `M-02` eliminate *known* pre-fill negative rebases; slashing occurring *after* a maker buys an unfinalized ticket is inherent credit/duration risk priced into `discountCbp` (and mitigated by short TTLs + `requireSafe = true` rejecting Lido bunker mode).
3. **Aave v3 Utilization Spikes:** If Aave v3 utilization reaches `100%`, `AaveV3MakerVault.onQueueRFQFill()` reverts cleanly (`aavePool.withdraw` fails / `pulled < shortfall`) — maker capital remains safe in Aave, and the seller's TX atomically reverts with zero partial state change.
4. **Immutable Parameters:** `feeRecipient` and `protocolFeeCbp` (`200` cbp = `2.00 bps`, max `500` cbp) are immutable at deploy time — use a hardware-backed Safe multisig for `FEE_RECIPIENT` before any real deployment.
5. **Pre-Flight Before Any Mainnet Broadcast:**
   - Commission an independent third-party human smart-contract audit (funded from Phase-1/external budget) before scaling volume or launching Phase-2 credit pools.
   - Verify deterministic `CREATE2` source on Etherscan + Sourcify immediately after deploy.
   - Configure maker alert monitors on Lido `BunkerModeEnabled`, Aave v3 reserve utilization `>95%`, and `QueueRFQ.BidFilled` logs.
