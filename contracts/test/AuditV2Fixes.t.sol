// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {LidoWithdrawalAdapter, ILidoWithdrawalQueue} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {ERC7540QueueAdapter, ERC7540TicketClone} from "../src/adapters/ERC7540CloneFactory.sol";
import {AaveV3MakerVault} from "../src/maker/AaveV3MakerVault.sol";
import {MockERC20, MockQueueAdapter, MockAavePool} from "./QueueRFQ.t.sol";

/// @dev Lagoon-v0-style ERC-7540 vault: epoch-keyed requests; `requestRedeem` first auto-claims any claimable
///      balance of `controller` with receiver == controller.
contract V2LagoonStyleVault is MockERC20 {
    address public immutable asset;
    uint256 public epoch = 1;
    uint256 public lastSettled;
    mapping(address => uint256) public lastRedeemRequestId;
    mapping(uint256 => mapping(address => uint256)) internal _req;

    constructor(address _asset) MockERC20("lagoonShare", 6) {
        asset = _asset;
    }

    function convertToAssets(uint256 shares) public pure returns (uint256) {
        return shares;
    }

    function pendingRedeemRequest(uint256 requestId, address controller) public view returns (uint256) {
        if (requestId == 0) requestId = lastRedeemRequestId[controller];
        return requestId > lastSettled ? _req[requestId][controller] : 0;
    }

    function claimableRedeemRequest(uint256 requestId, address controller) public view returns (uint256) {
        if (requestId == 0) requestId = lastRedeemRequestId[controller];
        return requestId <= lastSettled ? _req[requestId][controller] : 0;
    }

    function maxRedeem(address controller) public view returns (uint256) {
        return claimableRedeemRequest(0, controller);
    }

    function maxWithdraw(address controller) external view returns (uint256) {
        return convertToAssets(maxRedeem(controller));
    }

    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256) {
        require(owner == msg.sender, "OWNER");
        uint256 claimable = claimableRedeemRequest(0, controller);
        if (claimable > 0) _redeem(claimable, controller, controller);
        lastRedeemRequestId[controller] = epoch;
        _req[epoch][controller] += shares;
        balanceOf[owner] -= shares;
        return epoch;
    }

    function settle() external {
        lastSettled = epoch;
        epoch += 1;
    }

    function redeem(uint256 shares, address receiver, address controller) external returns (uint256) {
        require(msg.sender == controller, "CTRL");
        return _redeem(shares, receiver, controller);
    }

    function _redeem(uint256 shares, address receiver, address controller) internal returns (uint256 assets) {
        _req[lastRedeemRequestId[controller]][controller] -= shares;
        assets = shares;
        MockERC20(asset).mint(receiver, assets);
    }
}

/// @dev Centrifuge-style ERC-7540 vault: requestId always 0, redemption price locked at settlement,
///      `convertToAssets` tracks the live share price. Optional maxRedeem off-by-one rounding.
contract V2Req0Vault is MockERC20 {
    address public immutable asset;
    uint256 public livePriceWad = 1e18;
    bool public maxRedeemOffByOne;
    mapping(address => uint256) public pending;
    mapping(address => uint256) public claimableShares;
    mapping(address => uint256) public claimableAssets;

    constructor(address _asset) MockERC20("req0Share", 6) {
        asset = _asset;
    }

    function setLivePrice(uint256 p) external {
        livePriceWad = p;
    }

    function setMaxRedeemOffByOne(bool v) external {
        maxRedeemOffByOne = v;
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return (shares * livePriceWad) / 1e18;
    }

    function pendingRedeemRequest(uint256, address controller) external view returns (uint256) {
        return pending[controller];
    }

    function claimableRedeemRequest(uint256, address controller) external view returns (uint256) {
        return claimableShares[controller];
    }

    function maxRedeem(address controller) public view returns (uint256 m) {
        m = claimableShares[controller];
        if (maxRedeemOffByOne && m != 0) m -= 1;
    }

    function maxWithdraw(address controller) external view returns (uint256) {
        return claimableAssets[controller];
    }

    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256) {
        require(owner == msg.sender, "OWNER");
        balanceOf[owner] -= shares;
        pending[controller] += shares;
        return 0;
    }

    function settle(address controller) external {
        uint256 s = pending[controller];
        pending[controller] = 0;
        claimableShares[controller] += s;
        claimableAssets[controller] += (s * livePriceWad) / 1e18;
    }

    function redeem(uint256 shares, address receiver, address controller) external returns (uint256 assets) {
        require(msg.sender == controller, "CTRL");
        require(shares <= maxRedeem(controller), "EXCEEDS_MAX_REDEEM");
        assets = (claimableAssets[controller] * shares) / claimableShares[controller];
        claimableShares[controller] -= shares;
        claimableAssets[controller] -= assets;
        MockERC20(asset).mint(receiver, assets);
    }
}

