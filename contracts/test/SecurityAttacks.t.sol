// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {LidoWithdrawalAdapter, ILidoWithdrawalQueue} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {EtherFiWithdrawalAdapter, IEtherFiWithdrawRequestNFT} from "../src/adapters/EtherFiWithdrawalAdapter.sol";
import {ERC7540AdapterFactory, ERC7540QueueAdapter, ERC7540TicketClone} from "../src/adapters/ERC7540CloneFactory.sol";
import {AaveV3MakerVault} from "../src/maker/AaveV3MakerVault.sol";
import {MockERC20, MockQueueAdapter, MockAavePool} from "./QueueRFQ.t.sol";

contract MockPartialERC7540 is MockERC20 {
    address public immutable asset;
    bool public revertSelfApprove;
    bool public attemptReenterClaim;
    ERC7540QueueAdapter public targetAdapter;
    uint256 public reenterTicketId;
    bool public reenterBlocked;
    bool public crossApproveBlocked;
    bool public crossTransferBlocked;
    bool public crossViewBlocked;
    bool public attemptCrossReenter;

    mapping(uint256 => mapping(address => uint256)) public pendingRedeemRequest;
    mapping(uint256 => mapping(address => uint256)) public claimableRedeemRequest;

    constructor(address _asset) MockERC20("pERC7540", 6) {
        asset = _asset;
    }

    function setRevertSelfApprove(bool v) external {
        revertSelfApprove = v;
    }

    function setReenter(ERC7540QueueAdapter a, uint256 tid) external {
        attemptReenterClaim = true;
        targetAdapter = a;
        reenterTicketId = tid;
    }

    function setCrossReenter(ERC7540QueueAdapter a, uint256 tid) external {
        attemptCrossReenter = true;
        targetAdapter = a;
        reenterTicketId = tid;
    }

    function approveSelfCheck(address spender, uint256 amt) internal returns (bool) {
        if (revertSelfApprove && spender == address(this)) revert("NO_SELF_APPROVE");
        allowance[msg.sender][spender] = amt;
        return true;
    }

    function convertToAssets(uint256 shares) public pure returns (uint256) {
        return shares; // 1:1
    }

    /// @dev ERC-7540: assets claimable by `controller` at the settled rate (the adapter prices with it, N-03)
    function maxWithdraw(address controller) external view returns (uint256) {
        return claimableRedeemRequest[0][controller];
    }

    /// @dev ERC-4626: shares `controller` can redeem now (the adapter cross-checks it, R-03 / R-16)
    function maxRedeem(address controller) external view returns (uint256) {
        return claimableRedeemRequest[0][controller];
    }

    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256) {
        require(owner == msg.sender, "OWNER");
        balanceOf[owner] -= shares;
        // Standard ERC-7540 constant requestId = 0 per isolated controller clone
        pendingRedeemRequest[0][controller] += shares;
        return 0;
    }

    function settlePartial(address controller, uint256 shares) external {
        pendingRedeemRequest[0][controller] -= shares;
        claimableRedeemRequest[0][controller] += shares;
    }

    function redeem(uint256 shares, address receiver, address controller) external returns (uint256) {
        require(msg.sender == controller, "CTRL");
        claimableRedeemRequest[0][controller] -= shares;
        if (attemptReenterClaim) {
            attemptReenterClaim = false;
            try targetAdapter.claim(reenterTicketId, receiver) {
                reenterBlocked = false;
            } catch (bytes memory err) {
                reenterBlocked = bytes4(err) == ERC7540QueueAdapter.Reentrancy.selector;
            }
        }
        if (attemptCrossReenter) {
            attemptCrossReenter = false;
            try targetAdapter.approve(address(0xBEEF), reenterTicketId) {
                crossApproveBlocked = false;
            } catch (bytes memory errA) {
                crossApproveBlocked = bytes4(errA) == ERC7540QueueAdapter.Reentrancy.selector;
            }
            try targetAdapter.transferFrom(receiver, address(0xBEEF), reenterTicketId) {
                crossTransferBlocked = false;
            } catch (bytes memory errT) {
                crossTransferBlocked = bytes4(errT) == ERC7540QueueAdapter.Reentrancy.selector;
            }
            try targetAdapter.getClaimInfo(reenterTicketId) {
                crossViewBlocked = false;
            } catch (bytes memory errV) {
                crossViewBlocked = bytes4(errV) == ERC7540QueueAdapter.Reentrancy.selector;
            }
        }
        MockERC20(asset).mint(receiver, shares);
        return shares;
    }
}

