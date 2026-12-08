> **Patch status update (2026-12-07).** Preserved below is the original internal adversarial v2 audit snapshot written under the former `QueueRFQ` name. The protocol is now named **Ingot** (`docs/adr/0001-v1-core-scope.md`). All Solidity, formal (`Z-01`, `Z-02`), deploy (`N-13`), Maple (`N-10`), and post-review (`R-01..R-19`) fixes have since been applied directly into `contracts/src/` and verified (`168/168` Foundry tests across `22` suites, `14/14` Z3 proofs, `1,101,695` Yul cases, `0/10` Python PoC checks). See [findings_v2.json](./audit/findings_v2.json) for current per-finding status. External third-party human review is pending.

# QueueRFQ — Independent Security Audit v2

Date: 2026-12-07 · Reviewer role: hostile, independent · Status of code: **pre-launch, not deployed**

This is a second, adversarial review of the contracts, the off-chain quoter, the demo server, the Z3 script and the
prototype UI. It re-attacks every fix claimed in `SECURITY_AUDIT.md` (v1) and looks for what v1 missed.

| | |
|---|---|
| Contracts in scope | `QueueRFQ.sol`, `LidoWithdrawalAdapter.sol`, `EtherFiWithdrawalAdapter.sol`, `ERC7540CloneFactory.sol`, `AaveV3MakerVault.sol`, interfaces, `DeployQueueRFQ.s.sol` (999 SLOC, 0 dependencies) |
| Off-chain in scope | `scripts/queue_quoter.py`, `scripts/queue_demo_server.py`, `scripts/verify_math_z3.py`, `web/queue.html` |
| Machine-readable ledger | `contracts/audit/findings_v2.json` (served at `/api/audit`, rendered in the app's Security view) |
| Contract fixes | `contracts/audit/v2_fixes.patch` — **not applied to `contracts/src`**; verified on a clean copy |
| No transaction was broadcast. | Fork tests read mainnet state only. The only key used anywhere is public Anvil key #0. |

---

## 1. Executive verdict

**Do not deploy the current `contracts/src` to mainnet.** The pricing core is sound: conservation
(`seller + fee == gross <= face`), replay protection, signature checks and the reentrancy locks all held under attack.
The losses are at the edges, where the protocol trusts what a third-party queue reports about a ticket.

| Class | Items | What it means |
|---|---|---|
| **Ship blockers** | N-01 (High), N-02, N-03, N-04 (Medium), Z-01 (Medium, claim accuracy), P-07 | A maker can lose the full price of a ticket (N-01), or overpay by the size of a slashing discount (N-02) or of post-settlement price drift (N-03). A leaked quoting key empties a maker vault (N-04). The "bit-exact Yul proof" claim is not what the script proves (Z-01). The demo signing endpoint must never face the internet (P-07). |
| **Pre-mainnet** | N-05 … N-09, N-13, N-14, N-10, Z-02 | Griefing and honesty issues: gas burn through EIP-1271, a vault that vouches for foreign digests, an unenforced "zero TVL" statement, an ether.fi `requireSafe` that checks nothing, a one-wei `isSafe` flip, a deploy script with no assertions, bids that are free options around oracle reports, a compatibility claim for Maple that is false, three vacuous theorems. |
| **Polish** | N-11, N-12 | Event spoofing guidance for indexers; a wstETH batch path. |
| **Already fixed in this pass** | P-01 … P-06, P-08 … P-11 | The Python layer and the prototype UI were patched in place and re-tested (10 of 10 checks vulnerable before, 0 of 10 after). |

Fixes for N-01 to N-09 are written, compiled and tested in `contracts/audit/v2_fixes.patch`. Applied to a clean copy
of the tree: **45 of 45 tests pass** (17 unit, 11 v1 attack, 9 new regression, the invariant suite, 7 mainnet-fork).
They change settlement-adjacent code, so they need their own external review before launch.

Two hypotheses were tested and **refuted**: an L-04 dust-refund revert (411,238 modelled batch calls, zero reverts) and
a Z3-versus-EVM division mismatch (all operands are non-negative).

---

## 2. Findings

Severity: impact × likelihood for a maker or seller using the system as documented. Status: **Open** = present in
the working tree today; **Fixed** / **Patched** = fixed in the working tree, with a regression test where one is
possible; **Refuted** = tested and not a bug.

### 2.1 Open

| ID | Severity | Layer | File:Line | Attack vector / bug | Concrete patch |
|---|---|---|---|---|---|
| **Z-01** | Medium | Formal | `scripts/verify_math_z3.py:50-83` | `yul_mul_div_down_bv`, the bit-vector model of the Yul `mulDiv`, is defined and never called. T1c proves the quotient over unbounded integers: the specification, not the 512-bit implementation. A direct bit-vector query returns `unknown`. | Say what is proved (integer model) and what is tested (1,101,695 differential cases, 0 mismatches). Keep the differential test in CI. Attempt the bit-precise proof with Halmos or Kontrol. |
| **N-14** | Low | Protocol | `QueueRFQ.sol:233-291` (design) | A signed bid is a free option. A seller who sees a slashing-bearing oracle report pending fills before it lands; M-01 caps face at the pre-report value. | Short deadlines; the relay enforces a maximum TTL and pauses the book around report submission (§5.6). |
| **Z-02** | Low | Formal | `verify_math_z3.py` (T1a, T9, T10) | T9 never updates the singleton balance (zero TVL holds by definition). T10 restates its assumption and omits the finalised branch where N-02 lives. T1a concludes one of its hypotheses. | Model the balance transitions; add the finalised branch; derive T1a from the Yul terms. |
| **N-10** | Info | Docs | `SECURITY_AUDIT.md` | Maple `syrupUSDC` is listed as covered by the generic adapter. Maple's pool is not ERC-7540 (`requestRedeem(uint256,address)`, no request id). | Remove the claim (done in the server). Write a Maple adapter before listing it. |
| **N-11** | Info | Solidity | `QueueRFQ.sol:278-290` | Anyone can fill a self-made bid through a fake adapter and emit `BidFilled` with any face value. | Indexers filter on a published adapter and token allow-list. |
| **N-12** | Info | Solidity | `LidoWithdrawalAdapter.sol:155-210` | The stETH entry point splits sizes above 1,000 stETH; the wstETH one does not. | Add `requestAndFillWstETHBatch`. |
| **N-13** | Info | Deploy | `DeployQueueRFQ.s.sol` | No post-deploy assertions. A wrong fee, recipient or dependency address is immutable. | Assert code at each external address and the fee and recipient after deployment; write a checked artefact. |
| **P-07** | Info | Design | `queue_demo_server.py` (`/api/quote`) | The endpoint signs any mainnet bid on request. It is safe only because the key is public Anvil key #0. | Never deploy it. The production relay stores maker-signed bids and holds no key (§5). |
| **R-14** | Info | Solidity | `ERC7540CloneFactory.sol` (`getClaimInfo`) | Found by the post-fix review. The N-09 rule compares claimable shares with the ticket's own remaining shares. After a vault-side auto-claim `claimedShares` does not move, so one foreign pending wei can still flip `isSafe` to false. Fail-safe: face is never overstated, and in that state the ticket is cash in the clone that its holder takes with one `claim()`. No deployed vault with the needed shape was found. | Accepted. A tolerance (ignore pending below 1 bp of settled value) would leave a real remainder unpaid to the seller. |
| **R-15** | Info | Solidity | `AaveV3MakerVault.sol` (`maxPerPeriod`) | Found by the post-fix review. A payout token with no cap set is uncapped (`0` = no limit, the same convention as `maxPerFill`). A leaked quoting key is then bounded only by the allow-list and ticket-delivery checks. | Accepted and documented: setting `maxPerPeriod` for every quoted token is a deployment step (§6, item 3). |

### 2.2 Fixed in `contracts/src` (found by this audit)

File and line numbers refer to the pre-patch tree, kept in `contracts/audit/prepatch/`.

| ID | Severity | Layer | File:Line | Attack vector / bug | Concrete patch |
|---|---|---|---|---|---|
| **N-01** | High | Solidity | `ERC7540CloneFactory.sol:30-50, 195-248` | On a vault that settles a controller's claimable balance inside `requestRedeem` (Lagoon v0 does), anyone calls `vault.requestRedeem(1, victimClone, attacker)`. The vault redeems the clone's shares **to the clone**. The clone has no way to move the asset, `claim()` reverts `NotClaimable`, and `getClaimInfo` reports the ticket as claimed. Cost to attacker: 1 wei of shares. Loss: the whole ticket. Variant N-01b: `maxRedeem` one share below `claimableRedeemRequest` makes `claim()` revert forever. | `ERC7540TicketClone.sweep(token, to)` (adapter only). `claim()` pays out the clone's asset balance and falls back to `redeem(maxRedeem)`. `getClaimInfo` counts that balance in face. |
| **N-02** | Medium | Solidity | `LidoWithdrawalAdapter.sol:107-112` | The M-01 cap applies only while a request is unfinalised. A request finalised below 1:1 keeps reporting nominal `amountOfStETH`. An `allowClaimable` bid pays on the nominal amount. | For finalised, unclaimed requests: `face = min(amountOfStETH, getClaimableEther(ids, findCheckpointHints(ids, 1, getLastCheckpointIndex()))[0])`. |
| **N-03** | Medium | Solidity | `ERC7540CloneFactory.sol:234-244` | ERC-7540 fixes the rate of claimable shares at settlement. The adapter values them with live `convertToAssets` and reports `isSafe = true`. When the share price rose after settlement, face is overstated and a `requireSafe` maker overpays. | Value claimable shares at `min(convertToAssets(claimable), vault.maxWithdraw(clone))`; if `maxWithdraw` is unreadable, `isSafe = false`. |
| **N-04** | Medium | Solidity | `AaveV3MakerVault.sol:36, 42, 136-149` | The EIP-1271 signer is the immutable owner, which also withdraws. A leaked quoting key is a total loss with no rotation. `maxPerFill` caps one fill, not one transaction: 100 looped fills pass a 1 WETH cap. The callback ignores `adapter` and `ticketId`, so it funds a fake adapter. | Rotatable `signer`, two-step `owner`, adapter allow-list, `getClaimInfo(ticketId).owner == ticketRecipient` inside the callback, `maxPerPeriod` on total outflow. |
| **N-05** | Low | Solidity | `QueueRFQ.sol:347-348` | The EIP-1271 staticcall forwards 63/64 of gas and copies unbounded return data. A hostile maker contract burns 9.88M of a 10M limit, or 17.4M with a 2 MiB return. | Assembly `staticcall` with a 200,000 gas stipend and a 32-byte output window (about 0.26M worst case). |
| **N-06** | Low | Solidity | `AaveV3MakerVault.sol:119-132` | `isValidSignature` approves any owner-signed digest for any caller. A signature made for another venue is a valid vault approval there. | Return `0xffffffff` unless `msg.sender == queueRFQ`. |
| **N-07** | Low | Solidity | `QueueRFQ.sol:208-218` | `fillBidTo(..., payoutRecipient = address(QueueRFQ))` leaves the payout in the singleton with no exit. "Zero TVL" is a property of the happy path, not an invariant; the invariant test's handler never routes a payout there. | Revert `InvalidPayoutRecipient` when `payoutRecipient == address(this)`. Describe the property as "no withdraw path, no protocol-controlled funds". |
| **N-08** | Low | Solidity | `EtherFiWithdrawalAdapter.sol:52-79` | `isSafe` mirrors `request.isValid`, which was already checked, so `requireSafe` is a no-op. A paused NFT or pool still reads safe. Admins can invalidate a request after the maker paid. | Fold `paused()` of the NFT and the pool into `isSafe`. Surface admin invalidation as maker risk. |
| **N-09** | Low | Solidity | `ERC7540CloneFactory.sol:229-248` | On vaults that aggregate requests per controller, a third party sends 1 wei of pending shares to a clone. `isSafe` flips to false and every `requireSafe` bid reverts. | Once the ticket's own shares are all claimable, treat extra pending as foreign: not unsafe, not in face. |

@@R_SECTION@@

### 2.4 Patched in this pass (off-chain)

| ID | Severity | Layer | File | Bug | Patch applied |
|---|---|---|---|---|---|
| P-01 | Medium | Python | `queue_demo_server.py`, `queue_quoter.py` | Wei went through `float`: 1000.000001 ETH was off by 61,440 wei and an exact `faceWei` was ignored, so `minSellerPayout` in the calldata was wrong. | `Decimal` and `int` end to end; exact `faceWei` wins. |
| P-02 | Medium | Python | `queue_demo_server.py` | Fail-open: on RPC errors the server served `ethUsd = 0`, hard-coded NAVs, `bunkerMode = false` and constant DEX spreads as data. | Fail closed (502). Unknown fields are `null`. Stale data is labelled. DEX quotes above 5% are outliers and never produce a savings figure. |
| P-03 | Medium | Infra | `queue_demo_server.py` | 20 concurrent requests made 280 upstream calls; any page could force refreshes cross-origin. | Single-flight refresh, forced-refresh rate limit, negative backoff, Origin and `Sec-Fetch-Site` checks. |
| P-04 | Medium | Infra | `queue_demo_server.py` | Slowloris: 30 half-open requests were never reaped. | 10 s socket timeout, 64-connection cap (503), body and upstream size caps. |
| P-06 | Medium | Infra | `queue_demo_server.py` | No security headers, no Host check (DNS rebinding), reflected input, RPC URL with key in logs. | CSP `default-src 'none'`, `nosniff`, `frame-ancestors 'none'`, Host allow-list (421), JSON-only POST (415), generic errors, URL redaction. |
| P-11 | Medium | Frontend | `web/queue.html` (prototype) | Eight `innerHTML` sinks fed by API strings on the origin that hosts the signer; `Number` for wei. | Rewritten: text nodes only, no inline script or style, strict CSP, `BigInt` for every amount. |
| P-05 | Low | Python | `queue_demo_server.py` | `NaN` and `Infinity` accepted and echoed as invalid JSON. | Rejected on input; `allow_nan=False` on output. |
| P-08 | Low | Python | `queue_demo_server.py` | `/api/audit` presented constants as live verification (25, 28 and 35 tests in different places). | Labelled as a static attestation; reads `contracts/audit/*.json`. |
| P-09 | Low | Python | `queue_demo_server.py` | ERC-7540 demo bid named the factory as adapter; healthy requests flagged as slashed; a 95% DEX quote shown as a 9,500 bps saving. | Adapter allow-list, rounding tolerance, outlier handling. |
| P-10 | Low | Python | `queue_quoter.py` | `assert` for validation, no checksum check, truthy booleans, an env key that silently replaced the demo key. | Explicit raises, EIP-55 check, strict types, `--allow-mainnet-signing` guard. |

### 2.5 Refuted

| ID | Hypothesis | Result |
|---|---|---|
| L-04R | stETH share rounding makes the batch dust refund exceed the adapter's balance and revert. | 411,238 modelled batch calls, zero reverts. At most 26 wei of dust stays per call. The v1 "zero dust" wording is true only on its 1:1 mock; reword it to "bounded dust". |
| Z-03 | Z3 `Int` division (Euclidean) differs from EVM division (truncating). | They differ only for negative operands; every operand is constrained non-negative. |

### 2.6 Re-attack of the v1 fixes

All 11 v1 attack tests still pass unchanged. Each fix was re-read against its claim.

| v1 | Holds? | What v1 left open |
|---|---|---|
| H-01 partial ERC-7540 claims | Yes | Assets pushed to the clone by the vault: **N-01**. |
| H-02 maker vault controls | Yes, as written | Controls belong to the same key that signs: **N-04**, **N-06**. |
| M-01 Lido negative rebase | Yes, while unfinalised | Finalised at a discount: **N-02**. |
| M-02 ether.fi negative rebase | Yes | `requireSafe` checks nothing: **N-08**. |
| M-03 self-payout forbidden | Yes | Payout to the singleton itself: **N-07**. |
| M-04 self-approve, share fee | Yes | — |
| M-05 cross-function reentrancy | Yes | The patch keeps `sweep` inside both `claim()` locks. |
| L-01 budget overflow, strict 1271 | Yes | Gas side of the same call: **N-05**. |
| L-02 batch above 1,000 stETH | Yes | wstETH has no batch: **N-12**. |
| L-03 Aave withdraw return | Yes | — |
| L-04 batch bound, dust refund | Yes | Dust is bounded, not zero (L-04R). |

### 2.7 MEV, griefing and economics

- **Sandwiching a seller:** not possible. Only the ticket owner can fill, the payout is a pure function of on-chain
  face and the signed discount, and `minSellerPayout` is exact.
- **Seller's option on the maker:** real (**N-14**). Mitigated off-chain by TTL and report-window pauses.
- **Cancel races:** a maker's `cancelNonce` can be front-run by a fill of the same bid. Inherent to RFQ; bounded by TTL.
- **Griefing takers and solvers:** **N-05** (gas), **N-09** (`isSafe` flip). Both fixed in the patch.
- **Griefing a ticket holder:** **N-01**. Fixed in the patch.
- **Donations to a clone:** after the patch a donation raises face and is paid out to whoever holds the ticket, so
  the donor only loses money. It can push face above a bid's `maxFaceValue`; the cost is the donated amount.
- **Spoofed volume:** **N-11**.

---

## 3. Proofs of concept

Solidity PoCs live in `contracts/test/AuditV2PoC.t.sol`. Each test **passes while the defect is present**.
Python PoCs live in `scripts/audit_v2/poc_python_layer.py` and print `VULNERABLE` or `FIXED` per check.

### N-01 (High) — one wei strands a 1,000,000 USDC ticket

```solidity
// test_PoC_N01_LagoonStyleAutoClaim_StrandsAssetsInClone
(uint256 tid, address clone) = qa.requestRedeemTicket(1_000_000e6);   // seller queues
rfq.fillBid(bid, sig, tid, 0, "");                                    // maker pays 999,000 USDC
lv.settle();                                                          // epoch settles: fully claimable

lv.mint(attacker, 1);
vm.prank(attacker);
lv.requestRedeem(1, clone, attacker);            // controller is caller-supplied, per ERC-7540

assertEq(usdc.balanceOf(clone), 1_000_000e6);    // vault auto-claimed INTO the clone
assertTrue(qa.getClaimInfo(tid).isClaimed);      // adapter: "already claimed", face 0
vm.prank(maker);
vm.expectRevert(ERC7540QueueAdapter.NotClaimable.selector);
qa.claim(tid, maker);                            // no sweep exists on clone or adapter
assertEq(usdc.balanceOf(maker), 1_000e6);        // maker: -999,000 USDC, permanently
```

### N-02 (Medium) — finalised at 0.85, sold at 1.00

```solidity
// test_PoC_N02_LidoFinalizedDiscount_NominalFaceOverpay
lq.setReq(10, seller, 1_000 ether, 1_000 ether);
st.setRate(0.85e18);                                  // slashing while pending
assertEq(la.getClaimInfo(10).faceValue, 850 ether);   // M-01 works here
lq.finalize(10, 0.85e18);                             // oracle finalises at the discounted rate
assertEq(lq.getClaimableEther(10), 850 ether);        // Lido will pay 850
assertEq(la.getClaimInfo(10).faceValue, 1_000 ether); // adapter says 1,000
rfq.fillBid(bid, sig, 10, 0, "");                     // allowClaimable = true, requireSafe = true
// maker paid 999 WETH for an NFT worth 850 ETH: -149 ETH
```

### N-03 (Medium) — `requireSafe` bid overpays by the post-settlement drift

```solidity
// test_PoC_N03_ClaimableValuedAtLivePrice_OverpayWithRequireSafe
v.settle(clone);                    // locks 1,000,000 USDC at price 1.00
v.setLivePrice(1.05e18);            // share price keeps accruing
assertEq(qa.getClaimInfo(tid).faceValue, 1_050_000e6);   // live rate, isSafe == true
assertEq(v.maxWithdraw(clone),          1_000_000e6);    // what the vault will pay
rfq.fillBid(bid, sig, tid, 0, "");  // 1 bp bid, requireSafe = true
assertEq(paid - qa.claim(tid, maker), 49_895e6);         // maker loss on a "safe" ticket
```

### N-04 (Medium) — a 1 WETH per-fill cap does not stop a 500 WETH loss

```solidity
// test_PoC_N04_MakerVaultCapIsNotABlastRadiusBound
mv.setMaxPerFill(address(weth), 1 ether);
// leaked quoting key signs: recipient = attacker, adapter = attacker's, discount 0, useCallback
drainer.drain(rfq, bid, sig, 100);                       // 100 fills, one transaction
assertEq(weth.balanceOf(address(drainer)), 99.98 ether); // through the 1 WETH cap
vm.prank(maker);                                         // the same key is the owner
mv.withdrawFromAave(address(weth), 400 ether, attacker); // and takes the rest
// transferOwnership / setSigner do not exist: no rotation, no recovery
```

### Z-01 (Medium) — the bit-exact proof does not exist

```text
$ python scripts/audit_v2/verify_yul_fidelity.py
(i)  EVM-exact Yul port vs exact floor/ceil: 1,101,695 cases in 10.7s
     prod1 == 0 branch: 602,384 | prod1 != 0 branch: 499,311 | expected-revert cases: 16,568
     mismatches: 0
(ii) verify_math_z3.yul_mul_div_down_bv on 1,695 concrete boundary vectors in 1.5s: mismatches 0
     referenced by run_all(): False  -> DEAD CODE: no theorem in the 14/14 suite quantifies over this model
(iii) universally quantified BitVec proof attempts of the Yul model (y <= 1e6):
     width  32: UNKNOWN (timeout)  (60.0s, limit 60s)
     width 256: UNKNOWN (timeout)  (129.2s, limit 120s)
```

The implementation is well tested and no mismatch was found. What is missing is the proof the v1 report claims.

### P-01 … P-06 (Medium, Python and infra)

```python
# P-01  float -> wei
q = srv.build_quote({"adapter": "lido", "faceAmount": 1000.000001, "useCallback": False})
int(q["payout"]["faceWei"]) - 1000_000001 * 10**12      # original: 61,440 wei off; patched: 0

# P-02  fail-open: every RPC call returns an error object
srv._http_json = err_http_json
srv.get_snapshot(force=True)   # original: ethUsd=0, bunkerMode=False, "cached" spreads; patched: raises -> HTTP 502

# P-03  stampede: 20 threads hit a cold cache
[threading.Thread(target=hit, args=(False,)) for _ in range(20)]   # original: 280 upstream calls; patched: 14
[hit(True) for _ in range(20)]                                     # ?force=1: original 280; patched 0

# P-04  slowloris: 30 sockets send half a header and wait 13 s
s.sendall(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Slow: ")   # original: 0/30 reaped; patched: 30/30

# P-06  DNS rebinding and reflection
http(port, "GET", "/api/health", headers={"Host": "attacker.example"})   # original: 200; patched: 421
http(port, "POST", "/api/quote", b'{"faceAmount": "<img src=x onerror=alert(1)>"}')  # original: reflected
```

```text
$ python scripts/audit_v2/poc_python_layer.py --target scripts/audit_v2/prepatch   ->  10 vulnerable / 10 checks
$ python scripts/audit_v2/poc_python_layer.py                                      ->   0 vulnerable / 10 checks
```

`scripts/audit_v2/prepatch/` holds the files as they were before this pass, for diffing and for this harness.

---

## 4. Contract fixes (`contracts/audit/v2_fixes.patch`)

The patch covers N-01, N-01b, N-02, N-03, N-04, N-05, N-06, N-07, N-08 and N-09, replaces the PoC file with
regression tests (`test/AuditV2Fixes.t.sol`: the same attacks, passing only when they fail), adds one fork test, and
gives the legacy mocks the ERC-7540 and Lido views the fixed adapters read.

```powershell
cd contracts; & "C:\Program Files\Git\usr\bin\patch.exe" -p1 -i audit/v2_fixes.patch
```

```powershell
cd contracts; forge test
```

Verified result on a clean copy: `45 tests passed, 0 failed` (38 without a network, 7 on a mainnet fork at block
26,581,401). The N-02 fix was checked against the real WithdrawalQueue: for finalised request 143,579 the adapter's
face equals `getClaimableEther`. All runtime sizes stay under the 24,576-byte limit (largest: `ERC7540QueueAdapter`
9,385 B, `LidoWithdrawalAdapter` 9,024 B, `AaveV3MakerVault` 8,763 B, `QueueRFQ` 8,559 B).

Core hunks:

```solidity
// N-01  ERC7540TicketClone
function sweep(address token, address to) external returns (uint256 amount) {
    if (msg.sender != ADAPTER) revert OnlyAdapter();
    if (token == address(0) || to == address(0)) revert ZeroAddress();
    amount = IERC20Minimal(token).balanceOf(address(this));
    if (amount != 0) token.safeTransfer(to, amount);
}

// N-01 / N-01b  ERC7540QueueAdapter.claim
uint256 stranded = IERC20Minimal(asset).balanceOf(t.clone);
if (claimable == 0 && stranded == 0) revert NotClaimable();
if (claimable != 0) {
    try ERC7540TicketClone(t.clone).execClaim(vault, claimable, receiver) returns (uint256 out) {
        assets = out;
    } catch {
        uint256 maxShares = IERC7540RedeemVault(vault).maxRedeem(t.clone);
        if (maxShares == 0 || maxShares >= claimable) revert NotClaimable();
        claimable = maxShares;
        assets = ERC7540TicketClone(t.clone).execClaim(vault, claimable, receiver);
    }
    t.claimedShares += claimable;
}
if (stranded != 0) assets += ERC7540TicketClone(t.clone).sweep(asset, receiver);

// N-02  LidoWithdrawalAdapter.getClaimInfo
} else if (s.isFinalized && !s.isClaimed) {
    uint256[] memory hints = lidoQueue.findCheckpointHints(ids, 1, lidoQueue.getLastCheckpointIndex());
    uint256 claimable = lidoQueue.getClaimableEther(ids, hints)[0];
    if (claimable < face) face = claimable;
}

// N-03 / N-09  ERC7540QueueAdapter.getClaimInfo
claimableAssets = min(vault.convertToAssets(claimableShares), vault.maxWithdraw(clone));   // unreadable -> isSafe = false
uint256 own = t.totalShares > t.claimedShares ? t.totalShares - t.claimedShares : 0;
bool foreignPending = pendingShares != 0 && claimableShares >= own;      // not unsafe, not in face
faceValue = claimableAssets + (foreignPending ? 0 : convertToAssets(pendingShares)) + stranded;

// N-04  AaveV3MakerVault.onQueueRFQFill
if (!adapterAllowed[adapter]) revert AdapterNotAllowed();
if (IQueueAdapter(adapter).getClaimInfo(ticketId).owner != ticketRecipient) revert TicketNotReceived();
// ... rolling per-token cap: periodSpent + amountDue <= maxPerPeriod

// N-05  QueueRFQ._verifySignature
ok := staticcall(EIP1271_GAS, maker, add(cd, 0x20), mload(cd), 0x00, 0x20)   // 200,000 gas, 32 bytes out
ok := and(ok, eq(returndatasize(), 0x20))

// N-06  AaveV3MakerVault.isValidSignature
if (msg.sender != queueRFQ || paused || signature.length != 65) return 0xffffffff;

// N-07  QueueRFQ.fillBidTo
if (payoutRecipient == address(this)) revert InvalidPayoutRecipient();
```

Behaviour changes a maker or integrator must know:

1. `AaveV3MakerVault` pays nothing until its owner calls `setAdapterAllowed(adapter, true)`. `bid.recipient` must
   equal `ticketRecipient` (defaults to the owner). `signer` defaults to the owner; rotate it to a separate quoting key.
2. `maxPerPeriod` is a fixed one-day window per token. A leaked signer can spend at most one cap per window, on real
   tickets from allow-listed adapters, delivered to `ticketRecipient`.
3. `isValidSignature` on the vault answers `QueueRFQ` only. Off-chain checks must `eth_call` it with `from = QueueRFQ`.
4. An ERC-7540 ticket whose vault lacks `maxWithdraw` reports `isSafe = false` once claimable.
5. `EIP1271_GAS` is 200,000. Smart-account makers whose validation costs more cannot quote.

Not covered by the patch: N-10, N-11, N-12, N-13, N-14, Z-01, Z-02, P-07.

---

## 5. Production RFQ relay (Cloudflare Workers)

The relay is a public order book of maker-signed bids. **It holds no private key and no funds.** A compromised relay
can censor or serve a worse quote; it cannot forge a bid, and the client re-derives the payout and sets
`minSellerPayout` itself.

```
maker bot ──POST /v1/bids──▶ Worker (validate, verify) ──▶ Durable Object BidBook (one per adapter × token)
seller UI ──GET  /v1/quote──▶ Worker ──▶ BidBook.match() ──▶ eth_call fillBid simulation ──▶ best fillable bid
                                             ▲
Cron (1 min) + Queue: eth_getLogs(QueueRFQ) ─┘  BidFilled / NonceCancelled / MinNonceUpdated prune the book
D1: durable record (bids, fills, makers, cursor)        KV: adapter allow-list, /v1/queues snapshot
```

### 5.1 Interfaces

All `uint256` values are decimal strings. Addresses are EIP-55. Unknown fields are rejected. Bodies are capped at 4 KB.

**`POST /v1/bids`** — submit a signed bid

```json
{ "chainId": 1,
  "bid": { "maker": "0x…", "recipient": "0x…", "adapter": "0x…", "payoutToken": "0x…",
           "discountCbp": 1000, "maxQueuePos": "144200", "minFaceValue": "1000000000000000000",
           "maxFaceValue": "1000000000000000000000", "maxTotalFace": "2000000000000000000000",
           "deadline": 1796680600, "nonce": "1", "requireSafe": true, "allowClaimable": false, "useCallback": true },
  "signature": "0x…" }
```

`201 { "bidHash": "0x…", "status": "live", "expiresAt": 1796680600 }` ·
`400` schema · `401` signature · `403` maker not admitted · `409` duplicate or nonce dead · `422` adapter or token not
listed, TTL out of range, unfunded · `429` rate.

Checks, in order: schema → maker admitted and active → adapter and payout token on the allow-list → `now + 15 s <
deadline <= now + 300 s` → recompute the EIP-712 hash → signature (EOA: `ecrecover`, low-s, v ∈ {27, 28}; contract:
`eth_call isValidSignature` with `from = QueueRFQ`, gas 200,000) → on-chain `minValidNonce`, `isNonceCancelled`,
`filledFaceValue[hash] < maxTotalFace` → funding (balance and allowance for plain bids; a simulated callback for vault
bids) → per-maker live-bid cap.

**`DELETE /v1/bids/:hash`** — withdraw from the book

Header `X-Signature`: the maker's EIP-712 signature over `CancelBid(bytes32 bidHash,uint256 issuedAt)` in the relay's
own domain; `issuedAt` within 60 s; single use. `200 { "status": "cancelled", "onchain": false }`.
This stops the relay serving the bid. It does not invalidate the signature: a copy already handed to a seller stays
fillable until `deadline` unless the maker calls `cancelNonce` on chain. The response says so.

**`GET /v1/quote?adapter=0x…&ticketId=143580[&seller=0x…]`** — best fillable bid for one ticket

```json
{ "bidHash": "0x…", "bid": { … }, "signature": "0x…",
  "faceValue": "1000000000000000000000", "grossPayout": "999900000000000000000",
  "fee": "200000000000000000", "sellerPayout": "999700000000000000000",
  "minSellerPayout": "999700000000000000000",
  "call": { "to": "0xQueueRFQ", "data": "0xa2ecaf78…" },
  "blockNumber": 26582409, "validUntil": 1796680600, "simulated": true }
```

The worker reads `getClaimInfo(ticketId)` at the latest block, asks the `BidBook` for bids whose constraints the
ticket meets, sorts by `discountCbp`, simulates `fillBid` from `seller` for the best three and returns the first that
passes. `404` when nothing is fillable, with the reason of the best rejected bid. Liquid-token variant:
`?adapter=…&stETH=<wei>` returns `requestAndFillStETH` calldata.

**`GET /v1/queues`** — market snapshot

Per adapter: pending count and face, last finalised id, estimated wait, bunker or pause flags; DEX reference quotes;
Aave v3 base APR; block number and age. Served from KV (12 s TTL). On upstream failure: last good snapshot with
`"stale": true` for up to 5 minutes, then `503` with `Retry-After`. Never a fabricated number.

**`GET /v1/makers/:address/tickets?status=claimable`** — feed for the auto-claimer (§5.5).

### 5.2 D1 schema

```sql
CREATE TABLE makers (
  address        TEXT PRIMARY KEY,                       -- EIP-55
  label          TEXT,
  status         TEXT NOT NULL CHECK (status IN ('active','paused','revoked')),
  max_live_bids  INTEGER NOT NULL DEFAULT 200,
  fail_score     INTEGER NOT NULL DEFAULT 0,             -- bids that failed simulation
  created_at     INTEGER NOT NULL
);

CREATE TABLE bids (
  bid_hash        TEXT PRIMARY KEY,                      -- EIP-712 struct hash
  chain_id        INTEGER NOT NULL,
  maker           TEXT NOT NULL REFERENCES makers(address),
  recipient       TEXT NOT NULL,
  adapter         TEXT NOT NULL,
  payout_token    TEXT NOT NULL,
  discount_cbp    INTEGER NOT NULL CHECK (discount_cbp BETWEEN 0 AND 999999),
  max_queue_pos   TEXT NOT NULL,                         -- uint256 as decimal text
  min_face        TEXT NOT NULL,
  max_face        TEXT NOT NULL,
  max_total_face  TEXT NOT NULL,
  filled_face     TEXT NOT NULL DEFAULT '0',
  deadline        INTEGER NOT NULL,
  nonce           TEXT NOT NULL,
  require_safe    INTEGER NOT NULL,
  allow_claimable INTEGER NOT NULL,
  use_callback    INTEGER NOT NULL,
  signature       TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('live','filled','cancelled','expired','invalid')),
  received_at     INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX bids_book     ON bids (chain_id, adapter, payout_token, status, discount_cbp);
CREATE INDEX bids_maker    ON bids (maker, status);
CREATE INDEX bids_deadline ON bids (status, deadline);

CREATE TABLE fills (
  tx_hash TEXT NOT NULL, log_index INTEGER NOT NULL, block_number INTEGER NOT NULL, block_hash TEXT NOT NULL,
  bid_hash TEXT NOT NULL, maker TEXT NOT NULL, seller TEXT NOT NULL, payout_recipient TEXT NOT NULL,
  adapter TEXT NOT NULL, ticket_id TEXT NOT NULL, payout_token TEXT NOT NULL,
  face TEXT NOT NULL, gross TEXT NOT NULL, seller_payout TEXT NOT NULL, fee TEXT NOT NULL,
  PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX fills_maker ON fills (maker, block_number);

CREATE TABLE cursor (chain_id INTEGER PRIMARY KEY, last_block INTEGER NOT NULL, last_block_hash TEXT NOT NULL);
```

### 5.3 KV

| Key | Value | TTL |
|---|---|---|
| `cfg:adapters:{chainId}` | `[{ adapter, payoutToken, kind, enabled }]` — the published allow-list (also what indexers use, N-11) | none |
| `cfg:limits` | max TTL, per-maker caps, report-window schedule | none |
| `queues:{chainId}` | `/v1/queues` snapshot | 12 s |
| `queues:{chainId}:last_good` | last complete snapshot and its timestamp | 5 min |
| `maker:{address}` | cached `makers.status` | 60 s |

Rate limits use the Workers Rate Limiting binding (per IP on GET, per maker and per IP on writes), not KV counters.

### 5.4 Durable Objects

**`BidBook`** — id `{chainId}:{adapter}:{payoutToken}`. Single-threaded, so matching and budget updates are consistent.

```ts
interface BidBook {
  put(bid: StoredBid): Promise<{ status: "live" | "duplicate" | "rejected"; reason?: string }>;
  cancel(bidHash: Hex, by: Address): Promise<boolean>;
  match(q: { claim: ClaimInfo; ticketId: string; limit: number }): Promise<StoredBid[]>;  // constraint filter, best discount first
  onFill(bidHash: Hex, face: string, blockNumber: number): Promise<void>;                 // from the indexer
  onNonce(maker: Address, e: { kind: "cancel"; nonce: string } | { kind: "min"; value: string }): Promise<void>;
  pause(reason: "oracle-report" | "bunker" | "admin", untilMs: number): Promise<void>;    // N-14
  alarm(): Promise<void>;                                                                 // expire at next deadline
}
```

Storage (the object's SQLite): `live(bid_hash PRIMARY KEY, maker, discount_cbp, deadline, max_total_face, filled_face,
payload)` and `paused(reason, until)`. D1 is written after the object accepts a bid; the object is rebuilt from D1 on
cold start and then reconciled against the chain.

**`MakerGate`** — id maker address. Live-bid counter, write rate limiter, used cancel signatures (60 s), failure score.
A maker whose bids fail simulation repeatedly is paused automatically.

### 5.5 Maker auto-claimer daemon

Lido, ether.fi and the ERC-7540 adapter let only the ticket holder claim. The daemon therefore runs **with the maker,
not with the relay**.

```
every N blocks:
  tickets = GET /v1/makers/{recipient}/tickets?status=claimable        # cross-checked on chain, never trusted
  lido    -> getWithdrawalStatus(ids): finalized && !claimed
             hints = findCheckpointHints(ids, 1, getLastCheckpointIndex())
             WithdrawalQueue.claimWithdrawalsTo(ids, hints, RECIPIENT)  # batches of <= 50
  etherfi -> isFinalized(id) -> WithdrawRequestNFT.claimWithdraw(id)
  erc7540 -> getClaimInfo(id).isClaimable -> ERC7540QueueAdapter.claim(id, RECIPIENT)
  then   -> wrap ETH, AaveV3MakerVault.depositToAave (owner action; batched by the Safe)
```

| Concern | Control |
|---|---|
| Key | `ticketRecipient` is the maker's Safe. The daemon holds a role key (Zodiac Roles or equivalent) scoped to the three claim selectors above with the receiver pinned to the Safe. It cannot transfer a ticket or a token. The key is reached through a remote signer (`SIGNER_URL`), never an environment variable. |
| Liveness | Idempotent: reads chain state every loop. Alerts when a ticket has been claimable for more than 6 hours. |
| Cost | Gas ceiling per claim; skips when the claim is worth less than its gas. |
| Config | `RPC_URL`, `RELAY_URL`, `RECIPIENT`, `SIGNER_URL`, `MAX_FEE_GWEI`, `BATCH_SIZE`. |

### 5.6 Threat controls

| Threat | Control |
|---|---|
| Forged or altered bid | Hash recomputed, signature verified at submit and again by the contract. The relay cannot produce a valid bid. |
| Relay or database compromise | No keys, no funds. Impact is censorship or a worse quote; the client re-derives the payout and sets `minSellerPayout`. D1 writes come only from the worker's binding. |
| Stale or dead bids | Deadline alarm in `BidBook`; indexer prunes on `BidFilled`, `NonceCancelled`, `MinNonceUpdated`; `filledFaceValue` re-read before a quote. |
| Bids that revert on purpose | Every quote is simulated; failures raise the maker's `fail_score` and pause the maker. |
| Hostile EIP-1271 maker | `eth_call` with a 200,000 gas cap, matching the patched contract (N-05). |
| Oracle-report option (N-14) | TTL at most 300 s. The cron watches the Lido AccountingOracle; the book pauses from report submission until the next block after it lands, and on bunker mode. |
| Dishonest or failing RPC | `getClaimInfo` and simulations need agreement from two of three providers; otherwise `503`. No fallback values. |
| Reorg | Fills are final after 2 blocks. Bids pruned by a reorged fill are restored from D1. |
| Flooding | Rate Limiting binding, 4 KB bodies, per-maker live-bid cap, one Durable Object per market so one book cannot starve another. |
| Maker admission | Allow-list at launch (the "Request Maker Access" path). Removal is immediate through `maker:{address}`. |
| Cross-origin abuse | GET is public and cacheable. Writes need a maker signature, so CORS is not the control; `Origin` is still restricted to the app for browsers. |
| Privacy | No wallet address or ticket id in logs beyond 24 hours. Nothing personal in URLs except public on-chain identifiers. |
| Signing oracle (P-07) | The relay has no signing code path. `queue_demo_server.py` is a local demo and is not deployed. |

---

## 6. Launch checklist

**P0 — before any mainnet deployment**

1. Apply `audit/v2_fixes.patch`; run `forge test` (expect 45/45) and the Z3 and Python harnesses.
2. External audit of the patched contracts. The fixes touch claim, pricing and custody paths.
3. Decide the maker custody model: vault `owner` is a Safe, `signer` is a separate quoting key, `maxPerPeriod` set.
4. Correct the formal-verification claim (Z-01) everywhere it appears; add `verify_yul_fidelity.py` to CI.
5. Add post-deploy assertions and an explicit fee variable to `DeployQueueRFQ.s.sol` (N-13). Dry-run on a fork.
6. Publish the adapter and payout-token allow-list. Remove `syrupUSDC` from "supported" until a Maple adapter exists (N-10).
7. Keep `/api/quote` (demo signer) off any public host (P-07).

**P1 — before opening to users**

8. Build the relay (§5); load-test `BidBook`; run the indexer against a fork with reorgs.
9. Monitoring and alerts: Lido bunker mode, AccountingOracle reports, ether.fi pause, vault `paused`, relay staleness.
10. Guarded launch: allow-listed makers, small `maxTotalFace`, Lido adapter only; widen after two weeks without incident.
11. Bug bounty live before the guarded launch; incident runbook with the on-chain kill paths (`cancelNonce`, `setMinValidNonce`, vault `setPaused`).
12. Rewrite T9 and T10 so they can fail (Z-02). Reword "zero dust" and "zero TVL" (L-04R, N-07).
13. Set the brand and domain constants in `web/queue/core.js`; self-host the two font families; wire the access form to a real intake.
14. Legal review of the public copy, in particular the T-bill comparison and any savings figure.

**P2 — after launch**

15. wstETH batch entry point (N-12). 16. ether.fi ticket enumeration in the app. 17. Safe App manifest and
EIP-5792 batched approve-and-fill. 18. Bit-precise `mulDiv` proof (Halmos or Kontrol).

---

## 7. Reproduce

```powershell
cd contracts; forge test --no-match-contract Fork
```
Current tree: 38 pass without a network (17 unit, 11 v1 attack, the invariant suite, 9 PoC) and 6 more on a fork.
The 9 PoCs pass **because** the defects are present.

```powershell
python scripts/audit_v2/poc_python_layer.py
```
```powershell
python scripts/audit_v2/verify_yul_fidelity.py
```
```powershell
python scripts/audit_v2/steth_dust_model.py
```
```powershell
python scripts/verify_math_z3.py --json contracts/audit/z3_proofs.json
```

Limits of this review: no deployment exists, so nothing was tested against deployed bytecode. The Maple, Lagoon and
Centrifuge behaviours are modelled from their public interfaces and source, not exercised on a fork. The ether.fi
pause check (N-08) compiles and passes the existing fork test but has no pause scenario. Slither and other static
analysers were not re-run on the patched tree.