contract V2StETH is MockERC20 {
    uint256 public rateWad = 1e18;

    constructor() MockERC20("stETH", 18) {}

    function setRate(uint256 r) external {
        rateWad = r;
    }

    function getPooledEthByShares(uint256 shares) external view returns (uint256) {
        return (shares * rateWad) / 1e18;
    }
}

/// @dev Mirrors Lido WithdrawalQueueBase: `amountOfStETH` is nominal; ETH claimable after finalization is
///      `shares * checkpoint.maxShareRate` when the batch was finalized at a discount.
contract V2LidoQueue {
    mapping(uint256 => ILidoWithdrawalQueue.WithdrawalRequestStatus) public statusOf;
    mapping(uint256 => address) public ownerOf;
    mapping(uint256 => uint256) public finalizedShareRateWad;
    bool public isBunkerModeActive;
    bool public isPaused;

    function setReq(uint256 id, address owner, uint256 stETHAmount, uint256 shares) external {
        ownerOf[id] = owner;
        statusOf[id] =
            ILidoWithdrawalQueue.WithdrawalRequestStatus(stETHAmount, shares, owner, block.timestamp, false, false);
    }

    function finalize(uint256 id, uint256 maxShareRateWad) external {
        statusOf[id].isFinalized = true;
        finalizedShareRateWad[id] = maxShareRateWad;
    }

    function getWithdrawalStatus(uint256[] calldata ids)
        external
        view
        returns (ILidoWithdrawalQueue.WithdrawalRequestStatus[] memory out)
    {
        out = new ILidoWithdrawalQueue.WithdrawalRequestStatus[](ids.length);
        for (uint256 i = 0; i < ids.length; i++) out[i] = statusOf[ids[i]];
    }

    function getLastCheckpointIndex() external pure returns (uint256) {
        return 1;
    }

    function findCheckpointHints(uint256[] calldata ids, uint256, uint256) external pure returns (uint256[] memory h) {
        h = new uint256[](ids.length);
        for (uint256 i = 0; i < ids.length; i++) h[i] = 1;
    }

    function getClaimableEther(uint256[] calldata ids, uint256[] calldata) external view returns (uint256[] memory out) {
        out = new uint256[](ids.length);
        for (uint256 i = 0; i < ids.length; i++) {
            ILidoWithdrawalQueue.WithdrawalRequestStatus memory s = statusOf[ids[i]];
            if (!s.isFinalized || s.isClaimed) continue;
            uint256 eth = s.amountOfStETH;
            uint256 discounted = (s.amountOfShares * finalizedShareRateWad[ids[i]]) / 1e18;
            out[i] = discounted < eth ? discounted : eth;
        }
    }

    function transferFrom(address from, address to, uint256 id) external {
        require(ownerOf[id] == from, "OWNER");
        ownerOf[id] = to;
        statusOf[id].owner = to;
    }
}

contract V2GasBurnMaker {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        assembly {
            invalid()
        }
    }
}

/// @dev Returns 288 KiB. Expanding that costs the callee about 193,500 gas, which fits inside the 200,000
///      stipend, so the return data really exists and the caller's 32-byte output window is what is tested.
contract V2ReturnBombMaker {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        assembly {
            return(0, 0x48000)
        }
    }
}

contract V2Drainer {
    function drain(QueueRFQ rfq, QueueRFQ.QueueBid calldata bid, bytes calldata sig, uint256 n) external {
        for (uint256 i = 1; i <= n; i++) {
            rfq.fillBid(bid, sig, i, 0, "");
        }
    }
}