contract MockSelfApproveRevertERC7540 {
    address public immutable asset;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(uint256 => mapping(address => uint256)) public pendingRedeemRequest;
    mapping(uint256 => mapping(address => uint256)) public claimableRedeemRequest;

    constructor(address _asset) {
        asset = _asset;
    }

    function mint(address to, uint256 amt) external {
        balanceOf[to] += amt;
    }

    function approve(address spender, uint256 amt) external returns (bool) {
        if (spender == address(this)) revert("SELF_APPROVE_FORBIDDEN");
        allowance[msg.sender][spender] = amt;
        return true;
    }

    function transferFrom(address from, address to, uint256 amt) external returns (bool) {
        allowance[from][msg.sender] -= amt;
        balanceOf[from] -= amt;
        // Simulate 1% transfer fee on shares
        balanceOf[to] += (amt * 99) / 100;
        return true;
    }

    function convertToAssets(uint256 shares) external pure returns (uint256) {
        return shares;
    }

    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256) {
        require(owner == msg.sender, "OWNER");
        balanceOf[owner] -= shares;
        pendingRedeemRequest[0][controller] += shares;
        return 0;
    }

    function redeem(uint256 shares, address receiver, address controller) external returns (uint256) {
        claimableRedeemRequest[0][controller] -= shares;
        MockERC20(asset).mint(receiver, shares);
        return shares;
    }
}

contract MockSlashableStETH is MockERC20 {
    uint256 public rateWad = 1e18;

    constructor() MockERC20("stETH", 18) {}

    function setRate(uint256 r) external {
        rateWad = r;
    }

    function getPooledEthByShares(uint256 shares) external view returns (uint256) {
        return (shares * rateWad) / 1e18;
    }
}

contract MockLidoQueue {
    mapping(uint256 => ILidoWithdrawalQueue.WithdrawalRequestStatus) public statusOf;
    mapping(uint256 => address) public ownerOf;
    uint256 public nextId = 100;
    bool public isBunkerModeActive;
    bool public isPaused;
    address public stETH;

    function setStETH(address _st) external {
        stETH = _st;
    }

    function requestWithdrawals(uint256[] calldata amounts, address owner) external returns (uint256[] memory ids) {
        ids = new uint256[](amounts.length);
        for (uint256 i = 0; i < amounts.length; i++) {
            require(amounts[i] >= 100 && amounts[i] <= 1_000 ether, "RANGE");
            if (stETH != address(0)) {
                MockERC20(stETH).transferFrom(msg.sender, address(this), amounts[i]);
            }
            uint256 id = ++nextId;
            ownerOf[id] = owner;
            statusOf[id] = ILidoWithdrawalQueue.WithdrawalRequestStatus(
                amounts[i], amounts[i], owner, block.timestamp, false, false
            );
            ids[i] = id;
        }
    }

    function setReq(uint256 id, address owner, uint256 stETHAmount, uint256 shares, bool finalized, bool claimed)
        external
    {
        ownerOf[id] = owner;
        statusOf[id] =
            ILidoWithdrawalQueue.WithdrawalRequestStatus(stETHAmount, shares, owner, block.timestamp, finalized, claimed);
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
            out[i] = (s.isFinalized && !s.isClaimed) ? s.amountOfStETH : 0;
        }
    }

    function transferFrom(address from, address to, uint256 id) external {
        require(ownerOf[id] == from, "OWNER");
        ownerOf[id] = to;
    }
}

/// @dev eETH stand-in: only the two pause getters the adapter reads (R-19).
contract MockEtherFiEETH {
    bool public paused;
    uint256 public pausedUntil;

    function setPaused(bool p) external {
        paused = p;
    }

    function setPausedUntil(uint256 t) external {
        pausedUntil = t;
    }
}

