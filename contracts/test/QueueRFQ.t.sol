// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo, IQueueAdapter} from "../src/interfaces/IQueueAdapter.sol";
import {IERC1271, IQueueMakerCallback} from "../src/interfaces/IQueueMakerCallback.sol";
import {ERC7540AdapterFactory, ERC7540QueueAdapter} from "../src/adapters/ERC7540CloneFactory.sol";
import {AaveV3MakerVault, IAaveV3Pool} from "../src/maker/AaveV3MakerVault.sol";

contract MockERC20 {
    string public symbol;
    uint8 public immutable decimals;
    uint256 public feeBps; // optional fee-on-transfer simulation
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory _sym, uint8 _dec) {
        symbol = _sym;
        decimals = _dec;
    }

    function setFeeBps(uint256 _bps) external {
        feeBps = _bps;
    }

    function mint(address to, uint256 amt) external {
        balanceOf[to] += amt;
    }

    function approve(address spender, uint256 amt) external returns (bool) {
        allowance[msg.sender][spender] = amt;
        return true;
    }

    function transfer(address to, uint256 amt) external returns (bool) {
        return _move(msg.sender, to, amt);
    }

    function transferFrom(address from, address to, uint256 amt) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amt, "ALLOWANCE");
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amt;
        return _move(from, to, amt);
    }

    function _move(address from, address to, uint256 amt) internal returns (bool) {
        require(balanceOf[from] >= amt, "BAL");
        balanceOf[from] -= amt;
        uint256 burn = (amt * feeBps) / 10_000;
        balanceOf[to] += (amt - burn);
        return true;
    }
}

contract MockUSDT {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amt) external {
        balanceOf[to] += amt;
    }

    // Reverts on non-zero -> non-zero approval and returns NO bool (real USDT quirk)
    function approve(address spender, uint256 amt) external {
        require(amt == 0 || allowance[msg.sender][spender] == 0, "USDT_RESET");
        allowance[msg.sender][spender] = amt;
    }

    function transfer(address to, uint256 amt) external {
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
    }

    function transferFrom(address from, address to, uint256 amt) external {
        allowance[from][msg.sender] -= amt;
        balanceOf[from] -= amt;
        balanceOf[to] += amt;
    }
}

contract MockQueueAdapter is IQueueAdapter {
    address public immutable rfq;
    mapping(uint256 => ClaimInfo) public claims;

    error OnlyQueueRFQ();

    constructor(address _rfq) {
        rfq = _rfq;
    }

    function setClaim(uint256 id, ClaimInfo memory c) external {
        claims[id] = c;
    }

    function getClaimInfo(uint256 id) external view returns (ClaimInfo memory) {
        return claims[id];
    }

    function transferClaim(uint256 id, address from, address to) external {
        if (msg.sender != rfq) revert OnlyQueueRFQ();
        require(claims[id].owner == from, "OWNER");
        claims[id].owner = to;
    }
}

contract MockAavePool is IAaveV3Pool {
    mapping(address => mapping(address => uint256)) public supplied;

    function supply(address asset, uint256 amount, address onBehalfOf, uint16) external {
        MockERC20(asset).transferFrom(msg.sender, address(this), amount);
        supplied[asset][onBehalfOf] += amount;
    }

    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        require(supplied[asset][msg.sender] >= amount, "AAVE_BAL");
        supplied[asset][msg.sender] -= amount;
        MockERC20(asset).transfer(to, amount);
        return amount;
    }
}

