// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {IERC20Minimal} from "../src/interfaces/IERC20Minimal.sol";
import {
    MapleSyrupAdapter,
    MapleSyrupAdapterFactory,
    MapleSyrupTicketClone
} from "../src/adapters/MapleSyrupAdapter.sol";
import {AaveV3MakerVault} from "../src/maker/AaveV3MakerVault.sol";

// ─────────────────────── Mocks mirroring Maple V2 exactly ─────────────────────

contract MockStable {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    bool public immutable noReturnBool; // true simulates USDT
    address public reenterTarget;
    bytes public reenterData;

    constructor(bool _noReturnBool) {
        noReturnBool = _noReturnBool;
    }

    function mint(address to, uint256 amt) external {
        balanceOf[to] += amt;
    }

    function setReenter(address target, bytes calldata data) external {
        reenterTarget = target;
        reenterData = data;
    }

    function approve(address spender, uint256 amt) external {
        allowance[msg.sender][spender] = amt;
        if (!noReturnBool) {
            assembly {
                mstore(0x00, 1)
                return(0x00, 0x20)
            }
        }
    }

    function transfer(address to, uint256 amt) external {
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
        if (reenterTarget != address(0)) {
            address t = reenterTarget;
            bytes memory d = reenterData;
            reenterTarget = address(0);
            (bool ok,) = t.call(d);
            require(ok, "reenter_failed");
        }
        if (!noReturnBool) {
            assembly {
                mstore(0x00, 1)
                return(0x00, 0x20)
            }
        }
    }

    function transferFrom(address from, address to, uint256 amt) external {
        uint256 allow = allowance[from][msg.sender];
        if (allow != type(uint256).max) allowance[from][msg.sender] = allow - amt;
        balanceOf[from] -= amt;
        balanceOf[to] += amt;
        if (!noReturnBool) {
            assembly {
                mstore(0x00, 1)
                return(0x00, 0x20)
            }
        }
    }
}

contract MockMapleGlobals {
    bool public protocolPaused;
    mapping(bytes4 => bool) public isFunctionPaused;
    bool public returnBomb;

    function setProtocolPaused(bool p) external {
        protocolPaused = p;
    }

    function setFunctionPaused(bytes4 sig, bool p) external {
        isFunctionPaused[sig] = p;
    }

    function setReturnBomb(bool b) external {
        returnBomb = b;
    }

    fallback() external {
        if (returnBomb) {
            assembly {
                return(0, 262144)
            }
        }
    }
}

contract MockMapleGlobalsBomb {
    fallback() external {
        assembly {
            // Attempt 256 KiB return bomb on protocolPaused()
            return(0, 262144)
        }
    }
}

contract MockMaplePoolManager {
    address public withdrawalManager;
    address public globals;
    bool public active = true;

    constructor(address _globals) {
        globals = _globals;
    }

    function setWithdrawalManager(address wm) external {
        withdrawalManager = wm;
    }

    function setActive(bool a) external {
        active = a;
    }

    function setGlobals(address g) external {
        globals = g;
    }
}

contract MockMapleWithdrawalManager {
    struct Req {
        address owner;
        uint256 shares;
    }

    address public immutable pool;
    uint128 public nextRequestId = 1;
    uint128 public lastRequestId;
    mapping(uint256 => Req) public requests;
    mapping(address => uint256) public requestIds;
    mapping(address => uint256) public manualSharesAvailable;
    mapping(address => bool) public isManualWithdrawal;

    constructor(address _pool) {
        pool = _pool;
    }

    function queue() external view returns (uint128, uint128) {
        return (nextRequestId, lastRequestId);
    }

    function setManualWithdrawal(address owner_, bool manual_) external {
        isManualWithdrawal[owner_] = manual_;
    }

    function addRequest(address owner_, uint256 shares_) external returns (uint256 id) {
        require(msg.sender == pool, "only pool");
        id = ++lastRequestId;
        requests[id] = Req(owner_, shares_);
        requestIds[owner_] = id;
    }

    /// @notice Mirrors real MapleWithdrawalManager.processRedemptions (supports partial & manual).
    function processRequest(uint256 reqId, uint256 sharesToProcess) external {
        Req storage r = requests[reqId];
        require(r.owner != address(0) && sharesToProcess <= r.shares, "bad req");
        address owner_ = r.owner;
        r.shares -= sharesToProcess;
        if (r.shares == 0) {
            delete requests[reqId];
        }
        if (isManualWithdrawal[owner_]) {
            manualSharesAvailable[owner_] += sharesToProcess;
        } else {
            MockMaplePool(pool).pushRedeemPayout(owner_, sharesToProcess);
        }
    }

    /// @notice Mirrors onlyRedeemer `removeRequest` forcibly returning shares to clone.
    function forceRemoveRequest(uint256 reqId) external {
        Req memory r = requests[reqId];
        require(r.owner != address(0), "empty");
        delete requests[reqId];
        MockMaplePool(pool).transfer(r.owner, r.shares);
    }

    /// @notice Mirrors unprivileged `removeSharesById` (requires msg.sender == request_.owner).
    function removeSharesById(uint256 reqId, uint256 sharesToRemove) external {
        Req storage r = requests[reqId];
        require(r.owner == msg.sender, "WM:RSBI:NOT_OWNER");
        require(sharesToRemove <= r.shares, "insufficient");
        r.shares -= sharesToRemove;
        if (r.shares == 0) delete requests[reqId];
        MockMaplePool(pool).transfer(msg.sender, sharesToRemove);
    }

    function consumeManual(address owner_, uint256 shares_) external {
        require(msg.sender == pool, "only pool");
        require(manualSharesAvailable[owner_] >= shares_, "too many");
        manualSharesAvailable[owner_] -= shares_;
    }
}

