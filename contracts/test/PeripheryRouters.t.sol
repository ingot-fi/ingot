// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {IERC20Minimal} from "../src/interfaces/IERC20Minimal.sol";
import {IERC1271, IQueueMakerCallback} from "../src/interfaces/IQueueMakerCallback.sol";
import {LidoWithdrawalAdapter, ILidoWithdrawalQueue} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {EtherFiWithdrawalAdapter, IEtherFiWithdrawRequestNFT} from "../src/adapters/EtherFiWithdrawalAdapter.sol";
import {MapleSyrupAdapter} from "../src/adapters/MapleSyrupAdapter.sol";
import {WeETHExitRouter} from "../src/periphery/WeETHExitRouter.sol";
import {MultiBidRouter} from "../src/periphery/MultiBidRouter.sol";
import {
    MockMapleGlobals,
    MockMaplePool,
    MockMaplePoolManager,
    MockMapleWithdrawalManager,
    MockStable
} from "./MapleSyrupAdapter.t.sol";

interface IERC721ReceiverCheck {
    function onERC721Received(address operator, address from, uint256 tokenId, bytes calldata data)
        external
        returns (bytes4);
}

contract RouterMockToken {
    uint256 public transferDeficitWei;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function setTransferDeficit(uint256 deficit) external {
        transferDeficitWei = deficit;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function burn(address from, uint256 amount) external {
        require(balanceOf[from] >= amount, "BAL");
        balanceOf[from] -= amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        return _move(msg.sender, to, amount, false);
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            require(allowed >= amount, "ALLOW");
            allowance[from][msg.sender] = allowed - amount;
        }
        return _move(from, to, amount, true);
    }

    function _move(address from, address to, uint256 amount, bool applyDeficit) internal returns (bool) {
        require(balanceOf[from] >= amount, "BAL");
        balanceOf[from] -= amount;
        uint256 credit = amount;
        if (applyDeficit && transferDeficitWei != 0 && amount > transferDeficitWei) {
            credit = amount - transferDeficitWei;
        }
        balanceOf[to] += credit;
        return true;
    }

    function getPooledEthByShares(uint256 shares) external pure returns (uint256) {
        return shares;
    }

    function paused() external pure returns (bool) {
        return false;
    }

    function pausedUntil() external pure returns (uint256) {
        return 0;
    }
}

contract RouterMockWeETH is RouterMockToken {
    address public immutable eETH;
    address public immutable liquidityPool;
    uint256 public rate = 1.11e18;

    constructor(address _eETH, address _lp) {
        eETH = _eETH;
        liquidityPool = _lp;
    }

    function setRate(uint256 newRate) external {
        rate = newRate;
    }

    function getEETHByWeETH(uint256 weETHAmount) public view returns (uint256) {
        return (weETHAmount * rate) / 1e18;
    }

    function unwrap(uint256 weETHAmount) external returns (uint256 eEthOut) {
        require(balanceOf[msg.sender] >= weETHAmount, "BAL");
        balanceOf[msg.sender] -= weETHAmount;
        eEthOut = getEETHByWeETH(weETHAmount);
        RouterMockToken(eETH).mint(msg.sender, eEthOut);
    }
}

contract RouterMockEtherFiNFT is IEtherFiWithdrawRequestNFT {
    address public immutable liquidityPool;
    uint32 public nextRequestId = 1;
    uint32 public feeGweiDefault;

    mapping(uint256 => WithdrawRequest) internal _reqs;
    mapping(uint256 => address) internal _owners;
    mapping(uint256 => address) public getApproved;

    constructor(address _lp) {
        liquidityPool = _lp;
    }

    function setFeeGwei(uint32 feeGwei) external {
        feeGweiDefault = feeGwei;
    }

    function mintSafe(address to, uint96 amount) external returns (uint256 id) {
        require(msg.sender == liquidityPool, "ONLY_LP");
        id = nextRequestId++;
        _reqs[id] = WithdrawRequest(amount, amount, true, feeGweiDefault);
        _owners[id] = to;
        if (to.code.length > 0) {
            bytes4 magic = IERC721ReceiverCheck(to).onERC721Received(msg.sender, address(0), id, "");
            require(magic == 0x150b7a02, "BAD_RECEIVER");
        }
    }

    function getRequest(uint256 requestId) external view returns (WithdrawRequest memory) {
        return _reqs[requestId];
    }

    function getClaimableAmount(uint256 requestId) external view returns (uint256) {
        return _reqs[requestId].amountOfEEth;
    }

    function isFinalized(uint256) external pure returns (bool) {
        return false;
    }

    function ownerOf(uint256 requestId) external view returns (address) {
        address o = _owners[requestId];
        require(o != address(0), "UNKNOWN");
        return o;
    }

    function approve(address to, uint256 requestId) external {
        require(_owners[requestId] == msg.sender, "NOT_OWNER");
        getApproved[requestId] = to;
    }

    function transferFrom(address from, address to, uint256 requestId) external {
        require(_owners[requestId] == from, "FROM");
        require(msg.sender == from || getApproved[requestId] == msg.sender, "APPROVE");
        getApproved[requestId] = address(0);
        _owners[requestId] = to;
    }

    function paused() external pure returns (bool) {
        return false;
    }

    function pausedUntil() external pure returns (uint256) {
        return 0;
    }
}