/// @title AuditV2FixesTest
/// @notice Regression tests for the second audit. Each test replays the attack from the matching PoC
///         (`test_PoC_*` in the pre-patch tree) and PASSES only when the attack no longer works.
contract AuditV2FixesTest is TestBase {
    QueueRFQ internal rfq;
    MockERC20 internal weth;
    MockERC20 internal usdc;
    MockQueueAdapter internal adapter;
    MockAavePool internal aave;

    uint256 internal makerPk = 0xAA22;
    uint256 internal hotPk = 0xBEEF1;
    address internal maker;
    address internal seller = address(0x5E11);
    address internal attacker = address(0xBAD1);
    address internal feeRec = address(0xFEE1);

    function setUp() public {
        vm.warp(1_796_680_000);
        maker = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRec, 200);
        weth = new MockERC20("WETH", 18);
        usdc = new MockERC20("USDC", 6);
        adapter = new MockQueueAdapter(address(rfq));
        aave = new MockAavePool();
    }

    function _sign(uint256 pk, QueueRFQ.QueueBid memory b) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, rfq.hashDigest(b));
        return abi.encodePacked(r, s, v);
    }

    function _usdcBid(address qa, bool requireSafe, bool allowClaimable, uint32 discountCbp)
        internal
        view
        returns (QueueRFQ.QueueBid memory)
    {
        return QueueRFQ.QueueBid(
            maker, maker, qa, address(usdc), discountCbp, block.timestamp, 1e6, 2_000_000e6, 2_000_000e6,
            block.timestamp + 600, 1, requireSafe, allowClaimable, false
        );
    }

    /// @notice N-01: a third-party `requestRedeem(1, clone, attacker)` still pushes the settled assets into the
    ///         clone, but the ticket now values them and the owner sweeps them out through `claim`.
    function test_Fix_N01_AutoClaimedAssetsStayClaimable() public {
        V2LagoonStyleVault lv = new V2LagoonStyleVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(lv));

        lv.mint(seller, 1_000_000e6);
        vm.startPrank(seller);
        lv.approve(address(qa), 1_000_000e6);
        (uint256 tid, address clone) = qa.requestRedeemTicket(1_000_000e6);
        vm.stopPrank();

        usdc.mint(maker, 1_000_000e6);
        vm.prank(maker);
        usdc.approve(address(rfq), type(uint256).max);
        QueueRFQ.QueueBid memory bid = _usdcBid(address(qa), false, false, 1000);
        bytes memory sig = _sign(makerPk, bid);
        vm.prank(seller);
        rfq.fillBid(bid, sig, tid, 0, "");

        lv.settle();
        lv.mint(attacker, 1);
        vm.prank(attacker);
        lv.requestRedeem(1, clone, attacker);
        assertEq(usdc.balanceOf(clone), 1_000_000e6, "attack still moves the assets into the clone");

        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isClaimed, "ticket is not reported as claimed");
        assertTrue(ci.isClaimable && ci.isSafe, "cash in the clone is claimable and safe");
        assertEq(ci.faceValue, 1_000_000e6, "face still 1,000,000 USDC");

        // Only the ticket owner can reach the sweep
        vm.prank(attacker);
        vm.expectRevert(ERC7540QueueAdapter.NotAuthorized.selector);
        qa.claim(tid, attacker);
        vm.prank(attacker);
        vm.expectRevert(ERC7540TicketClone.OnlyAdapter.selector);
        ERC7540TicketClone(clone).sweep(address(usdc), attacker);

        vm.prank(maker);
        uint256 got = qa.claim(tid, maker);
        assertEq(got, 1_000_000e6, "maker recovers the full 1,000,000 USDC");
        assertEq(usdc.balanceOf(clone), 0, "nothing stranded");
        // R-02: a claim that only swept the clone never burns the ticket; it simply reads as claimed
        assertEq(qa.ownerOf(tid), maker, "sweep-only claim does not burn");
        assertTrue(qa.getClaimInfo(tid).isClaimed, "ticket reads as claimed once emptied");
        vm.prank(maker);
        vm.expectRevert(ERC7540QueueAdapter.NotClaimable.selector);
        qa.claim(tid, maker);
    }

    /// @notice N-01b: a vault whose maxRedeem is one share below claimableRedeemRequest no longer bricks claim().
    function test_Fix_N01b_RedeemRoundingFallsBackToMaxRedeem() public {
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        v.mint(seller, 500_000e6);
        vm.startPrank(seller);
        v.approve(address(qa), 500_000e6);
        (uint256 tid, address clone) = qa.requestRedeemTicket(500_000e6);
        vm.stopPrank();
        v.settle(clone);
        v.setMaxRedeemOffByOne(true);

        vm.prank(seller);
        uint256 got = qa.claim(tid, seller);
        assertEq(got, 500_000e6 - 1, "all but one share's worth claimed");
        assertEq(qa.ownerOf(tid), seller, "ticket kept alive for the 1-share remainder");
    }

    /// @notice N-02: a Lido request finalized at a discounted share rate is valued at claimable ether.
    function test_Fix_N02_LidoFinalizedDiscountUsesClaimableEther() public {
        V2StETH st = new V2StETH();
        V2LidoQueue lq = new V2LidoQueue();
        LidoWithdrawalAdapter la =
            new LidoWithdrawalAdapter(address(rfq), address(lq), address(weth), address(st), address(0x999));

        lq.setReq(10, seller, 1_000 ether, 1_000 ether);
        st.setRate(0.85e18);
        lq.finalize(10, 0.85e18);
        st.setRate(1e18);
        assertEq(la.getClaimInfo(10).faceValue, 850 ether, "face == claimable ether");

        weth.mint(maker, 1_000 ether);
        vm.prank(maker);
        weth.approve(address(rfq), type(uint256).max);
        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid(
            maker, maker, address(la), address(weth), 1000, 10, 1 ether, 1_000 ether, 1_000 ether,
            block.timestamp + 600, 1, true, true, false
        );
        bytes memory sig = _sign(makerPk, bid);
        vm.prank(seller);
        rfq.fillBid(bid, sig, 10, 0, "");
        assertEq(1_000 ether - weth.balanceOf(maker), 849.15 ether, "maker paid 849.15 WETH for 850 ETH");

        // An undiscounted finalized request is unchanged
        lq.setReq(11, seller, 100 ether, 100 ether);
        lq.finalize(11, 1.2e18);
        assertEq(la.getClaimInfo(11).faceValue, 100 ether, "nominal when not discounted");
    }

    /// @notice N-03: claimable ERC-7540 shares are valued at the settlement-locked amount.
    function test_Fix_N03_ClaimableValuedAtLockedAssets() public {
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        v.mint(seller, 1_000_000e6);
        vm.startPrank(seller);
        v.approve(address(qa), 1_000_000e6);
        (uint256 tid, address clone) = qa.requestRedeemTicket(1_000_000e6);
        vm.stopPrank();

        v.settle(clone);
        v.setLivePrice(1.05e18);
        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(ci.isSafe, "isSafe");
        assertEq(ci.faceValue, 1_000_000e6, "face == locked 1,000,000, not live 1,050,000");

        usdc.mint(maker, 1_100_000e6);
        vm.prank(maker);
        usdc.approve(address(rfq), type(uint256).max);
        QueueRFQ.QueueBid memory bid = _usdcBid(address(qa), true, true, 100);
        bytes memory sig = _sign(makerPk, bid);
        vm.prank(seller);
        rfq.fillBid(bid, sig, tid, 0, "");
        uint256 paid = 1_100_000e6 - usdc.balanceOf(maker);
        vm.prank(maker);
        uint256 got = qa.claim(tid, maker);
        assertEq(paid, 999_900e6, "maker paid 999,900 USDC");
        assertEq(got, 1_000_000e6, "and claims 1,000,000 USDC");

        // If the live price falls below the locked one, the lower value is used
        v.mint(seller, 1_000e6);
        vm.startPrank(seller);
        v.approve(address(qa), 1_000e6);
        (uint256 tid2, address clone2) = qa.requestRedeemTicket(1_000e6);
        vm.stopPrank();
        v.settle(clone2);
        v.setLivePrice(0.9e18);
        assertEq(qa.getClaimInfo(tid2).faceValue, 900e6, "min(live, locked)");
    }

    /// @notice N-04: the vault pays only for tickets from allow-listed adapters that landed at
    ///         `ticketRecipient`, inside an outflow cap; the quoting key is rotatable and holds no custody.
    function test_Fix_N04_MakerVaultBoundsALeakedSigner() public {
        AaveV3MakerVault mv = new AaveV3MakerVault(maker, address(rfq), address(aave));
        address hot = vm.addr(hotPk);
        weth.mint(maker, 500 ether);
        vm.startPrank(maker);
        weth.approve(address(mv), 500 ether);
        mv.depositToAave(address(weth), 500 ether);
        mv.setSigner(hot);
        mv.setMaxPerFill(address(weth), 1 ether);
        mv.setMaxPerPeriod(address(weth), 3 ether);
        mv.setAdapterAllowed(address(adapter), true);
        vm.stopPrank();

        // (a) attacker-controlled adapter: rejected
        V2Drainer drainer = new V2Drainer();
        MockQueueAdapter evil = new MockQueueAdapter(address(rfq));
        for (uint256 i = 1; i <= 100; i++) {
            evil.setClaim(i, ClaimInfo(address(drainer), address(weth), 1 ether, i, true, false, false));
            adapter.setClaim(i, ClaimInfo(address(drainer), address(weth), 1 ether, i, true, false, false));
        }
        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid(
            address(mv), attacker, address(evil), address(weth), 0, type(uint256).max, 1, 1 ether, 500 ether,
            block.timestamp + 600, 7, false, true, true
        );
        bytes memory sig = _sign(hotPk, bid); // leaked quoting key
        vm.expectRevert(AaveV3MakerVault.AdapterNotAllowed.selector);
        drainer.drain(rfq, bid, sig, 100);

        // (b) allow-listed adapter but the ticket is routed to the attacker: rejected
        bid.adapter = address(adapter);
        sig = _sign(hotPk, bid);
        vm.expectRevert(AaveV3MakerVault.TicketNotReceived.selector);
        drainer.drain(rfq, bid, sig, 100);

        // (c) honest routing: the loop stops at the period cap (3 fills of 1 WETH), all or nothing
        bid.recipient = maker;
        sig = _sign(hotPk, bid);
        vm.expectRevert(AaveV3MakerVault.PeriodCapExceeded.selector);
        drainer.drain(rfq, bid, sig, 100);
        drainer.drain(rfq, bid, sig, 3);
        assertEq(aave.supplied(address(weth), address(mv)), 497 ether, "outflow bounded by the period cap");
        assertEq(adapter.getClaimInfo(1).owner, maker, "and the vault owner received the tickets it paid for");

        // (d) the quoting key has no custody rights; the owner (custody) key no longer signs bids
        vm.prank(hot);
        vm.expectRevert(AaveV3MakerVault.OnlyOwner.selector);
        mv.withdrawFromAave(address(weth), 1 ether, attacker);
        {
            bytes32 digest = rfq.hashDigest(bid);
            bytes memory ownerSig = _sign(makerPk, bid);
            bytes memory signerSig = _sign(hotPk, bid);
            vm.prank(address(rfq));
            assertTrue(mv.isValidSignature(digest, signerSig) == bytes4(0x1626ba7e), "signer key accepted");
            vm.prank(address(rfq));
            assertTrue(mv.isValidSignature(digest, ownerSig) == bytes4(0xffffffff), "owner key rejected");
        }

        // (e) rotation kills every outstanding signature from the leaked key
        vm.prank(maker);
        mv.setSigner(maker);
        uint256 nextDay = 1_796_680_000 + 1 days; // literal: via-IR may cache `block.timestamp` across vm.warp
        vm.warp(nextDay);
        bid.deadline = nextDay + 600;
        adapter.setClaim(1, ClaimInfo(address(drainer), address(weth), 1 ether, 1, true, false, false));
        sig = _sign(hotPk, bid);
        vm.expectRevert(QueueRFQ.InvalidSignature.selector);
        drainer.drain(rfq, bid, sig, 1);

        // (f) two-step ownership
        address safe = address(0x5AFE);
        vm.prank(maker);
        mv.transferOwnership(safe);
        assertEq(mv.owner(), maker, "unchanged until accepted");
        vm.prank(attacker);
        vm.expectRevert(AaveV3MakerVault.NotPendingOwner.selector);
        mv.acceptOwnership();
        vm.prank(safe);
        mv.acceptOwnership();
        assertEq(mv.owner(), safe, "owner rotated");
        // R-07: roles that still named the previous owner move with ownership
        assertEq(mv.signer(), safe, "signer follows ownership");
        assertEq(mv.ticketRecipient(), safe, "ticket recipient follows ownership");
    }

    /// @notice N-05: a hostile EIP-1271 maker can no longer burn the taker's gas limit.
    function test_Fix_N05_EIP1271GasIsBounded() public {
        adapter.setClaim(1, ClaimInfo(seller, address(weth), 100 ether, 1, true, false, false));
        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid(
            address(new V2GasBurnMaker()), maker, address(adapter), address(weth), 1000, 10, 1 ether, 100 ether,
            100 ether, block.timestamp + 600, 1, true, true, false
        );

        uint256 g0 = gasleft();
        vm.prank(seller);
        try rfq.fillBid{gas: 10_000_000}(bid, hex"00", 1, 0, "") {
            revert("fill must fail");
        } catch (bytes memory err) {
            assertTrue(bytes4(err) == QueueRFQ.InvalidSignature.selector, "failed at the 1271 check");
        }
        uint256 burned = g0 - gasleft();
        emit log_named_uint("gas used with INVALID isValidSignature (10M limit)", burned);
        assertTrue(burned < 300_000, "bounded by EIP1271_GAS");

        bid.maker = address(new V2ReturnBombMaker());
        g0 = gasleft();
        vm.prank(seller);
        try rfq.fillBid{gas: 30_000_000}(bid, hex"00", 1, 0, "") {
            revert("fill must fail");
        } catch (bytes memory err) {
            assertTrue(bytes4(err) == QueueRFQ.InvalidSignature.selector, "failed at the 1271 check");
        }
        burned = g0 - gasleft();
        emit log_named_uint("gas used with 288 KiB return bomb (30M limit)", burned);
        assertTrue(burned < 300_000, "return data is never copied");
    }

    /// @notice N-06: the vault vouches for QueueRFQ only.
    function test_Fix_N06_VaultEIP1271OnlyForQueueRFQ() public {
        AaveV3MakerVault mv = new AaveV3MakerVault(maker, address(rfq), address(aave));
        bytes32 foreignDigest = keccak256("EIP-712 digest of some OTHER protocol, signed by the owner EOA for itself");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, foreignDigest);
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.prank(address(0xC0FFEE));
        assertTrue(mv.isValidSignature(foreignDigest, sig) == bytes4(0xffffffff), "rejected for other callers");
        vm.prank(address(rfq));
        assertTrue(mv.isValidSignature(foreignDigest, sig) == bytes4(0x1626ba7e), "still valid for QueueRFQ");
    }

    /// @notice N-07: a payout can no longer be routed into the singleton.
    function test_Fix_N07_PayoutToSingletonReverts() public {
        weth.mint(maker, 200 ether);
        vm.prank(maker);
        weth.approve(address(rfq), type(uint256).max);
        adapter.setClaim(1, ClaimInfo(seller, address(weth), 100 ether, 1, true, false, false));
        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid(
            maker, maker, address(adapter), address(weth), 1000, 10, 1 ether, 100 ether, 100 ether,
            block.timestamp + 600, 1, true, true, false
        );
        bytes memory sig = _sign(makerPk, bid);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidPayoutRecipient.selector);
        rfq.fillBidTo(bid, sig, 1, 0, address(rfq), "");
        assertEq(adapter.getClaimInfo(1).owner, seller, "ticket not moved");
        assertEq(weth.balanceOf(maker), 200 ether, "maker not charged");
    }

    /// @notice N-09: third-party dust pending on a settled ticket no longer flips isSafe or inflates face.
    function test_Fix_N09_ForeignPendingDustIgnored() public {
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        v.mint(seller, 1_000_000e6);
        vm.startPrank(seller);
        v.approve(address(qa), 1_000_000e6);
        (uint256 tid, address clone) = qa.requestRedeemTicket(1_000_000e6);
        vm.stopPrank();

        // While the ticket's own shares are pending, extra pending shares do NOT make it safe
        v.mint(attacker, 500e6 + 1);
        vm.prank(attacker);
        v.requestRedeem(500e6, clone, attacker);
        assertTrue(!qa.getClaimInfo(tid).isSafe, "own shares pending: unsafe");

        v.settle(clone);
        vm.prank(attacker);
        v.requestRedeem(1, clone, attacker);
        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(ci.isSafe, "settled ticket stays safe");
        assertEq(ci.faceValue, 1_000_500e6, "face = settled assets only; the pending wei is not priced");

        usdc.mint(maker, 1_100_000e6);
        vm.prank(maker);
        usdc.approve(address(rfq), type(uint256).max);
        QueueRFQ.QueueBid memory bid = _usdcBid(address(qa), true, true, 100);
        bytes memory sig = _sign(makerPk, bid);
        vm.prank(seller);
        rfq.fillBid(bid, sig, tid, 0, "");
        assertEq(qa.ownerOf(tid), maker, "requireSafe bid fills");
    }
}