contract MockMaplePool {
    address public immutable asset;
    address public immutable manager;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;
    uint256 public totalAssetsVal;
    uint256 public unrealizedLosses;
    uint256 public manualMaxRedeemCap = type(uint256).max;

    constructor(address _asset, address _manager) {
        asset = _asset;
        manager = _manager;
    }

    function mintShares(address to, uint256 shares, uint256 assetBacking) external {
        balanceOf[to] += shares;
        totalSupply += shares;
        totalAssetsVal += assetBacking;
    }

    function setUnrealizedLosses(uint256 loss) external {
        unrealizedLosses = loss;
    }

    function setManualMaxRedeemCap(uint256 cap) external {
        manualMaxRedeemCap = cap;
    }

    function approve(address spender, uint256 amt) external returns (bool) {
        allowance[msg.sender][spender] = amt;
        return true;
    }

    function transfer(address to, uint256 amt) external returns (bool) {
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
        return true;
    }

    function transferFrom(address from, address to, uint256 amt) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) allowance[from][msg.sender] = a - amt;
        balanceOf[from] -= amt;
        balanceOf[to] += amt;
        return true;
    }

    function convertToAssets(uint256 shares_) public view returns (uint256) {
        return totalSupply == 0 ? shares_ : (shares_ * totalAssetsVal) / totalSupply;
    }

    function convertToExitAssets(uint256 shares_) public view returns (uint256) {
        return totalSupply == 0 ? shares_ : (shares_ * (totalAssetsVal - unrealizedLosses)) / totalSupply;
    }

    function maxRedeem(address owner_) external view returns (uint256) {
        address wm = MockMaplePoolManager(manager).withdrawalManager();
        uint256 avail = MockMapleWithdrawalManager(wm).manualSharesAvailable(owner_);
        return avail < manualMaxRedeemCap ? avail : manualMaxRedeemCap;
    }

    /// @notice Mirrors MaplePool.sol:1094 — 2-arg requestRedeem requiring msg.sender == owner_ or allowance.
    function requestRedeem(uint256 shares_, address owner_) external returns (uint256 escrowed) {
        if (msg.sender != owner_) {
            allowance[owner_][msg.sender] -= shares_;
        }
        address wm = MockMaplePoolManager(manager).withdrawalManager();
        balanceOf[owner_] -= shares_;
        balanceOf[wm] += shares_;
        MockMapleWithdrawalManager(wm).addRequest(owner_, shares_);
        return shares_;
    }

    function pushRedeemPayout(address recipient, uint256 shares_) external {
        address wm = MockMaplePoolManager(manager).withdrawalManager();
        require(msg.sender == wm, "only wm");
        uint256 assetsOut = convertToExitAssets(shares_);
        balanceOf[wm] -= shares_;
        totalSupply -= shares_;
        totalAssetsVal -= assetsOut;
        MockStable(asset).transfer(recipient, assetsOut);
    }

    function redeem(uint256 shares_, address receiver_, address owner_) external returns (uint256 assetsOut) {
        require(msg.sender == owner_, "only owner");
        require(shares_ <= manualMaxRedeemCap, "rounding cap");
        address wm = MockMaplePoolManager(manager).withdrawalManager();
        MockMapleWithdrawalManager(wm).consumeManual(owner_, shares_);
        assetsOut = convertToExitAssets(shares_);
        balanceOf[wm] -= shares_;
        totalSupply -= shares_;
        totalAssetsVal -= assetsOut;
        MockStable(asset).transfer(receiver_, assetsOut);
    }
}