contract RouterMockEtherFiPool {
    address public immutable eETH;
    RouterMockEtherFiNFT public nft;

    constructor(address _eETH) {
        eETH = _eETH;
    }

    function setNFT(address _nft) external {
        nft = RouterMockEtherFiNFT(_nft);
    }

    function amountForShare(uint256 share) external pure returns (uint256) {
        return share;
    }

    function requestWithdraw(address recipient, uint256 amount) external returns (uint256) {
        require(RouterMockToken(eETH).transferFrom(msg.sender, address(this), amount), "TF");
        require(amount <= type(uint96).max, "U96");
        // forge-lint: disable-next-line(unsafe-typecast)
        return nft.mintSafe(recipient, uint96(amount));
    }

    function paused() external pure returns (bool) {
        return false;
    }

    function pausedUntil() external pure returns (uint256) {
        return 0;
    }
}

contract RouterMockLidoQueue is ILidoWithdrawalQueue {
    RouterMockToken public immutable stETH;
    RouterMockToken public immutable wstETH;
    uint256 public wstRate = 1.19e18;
    uint256 public lastRequestId;
    bool public isBunkerModeActive;
    bool public isPaused;

    mapping(uint256 => WithdrawalRequestStatus) internal _reqs;
    mapping(uint256 => address) public getApproved;

    constructor(address _stETH, address _wstETH) {
        stETH = RouterMockToken(_stETH);
        wstETH = RouterMockToken(_wstETH);
    }

    function requestWithdrawals(uint256[] calldata amounts, address owner)
        external
        returns (uint256[] memory ids)
    {
        ids = new uint256[](amounts.length);
        for (uint256 i = 0; i < amounts.length; ++i) {
            uint256 a = amounts[i];
            require(a >= 100 && a <= 1_000 ether, "LIDO_BOUNDS");
            require(stETH.transferFrom(msg.sender, address(this), a), "TF");
            uint256 id = ++lastRequestId;
            // forge-lint: disable-next-line(block-timestamp)
            _reqs[id] = WithdrawalRequestStatus(a, a, owner, block.timestamp, false, false);
            ids[i] = id;
        }
    }

    function requestWithdrawalsWstETH(uint256[] calldata amounts, address owner)
        external
        returns (uint256[] memory ids)
    {
        ids = new uint256[](amounts.length);
        for (uint256 i = 0; i < amounts.length; ++i) {
            uint256 a = amounts[i];
            require(a >= 100, "LIDO_MIN");
            uint256 stAmt = (a * wstRate) / 1e18;
            require(stAmt <= 1_000 ether, "LIDO_MAX");
            require(wstETH.transferFrom(msg.sender, address(this), a), "TF");
            uint256 id = ++lastRequestId;
            // forge-lint: disable-next-line(block-timestamp)
            _reqs[id] = WithdrawalRequestStatus(stAmt, stAmt, owner, block.timestamp, false, false);
            ids[i] = id;
        }
    }

    function getWithdrawalStatus(uint256[] calldata ids)
        external
        view
        returns (WithdrawalRequestStatus[] memory out)
    {
        out = new WithdrawalRequestStatus[](ids.length);
        for (uint256 i = 0; i < ids.length; ++i) {
            out[i] = _reqs[ids[i]];
        }
    }

    function getLastCheckpointIndex() external pure returns (uint256) {
        return 0;
    }

    function findCheckpointHints(uint256[] calldata ids, uint256, uint256)
        external
        pure
        returns (uint256[] memory out)
    {
        out = new uint256[](ids.length);
    }

    function getClaimableEther(uint256[] calldata ids, uint256[] calldata)
        external
        pure
        returns (uint256[] memory out)
    {
        out = new uint256[](ids.length);
    }

    function ownerOf(uint256 id) external view returns (address) {
        address o = _reqs[id].owner;
        require(o != address(0), "UNKNOWN");
        return o;
    }

    function approve(address to, uint256 id) external {
        require(_reqs[id].owner == msg.sender, "NOT_OWNER");
        getApproved[id] = to;
    }

    function transferFrom(address from, address to, uint256 id) external {
        require(_reqs[id].owner == from, "FROM");
        require(msg.sender == from || getApproved[id] == msg.sender, "APPROVE");
        getApproved[id] = address(0);
        _reqs[id].owner = to;
    }
}