contract MockEtherFiLP {
    uint256 public rateWad = 1e18;
    address public immutable eETH = address(new MockEtherFiEETH());
    bool public paused;
    uint256 public pausedUntil;

    function setPaused(bool p) external {
        paused = p;
    }

    function setPausedUntil(uint256 t) external {
        pausedUntil = t;
    }

    function setRate(uint256 r) external {
        rateWad = r;
    }

    function amountForShare(uint256 s) external view returns (uint256) {
        return (s * rateWad) / 1e18;
    }
}

contract MockEtherFiNFT {
    address public immutable liquidityPool;
    mapping(uint256 => IEtherFiWithdrawRequestNFT.WithdrawRequest) public reqs;
    mapping(uint256 => bool) public isFinalized;
    mapping(uint256 => uint256) public claimable;
    mapping(uint256 => address) public ownerOf;
    bool public paused;
    uint256 public pausedUntil;

    function setPaused(bool p) external {
        paused = p;
    }

    function setPausedUntil(uint256 t) external {
        pausedUntil = t;
    }

    constructor(address _lp) {
        liquidityPool = _lp;
    }

    function setReq(uint256 id, address owner, uint96 amt, uint96 sh, bool valid, uint32 feeGwei, bool fin, uint256 cl)
        external
    {
        ownerOf[id] = owner;
        reqs[id] = IEtherFiWithdrawRequestNFT.WithdrawRequest(amt, sh, valid, feeGwei);
        isFinalized[id] = fin;
        claimable[id] = cl;
    }

    function getRequest(uint256 id) external view returns (IEtherFiWithdrawRequestNFT.WithdrawRequest memory) {
        return reqs[id];
    }

    function getClaimableAmount(uint256 id) external view returns (uint256) {
        return claimable[id];
    }

    function transferFrom(address from, address to, uint256 id) external {
        require(ownerOf[id] == from, "OWNER");
        ownerOf[id] = to;
    }
}

contract BadLengthERC1271 {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4, uint256) {
        return (0x1626ba7e, 123);
    }
}

contract MockERC721Simple {
    mapping(uint256 => address) public ownerOf;

    function mint(address to, uint256 id) external {
        ownerOf[id] = to;
    }

    function transferFrom(address from, address to, uint256 id) external {
        require(msg.sender == from && ownerOf[id] == from, "AUTH");
        ownerOf[id] = to;
    }
}