// ──────────────────────── Unit & Adversarial Test Suite ───────────────────────

contract MapleSyrupAdapterTest is TestBase {
    QueueRFQ internal rfq;
    MockStable internal usdc;
    MockMapleGlobals internal globals;
    MockMaplePoolManager internal mgr;
    MockMaplePool internal pool;
    MockMapleWithdrawalManager internal wm;
    MapleSyrupAdapterFactory internal factory;
    MapleSyrupAdapter internal adapter;

    uint256 internal makerPk = 0xA11CE;
    address internal maker;
    address internal seller = address(0x5E11E4);
    address internal attacker = address(0xBAD);
    address internal feeRec = address(0xFEE1);

    function setUp() public {
        maker = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRec, 200); // 2.00 bps
        usdc = new MockStable(false);
        globals = new MockMapleGlobals();
        mgr = new MockMaplePoolManager(address(globals));
        pool = new MockMaplePool(address(usdc), address(mgr));
        wm = new MockMapleWithdrawalManager(address(pool));
        mgr.setWithdrawalManager(address(wm));

        factory = new MapleSyrupAdapterFactory(address(rfq));
        adapter = MapleSyrupAdapter(factory.createAdapter(address(pool)));

        // 1 share = 1.20 USDC (1_000_000 shares backed by 1_200_000 USDC)
        pool.mintShares(seller, 1_000_000e6, 1_200_000e6);
        usdc.mint(address(pool), 1_200_000e6);
        usdc.mint(maker, 2_000_000e6);

        vm.prank(maker);
        usdc.approve(address(rfq), type(uint256).max);
    }

    function _sign(QueueRFQ.QueueBid memory b) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, rfq.hashDigest(b));
        return abi.encodePacked(r, s, v);
    }

    function _bid(uint32 discountCbp, uint256 maxPos, bool requireSafe, bool allowClaimable)
        internal
        view
        returns (QueueRFQ.QueueBid memory)
    {
        return QueueRFQ.QueueBid({
            maker: maker,
            recipient: maker,
            adapter: address(adapter),
            payoutToken: address(usdc),
            discountCbp: discountCbp,
            maxQueuePos: maxPos,
            minFaceValue: 1e6,
            maxFaceValue: 2_000_000e6,
            maxTotalFace: 2_000_000e6,
            deadline: block.timestamp + 300,
            nonce: 1,
            requireSafe: requireSafe,
            allowClaimable: allowClaimable,
            useCallback: false
        });
    }

    function test_OneTxRequestAndFill_ThenPushPayoutClaim() public {
        // Seller exits 500,000 syrupUSDC (= 600,000 USDC face) at 25 bps maker discount + 2 bps fee
        QueueRFQ.QueueBid memory b = _bid(2500, 10, true, false);
        bytes memory sig = _sign(b);

        vm.startPrank(seller);
        pool.approve(address(adapter), 500_000e6);
        (uint256 tid, uint256 sellerOut, uint256 fee) =
            adapter.requestAndFill(500_000e6, b, sig, 598_380e6, "");
        vm.stopPrank();

        assertEq(tid, 1, "ticketId 1");
        assertEq(sellerOut, 598_380e6, "seller payout exact");
        assertEq(fee, 120e6, "fee 2 bps exact");
        assertEq(usdc.balanceOf(seller), 598_380e6, "seller received USDC");
        assertEq(usdc.balanceOf(feeRec), 120e6, "feeRec received USDC");
        assertEq(adapter.ownerOf(tid), maker, "maker owns ticket");
        assertEq(usdc.balanceOf(address(rfq)), 0, "RFQ holds 0");
        assertEq(usdc.balanceOf(address(adapter)), 0, "adapter holds 0");

        // Ticket cannot be cancelled by seller, attacker, or via clone
        (address clone,, uint128 wmReqId,,) = adapter.tickets(tid);
        assertEq(wmReqId, 1, "FIFO requestId recorded");
        vm.prank(seller);
        vm.expectRevert();
        wm.removeSharesById(wmReqId, 1);

        vm.prank(attacker);
        vm.expectRevert();
        pool.requestRedeem(1, clone);

        // Unauthorized clone sweep blocked
        vm.prank(attacker);
        vm.expectRevert(MapleSyrupTicketClone.OnlyAdapter.selector);
        MapleSyrupTicketClone(clone).sweep(address(usdc), attacker);

        // Maple keeper executes partial push-payout (200k shares -> 240k USDC pushed to clone)
        wm.processRequest(wmReqId, 200_000e6);
        assertEq(usdc.balanceOf(clone), 240_000e6, "partial push in clone");

        // Maker claims partial without burning ticket
        vm.prank(maker);
        uint256 part = adapter.claim(tid, maker);
        assertEq(part, 240_000e6, "partial sweep exact");
        assertEq(adapter.ownerOf(tid), maker, "ticket still live after partial");

        // Maple keeper processes remaining 300k shares -> 360k USDC pushed to clone
        wm.processRequest(wmReqId, 300_000e6);
        ClaimInfo memory ci = adapter.getClaimInfo(tid);
        assertTrue(ci.isClaimable && ci.isSafe && !ci.isClaimed, "fully settled cash state");
        assertEq(ci.faceValue, 360_000e6, "remaining face exact");

        vm.prank(maker);
        uint256 rest = adapter.claim(tid, maker);
        assertEq(rest, 360_000e6, "final sweep exact");
        assertEq(adapter.ownerOf(tid), address(0), "ticket burned after final claim");
        assertTrue(adapter.getClaimInfo(tid).isClaimed, "marked claimed");
    }

    function test_ManualWithdrawalMode_WithMaxRedeemRoundingFallback() public {
        vm.startPrank(seller);
        pool.approve(address(adapter), 100_000e6);
        uint256 tid = adapter.mintTicket(100_000e6, seller);
        vm.stopPrank();

        (address clone,, uint128 wmReqId,,) = adapter.tickets(tid);
        wm.setManualWithdrawal(clone, true);
        wm.processRequest(wmReqId, 100_000e6); // credits manualSharesAvailable, no push

        ClaimInfo memory ci = adapter.getClaimInfo(tid);
        assertTrue(ci.isClaimable, "manual shares mark claimable");
        assertEq(ci.faceValue, 120_000e6, "manual face exact");

        // Simulate rounding cap < manualSharesAvailable: claims capped chunk + keeps ticket open
        pool.setManualMaxRedeemCap(60_000e6);
        vm.prank(seller);
        uint256 out1 = adapter.claim(tid, seller);
        assertEq(out1, 72_000e6, "capped manual redeem");
        assertEq(adapter.ownerOf(tid), seller, "still owned");

        pool.setManualMaxRedeemCap(type(uint256).max);
        vm.prank(seller);
        uint256 out2 = adapter.claim(tid, seller);
        assertEq(out2, 48_000e6, "remainder redeemed");
        assertEq(adapter.ownerOf(tid), address(0), "burned");
    }

    function test_ForceRemoveRequest_SharesRecoverableNotStranded() public {
        QueueRFQ.QueueBid memory b = _bid(2000, 10, true, false);
        vm.startPrank(seller);
        pool.approve(address(adapter), 100_000e6);
        (uint256 tid,,) = adapter.requestAndFill(100_000e6, b, _sign(b), 0, "");
        vm.stopPrank();

        (,, uint128 wmReqId,,) = adapter.tickets(tid);
        // Keeper invokes onlyRedeemer removeRequest: shares sent back to clone
        wm.forceRemoveRequest(wmReqId);

        ClaimInfo memory ci = adapter.getClaimInfo(tid);
        assertTrue(!ci.isSafe && !ci.isClaimable && !ci.isClaimed, "returned shares unsafe & unburned");
        assertEq(ci.faceValue, 0, "returned shares not priced for RFQ");

        // Original seller cannot steal returned shares; maker recovers 100%
        vm.prank(seller);
        vm.expectRevert(MapleSyrupAdapter.NotAuthorized.selector);
        adapter.claimReturnedShares(tid, seller);

        vm.prank(maker);
        (uint256 shOut,) = adapter.claimReturnedShares(tid, maker);
        assertEq(shOut, 100_000e6, "maker recovered all syrup shares");
        assertEq(pool.balanceOf(maker), 100_000e6, "balance transferred");
        assertEq(adapter.ownerOf(tid), address(0), "burned after recovery");
    }

    function test_UnrealizedLosses_Pause_WmRotation_ReturnBomb_And_R01Dust() public {
        vm.startPrank(seller);
        pool.approve(address(adapter), 100_000e6);
        uint256 tid = adapter.mintTicket(100_000e6, seller);
        vm.stopPrank();
        (address clone,,,,) = adapter.tickets(tid);

        // R-01: 1 wei USDC donated directly to a pending clone does NOT flip isClaimable
        usdc.mint(clone, 1);
        ClaimInfo memory ci = adapter.getClaimInfo(tid);
        assertTrue(!ci.isClaimable && ci.isSafe, "R-01: 1 wei dust keeps pending unclaimable");

        // Unrealized losses haircut faceValue AND flip isSafe = false (auto-blocks requireSafe bids!)
        pool.setUnrealizedLosses(120_000e6); // 10% loss
        ci = adapter.getClaimInfo(tid);
        assertEq(ci.faceValue, 108_000e6 + 1, "haircut applied via convertToExitAssets");
        assertTrue(!ci.isSafe, "losses mark isSafe=false");

        QueueRFQ.QueueBid memory b = _bid(2000, 10, true, false);
        bytes memory sig = _sign(b);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(b, sig, tid, 0, "");
        pool.setUnrealizedLosses(0);

        // Protocol pause -> isSafe = false
        globals.setProtocolPaused(true);
        assertTrue(!adapter.getClaimInfo(tid).isSafe, "protocolPaused -> unsafe");
        globals.setProtocolPaused(false);

        // Function pause on processRedemptions -> isSafe = false
        globals.setFunctionPaused(bytes4(keccak256("processRedemptions(uint256)")), true);
        assertTrue(!adapter.getClaimInfo(tid).isSafe, "processRedemptions paused -> unsafe");
        globals.setFunctionPaused(bytes4(keccak256("processRedemptions(uint256)")), false);

        // PoolManager inactive -> isSafe = false
        mgr.setActive(false);
        assertTrue(!adapter.getClaimInfo(tid).isSafe, "inactive pool -> unsafe");
        mgr.setActive(true);

        // 256 KiB return bomb from globals safely fails closed without OOG!
        MockMapleGlobalsBomb bomb = new MockMapleGlobalsBomb();
        mgr.setGlobals(address(bomb));
        uint256 gBefore = gasleft();
        bool safeBomb = adapter.getClaimInfo(tid).isSafe;
        uint256 gUsed = gBefore - gasleft();
        assertTrue(!safeBomb, "return bomb fails closed");
        assertTrue(gUsed < 120_000, "return bomb gas bounded");
        mgr.setGlobals(address(globals));

        // WM rotation -> isSafe = false on older ticket, yet claim still uses pinned WM!
        MockMapleWithdrawalManager wm2 = new MockMapleWithdrawalManager(address(pool));
        mgr.setWithdrawalManager(address(wm2));
        assertTrue(!adapter.getClaimInfo(tid).isSafe, "rotated WM -> unsafe");
        // Temporarily switch back to settle on old pinned WM, then rotate again to prove claim uses pinned WM
        mgr.setWithdrawalManager(address(wm));
        wm.processRequest(1, 100_000e6);
        mgr.setWithdrawalManager(address(wm2));
        assertTrue(adapter.getClaimInfo(tid).isSafe, "cash in clone is safe even after WM rotation");
        vm.prank(seller);
        assertEq(adapter.claim(tid, seller), 120_000e6 + 1, "pinned WM claim succeeds");
    }

    function test_NoReturnBoolUSDT_And_ClaimReentrancyBlocked() public {
        MockStable usdt = new MockStable(true); // no bool return
        MockMaplePoolManager mgrU = new MockMaplePoolManager(address(globals));
        MockMaplePool poolU = new MockMaplePool(address(usdt), address(mgrU));
        MockMapleWithdrawalManager wmU = new MockMapleWithdrawalManager(address(poolU));
        mgrU.setWithdrawalManager(address(wmU));
        MapleSyrupAdapter adU = MapleSyrupAdapter(factory.createAdapter(address(poolU)));

        poolU.mintShares(seller, 100_000e6, 100_000e6);
        usdt.mint(address(poolU), 100_000e6);
        usdt.mint(maker, 200_000e6);
        vm.prank(maker);
        usdt.approve(address(rfq), type(uint256).max);

        QueueRFQ.QueueBid memory b = QueueRFQ.QueueBid({
            maker: maker,
            recipient: maker,
            adapter: address(adU),
            payoutToken: address(usdt),
            discountCbp: 2000,
            maxQueuePos: 10,
            minFaceValue: 1e6,
            maxFaceValue: 200_000e6,
            maxTotalFace: 200_000e6,
            deadline: block.timestamp + 300,
            nonce: 9,
            requireSafe: true,
            allowClaimable: false,
            useCallback: false
        });
        vm.startPrank(seller);
        poolU.approve(address(adU), 100_000e6);
        (uint256 tid,,) = adU.requestAndFill(100_000e6, b, _sign(b), 0, "");
        vm.stopPrank();

        wmU.processRequest(1, 100_000e6);

        // Read-only reentrancy into getClaimInfo during claim() sweep must revert
        usdt.setReenter(address(adU), abi.encodeCall(adU.getClaimInfo, (tid)));
        vm.prank(maker);
        vm.expectRevert();
        adU.claim(tid, maker);

        // Clear reenter hook and claim cleanly with no-return USDT
        usdt.setReenter(address(0), "");
        vm.prank(maker);
        assertEq(adU.claim(tid, maker), 100_000e6, "USDT sweep exact");
    }

    function test_Factory_DuplicatePoolReverts() public {
        vm.expectRevert(MapleSyrupAdapterFactory.AdapterExists.selector);
        factory.createAdapter(address(pool));
    }
}

