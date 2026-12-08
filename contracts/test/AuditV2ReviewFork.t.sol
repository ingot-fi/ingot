// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {IERC20Minimal} from "../src/interfaces/IERC20Minimal.sol";
import {LidoWithdrawalAdapter, ILidoWithdrawalQueue} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {EtherFiWithdrawalAdapter, IEtherFiWithdrawRequestNFT} from "../src/adapters/EtherFiWithdrawalAdapter.sol";

interface IR2WETH is IERC20Minimal {
    function deposit() external payable;
}

interface IR2RoleRegistry {
    function GUARDIAN_ROLE() external view returns (bytes32);
    function roleHolders(bytes32 role) external view returns (address[] memory);
    function hasRole(bytes32 role, address account) external view returns (bool);
}

/// @dev ether.fi `Pausable` + `PausableUntil` surface shared by the LiquidityPool and the WithdrawRequestNFT.
interface IR2EtherFiPausable {
    function roleRegistry() external view returns (address);
    function paused() external view returns (bool);
    function pausedUntil() external view returns (uint256);
    function pauseUntilDuration() external view returns (uint256);
    function pauseUntil() external;
}

interface IR2EtherFiLP is IR2EtherFiPausable {
    function deposit(address _referral) external payable returns (uint256);
}

interface IR2EtherFiNFT is IR2EtherFiPausable {
    function liquidityPool() external view returns (address);
    function ownerOf(uint256 tokenId) external view returns (address);
    function approve(address to, uint256 tokenId) external;
    function nextRequestId() external view returns (uint32);
    function requestWithdraw(uint96 amountOfEEth, uint96 shareOfEEth, address recipient) external returns (uint256);
}

interface IR2LidoWQ {
    function PAUSE_ROLE() external view returns (bytes32);
    function getRoleMember(bytes32 role, uint256 index) external view returns (address);
    function hasRole(bytes32 role, address account) external view returns (bool);
    function pauseFor(uint256 _duration) external;
    function isPaused() external view returns (bool);
    function isBunkerModeActive() external view returns (bool);
    function getResumeSinceTimestamp() external view returns (uint256);
    function getLastFinalizedRequestId() external view returns (uint256);
    function finalize(uint256 _lastRequestIdToBeFinalized, uint256 _maxShareRate) external payable;
    function ownerOf(uint256 tokenId) external view returns (address);
    function approve(address to, uint256 tokenId) external;
}

/// @dev Measures two consecutive `getClaimInfo` calls from inside one call frame: the first pays every cold
///      account and slot access (what QueueRFQ pays in a fill), the second is warm (what a maker callback that
///      re-reads the ticket pays). Low-level calls, so no ABI decoding of the struct is included.
contract R2GasMeter {
    function measure(address adapter, uint256 id) external view returns (uint256 cold, uint256 warm, bytes memory ret) {
        bytes memory cd = abi.encodeWithSignature("getClaimInfo(uint256)", id);
        bool ok;
        uint256 g = gasleft();
        (ok, ret) = adapter.staticcall(cd);
        cold = g - gasleft();
        require(ok, "getClaimInfo reverted");
        g = gasleft();
        (ok,) = adapter.staticcall(cd);
        warm = g - gasleft();
        require(ok, "getClaimInfo reverted (2)");
    }
}