contract ReentrantMakerMock is IERC1271, IQueueMakerCallback {
    address public immutable rfq;
    address public immutable payoutToken;
    address public target;
    bytes public attackCalldata;
    bool public reenterSucceeded;

    constructor(address _rfq, address _payoutToken) {
        rfq = _rfq;
        payoutToken = _payoutToken;
    }

    function arm(address _target, bytes calldata _data) external {
        target = _target;
        attackCalldata = _data;
        reenterSucceeded = false;
    }

    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0x1626ba7e;
    }

    function onQueueRFQFill(address, uint256 amountDue, address, uint256, bytes calldata) external {
        (bool ok,) = target.call(attackCalldata);
        reenterSucceeded = ok;
        RouterMockToken(payoutToken).approve(rfq, amountDue);
    }
}

contract PeripheryRoutersTest is TestBase {
    QueueRFQ internal rfq;
    RouterMockToken internal weth;
    RouterMockToken internal stEth;
    RouterMockToken internal wstEth;
    RouterMockLidoQueue internal lidoQ;
    LidoWithdrawalAdapter internal lidoAdapter;

    RouterMockToken internal eEth;
    RouterMockEtherFiPool internal efPool;
    RouterMockEtherFiNFT internal efNft;
    RouterMockWeETH internal weEth;
    EtherFiWithdrawalAdapter internal efAdapter;

    MockStable internal usdc;
    MockMapleGlobals internal mapleGlobals;
    MockMaplePoolManager internal mapleMgr;
    MockMapleWithdrawalManager internal mapleWm;
    MockMaplePool internal maplePool;
    MapleSyrupAdapter internal mapleAdapter;

    WeETHExitRouter internal weRouter;
    MultiBidRouter internal multiRouter;

    uint256 internal constant MAKER_A_PK = 0xA11;
    uint256 internal constant MAKER_B_PK = 0xB22;
    uint256 internal constant MAKER_C_PK = 0xC33;
    address internal makerA;
    address internal makerB;
    address internal makerC;
    address internal seller = address(0x5E11);
    address internal feeRecipient = address(0xFEE1);

    function setUp() public {
        makerA = vm.addr(MAKER_A_PK);
        makerB = vm.addr(MAKER_B_PK);
        makerC = vm.addr(MAKER_C_PK);

        rfq = new QueueRFQ(feeRecipient, 200); // 2.00 bps
        weth = new RouterMockToken();
        stEth = new RouterMockToken();
        wstEth = new RouterMockToken();
        lidoQ = new RouterMockLidoQueue(address(stEth), address(wstEth));
        lidoAdapter = new LidoWithdrawalAdapter(address(rfq), address(lidoQ), address(weth), address(stEth), address(wstEth));

        eEth = new RouterMockToken();
        efPool = new RouterMockEtherFiPool(address(eEth));
        efNft = new RouterMockEtherFiNFT(address(efPool));
        efPool.setNFT(address(efNft));
        weEth = new RouterMockWeETH(address(eEth), address(efPool));
        efAdapter = new EtherFiWithdrawalAdapter(address(rfq), address(efNft), address(weth));

        usdc = new MockStable(false);
        mapleGlobals = new MockMapleGlobals();
        mapleMgr = new MockMaplePoolManager(address(mapleGlobals));
        maplePool = new MockMaplePool(address(usdc), address(mapleMgr));
        mapleWm = new MockMapleWithdrawalManager(address(maplePool));
        mapleMgr.setWithdrawalManager(address(mapleWm));
        mapleAdapter = new MapleSyrupAdapter(address(rfq), address(maplePool));

        weRouter = new WeETHExitRouter(address(rfq), address(efAdapter), address(weEth));
        multiRouter = new MultiBidRouter(address(rfq), address(lidoAdapter), address(weRouter));

        address[3] memory makers = [makerA, makerB, makerC];
        for (uint256 i = 0; i < 3; ++i) {
            weth.mint(makers[i], 50_000 ether);
            usdc.mint(makers[i], 20_000_000e6);
            vm.startPrank(makers[i]);
            weth.approve(address(rfq), type(uint256).max);
            usdc.approve(address(rfq), type(uint256).max);
            vm.stopPrank();
        }
    }

    function _sign(uint256 pk, QueueRFQ.QueueBid memory bid) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, rfq.hashDigest(bid));
        return abi.encodePacked(r, s, v);
    }

    function _mkBid(
        address maker,
        address adapter,
        address payoutToken,
        uint32 discountCbp,
        uint256 minFace,
        uint256 maxFace,
        uint256 maxTotal,
        uint256 nonce
    ) internal view returns (QueueRFQ.QueueBid memory) {
        return QueueRFQ.QueueBid({
            maker: maker,
            recipient: maker,
            adapter: adapter,
            payoutToken: payoutToken,
            discountCbp: discountCbp,
            maxQueuePos: 1_000_000,
            minFaceValue: minFace,
            maxFaceValue: maxFace,
            maxTotalFace: maxTotal,
            deadline: block.timestamp + 300,
            nonce: nonce,
            requireSafe: true,
            allowClaimable: false,
            useCallback: false
        });
    }

    function test_WeETHExitRouter_RequestAndFillWeETH_WithRateAndFeeGwei() public {
        efNft.setFeeGwei(500_000); // 0.0005 ETH exit fee
        weEth.mint(seller, 100 ether);
        uint256 expectedEEth = 111 ether;
        uint256 expectedFace = expectedEEth - 0.0005 ether;
        (uint256 expGross, uint256 expFee, uint256 expPaid) = rfq.quotePayout(expectedFace, 1000);

        QueueRFQ.QueueBid memory bid =
            _mkBid(makerA, address(efAdapter), address(weth), 1000, 1 ether, 200 ether, 500 ether, 1);
        bytes memory sig = _sign(MAKER_A_PK, bid);

        vm.startPrank(seller);
        weEth.approve(address(weRouter), 100 ether);
        (uint256 reqId, uint256 paid, uint256 fee) = weRouter.requestAndFillWeETH(100 ether, bid, sig, expPaid, "");
        vm.stopPrank();

        assertEq(reqId, 1, "reqId 1");
        assertEq(paid, expPaid, "exact payout");
        assertEq(fee, expFee, "exact fee");
        assertEq(paid + fee, expGross, "conservation");
        assertEq(weth.balanceOf(seller), expPaid, "seller got WETH");
        assertEq(weth.balanceOf(feeRecipient), expFee, "fee recipient got fee");
        assertEq(efNft.ownerOf(reqId), makerA, "maker owns NFT");
        assertEq(weEth.balanceOf(address(weRouter)), 0, "0 weETH residual");
        assertEq(eEth.balanceOf(address(weRouter)), 0, "0 eETH residual");
        assertEq(weth.balanceOf(address(weRouter)), 0, "0 WETH residual");
        assertEq(eEth.allowance(address(weRouter), address(efPool)), 0, "0 residual allowance");
    }

    function test_WeETHExitRouter_RequestAndFillEETH_WithRebaseDeficit() public {
        eEth.mint(seller, 50 ether);
        eEth.setTransferDeficit(2); // 2 wei rebasing share loss on transferFrom
        uint256 expectedFace = 50 ether - 2;
        (, uint256 expFee, uint256 expPaid) = rfq.quotePayout(expectedFace, 800);

        QueueRFQ.QueueBid memory bid =
            _mkBid(makerA, address(efAdapter), address(weth), 800, 1 ether, 100 ether, 500 ether, 2);
        bytes memory sig = _sign(MAKER_A_PK, bid);

        vm.startPrank(seller);
        eEth.approve(address(weRouter), 50 ether);
        (uint256 reqId, uint256 paid, uint256 fee) = weRouter.requestAndFillEETH(50 ether, bid, sig, expPaid, "");
        vm.stopPrank();

        assertEq(reqId, 1, "reqId");
        assertEq(paid, expPaid, "exact deficit-adjusted payout");
        assertEq(fee, expFee, "exact deficit-adjusted fee");
        assertEq(efNft.ownerOf(reqId), makerA, "maker owns NFT");
    }

    function test_WeETHExitRouter_ConstructorAndGuards() public {
        vm.expectRevert(WeETHExitRouter.ZeroAddress.selector);
        new WeETHExitRouter(address(0), address(efAdapter), address(weEth));

        QueueRFQ otherRfq = new QueueRFQ(feeRecipient, 200);
        vm.expectRevert(WeETHExitRouter.QueueRFQMismatch.selector);
        new WeETHExitRouter(address(otherRfq), address(efAdapter), address(weEth));

        RouterMockWeETH badWeEth = new RouterMockWeETH(address(stEth), address(efPool));
        vm.expectRevert(WeETHExitRouter.TokenMismatch.selector);
        new WeETHExitRouter(address(rfq), address(efAdapter), address(badWeEth));

        // Reject unsolicited ERC-721 callback outside active exit
        vm.prank(address(efNft));
        vm.expectRevert(WeETHExitRouter.UnexpectedNFT.selector);
        weRouter.onERC721Received(seller, seller, 1, "");

        QueueRFQ.QueueBid memory bid =
            _mkBid(makerA, address(lidoAdapter), address(weth), 1000, 1 ether, 100 ether, 100 ether, 1);
        vm.prank(seller);
        vm.expectRevert(WeETHExitRouter.AdapterMismatch.selector);
        weRouter.requestAndFillWeETH(10 ether, bid, "", 0, "");

        // Reject > uint96.max eETH
        uint256 huge = uint256(type(uint96).max) + 10;
        eEth.mint(seller, huge);
        QueueRFQ.QueueBid memory efBid =
            _mkBid(makerA, address(efAdapter), address(weth), 1000, 1, huge, huge, 9);
        bytes memory efSig = _sign(MAKER_A_PK, efBid);
        vm.startPrank(seller);
        eEth.approve(address(weRouter), huge);
        vm.expectRevert(WeETHExitRouter.AmountTooLarge.selector);
        weRouter.requestAndFillEETH(huge, efBid, efSig, 0, "");
        vm.stopPrank();
    }

    function test_WeETHExitRouter_BlocksReentrancy() public {
        ReentrantMakerMock evil = new ReentrantMakerMock(address(rfq), address(weth));
        weth.mint(address(evil), 500 ether);
        weEth.mint(seller, 10 ether);

        QueueRFQ.QueueBid memory bid =
            _mkBid(address(evil), address(efAdapter), address(weth), 500, 1 ether, 100 ether, 500 ether, 1);
        bid.useCallback = true;
        evil.arm(
            address(weRouter),
            abi.encodeCall(WeETHExitRouter.requestAndFillWeETH, (1 ether, bid, hex"01", 0, ""))
        );

        vm.startPrank(seller);
        weEth.approve(address(weRouter), 10 ether);
        weRouter.requestAndFillWeETH(10 ether, bid, hex"01", 0, "");
        vm.stopPrank();

        assertTrue(!evil.reenterSucceeded(), "reentrancy blocked by transient lock");
    }

    function test_MultiBidRouter_SplitStETH_ThreeMakers_AutoChunk_Deficit_AndDustRefund() public {
        // Leg 0: 2,000 stETH + 40 wei trailing dust -> chunks 1,000 + 1,000 (40 wei refunded)
        // Leg 1: 600 stETH -> chunk 600
        // Leg 2: 200 stETH -> 2 wei transfer deficit -> chunk 200 ether - 2
        uint256 leg0Amt = 2_000 ether + 40;
        uint256 leg1Amt = 600 ether;
        uint256 leg2Amt = 200 ether;
        uint256 total = leg0Amt + leg1Amt + leg2Amt;

        stEth.mint(seller, total);
        stEth.setTransferDeficit(2);

        QueueRFQ.QueueBid memory bA =
            _mkBid(makerA, address(lidoAdapter), address(weth), 600, 100 ether, 1_000 ether, 2_000 ether, 1);
        QueueRFQ.QueueBid memory bB =
            _mkBid(makerB, address(lidoAdapter), address(weth), 900, 100 ether, 1_000 ether, 600 ether, 1);
        QueueRFQ.QueueBid memory bC =
            _mkBid(makerC, address(lidoAdapter), address(weth), 1200, 100 ether, 1_000 ether, 500 ether, 1);

        MultiBidRouter.SplitLeg[] memory legs = new MultiBidRouter.SplitLeg[](3);
        legs[0] = MultiBidRouter.SplitLeg(leg0Amt, bA, _sign(MAKER_A_PK, bA), "");
        legs[1] = MultiBidRouter.SplitLeg(leg1Amt, bB, _sign(MAKER_B_PK, bB), "");
        legs[2] = MultiBidRouter.SplitLeg(leg2Amt, bC, _sign(MAKER_C_PK, bC), "");

        (, uint256 f0a, uint256 p0a) = rfq.quotePayout(1_000 ether, 600);
        (, uint256 f0b, uint256 p0b) = rfq.quotePayout(1_000 ether, 600);
        (, uint256 f1, uint256 p1) = rfq.quotePayout(600 ether, 900);
        (, uint256 f2, uint256 p2) = rfq.quotePayout(200 ether - 2, 1200);
        uint256 expPaid = p0a + p0b + p1 + p2;
        uint256 expFee = f0a + f0b + f1 + f2;

        vm.startPrank(seller);
        stEth.approve(address(multiRouter), total);
        (uint256[] memory ids, uint256 paid, uint256 fee) = multiRouter.splitStETH(legs, expPaid);
        vm.stopPrank();

        assertEq(ids.length, 4, "4 Lido NFTs minted");
        assertEq(paid, expPaid, "exact multi-maker stETH payout");
        assertEq(fee, expFee, "exact multi-maker stETH fee");
        assertEq(lidoQ.ownerOf(ids[0]), makerA, "chunk 0 to makerA");
        assertEq(lidoQ.ownerOf(ids[1]), makerA, "chunk 1 to makerA");
        assertEq(lidoQ.ownerOf(ids[2]), makerB, "chunk 2 to makerB");
        assertEq(lidoQ.ownerOf(ids[3]), makerC, "chunk 3 to makerC");
        assertEq(weth.balanceOf(seller), expPaid, "seller got WETH directly");
        assertEq(weth.balanceOf(address(multiRouter)), 0, "0 WETH stuck");
        assertEq(stEth.balanceOf(address(multiRouter)), 0, "0 stETH stuck");
        assertEq(stEth.balanceOf(seller), 40, "40 wei dust refunded to seller");
        assertEq(stEth.allowance(address(multiRouter), address(lidoQ)), 0, "0 allowance");
    }

    function test_MultiBidRouter_SplitWstETH_TwoMakers() public {
        uint256 total = 1_000 ether; // 600 + 400 wstETH
        wstEth.mint(seller, total);

        QueueRFQ.QueueBid memory bA =
            _mkBid(makerA, address(lidoAdapter), address(weth), 700, 100 ether, 1_000 ether, 1_000 ether, 2);
        QueueRFQ.QueueBid memory bB =
            _mkBid(makerB, address(lidoAdapter), address(weth), 1100, 100 ether, 1_000 ether, 1_000 ether, 2);

        MultiBidRouter.SplitLeg[] memory legs = new MultiBidRouter.SplitLeg[](2);
        legs[0] = MultiBidRouter.SplitLeg(600 ether, bA, _sign(MAKER_A_PK, bA), "");
        legs[1] = MultiBidRouter.SplitLeg(400 ether, bB, _sign(MAKER_B_PK, bB), "");

        (, uint256 f0, uint256 p0) = rfq.quotePayout((600 ether * 1.19e18) / 1e18, 700);
        (, uint256 f1, uint256 p1) = rfq.quotePayout((400 ether * 1.19e18) / 1e18, 1100);

        vm.startPrank(seller);
        wstEth.approve(address(multiRouter), total);
        (uint256[] memory ids, uint256 paid, uint256 fee) = multiRouter.splitWstETH(legs, p0 + p1);
        vm.stopPrank();

        assertEq(ids.length, 2, "2 wstETH NFTs");
        assertEq(paid, p0 + p1, "exact payout");
        assertEq(fee, f0 + f1, "exact fee");
        assertEq(lidoQ.ownerOf(ids[0]), makerA, "makerA");
        assertEq(lidoQ.ownerOf(ids[1]), makerB, "makerB");
        assertEq(wstEth.balanceOf(address(multiRouter)), 0, "0 wstETH stuck");
    }

    function test_MultiBidRouter_SplitWeETH_TwoMakers() public {
        uint256 total = 1_500 ether; // 900 + 600 weETH
        weEth.mint(seller, total);

        QueueRFQ.QueueBid memory bA =
            _mkBid(makerA, address(efAdapter), address(weth), 850, 10 ether, 2_000 ether, 2_000 ether, 3);
        QueueRFQ.QueueBid memory bB =
            _mkBid(makerB, address(efAdapter), address(weth), 1250, 10 ether, 2_000 ether, 2_000 ether, 3);

        MultiBidRouter.SplitLeg[] memory legs = new MultiBidRouter.SplitLeg[](2);
        legs[0] = MultiBidRouter.SplitLeg(900 ether, bA, _sign(MAKER_A_PK, bA), "");
        legs[1] = MultiBidRouter.SplitLeg(600 ether, bB, _sign(MAKER_B_PK, bB), "");

        (, uint256 f0, uint256 p0) = rfq.quotePayout((900 ether * 1.11e18) / 1e18, 850);
        (, uint256 f1, uint256 p1) = rfq.quotePayout((600 ether * 1.11e18) / 1e18, 1250);

        vm.startPrank(seller);
        weEth.approve(address(multiRouter), total);
        (uint256[] memory ids, uint256 paid, uint256 fee) = multiRouter.splitWeETH(legs, p0 + p1);
        vm.stopPrank();

        assertEq(ids.length, 2, "2 ether.fi NFTs");
        assertEq(paid, p0 + p1, "exact payout");
        assertEq(fee, f0 + f1, "exact fee");
        assertEq(efNft.ownerOf(ids[0]), makerA, "makerA");
        assertEq(efNft.ownerOf(ids[1]), makerB, "makerB");
        assertEq(weEth.balanceOf(address(multiRouter)), 0, "0 weETH");
        assertEq(eEth.balanceOf(address(multiRouter)), 0, "0 eETH");
    }

    function test_MultiBidRouter_SplitMaple_TenMillionAcrossThreeMakers() public {
        // 1.2 USDC/share -> 4M + 3.5M + 2.5M USDC = 10M USDC notional
        uint256 s0 = 3_000_000e6; // 3.6M USDC
        uint256 s1 = 3_000_000e6; // 3.6M USDC
        uint256 s2 = 2_500_000e6; // 3.0M USDC
        uint256 totalShares = s0 + s1 + s2;
        // 1 share = 1.20 USDC -> 8.5M shares = 10.2M USDC notional
        maplePool.mintShares(seller, totalShares, 10_200_000e6);
        usdc.mint(address(maplePool), 10_200_000e6);

        QueueRFQ.QueueBid memory bA =
            _mkBid(makerA, address(mapleAdapter), address(usdc), 1500, 100_000e6, 5_000_000e6, 5_000_000e6, 4);
        QueueRFQ.QueueBid memory bB =
            _mkBid(makerB, address(mapleAdapter), address(usdc), 1800, 100_000e6, 5_000_000e6, 5_000_000e6, 4);
        QueueRFQ.QueueBid memory bC =
            _mkBid(makerC, address(mapleAdapter), address(usdc), 2200, 100_000e6, 5_000_000e6, 5_000_000e6, 4);

        MultiBidRouter.SplitLeg[] memory legs = new MultiBidRouter.SplitLeg[](3);
        legs[0] = MultiBidRouter.SplitLeg(s0, bA, _sign(MAKER_A_PK, bA), "");
        legs[1] = MultiBidRouter.SplitLeg(s1, bB, _sign(MAKER_B_PK, bB), "");
        legs[2] = MultiBidRouter.SplitLeg(s2, bC, _sign(MAKER_C_PK, bC), "");

        (, uint256 f0, uint256 p0) = rfq.quotePayout(3_600_000e6, 1500);
        (, uint256 f1, uint256 p1) = rfq.quotePayout(3_600_000e6, 1800);
        (, uint256 f2, uint256 p2) = rfq.quotePayout(3_000_000e6, 2200);

        vm.startPrank(seller);
        maplePool.approve(address(multiRouter), totalShares);
        (uint256[] memory tids, uint256 paid, uint256 fee) =
            multiRouter.splitMaple(address(mapleAdapter), legs, p0 + p1 + p2);
        vm.stopPrank();

        assertEq(tids.length, 3, "3 Maple tickets");
        assertEq(paid, p0 + p1 + p2, "exact 10.2M USDC split payout");
        assertEq(fee, f0 + f1 + f2, "exact split fee");
        assertEq(mapleAdapter.ownerOf(tids[0]), makerA, "ticket 0 makerA");
        assertEq(mapleAdapter.ownerOf(tids[1]), makerB, "ticket 1 makerB");
        assertEq(mapleAdapter.ownerOf(tids[2]), makerC, "ticket 2 makerC");
        assertEq(usdc.balanceOf(seller), paid, "seller got USDC directly");
        assertEq(usdc.balanceOf(address(multiRouter)), 0, "0 USDC stuck");
        assertEq(maplePool.allowance(address(multiRouter), address(mapleAdapter)), 0, "0 pool allowance");
    }

    function test_MultiBidRouter_RevertsOnInvalidInputs() public {
        MultiBidRouter.SplitLeg[] memory empty = new MultiBidRouter.SplitLeg[](0);
        vm.expectRevert(MultiBidRouter.EmptyLegs.selector);
        multiRouter.splitStETH(empty, 0);

        // PayoutTokenMismatch across legs
        QueueRFQ.QueueBid memory bA =
            _mkBid(makerA, address(lidoAdapter), address(weth), 500, 1 ether, 100 ether, 100 ether, 10);
        QueueRFQ.QueueBid memory bBad =
            _mkBid(makerB, address(lidoAdapter), address(usdc), 500, 1 ether, 100 ether, 100 ether, 10);
        MultiBidRouter.SplitLeg[] memory mixed = new MultiBidRouter.SplitLeg[](2);
        mixed[0] = MultiBidRouter.SplitLeg(10 ether, bA, "", "");
        mixed[1] = MultiBidRouter.SplitLeg(10 ether, bBad, "", "");
        vm.expectRevert(MultiBidRouter.PayoutTokenMismatch.selector);
        multiRouter.splitStETH(mixed, 0);

        // Unconfigured router reverts
        MultiBidRouter mapleOnly = new MultiBidRouter(address(rfq), address(0), address(0));
        MultiBidRouter.SplitLeg[] memory one = new MultiBidRouter.SplitLeg[](1);
        one[0] = MultiBidRouter.SplitLeg(10 ether, bA, "", "");
        vm.expectRevert(MultiBidRouter.RouterNotConfigured.selector);
        mapleOnly.splitStETH(one, 0);
        vm.expectRevert(MultiBidRouter.RouterNotConfigured.selector);
        mapleOnly.splitWeETH(one, 0);

        // Excess > 4 wei stETH deficit reverts
        stEth.mint(seller, 10 ether);
        stEth.setTransferDeficit(5);
        one[0] = MultiBidRouter.SplitLeg(10 ether, bA, _sign(MAKER_A_PK, bA), "");
        vm.startPrank(seller);
        stEth.approve(address(multiRouter), 10 ether);
        vm.expectRevert(MultiBidRouter.InsufficientReceived.selector);
        multiRouter.splitStETH(one, 0);
        vm.stopPrank();
        stEth.setTransferDeficit(0);

        // BatchTooLarge (> 20 chunks)
        stEth.mint(seller, 21_000 ether);
        QueueRFQ.QueueBid memory bHuge =
            _mkBid(makerA, address(lidoAdapter), address(weth), 500, 1 ether, 1_000 ether, 25_000 ether, 11);
        one[0] = MultiBidRouter.SplitLeg(21_000 ether, bHuge, _sign(MAKER_A_PK, bHuge), "");
        vm.startPrank(seller);
        stEth.approve(address(multiRouter), 21_000 ether);
        vm.expectRevert(MultiBidRouter.BatchTooLarge.selector);
        multiRouter.splitStETH(one, 0);
        vm.stopPrank();

        // Slippage check
        stEth.mint(seller, 10 ether);
        one[0] = MultiBidRouter.SplitLeg(10 ether, bA, _sign(MAKER_A_PK, bA), "");
        vm.startPrank(seller);
        stEth.approve(address(multiRouter), 10 ether);
        vm.expectRevert(MultiBidRouter.SplitSlippageExceeded.selector);
        multiRouter.splitStETH(one, 10 ether);
        vm.stopPrank();

        // Unsolicited NFT transfer rejected
        vm.prank(address(efNft));
        vm.expectRevert(MultiBidRouter.UnexpectedNFT.selector);
        multiRouter.onERC721Received(seller, seller, 1, "");
    }
}