interface IMapleWmProcess {
    function processRedemptions(uint256 maxSharesToProcess_) external;
    function removeSharesById(uint256 requestId_, uint256 sharesToRemove_) external returns (uint256, uint256);
    function requests(uint256 requestId_) external view returns (address owner_, uint256 shares_);
}

interface IERC20NoReturn {
    function transfer(address to, uint256 amount) external;
    function approve(address spender, uint256 amount) external;
    function balanceOf(address who) external view returns (uint256);
}

/// @title MapleSyrupForkTest
/// @notice Live Ethereum mainnet fork proofs pinned at block 26,583,426 (Dec 7, 2026)
///         across all three Maple V2 Syrup pools ($1.083B combined TVL):
///           - syrupUSDC ($600.72M) with real Aave v3 JIT callback (0 idle USDC!)
///           - syrupUSDT ($212.82M) with real non-standard no-bool USDT
///           - syrupUSDG ($269.74M)
contract MapleSyrupForkTest is TestBase {
    uint256 internal constant FORK_BLOCK = 26_583_426;

    address internal constant AAVE_V3_POOL = 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2;

    address internal constant SYRUP_USDC = 0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b;
    address internal constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address internal constant SYRUP_USDC_WM = 0x1bc47a0Dd0FdaB96E9eF982fdf1F34DC6207cfE3;
    address internal constant SYRUP_USDC_DELEGATE = 0xC1e18FFD8825FfB286D177DDEbeba345EC70B49f;
    address internal constant SYRUP_USDC_WHALE = 0x000000000004444c5dc75cB358380D2e3dE08A90;
    address internal constant USDC_WHALE = 0x37305B1cD40574E4C5Ce33f8e8306Be057fD7341;

    address internal constant SYRUP_USDT = 0x356B8d89c1e1239Cbbb9dE4815c39A1474d5BA7D;
    address internal constant USDT = 0xdAC17F958D2ee523a2206206994597C13D831ec7;
    address internal constant SYRUP_USDT_WM = 0x86eBDf902d800F2a82038290B6DBb2A5eE29eB8C;
    address internal constant SYRUP_USDT_DELEGATE = 0x93aA06F8a7bB4da3Eb0DD5A5a38C01A7EB35501A;
    address internal constant SYRUP_USDT_WHALE = 0xDE76A096C5eadDdf97Af3fE15ee49d32AEDa9822;
    address internal constant USDT_WHALE = 0x000000000004444c5dc75cB358380D2e3dE08A90;

    address internal constant SYRUP_USDG = 0x87b65C4aAFFA76881f9E96F3e7ED945ddFC3Cd7A;
    address internal constant USDG = 0xe343167631d89B6Ffc58B88d6b7fB0228795491D;
    address internal constant SYRUP_USDG_WM = 0xAf63C06970086d535F338565D77c5fA3bDC5fD79;
    address internal constant SYRUP_USDG_DELEGATE = 0x54e28Bb2D530Ee10386dbcA6E7e84EfaC809292C;
    address internal constant SYRUP_USDG_WHALE = 0x120391E1512287f0eB8036037D464De2DA602543;
    address internal constant USDG_WHALE = 0xeAEaA6D1891037f74cE54dB935eeF03212E6036b;

    QueueRFQ internal rfq;
    MapleSyrupAdapterFactory internal factory;
    uint256 internal makerPk = 0xB0B77;
    address internal makerOwner;
    address internal seller = address(0x5E1101);
    address internal feeRec = address(0xFEE2026);

    function setUp() public {
        string memory rpc = vm.envOr("ETH_RPC_URL", string("https://ethereum-rpc.publicnode.com"));
        vm.createSelectFork(rpc, FORK_BLOCK);
        makerOwner = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRec, 200); // 2.00 bps
        factory = new MapleSyrupAdapterFactory(address(rfq));
    }

    function _sign(QueueRFQ.QueueBid memory b) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, rfq.hashDigest(b));
        return abi.encodePacked(r, s, v);
    }

    function testFork_SyrupUSDC_OneTxExit_WithAaveV3JIT_AndRealPushClaim() public {
        MapleSyrupAdapter ad = MapleSyrupAdapter(factory.createAdapter(SYRUP_USDC));
        AaveV3MakerVault vault = new AaveV3MakerVault(makerOwner, address(rfq), AAVE_V3_POOL);

        // Move 250k USDC from real mainnet holder into real Aave v3 via AaveV3MakerVault (0 idle USDC!)
        vm.prank(USDC_WHALE);
        IERC20NoReturn(USDC).transfer(makerOwner, 250_000e6);
        vm.startPrank(makerOwner);
        IERC20NoReturn(USDC).approve(address(vault), 250_000e6);
        vault.depositToAave(USDC, 250_000e6);
        vault.setAdapterAllowed(address(ad), true);
        vm.stopPrank();
        assertEq(IERC20Minimal(USDC).balanceOf(address(vault)), 0, "0 idle USDC pre-fill");

        // Move 100k syrupUSDC (~$119.7k) to seller
        uint256 shares = 100_000e6;
        vm.prank(SYRUP_USDC_WHALE);
        IERC20NoReturn(SYRUP_USDC).transfer(seller, shares);

        QueueRFQ.QueueBid memory b = QueueRFQ.QueueBid({
            maker: address(vault),
            recipient: makerOwner,
            adapter: address(ad),
            payoutToken: USDC,
            discountCbp: 2000, // 20.00 bps maker discount
            maxQueuePos: 100_000,
            minFaceValue: 1_000e6,
            maxFaceValue: 500_000e6,
            maxTotalFace: 500_000e6,
            deadline: block.timestamp + 300,
            nonce: 1,
            requireSafe: true,
            allowClaimable: false,
            useCallback: true
        });
        bytes memory sig = _sign(b);

        uint256 g0 = gasleft();
        vm.startPrank(seller);
        IERC20NoReturn(SYRUP_USDC).approve(address(ad), shares);
        (uint256 tid, uint256 sellerOut, uint256 fee) = ad.requestAndFill(shares, b, sig, 119_000e6, "");
        vm.stopPrank();
        uint256 gasUsed = g0 - gasleft();

        emit log_named_uint("syrupUSDC 1-TX sellerOut (6 dec)", sellerOut);
        emit log_named_uint("syrupUSDC 1-TX fee (6 dec)", fee);
        emit log_named_uint("syrupUSDC 1-TX gas (incl. Aave v3 JIT)", gasUsed);

        assertEq(IERC20Minimal(USDC).balanceOf(seller), sellerOut, "seller got instant USDC");
        assertEq(IERC20Minimal(USDC).balanceOf(feeRec), fee, "feeRec got USDC");
        assertEq(IERC20Minimal(USDC).balanceOf(address(rfq)), 0, "RFQ 0 TVL");
        assertEq(ad.ownerOf(tid), makerOwner, "makerOwner holds ticket");

        // Seller cannot cancel the live Maple queue request
        (address clone,, uint128 wmReqId,,) = ad.tickets(tid);
        (address reqOwner, uint256 reqShares) = IMapleWmProcess(SYRUP_USDC_WM).requests(wmReqId);
        assertEq(reqOwner, clone, "live Maple WM tracks clone");
        assertEq(reqShares, shares, "live Maple WM escrowed exact shares");

        vm.prank(seller);
        vm.expectRevert();
        IMapleWmProcess(SYRUP_USDC_WM).removeSharesById(wmReqId, 1);

        // Simulate loan repayment returning USDC liquidity to Maple pool, then REAL poolDelegate runs processRedemptions
        vm.prank(USDC_WHALE);
        IERC20NoReturn(USDC).transfer(SYRUP_USDC, 200_000e6);
        vm.prank(SYRUP_USDC_DELEGATE);
        IMapleWmProcess(SYRUP_USDC_WM).processRedemptions(shares);

        // USDC was automatically pushed to clone; makerOwner sweeps 100%
        uint256 pushed = IERC20Minimal(USDC).balanceOf(clone);
        assertTrue(pushed > sellerOut + fee, "pushed USDC exceeds gross payout (maker profit!)");
        ClaimInfo memory afterSettle = ad.getClaimInfo(tid);
        assertTrue(afterSettle.isClaimable && afterSettle.isSafe && !afterSettle.isClaimed, "claimable cash");

        vm.prank(makerOwner);
        uint256 swept = ad.claim(tid, makerOwner);
        assertEq(swept, pushed, "makerOwner swept full pushed USDC");
        assertEq(ad.ownerOf(tid), address(0), "ticket burned");
    }

    function testFork_SyrupUSDT_OneTxExit_AndRealNoBoolPushClaim() public {
        MapleSyrupAdapter ad = MapleSyrupAdapter(factory.createAdapter(SYRUP_USDT));
        uint256 shares = 50_000e6;

        vm.prank(USDT_WHALE);
        IERC20NoReturn(USDT).transfer(makerOwner, 150_000e6);
        vm.prank(makerOwner);
        IERC20NoReturn(USDT).approve(address(rfq), 150_000e6);

        vm.prank(SYRUP_USDT_WHALE);
        IERC20NoReturn(SYRUP_USDT).transfer(seller, shares);

        QueueRFQ.QueueBid memory b = QueueRFQ.QueueBid({
            maker: makerOwner,
            recipient: makerOwner,
            adapter: address(ad),
            payoutToken: USDT,
            discountCbp: 2500,
            maxQueuePos: 100_000,
            minFaceValue: 1_000e6,
            maxFaceValue: 500_000e6,
            maxTotalFace: 500_000e6,
            deadline: block.timestamp + 300,
            nonce: 2,
            requireSafe: true,
            allowClaimable: false,
            useCallback: false
        });

        vm.startPrank(seller);
        IERC20NoReturn(SYRUP_USDT).approve(address(ad), shares);
        (uint256 tid, uint256 sellerOut, uint256 fee) = ad.requestAndFill(shares, b, _sign(b), 49_000e6, "");
        vm.stopPrank();

        emit log_named_uint("syrupUSDT 1-TX sellerOut (6 dec)", sellerOut);
        assertEq(IERC20NoReturn(USDT).balanceOf(seller), sellerOut, "seller got instant USDT");
        assertEq(IERC20NoReturn(USDT).balanceOf(feeRec), fee, "feeRec got USDT");

        // Real Maple poolDelegate settles push payout of non-standard USDT into clone
        vm.prank(USDT_WHALE);
        IERC20NoReturn(USDT).transfer(SYRUP_USDT, 150_000e6);
        vm.prank(SYRUP_USDT_DELEGATE);
        IMapleWmProcess(SYRUP_USDT_WM).processRedemptions(shares);

        vm.prank(makerOwner);
        uint256 swept = ad.claim(tid, makerOwner);
        assertTrue(swept > sellerOut + fee, "maker swept USDT profit");
        assertEq(ad.ownerOf(tid), address(0), "ticket burned");
    }

    function testFork_SyrupUSDG_OneTxExit_AndRealPushClaim() public {
        MapleSyrupAdapter ad = MapleSyrupAdapter(factory.createAdapter(SYRUP_USDG));
        uint256 shares = 50_000e6;

        vm.prank(USDG_WHALE);
        IERC20NoReturn(USDG).transfer(makerOwner, 150_000e6);
        vm.prank(makerOwner);
        IERC20NoReturn(USDG).approve(address(rfq), 150_000e6);

        vm.prank(SYRUP_USDG_WHALE);
        IERC20NoReturn(SYRUP_USDG).transfer(seller, shares);

        QueueRFQ.QueueBid memory b = QueueRFQ.QueueBid({
            maker: makerOwner,
            recipient: makerOwner,
            adapter: address(ad),
            payoutToken: USDG,
            discountCbp: 2500,
            maxQueuePos: 100_000,
            minFaceValue: 1_000e6,
            maxFaceValue: 500_000e6,
            maxTotalFace: 500_000e6,
            deadline: block.timestamp + 300,
            nonce: 3,
            requireSafe: true,
            allowClaimable: false,
            useCallback: false
        });

        vm.startPrank(seller);
        IERC20NoReturn(SYRUP_USDG).approve(address(ad), shares);
        (uint256 tid, uint256 sellerOut, uint256 fee) = ad.requestAndFill(shares, b, _sign(b), 49_000e6, "");
        vm.stopPrank();

        emit log_named_uint("syrupUSDG 1-TX sellerOut (6 dec)", sellerOut);
        assertEq(IERC20NoReturn(USDG).balanceOf(seller), sellerOut, "seller got instant USDG");
        assertEq(IERC20NoReturn(USDG).balanceOf(feeRec), fee, "feeRec got USDG");

        // syrupUSDG already has $14.79M cash in pool! Real poolDelegate settles immediately
        vm.prank(SYRUP_USDG_DELEGATE);
        IMapleWmProcess(SYRUP_USDG_WM).processRedemptions(shares);

        vm.prank(makerOwner);
        uint256 swept = ad.claim(tid, makerOwner);
        assertTrue(swept > sellerOut + fee, "maker swept USDG profit");
        assertEq(ad.ownerOf(tid), address(0), "ticket burned");
    }
}