/// @title AuditV2ReviewForkTest
/// @notice Mainnet-fork regression tests for the review fixes R-05 and R-06, pinned at the same block as
///         `MainnetFork.t.sol`. The pauses are triggered through the protocols' own entry points by the real
///         role holders read from the fork (ether.fi GUARDIAN_ROLE, Lido PAUSE_ROLE): no storage writes.
contract AuditV2ReviewForkTest is TestBase {
    uint256 internal constant FORK_BLOCK = 26_581_401;
    /// @dev Timestamp of FORK_BLOCK as a literal. With via_ir a local that holds the block timestamp can be
    ///      re-materialised as a fresh TIMESTAMP read after `vm.warp`, so every time below is derived from this
    ///      constant; it is tied to the fork by `setUp` and by the upstream `pausedUntil` / resume stamps.
    uint256 internal constant FORK_TS = 1_796_683_307;

    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant STETH = 0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84;
    address internal constant WSTETH = 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0;
    address internal constant LIDO_WQ = 0x889edC2eDab5f40e902b864aD4d7AdE8E412F9B1;
    address internal constant ETHERFI_WQ = 0x7d5706f6ef3F89B3951E23e557CDFBC3239D4E2c;
    address internal constant ETHERFI_ROLE_REGISTRY = 0x62247D29B4B9BECf4BB73E0c722cf6445cfC7cE9;

    uint256 internal constant LIVE_LIDO_NFT = 143_580; // 1,000.00 stETH, unfinalized at the pinned block
    uint256 internal constant LIVE_ETHERFI_NFT = 85_060; // 887.77 eETH, valid and unfinalized at the pinned block
    uint256 internal constant LIVE_LIDO_FINALIZED = 143_579; // last finalized request at the pinned block, unclaimed

    QueueRFQ internal rfq;
    LidoWithdrawalAdapter internal lidoAdapter;
    EtherFiWithdrawalAdapter internal etherFiAdapter;
    IR2EtherFiNFT internal nft = IR2EtherFiNFT(ETHERFI_WQ);
    IR2EtherFiLP internal lp;
    IR2LidoWQ internal wq = IR2LidoWQ(LIDO_WQ);

    uint256 internal makerPk = 0xB0B02;
    address internal maker;
    address internal ticketRecipient = address(0x7EC1F0);
    address internal feeRecipient = address(0xFEE2026);

    uint256 internal constant MAKER_FUNDS = 2_000 ether;

    function setUp() public {
        string memory rpc = vm.envOr("ETH_RPC_URL", string("https://ethereum-rpc.publicnode.com"));
        vm.createSelectFork(rpc, FORK_BLOCK);
        assertEq(block.timestamp, FORK_TS, "FORK_TS is the timestamp of the pinned block");

        maker = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRecipient, 200); // 2.00 bps
        lidoAdapter = new LidoWithdrawalAdapter(address(rfq), LIDO_WQ, WETH, STETH, WSTETH);
        etherFiAdapter = new EtherFiWithdrawalAdapter(address(rfq), ETHERFI_WQ, WETH);
        lp = IR2EtherFiLP(nft.liquidityPool());

        vm.deal(maker, MAKER_FUNDS);
        vm.startPrank(maker);
        IR2WETH(WETH).deposit{value: MAKER_FUNDS}();
        IERC20Minimal(WETH).approve(address(rfq), type(uint256).max);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ helpers

    function _sign(QueueRFQ.QueueBid memory bid) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, rfq.hashDigest(bid));
        return abi.encodePacked(r, s, v);
    }

    function _bid(address adapter, uint32 discountCbp, uint256 deadline, uint256 nonce)
        internal
        view
        returns (QueueRFQ.QueueBid memory)
    {
        return QueueRFQ.QueueBid({
            maker: maker,
            recipient: ticketRecipient,
            adapter: adapter,
            payoutToken: WETH,
            discountCbp: discountCbp,
            maxQueuePos: 200_000,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 1_000 ether,
            deadline: deadline,
            nonce: nonce,
            requireSafe: true,
            allowClaimable: false,
            useCallback: false
        });
    }

    /// @dev A real GUARDIAN_ROLE holder, read from the RoleRegistry both ether.fi contracts point at.
    function _etherFiGuardian() internal view returns (address guardian) {
        address registry = lp.roleRegistry();
        assertEq(registry, ETHERFI_ROLE_REGISTRY, "LiquidityPool role registry");
        assertEq(nft.roleRegistry(), ETHERFI_ROLE_REGISTRY, "WithdrawRequestNFT role registry");
        bytes32 role = IR2RoleRegistry(registry).GUARDIAN_ROLE();
        address[] memory holders = IR2RoleRegistry(registry).roleHolders(role);
        assertTrue(holders.length != 0, "GUARDIAN_ROLE has holders on mainnet");
        guardian = holders[0];
        assertTrue(IR2RoleRegistry(registry).hasRole(role, guardian), "holder really has GUARDIAN_ROLE");
    }

    function _wethState(address seller) internal view returns (uint256 m, uint256 s, uint256 f) {
        m = IERC20Minimal(WETH).balanceOf(maker);
        s = IERC20Minimal(WETH).balanceOf(seller);
        f = IERC20Minimal(WETH).balanceOf(feeRecipient);
    }

    /// @dev Shared body: guardian `pauseUntil()` on `target` (the pool or the NFT), then the full life cycle.
    function _etherFiTimedPause(IR2EtherFiPausable target, bool targetIsPool) internal {
        uint256 t0 = FORK_TS; // literal, see FORK_TS
        address seller = nft.ownerOf(LIVE_ETHERFI_NFT);
        ClaimInfo memory pre = etherFiAdapter.getClaimInfo(LIVE_ETHERFI_NFT);
        assertTrue(pre.isSafe && !pre.isClaimable && !pre.isClaimed, "live ticket: safe, unfinalized");
        assertEq(pre.owner, seller, "live ticket owner");
        {
            IEtherFiWithdrawRequestNFT.WithdrawRequest memory r =
                IEtherFiWithdrawRequestNFT(ETHERFI_WQ).getRequest(LIVE_ETHERFI_NFT);
            assertEq(pre.faceValue, uint256(r.amountOfEEth) - uint256(r.feeGwei) * 1e9, "face = requested eETH - fee");
        }

        // An outsider cannot pause: isSafe is not griefable through this path
        vm.prank(address(0xBAD1));
        try target.pauseUntil() {
            revert("outsider paused ether.fi");
        } catch {}
        assertTrue(etherFiAdapter.getClaimInfo(LIVE_ETHERFI_NFT).isSafe, "still safe after the outsider's attempt");

        // ---- the real guardian's timed pause
        address guardian = _etherFiGuardian();
        uint256 duration = target.pauseUntilDuration();
        if (duration == 0) duration = 8 hours; // PausableUntil.MIN_PAUSE_DURATION fallback
        vm.prank(guardian);
        target.pauseUntil();
        uint256 until = target.pausedUntil();
        assertEq(until, t0 + duration, "pausedUntil = now + pauseUntilDuration");
        assertTrue(!lp.paused() && !nft.paused(), "paused() stays false on both: only the timed flag moved");
        if (targetIsPool) {
            assertEq(nft.pausedUntil(), 0, "nft not paused-until");
        } else {
            assertEq(lp.pausedUntil(), 0, "pool not paused-until");
        }

        ClaimInfo memory mid = etherFiAdapter.getClaimInfo(LIVE_ETHERFI_NFT);
        assertTrue(!mid.isSafe, "timed pause -> isSafe false");
        assertEq(mid.faceValue, pre.faceValue, "face unchanged by the pause");
        assertEq(mid.owner, seller, "owner unchanged by the pause");
        assertTrue(!mid.isClaimable && !mid.isClaimed, "claim flags unchanged by the pause");

        // ---- requireSafe fill reverts UnsafeQueueState for the whole pause, boundary second included
        QueueRFQ.QueueBid memory bid = _bid(address(etherFiAdapter), 1200, until + 1 hours, 1);
        bytes memory sig = _sign(bid);
        (uint256 expGross, uint256 expFee, uint256 expOut) = rfq.quotePayout(pre.faceValue, 1200);
        (uint256 m0, uint256 s0, uint256 f0) = _wethState(seller);

        vm.prank(seller);
        nft.approve(address(etherFiAdapter), LIVE_ETHERFI_NFT);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(bid, sig, LIVE_ETHERFI_NFT, 0, "");

        vm.warp(until); // ether.fi: paused while pausedUntil >= block.timestamp
        assertTrue(!etherFiAdapter.getClaimInfo(LIVE_ETHERFI_NFT).isSafe, "boundary second: still unsafe");
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(bid, sig, LIVE_ETHERFI_NFT, 0, "");
        _assertUpstreamGate(targetIsPool, until, true);

        {
            (uint256 m1, uint256 s1, uint256 f1) = _wethState(seller);
            assertTrue(m1 == m0 && s1 == s0 && f1 == f0, "no WETH moved while paused");
            assertEq(nft.ownerOf(LIVE_ETHERFI_NFT), seller, "ticket still with the seller");
            assertEq(rfq.filledFaceValue(rfq.hashBid(bid)), 0, "bid budget untouched");
        }

        // ---- one second later the pause has lapsed and the SAME signed bid fills
        vm.warp(until + 1);
        _assertUpstreamGate(targetIsPool, until, false);
        ClaimInfo memory post = etherFiAdapter.getClaimInfo(LIVE_ETHERFI_NFT);
        assertTrue(post.isSafe, "pause lapsed -> safe again");
        assertEq(post.faceValue, pre.faceValue, "face unchanged after the pause");

        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, LIVE_ETHERFI_NFT, expOut, "");
        emit log_named_uint("ether.fi #85060 sellerPayout after the pause (wei)", paid);
        assertEq(paid, expOut, "exact seller payout");
        assertEq(fee, expFee, "exact fee");
        assertEq(paid + fee, expGross, "conservation");
        (uint256 m2, uint256 s2, uint256 f2) = _wethState(seller);
        assertEq(m0 - m2, expGross, "maker paid gross");
        assertEq(s2 - s0, expOut, "seller received payout");
        assertEq(f2 - f0, expFee, "fee recipient received fee");
        assertEq(nft.ownerOf(LIVE_ETHERFI_NFT), ticketRecipient, "ticket delivered to bid.recipient");
        assertEq(IERC20Minimal(WETH).balanceOf(address(rfq)), 0, "singleton holds nothing");
    }

    /// @dev Checks ether.fi's own `whenNotPaused` gate at the current (warped) time, so the adapter's comparison
    ///      is tied to what the protocol itself enforces: `expectPaused` -> ContractPausedUntil(until).
    function _assertUpstreamGate(bool pool, uint256 until, bool expectPaused) internal {
        bytes memory err;
        bool ok;
        if (pool) {
            vm.deal(address(this), 1 ether);
            try lp.deposit{value: 1 ether}(address(0)) {
                ok = true;
            } catch (bytes memory e) {
                err = e;
            }
        } else {
            // requestWithdraw is `onlyLiquidityPool whenNotPaused`: call it as the pool
            vm.prank(address(lp));
            try nft.requestWithdraw(1 ether, 1 ether, address(0xD00D)) {
                ok = true;
            } catch (bytes memory e) {
                err = e;
            }
        }
        if (expectPaused) {
            assertTrue(!ok, "upstream still paused");
            assertEq(
                keccak256(err),
                keccak256(abi.encodeWithSignature("ContractPausedUntil(uint256)", until)),
                "upstream reverts ContractPausedUntil(until)"
            );
        } else {
            assertTrue(ok, "upstream accepts the call again");
        }
    }

    // ------------------------------------------------------------------ R-05

    /// @notice R-05 (a), pool: a real guardian's `LiquidityPool.pauseUntil()` makes the ticket unsafe, the
    ///         `requireSafe` fill reverts UnsafeQueueState until the pause lapses, then fills at the exact price.
    function testFork_Fix_R05_GuardianPauseUntil_OnLiquidityPool_UnsafeThenFills() public {
        _etherFiTimedPause(IR2EtherFiPausable(address(lp)), true);
    }

    /// @notice R-05 (a), NFT: same with `WithdrawRequestNFT.pauseUntil()`.
    function testFork_Fix_R05_GuardianPauseUntil_OnWithdrawRequestNFT_UnsafeThenFills() public {
        _etherFiTimedPause(IR2EtherFiPausable(address(nft)), false);
    }

    /// @notice R-05: both pauses at once (pool first, then NFT, as in an incident), released at different times.
    ///         The ticket is unsafe until the LATER of the two lapses.
    function testFork_Fix_R05_GuardianPausesPoolThenNFT_UnsafeUntilBothLapse() public {
        uint256 t0 = FORK_TS;
        address guardian = _etherFiGuardian();
        vm.prank(guardian);
        lp.pauseUntil();
        uint256 poolUntil = lp.pausedUntil();
        assertTrue(!etherFiAdapter.getClaimInfo(LIVE_ETHERFI_NFT).isSafe, "pool paused -> unsafe");

        vm.warp(t0 + 1 hours);
        vm.prank(guardian);
        nft.pauseUntil(); // the cooldown is per contract, so the same guardian can pause both
        uint256 nftUntil = nft.pausedUntil();
        assertTrue(nftUntil > poolUntil, "nft pause ends later");
        assertTrue(!etherFiAdapter.getClaimInfo(LIVE_ETHERFI_NFT).isSafe, "both paused -> unsafe");

        vm.warp(poolUntil + 1);
        assertTrue(!etherFiAdapter.getClaimInfo(LIVE_ETHERFI_NFT).isSafe, "pool lapsed, nft still paused -> unsafe");
        vm.warp(nftUntil);
        assertTrue(!etherFiAdapter.getClaimInfo(LIVE_ETHERFI_NFT).isSafe, "nft boundary second -> unsafe");
        vm.warp(nftUntil + 1);
        assertTrue(etherFiAdapter.getClaimInfo(LIVE_ETHERFI_NFT).isSafe, "both lapsed -> safe");
    }

    // ------------------------------------------------------------------ R-06

    /// @notice R-06 (b): a real PAUSE_ROLE member's `pauseFor()` makes the Lido ticket unsafe (bunker mode is
    ///         off, so it is the new `isPaused()` term), the `requireSafe` fill reverts UnsafeQueueState until
    ///         the pause ends, then fills at the exact price.
    function testFork_Fix_R06_LidoPauseFor_UnsafeThenFills() public {
        uint256 t0 = FORK_TS; // literal, see FORK_TS
        address seller = wq.ownerOf(LIVE_LIDO_NFT);
        ClaimInfo memory pre = lidoAdapter.getClaimInfo(LIVE_LIDO_NFT);
        assertTrue(pre.isSafe && !pre.isClaimable && !pre.isClaimed, "live ticket: safe, unfinalized");
        assertEq(pre.faceValue, 1_000 ether, "1,000 stETH face");
        assertEq(pre.owner, seller, "live ticket owner");

        // An outsider cannot pause
        vm.prank(address(0xBAD1));
        try wq.pauseFor(6 days) {
            revert("outsider paused Lido");
        } catch {}
        assertTrue(!wq.isPaused(), "not paused by an outsider");

        bytes32 role = wq.PAUSE_ROLE();
        address pauser = wq.getRoleMember(role, 0);
        assertTrue(wq.hasRole(role, pauser), "real PAUSE_ROLE member");
        vm.prank(pauser);
        wq.pauseFor(6 days);
        assertTrue(wq.isPaused(), "queue paused");
        assertTrue(!wq.isBunkerModeActive(), "bunker mode is off: only the pause makes it unsafe");
        assertEq(wq.getResumeSinceTimestamp(), t0 + 6 days, "resumes 6 days later");

        ClaimInfo memory mid = lidoAdapter.getClaimInfo(LIVE_LIDO_NFT);
        assertTrue(!mid.isSafe, "paused -> isSafe false");
        assertEq(mid.faceValue, 1_000 ether, "face unchanged by the pause");
        assertEq(mid.owner, seller, "owner unchanged by the pause");
        assertTrue(!mid.isClaimable && !mid.isClaimed, "claim flags unchanged by the pause");

        // The reason a pause is unsafe: nobody can finalize (the resume check precedes the role check)
        vm.expectRevert(bytes4(keccak256("ResumedExpected()")));
        wq.finalize(LIVE_LIDO_NFT, 1e27);

        QueueRFQ.QueueBid memory bid = _bid(address(lidoAdapter), 1000, t0 + 7 days, 1);
        bytes memory sig = _sign(bid);
        (uint256 m0, uint256 s0, uint256 f0) = _wethState(seller);

        vm.prank(seller);
        wq.approve(address(lidoAdapter), LIVE_LIDO_NFT);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(bid, sig, LIVE_LIDO_NFT, 0, "");

        vm.warp(t0 + 6 days - 1); // last paused second: Lido is paused while now < resumeSince
        assertTrue(wq.isPaused(), "still paused in the last second");
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(bid, sig, LIVE_LIDO_NFT, 0, "");
        {
            (uint256 m1, uint256 s1, uint256 f1) = _wethState(seller);
            assertTrue(m1 == m0 && s1 == s0 && f1 == f0, "no WETH moved while paused");
            assertEq(wq.ownerOf(LIVE_LIDO_NFT), seller, "ticket still with the seller");
            assertEq(rfq.filledFaceValue(rfq.hashBid(bid)), 0, "bid budget untouched");
        }

        vm.warp(t0 + 6 days);
        assertTrue(!wq.isPaused(), "pause elapsed");
        ClaimInfo memory post = lidoAdapter.getClaimInfo(LIVE_LIDO_NFT);
        assertTrue(post.isSafe, "resumed -> safe again");
        assertEq(post.faceValue, 1_000 ether, "face unchanged after the pause");

        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, LIVE_LIDO_NFT, 998.8 ether, "");
        assertEq(paid, 998.8 ether, "exact 998.80 WETH to the seller");
        assertEq(fee, 0.2 ether, "exact 0.20 WETH fee");
        (uint256 m2, uint256 s2, uint256 f2) = _wethState(seller);
        assertEq(m0 - m2, 999 ether, "maker paid gross 999");
        assertEq(s2 - s0, 998.8 ether, "seller received payout");
        assertEq(f2 - f0, 0.2 ether, "fee recipient received fee");
        assertEq(wq.ownerOf(LIVE_LIDO_NFT), ticketRecipient, "ticket delivered to bid.recipient");
        assertEq(IERC20Minimal(WETH).balanceOf(address(rfq)), 0, "singleton holds nothing");
    }

    // ------------------------------------------------------------------ gas

    /// @dev Cost of one pause getter from fully cold state with a quarter of the adapter's stipend. `empty` is
    ///      the same call against an address without code, i.e. the caller-side overhead of a cold call.
    function _coldGetter(address target, string memory sig) internal view returns (uint256 used, uint256 empty) {
        bytes memory cd = abi.encodeWithSignature(sig);
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = target.staticcall{gas: 12_500}(cd);
        used = g - gasleft();
        assertTrue(ok && ret.length == 32, "getter answers 32 bytes inside 12,500 gas from cold");
        assertEq(abi.decode(ret, (uint256)), 0, "not paused at the pinned block");
        g = gasleft();
        (ok, ret) = address(0xC01DC01D).staticcall{gas: 12_500}(cd);
        empty = g - gasleft();
        assertTrue(ok && ret.length == 0, "calibration call");
    }

    function _reportGetter(string memory label, address target, string memory sig) internal {
        (uint256 used, uint256 empty) = _coldGetter(target, sig);
        emit log_named_uint(string.concat(label, ": cold call incl. caller overhead"), used);
        emit log_named_uint(string.concat(label, ": spent inside the callee (stipend use)"), used - empty);
        assertTrue(used - empty < 12_500, "4x headroom under the 50,000 stipend");
    }

    function testFork_R05_StipendHeadroom_NFT_paused() public {
        _reportGetter("WithdrawRequestNFT.paused()", ETHERFI_WQ, "paused()");
    }

    function testFork_R05_StipendHeadroom_NFT_pausedUntil() public {
        _reportGetter("WithdrawRequestNFT.pausedUntil()", ETHERFI_WQ, "pausedUntil()");
    }

    function testFork_R05_StipendHeadroom_Pool_paused() public {
        _reportGetter("LiquidityPool.paused()", address(lp), "paused()");
    }

    function testFork_R05_StipendHeadroom_Pool_pausedUntil() public {
        _reportGetter("LiquidityPool.pausedUntil()", address(lp), "pausedUntil()");
    }

    /// @notice Gas of `getClaimInfo` on the ether.fi adapter after R-05.
    function testFork_Gas_EtherFi_GetClaimInfo() public {
        R2GasMeter meter = new R2GasMeter();
        (uint256 cold, uint256 warm, bytes memory ret) = meter.measure(address(etherFiAdapter), LIVE_ETHERFI_NFT);
        ClaimInfo memory ci = abi.decode(ret, (ClaimInfo));
        emit log_named_uint("ether.fi getClaimInfo(85060) gas, first call in tx (cold)", cold);
        emit log_named_uint("ether.fi getClaimInfo(85060) gas, second call in tx (warm)", warm);
        assertTrue(ci.isSafe && !ci.isClaimable, "safe: all four getters were readable inside their stipends");
        assertTrue(cold < 100_000 && warm < cold, "getClaimInfo stays cheap");
    }

    /// @notice Gas of `getClaimInfo` on the Lido adapter after R-06, unfinalized ticket.
    function testFork_Gas_Lido_GetClaimInfo_Unfinalized() public {
        R2GasMeter meter = new R2GasMeter();
        (uint256 cold, uint256 warm, bytes memory ret) = meter.measure(address(lidoAdapter), LIVE_LIDO_NFT);
        ClaimInfo memory ci = abi.decode(ret, (ClaimInfo));
        emit log_named_uint("Lido getClaimInfo(143580, unfinalized) gas, first call in tx (cold)", cold);
        emit log_named_uint("Lido getClaimInfo(143580, unfinalized) gas, second call in tx (warm)", warm);
        assertTrue(ci.isSafe && !ci.isClaimable, "safe, unfinalized");
        assertTrue(cold < 100_000 && warm < cold, "getClaimInfo stays cheap");
    }

    /// @notice Gas of `getClaimInfo` on the Lido adapter after R-06, finalized and unclaimed ticket (N-02 path).
    function testFork_Gas_Lido_GetClaimInfo_Finalized() public {
        R2GasMeter meter = new R2GasMeter();
        (uint256 cold, uint256 warm, bytes memory ret) = meter.measure(address(lidoAdapter), LIVE_LIDO_FINALIZED);
        ClaimInfo memory ci = abi.decode(ret, (ClaimInfo));
        emit log_named_uint("Lido getClaimInfo(143579, finalized) gas, first call in tx (cold)", cold);
        emit log_named_uint("Lido getClaimInfo(143579, finalized) gas, second call in tx (warm)", warm);
        assertTrue(ci.isSafe && ci.isClaimable && !ci.isClaimed, "safe, finalized, unclaimed");
        assertEq(wq.getLastFinalizedRequestId(), LIVE_LIDO_FINALIZED, "the last finalized request at the pinned block");
        assertTrue(cold < 150_000 && warm < cold, "getClaimInfo stays cheap");
    }
}