contract MockERC7540Vault is MockERC20 {
    address public immutable asset;
    uint256 public shareRateWad = 1.2e18; // 1 share = 1.2 assets (e.g. syrupUSDC-like)
    uint256 public nextReq = 1;
    mapping(uint256 => mapping(address => uint256)) public pendingRedeemRequest;
    mapping(uint256 => mapping(address => uint256)) public claimableRedeemRequest;

    constructor(address _asset) MockERC20("mERC7540", 6) {
        asset = _asset;
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return (shares * shareRateWad) / 1e18;
    }

    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256 reqId) {
        require(owner == msg.sender, "OWNER");
        balanceOf[owner] -= shares;
        reqId = nextReq++;
        pendingRedeemRequest[reqId][controller] = shares;
    }

    function settleEpoch(uint256 reqId, address controller) external {
        uint256 sh = pendingRedeemRequest[reqId][controller];
        pendingRedeemRequest[reqId][controller] = 0;
        claimableRedeemRequest[reqId][controller] = sh;
    }

    /// @dev ERC-7540: assets claimable by `controller` at the settled rate (the adapter prices with it, N-03)
    function maxWithdraw(address controller) external view returns (uint256 assets) {
        for (uint256 i = 1; i < nextReq; i++) assets += convertToAssets(claimableRedeemRequest[i][controller]);
    }

    function redeem(uint256 shares, address receiver, address controller) external returns (uint256 assets) {
        require(msg.sender == controller, "CTRL");
        // Find request 1..nextReq-1
        uint256 reqId;
        for (uint256 i = 1; i < nextReq; i++) {
            if (claimableRedeemRequest[i][controller] >= shares) {
                reqId = i;
                break;
            }
        }
        require(reqId != 0, "NO_CLAIM");
        claimableRedeemRequest[reqId][controller] -= shares;
        assets = convertToAssets(shares);
        MockERC20(asset).mint(receiver, assets);
    }
}

contract ReentrantMaker is IERC1271, IQueueMakerCallback {
    QueueRFQ public immutable rfq;
    bool public attacked;
    bool public revertedOnReenter;

    constructor(QueueRFQ _rfq) {
        rfq = _rfq;
    }

    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0x1626ba7e;
    }

    function onQueueRFQFill(address token, uint256 amt, address, uint256, bytes calldata) external {
        if (!attacked) {
            attacked = true;
            try rfq.cancelNonce(1) {
                revertedOnReenter = false;
            } catch (bytes memory err) {
                revertedOnReenter = bytes4(err) == QueueRFQ.Reentrancy.selector;
            }
        }
        MockERC20(token).approve(address(rfq), amt);
    }
}