/// @title SecurityAttacksTest
/// @notice Regression PoC suite proving every High, Medium, and Low audit finding is patched.
contract SecurityAttacksTest is TestBase {
    QueueRFQ internal rfq;
    MockERC20 internal weth;
    MockERC20 internal usdc;
    MockQueueAdapter internal adapter;
    MockAavePool internal aave;

    uint256 internal makerPk = 0xAA11;
    address internal maker;
    address internal seller = address(0x5E11);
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

    /// @notice H-01: Partial ERC-7540 epoch settlements must NEVER burn remaining pending shares.
    function test_Attack_H01_PartialERC7540EpochNoFundLock() public {
        MockPartialERC7540 pv = new MockPartialERC7540(address(usdc));
        ERC7540AdapterFactory fac = new ERC7540AdapterFactory(address(rfq));
        ERC7540QueueAdapter qa = ERC7540QueueAdapter(fac.deployAdapter(address(pv)));

        pv.mint(seller, 1_000_000e6);
        vm.startPrank(seller);
        pv.approve(address(qa), 1_000_000e6);
        (uint256 tid, address clone) = qa.requestRedeemTicket(1_000_000e6);
        vm.stopPrank();

        // Epoch 1 settles only 40% (400k)
        pv.settlePartial(clone, 400_000e6);
        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertEq(ci.faceValue, 1_000_000e6, "total active = pending + claimable");
        assertTrue(!ci.isSafe, "not fully settled yet -> isSafe false");

        vm.prank(seller);
        uint256 got1 = qa.claim(tid, seller);
        assertEq(got1, 400_000e6, "claimed 40%");
        assertEq(qa.ownerOf(tid), seller, "ticket MUST stay alive for remaining 60%");
        assertEq(qa.getClaimInfo(tid).faceValue, 600_000e6, "remaining 600k visible");

        // Epoch 2 settles remaining 60% (600k)
        pv.settlePartial(clone, 600_000e6);
        assertTrue(qa.getClaimInfo(tid).isSafe, "now 100% settled -> isSafe true");
        vm.prank(seller);
        uint256 got2 = qa.claim(tid, seller);
        assertEq(got2, 600_000e6, "claimed remaining 60%");
        assertEq(qa.ownerOf(tid), address(0), "ticket cleanly burned after final claim");
        assertEq(usdc.balanceOf(seller), 1_000_000e6, "zero funds locked");
    }

    /// @notice H-02: MakerVault owner can cancel nonces, bump minNonce, pause kill-switch, cap per-fill, rescue NFT.
    function test_Attack_H02_MakerVaultControls() public {
        AaveV3MakerVault mv = new AaveV3MakerVault(maker, address(rfq), address(aave));
        weth.mint(maker, 500 ether);
        vm.startPrank(maker);
        weth.approve(address(mv), 500 ether);
        mv.depositToAave(address(weth), 500 ether);
        mv.setAdapterAllowed(address(adapter), true);
        vm.stopPrank();

        adapter.setClaim(1, ClaimInfo(seller, address(weth), 100 ether, 1, true, false, false));
        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid(
            address(mv), maker, address(adapter), address(weth), 1000, 10, 1 ether, 500 ether, 500 ether,
            block.timestamp + 600, 1, true, true, true
        );
        bytes memory sig = _sign(makerPk, bid);

        // 1. Per-fill cap blocks oversized fill
        vm.prank(maker);
        mv.setMaxPerFill(address(weth), 50 ether);
        vm.prank(seller);
        vm.expectRevert(AaveV3MakerVault.PerFillCapExceeded.selector);
        rfq.fillBid(bid, sig, 1, 0, "");

        // Lift cap, test pause kill-switch (EIP-1271 immediately rejects)
        vm.startPrank(maker);
        mv.setMaxPerFill(address(weth), 0);
        mv.setPaused(true);
        vm.stopPrank();
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidSignature.selector);
        rfq.fillBid(bid, sig, 1, 0, "");

        // Unpause, test single nonce cancel from MakerVault
        vm.startPrank(maker);
        mv.setPaused(false);
        mv.cancelNonce(1);
        vm.stopPrank();
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.NonceInvalidated.selector);
        rfq.fillBid(bid, sig, 1, 0, "");

        // Bulk cancel via setMinValidNonce
        bid.nonce = 3;
        sig = _sign(makerPk, bid);
        vm.prank(maker);
        mv.setMinValidNonce(10);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.NonceInvalidated.selector);
        rfq.fillBid(bid, sig, 1, 0, "");

        // Rescue accidentally sent ERC-721
        MockERC721Simple nft = new MockERC721Simple();
        nft.mint(address(mv), 42);
        vm.prank(maker);
        mv.rescueERC721(address(nft), 42, maker);
        assertEq(nft.ownerOf(42), maker, "NFT rescued");
    }

    /// @notice M-01: Lido negative rebase (slashing) caps unfinalized faceValue at post-slash share value.
    function test_Attack_M01_LidoNegativeRebaseSlashing() public {
        MockSlashableStETH st = new MockSlashableStETH();
        MockLidoQueue lq = new MockLidoQueue();
        LidoWithdrawalAdapter la = new LidoWithdrawalAdapter(address(rfq), address(lq), address(weth), address(st), address(0x999));

        lq.setReq(10, seller, 1_000 ether, 1_000 ether, false, false);
        assertEq(la.getClaimInfo(10).faceValue, 1_000 ether, "pre-slash 1000");

        // Positive rebase: capped at amountOfStETH (1000) because Lido locks upside at request time
        st.setRate(1.05e18);
        assertEq(la.getClaimInfo(10).faceValue, 1_000 ether, "upside capped at 1000");

        // Negative 15% slashing rebase: drops immediately to 850 ETH!
        st.setRate(0.85e18);
        assertEq(la.getClaimInfo(10).faceValue, 850 ether, "post-slash capped at 850");
    }

    /// @notice M-02: ether.fi negative rebase & finalized claimable amount protection.
    function test_Attack_M02_EtherFiNegativeRebaseSlashing() public {
        MockEtherFiLP lp = new MockEtherFiLP();
        MockEtherFiNFT en = new MockEtherFiNFT(address(lp));
        EtherFiWithdrawalAdapter ea = new EtherFiWithdrawalAdapter(address(rfq), address(en), address(weth));

        // 100 ETH requested, 100 shares, 1 gwei fee = 1e9 wei
        en.setReq(7, seller, 100 ether, 100 ether, true, 1_000_000, false, 0); // 0.001 ETH fee
        lp.setRate(0.90e18); // -10% slash
        assertEq(ea.getClaimInfo(7).faceValue, 90 ether - 0.001 ether, "slashed minus fee");

        // Once finalized, trusts exact getClaimableAmount
        en.setReq(8, seller, 100 ether, 100 ether, true, 0, true, 99.5 ether);
        assertEq(ea.getClaimInfo(8).faceValue, 99.5 ether, "exact finalized claimable");
    }

    /// @notice M-03: fillBidTo with payoutRecipient == bid.maker reverts SelfPayoutForbidden.
    function test_Attack_M03_SelfPayoutForbidden() public {
        weth.mint(maker, 200 ether);
        vm.prank(maker);
        weth.approve(address(rfq), 200 ether);
        adapter.setClaim(1, ClaimInfo(seller, address(weth), 100 ether, 1, true, false, false));

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid(
            maker, maker, address(adapter), address(weth), 1000, 10, 1 ether, 200 ether, 200 ether,
            block.timestamp + 600, 1, true, true, false
        );
        bytes memory sig = _sign(makerPk, bid);

        vm.prank(seller);
        vm.expectRevert(QueueRFQ.SelfPayoutForbidden.selector);
        rfq.fillBidTo(bid, sig, 1, 0, maker, "");
    }

    /// @notice M-04: ERC-7540 vault reverting on self-approve + 1% share fee works with exact delta.
    function test_Attack_M04_SelfApproveRevertAndShareFee() public {
        MockSelfApproveRevertERC7540 sv = new MockSelfApproveRevertERC7540(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(sv));

        sv.mint(seller, 10_000e6);
        vm.startPrank(seller);
        sv.approve(address(qa), 10_000e6);
        (uint256 tid,) = qa.requestRedeemTicket(10_000e6);
        vm.stopPrank();

        // 1% share fee applied on transfer -> exact 9,900 recorded
        assertEq(qa.getClaimInfo(tid).faceValue, 9_900e6, "exact post-fee shares recorded");
    }

    /// @notice L-01: Extreme faceValue near uint256.max reverts cleanly with BudgetExceeded, not Panic(0x11).
    function test_Attack_L01_NoOverflowPanicAndStrictEIP1271() public {
        adapter.setClaim(1, ClaimInfo(seller, address(weth), type(uint256).max / 2, 1, true, false, false));
        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid(
            maker, maker, address(adapter), address(weth), 1000, 10, 1, type(uint256).max, 100 ether,
            block.timestamp + 600, 1, true, true, false
        );
        bytes memory sig = _sign(makerPk, bid);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.BudgetExceeded.selector);
        rfq.fillBid(bid, sig, 1, 0, "");

        // Oversized 64-byte EIP-1271 return rejected
        BadLengthERC1271 badWallet = new BadLengthERC1271();
        adapter.setClaim(2, ClaimInfo(seller, address(weth), 10 ether, 2, true, false, false));
        bid.maker = address(badWallet);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidSignature.selector);
        rfq.fillBid(bid, "", 2, 0, "");
    }

    /// @notice Reentrancy during ERC-7540 claim() blocked by EIP-1153 lock.
    function test_Attack_ERC7540ClaimReentrancyBlocked() public {
        MockPartialERC7540 pv = new MockPartialERC7540(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(pv));

        pv.mint(seller, 1_000e6);
        vm.startPrank(seller);
        pv.approve(address(qa), 1_000e6);
        (uint256 tid, address clone) = qa.requestRedeemTicket(1_000e6);
        vm.stopPrank();

        pv.settlePartial(clone, 1_000e6);
        pv.setReenter(qa, tid);

        vm.prank(seller);
        qa.claim(tid, seller);
        assertTrue(pv.reenterBlocked(), "ERC7540 claim reentrancy blocked");
    }

    /// @notice Zero-address constructor hardening across all contracts.
    function test_Attack_ZeroAddressConstructors() public {
        vm.expectRevert(ERC7540TicketClone.ZeroAddress.selector);
        new ERC7540TicketClone(address(0));

        vm.expectRevert(ERC7540AdapterFactory.ZeroAddress.selector);
        new ERC7540AdapterFactory(address(0));

        vm.expectRevert(LidoWithdrawalAdapter.ZeroAddress.selector);
        new LidoWithdrawalAdapter(address(0), address(1), address(2), address(3), address(4));

        vm.expectRevert(EtherFiWithdrawalAdapter.ZeroAddress.selector);
        new EtherFiWithdrawalAdapter(address(0), address(1), address(2));

        vm.expectRevert(AaveV3MakerVault.ZeroAddress.selector);
        new AaveV3MakerVault(address(0), address(1), address(2));
    }

    /// @notice M-05 (Slither ID-29): Cross-function & read-only reentrancy during ERC-7540 claim() blocked.
    function test_Attack_M05_CrossFunctionAndReadOnlyReentrancyBlocked() public {
        MockPartialERC7540 pv = new MockPartialERC7540(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(pv));

        pv.mint(seller, 2_000e6);
        vm.startPrank(seller);
        pv.approve(address(qa), 2_000e6);
        (uint256 tid, address clone) = qa.requestRedeemTicket(2_000e6);
        vm.stopPrank();

        pv.settlePartial(clone, 1_000e6);
        pv.setCrossReenter(qa, tid);

        vm.prank(seller);
        qa.claim(tid, seller);
        assertTrue(pv.crossApproveBlocked(), "cross-function approve() blocked during claim");
        assertTrue(pv.crossTransferBlocked(), "cross-function transferFrom() blocked during claim");
        assertTrue(pv.crossViewBlocked(), "read-only getClaimInfo() blocked during claim");
        // After claim finishes, view & ownership work normally for remaining 1,000 pending shares
        assertEq(qa.ownerOf(tid), seller, "remaining ticket still owned");
        assertEq(qa.getClaimInfo(tid).faceValue, 1_000e6, "remaining pending readable post-claim");
    }

    /// @notice L-04: Lido batch rejects > MAX_BATCH_CHUNKS (20) and refunds < 100 wei trailing dust.
    function test_Attack_L04_LidoBatchTooLargeAndDustRefund() public {
        MockSlashableStETH st = new MockSlashableStETH();
        MockLidoQueue lq = new MockLidoQueue();
        lq.setStETH(address(st));
        LidoWithdrawalAdapter la =
            new LidoWithdrawalAdapter(address(rfq), address(lq), address(weth), address(st), address(0x999));

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid(
            maker, maker, address(la), address(weth), 1000, 1000, 1 ether, 1_000 ether, 25_000 ether,
            block.timestamp + 600, 99, true, false, false
        );
        bytes memory sig = _sign(makerPk, bid);
        weth.mint(maker, 25_000 ether);
        vm.prank(maker);
        weth.approve(address(rfq), 25_000 ether);

        // 21,000 stETH = 21 chunks > MAX_BATCH_CHUNKS (20) -> reverts BatchTooLarge
        st.mint(seller, 21_000 ether);
        vm.startPrank(seller);
        st.approve(address(la), 21_000 ether);
        vm.expectRevert(LidoWithdrawalAdapter.BatchTooLarge.selector);
        la.requestAndFillStETHBatch(21_000 ether, bid, sig, 0, "");

        // 1,000 stETH + 50 wei dust -> queues 1,000 stETH, refunds exact 50 wei to seller, 0 dust left in adapter
        uint256 balBefore = st.balanceOf(seller);
        la.requestAndFillStETHBatch(1_000 ether + 50, bid, sig, 0, "");
        vm.stopPrank();

        assertEq(st.balanceOf(address(la)), 0, "zero dust stranded in Lido adapter");
        assertEq(balBefore - st.balanceOf(seller), 1_000 ether, "50 wei trailing dust refunded to seller");
    }
}