contract QueueRFQTest is TestBase {
    uint256 internal constant SECP256K1N =
        0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    QueueRFQ internal rfq;
    MockERC20 internal weth;
    MockERC20 internal usdc;
    MockQueueAdapter internal adapter;
    MockAavePool internal aave;

    uint256 internal makerPk = 0xA11CE;
    uint256 internal attackerPk = 0xBAD01;
    address internal maker;
    address internal attacker;
    address internal seller = address(0x5E11);
    address internal feeRecipient = address(0xFEE1);

    function setUp() public {
        vm.warp(1_796_680_000);
        maker = vm.addr(makerPk);
        attacker = vm.addr(attackerPk);

        rfq = new QueueRFQ(feeRecipient, 200); // 2.00 bps immutable fee
        weth = new MockERC20("WETH", 18);
        usdc = new MockERC20("USDC", 6);
        adapter = new MockQueueAdapter(address(rfq));
        aave = new MockAavePool();

        weth.mint(maker, 10_000 ether);
        vm.prank(maker);
        weth.approve(address(rfq), type(uint256).max);
    }

    function _defaultBid() internal view returns (QueueRFQ.QueueBid memory) {
        return QueueRFQ.QueueBid({
            maker: maker,
            recipient: maker,
            adapter: address(adapter),
            payoutToken: address(weth),
            discountCbp: 1000, // 10.00 bps
            maxQueuePos: 144_000,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 2_500 ether,
            deadline: block.timestamp + 600,
            nonce: 1,
            requireSafe: true,
            allowClaimable: true,
            useCallback: false
        });
    }

    function _sign(uint256 pk, QueueRFQ.QueueBid memory bid) internal view returns (bytes memory) {
        bytes32 digest = rfq.hashDigest(bid);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _mintTicket(uint256 id, address owner, uint256 face, bool safe, bool claimable, bool claimed) internal {
        adapter.setClaim(
            id,
            ClaimInfo({
                owner: owner,
                payoutToken: address(weth),
                faceValue: face,
                queuePosition: id,
                isSafe: safe,
                isClaimable: claimable,
                isClaimed: claimed
            })
        );
    }

    function test_ConstructorFeeCap() public {
        vm.expectRevert(QueueRFQ.FeeTooHigh.selector);
        new QueueRFQ(feeRecipient, 501);

        vm.expectRevert(QueueRFQ.ZeroAddress.selector);
        new QueueRFQ(address(0), 200);

        QueueRFQ zeroFee = new QueueRFQ(address(0), 0);
        assertEq(zeroFee.protocolFeeCbp(), 0, "zero fee allowed");
    }

    function test_HappyPathFill_AndZeroTVL() public {
        _mintTicket(143_580, seller, 1_000 ether, true, false, false);
        QueueRFQ.QueueBid memory bid = _defaultBid();
        bytes memory sig = _sign(makerPk, bid);

        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 143_580, 998.8 ether, "");

        // 1000 ETH * (1 - 10 bps) = 999.0 ETH gross; 2 bps fee = 0.20 ETH; seller gets 998.80 ETH
        assertEq(fee, 0.2 ether, "fee");
        assertEq(paid, 998.8 ether, "sellerPayout");
        assertEq(weth.balanceOf(seller), 998.8 ether, "seller bal");
        assertEq(weth.balanceOf(feeRecipient), 0.2 ether, "fee bal");
        assertEq(weth.balanceOf(address(rfq)), 0, "zero TVL in QueueRFQ");
        assertEq(adapter.getClaimInfo(143_580).owner, maker, "ticket moved to maker");
        assertEq(rfq.filledFaceValue(rfq.hashBid(bid)), 1_000 ether, "budget tracked");
    }

    function test_PartialFillsAndBudgetCap() public {
        _mintTicket(100, seller, 1_000 ether, true, false, false);
        _mintTicket(101, seller, 1_000 ether, true, false, false);
        _mintTicket(102, seller, 600 ether, true, false, false);

        QueueRFQ.QueueBid memory bid = _defaultBid();
        bytes memory sig = _sign(makerPk, bid);

        vm.startPrank(seller);
        rfq.fillBid(bid, sig, 100, 0, "");
        rfq.fillBid(bid, sig, 101, 0, "");
        vm.expectRevert(QueueRFQ.BudgetExceeded.selector);
        rfq.fillBid(bid, sig, 102, 0, "");
        vm.stopPrank();
    }

    /// @notice Explicitly blocks the Sept 2026 Veda AtomicQueue arbitrary-payer exploit.
    function test_Security_ArbitraryPayerBlocked() public {
        _mintTicket(100, attacker, 100 ether, true, false, false);
        QueueRFQ.QueueBid memory bid = _defaultBid();
        // Attacker signs a bid naming `maker` (an approved whale) as the payer
        bytes memory forgedSig = _sign(attackerPk, bid);

        vm.prank(attacker);
        vm.expectRevert(QueueRFQ.InvalidSignature.selector);
        rfq.fillBid(bid, forgedSig, 100, 0, "");

        assertEq(weth.balanceOf(maker), 10_000 ether, "maker untouched");
    }

    function test_Security_UnauthorizedAdapterTransferBlocked() public {
        _mintTicket(100, seller, 100 ether, true, false, false);
        vm.prank(attacker);
        vm.expectRevert(MockQueueAdapter.OnlyQueueRFQ.selector);
        adapter.transferClaim(100, seller, attacker);
    }

    function test_Security_NonOwnerSellerBlocked() public {
        _mintTicket(100, seller, 100 ether, true, false, false);
        QueueRFQ.QueueBid memory bid = _defaultBid();
        bytes memory sig = _sign(makerPk, bid);

        vm.prank(attacker);
        vm.expectRevert(QueueRFQ.NotTicketOwner.selector);
        rfq.fillBid(bid, sig, 100, 0, "");
    }

    function test_Security_SignatureMalleabilityHighSBlocked() public {
        _mintTicket(100, seller, 100 ether, true, false, false);
        QueueRFQ.QueueBid memory bid = _defaultBid();
        bytes32 digest = rfq.hashDigest(bid);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, digest);
        uint256 highS = SECP256K1N - uint256(s);
        uint8 flippedV = v == 27 ? 28 : 27;
        bytes memory malleableSig = abi.encodePacked(r, bytes32(highS), flippedV);

        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidSignature.selector);
        rfq.fillBid(bid, malleableSig, 100, 0, "");
    }

    function test_Security_CrossChainReplayBlocked() public {
        _mintTicket(100, seller, 100 ether, true, false, false);
        QueueRFQ.QueueBid memory bid = _defaultBid();
        bytes memory sig = _sign(makerPk, bid);

        vm.chainId(8453); // switch chain from 31337 -> Base
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidSignature.selector);
        rfq.fillBid(bid, sig, 100, 0, "");
    }

    function test_Security_BunkerModeClaimedQueuePosBoundsExpiry() public {
        QueueRFQ.QueueBid memory bid = _defaultBid();
        bytes memory sig = _sign(makerPk, bid);

        // Bunker mode (isSafe = false)
        _mintTicket(100, seller, 100 ether, false, false, false);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(bid, sig, 100, 0, "");

        // Already claimed
        _mintTicket(101, seller, 100 ether, true, true, true);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.AlreadyClaimed.selector);
        rfq.fillBid(bid, sig, 101, 0, "");

        // Queue position too far back
        _mintTicket(144_001, seller, 100 ether, true, false, false);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.QueuePositionTooFar.selector);
        rfq.fillBid(bid, sig, 144_001, 0, "");

        // Dust below minFaceValue
        _mintTicket(102, seller, 0.5 ether, true, false, false);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.FaceValueOutOfBounds.selector);
        rfq.fillBid(bid, sig, 102, 0, "");

        // Slippage check
        _mintTicket(103, seller, 100 ether, true, false, false);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.SlippageExceeded.selector);
        rfq.fillBid(bid, sig, 103, 99.9 ether, "");

        // Expired bid
        vm.warp(bid.deadline + 1);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.BidExpired.selector);
        rfq.fillBid(bid, sig, 103, 0, "");
    }

    function test_CancelNonce_AndBulkMinNonce() public {
        _mintTicket(100, seller, 10 ether, true, false, false);
        QueueRFQ.QueueBid memory bid = _defaultBid();
        bytes memory sig = _sign(makerPk, bid);

        vm.prank(maker);
        rfq.cancelNonce(1);

        vm.prank(seller);
        vm.expectRevert(QueueRFQ.NonceInvalidated.selector);
        rfq.fillBid(bid, sig, 100, 0, "");

        // Bulk cancel nonce < 10
        bid.nonce = 5;
        sig = _sign(makerPk, bid);
        vm.prank(maker);
        rfq.setMinValidNonce(10);

        vm.prank(seller);
        vm.expectRevert(QueueRFQ.NonceInvalidated.selector);
        rfq.fillBid(bid, sig, 100, 0, "");
    }

    function test_Security_ReentrancyBlockedByEIP1153() public {
        ReentrantMaker rm = new ReentrantMaker(rfq);
        weth.mint(address(rm), 100 ether);
        _mintTicket(100, seller, 10 ether, true, false, false);

        QueueRFQ.QueueBid memory bid = _defaultBid();
        bid.maker = address(rm);
        bid.recipient = address(rm);
        bid.useCallback = true;

        vm.prank(seller);
        rfq.fillBid(bid, "", 100, 0, "");

        assertTrue(rm.attacked(), "callback ran");
        assertTrue(rm.revertedOnReenter(), "reentrancy blocked with Reentrancy()");
        assertEq(weth.balanceOf(address(rfq)), 0, "zero TVL");
    }

    function test_Security_FeeOnTransferTokenRejected() public {
        weth.setFeeBps(10); // 10 bps transfer tax
        _mintTicket(100, seller, 10 ether, true, false, false);
        QueueRFQ.QueueBid memory bid = _defaultBid();
        bytes memory sig = _sign(makerPk, bid);

        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InsufficientDelivery.selector);
        rfq.fillBid(bid, sig, 100, 0, "");
    }

    function test_AaveV3MakerVault_EIP1271_AndJITCallback() public {
        AaveV3MakerVault vault = new AaveV3MakerVault(maker, address(rfq), address(aave));
        vm.startPrank(maker);
        weth.approve(address(vault), 1_000 ether);
        vault.depositToAave(address(weth), 1_000 ether);
        vault.setAdapterAllowed(address(adapter), true);
        vm.stopPrank();

        assertEq(weth.balanceOf(address(vault)), 0, "vault holds 0 idle WETH");
        assertEq(aave.supplied(address(weth), address(vault)), 1_000 ether, "100% in Aave");

        _mintTicket(143_580, seller, 500 ether, true, false, false);
        QueueRFQ.QueueBid memory bid = _defaultBid();
        bid.maker = address(vault);
        bid.recipient = maker;
        bid.useCallback = true;
        bytes memory sig = _sign(makerPk, bid);

        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 143_580, 499.4 ether, "");

        assertEq(paid, 499.4 ether, "seller paid JIT");
        assertEq(fee, 0.1 ether, "fee paid JIT");
        assertEq(weth.balanceOf(address(vault)), 0, "vault back to 0 idle");
        assertEq(aave.supplied(address(weth), address(vault)), 500.5 ether, "remaining still earning Aave APY");
        assertEq(weth.balanceOf(address(rfq)), 0, "zero TVL in QueueRFQ");
    }

    function test_ERC7540Clone_OneTxExit_AndFakeVaultBlocked() public {
        MockERC7540Vault realVault = new MockERC7540Vault(address(usdc));
        MockERC7540Vault fakeVault = new MockERC7540Vault(address(usdc));

        ERC7540AdapterFactory factory = new ERC7540AdapterFactory(address(rfq));
        ERC7540QueueAdapter realAdapter = ERC7540QueueAdapter(factory.deployAdapter(address(realVault)));
        ERC7540QueueAdapter fakeAdapter = ERC7540QueueAdapter(factory.deployAdapter(address(fakeVault)));

        // Maker funds 2M USDC and signs a bid ONLY for `realAdapter` (pending epoch, requireSafe=false)
        usdc.mint(maker, 2_000_000e6);
        vm.prank(maker);
        usdc.approve(address(rfq), type(uint256).max);

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid({
            maker: maker,
            recipient: maker,
            adapter: address(realAdapter),
            payoutToken: address(usdc),
            discountCbp: 2500, // 25.00 bps discount (vs 7,573 bps on CoW for $10M syrupUSDC!)
            maxQueuePos: block.timestamp + 100,
            minFaceValue: 1_000e6,
            maxFaceValue: 2_000_000e6,
            maxTotalFace: 2_000_000e6,
            deadline: block.timestamp + 600,
            nonce: 7,
            requireSafe: false,
            allowClaimable: true,
            useCallback: false
        });
        bytes memory sig = _sign(makerPk, bid);

        // 1. Fake-vault attack MUST fail because `bid.adapter` pins `realAdapter`
        fakeVault.mint(attacker, 1_000_000e6);
        vm.startPrank(attacker);
        fakeVault.approve(address(fakeAdapter), 1_000_000e6);
        vm.expectRevert(ERC7540QueueAdapter.AdapterMismatch.selector);
        fakeAdapter.requestAndFill(1_000_000e6, bid, sig, 0, "");
        vm.stopPrank();

        // 2. Real 1-TX pre-queue instant exit of 1,000,000 shares (= 1,200,000 USDC NAV)
        realVault.mint(seller, 1_000_000e6);
        vm.startPrank(seller);
        realVault.approve(address(realAdapter), 1_000_000e6);
        (uint256 tid, address clone, uint256 paid, uint256 fee) =
            realAdapter.requestAndFill(1_000_000e6, bid, sig, 1_196_000e6, "");
        vm.stopPrank();

        // 1,200,000 * (1 - 25 bps) = 1,197,000 gross; 2 bps fee = 240 USDC; seller gets 1,196,760 USDC
        assertEq(fee, 240e6, "erc7540 fee");
        assertEq(paid, 1_196_760e6, "erc7540 seller payout");
        assertEq(realAdapter.ownerOf(tid), maker, "maker owns clone ticket");
        assertEq(usdc.balanceOf(address(rfq)), 0, "zero TVL");

        // 3. Epoch settles -> maker claims full 1,200,000 USDC from isolated EIP-1167 clone (+3,000 USDC profit!)
        realVault.settleEpoch(1, clone);
        vm.prank(maker);
        uint256 claimed = realAdapter.claim(tid, maker);
        assertEq(claimed, 1_200_000e6, "maker claimed exact NAV");
        assertEq(realAdapter.ownerOf(tid), address(0), "ticket burned after claim");
    }

    function test_USDT_NonZeroApproveAndNoBoolReturn() public {
        MockUSDT usdt = new MockUSDT();
        usdt.mint(maker, 1_000_000e6);
        vm.prank(maker);
        usdt.approve(address(rfq), 1_000_000e6);

        adapter.setClaim(
            55,
            ClaimInfo({
                owner: seller,
                payoutToken: address(usdt),
                faceValue: 100_000e6,
                queuePosition: 55,
                isSafe: true,
                isClaimable: false,
                isClaimed: false
            })
        );
        QueueRFQ.QueueBid memory bid = _defaultBid();
        bid.payoutToken = address(usdt);
        bid.minFaceValue = 1;
        bid.maxFaceValue = 1_000_000e6;
        bid.maxTotalFace = 1_000_000e6;
        bytes memory sig = _sign(makerPk, bid);

        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 55, 0, "");
        assertEq(fee, 20e6, "usdt fee");
        assertEq(paid, 99_880e6, "usdt seller");
    }

    /// @notice Fuzz / Halmos-compatible exact conservation & rounding invariant across 1,000+ inputs.
    function testFuzz_QuoteConservation(uint256 faceValue, uint32 discountCbp) public view {
        faceValue = faceValue % (uint256(1) << 128);
        vm.assume(faceValue >= 10_000); // avoid dust where ceil(2 bps) > gross when discount ~99.98%
        discountCbp = uint32(discountCbp % 990_000); // 0% .. 99.0%

        (uint256 gross, uint256 fee, uint256 sellerOut) = rfq.quotePayout(faceValue, discountCbp);

        // 1. Exact conservation: zero wei minted or trapped
        assertEq(sellerOut + fee, gross, "conservation");
        // 2. Maker never overpays faceValue
        assertTrue(gross <= faceValue, "gross <= face");
        // 3. Gross rounds DOWN in maker's favor
        assertTrue(gross * rfq.CBP_DENOM() <= faceValue * (rfq.CBP_DENOM() - discountCbp), "gross floor");
        // 4. Fee rounds UP in protocol's favor
        assertTrue(fee * rfq.CBP_DENOM() >= faceValue * rfq.protocolFeeCbp(), "fee ceil");
    }

    /// @notice Fuzz full end-to-end fill conserving total token supply with 0 stranded wei.
    function testFuzz_FillExactSupplyConservation(uint96 faceRaw, uint16 discountRaw) public {
        uint256 face = (uint256(faceRaw) % 5_000 ether) + 1 ether;
        uint32 disc = uint32(discountRaw % 50_000); // 0 .. 500 bps (5%)

        MockERC20 tok = new MockERC20("T", 18);
        tok.mint(maker, face);
        vm.prank(maker);
        tok.approve(address(rfq), face);

        adapter.setClaim(
            77,
            ClaimInfo({
                owner: seller,
                payoutToken: address(tok),
                faceValue: face,
                queuePosition: 77,
                isSafe: true,
                isClaimable: false,
                isClaimed: false
            })
        );
        QueueRFQ.QueueBid memory bid = _defaultBid();
        bid.payoutToken = address(tok);
        bid.discountCbp = disc;
        bid.minFaceValue = 1;
        bid.maxFaceValue = type(uint256).max;
        bid.maxTotalFace = type(uint256).max;
        bytes memory sig = _sign(makerPk, bid);

        vm.prank(seller);
        (uint256 out, uint256 fee) = rfq.fillBid(bid, sig, 77, 0, "");

        assertEq(tok.balanceOf(maker) + tok.balanceOf(seller) + tok.balanceOf(feeRecipient), face, "total supply exact");
        assertEq(tok.balanceOf(address(rfq)), 0, "zero TVL in QueueRFQ");
        assertEq(tok.balanceOf(seller), out, "seller eq out");
        assertEq(tok.balanceOf(feeRecipient), fee, "fee eq feeRecipient");
    }
}
