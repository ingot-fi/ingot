// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {ERC7540QueueAdapter} from "../src/adapters/ERC7540CloneFactory.sol";
import {MockERC20} from "./QueueRFQ.t.sol";
import {V2Req0Vault} from "./AuditV2Fixes.t.sol";
import {R2PerRequestVault, R2PuppetVault} from "./AuditV2ReviewErc7540.t.sol";

/// @dev The R-03 vault shape (one request id and one locked price per request, controller-wide `maxWithdraw`),
///      except that `maxRedeem` cannot be read.
contract R3PerRequestVaultNoMaxRedeem is R2PerRequestVault {
    constructor(address _asset) R2PerRequestVault(_asset) {}

    function maxRedeem(address) public pure override returns (uint256) {
        revert("NO_MAX_REDEEM");
    }
}

/// @dev Requests aggregate per controller under request id 0 and can be fulfilled partially (as on Centrifuge),
///      and `requestRedeem` first pushes the controller's claimable balance to the controller (as on Lagoon).
contract R3AggregatedPartialAutoClaimVault is MockERC20 {
    address public immutable asset;
    uint256 public livePriceWad = 1e18;
    mapping(address => uint256) public pending;
    mapping(address => uint256) public claimableShares;
    mapping(address => uint256) public claimableAssets;

    constructor(address _asset) MockERC20("aggShare", 6) {
        asset = _asset;
    }

    function setLivePrice(uint256 p) external {
        livePriceWad = p;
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

    function maxRedeem(address controller) external view returns (uint256) {
        return claimableShares[controller];
    }

    function maxWithdraw(address controller) external view returns (uint256) {
        return claimableAssets[controller];
    }

    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256) {
        require(owner == msg.sender, "OWNER");
        uint256 c = claimableShares[controller];
        if (c != 0) _redeem(c, controller, controller); // auto-claim to the controller
        balanceOf[owner] -= shares;
        pending[controller] += shares;
        return 0;
    }

    /// @dev Fulfils `shares` of the controller's pending request at the live price (partial fulfilment allowed).
    function fulfill(address controller, uint256 shares) external {
        pending[controller] -= shares;
        claimableShares[controller] += shares;
        claimableAssets[controller] += convertToAssets(shares);
    }

    function redeem(uint256 shares, address receiver, address controller) external returns (uint256) {
        require(msg.sender == controller, "CTRL");
        return _redeem(shares, receiver, controller);
    }

    function _redeem(uint256 shares, address receiver, address controller) internal returns (uint256 assets) {
        assets = (claimableAssets[controller] * shares) / claimableShares[controller];
        claimableShares[controller] -= shares;
        claimableAssets[controller] -= assets;
        MockERC20(asset).mint(receiver, assets);
    }
}

/// @title AuditV2Review2Test
/// @notice Regression tests for the second review round: R-16 (unreadable `maxRedeem` fails closed), R-17 (cash
///         in a clone is not evidence that pending shares are foreign), R-20 (the adapter is not a valid ticket
///         or payout recipient) and R-28 (the EIP-712 domain is pinned). R-18 and R-19 are covered in
///         AuditV2ReviewErc7540.t.sol and AuditV2ReviewQueues.t.sol.
contract AuditV2Review2Test is TestBase {
    uint256 internal constant T0 = 1_796_680_000;
    uint256 internal constant MAKER_START = 10_000_000e6;

    QueueRFQ internal rfq;
    MockERC20 internal usdc;

    uint256 internal makerPk = 0xAA66;
    address internal maker;
    address internal seller = address(0x5E11);
    address internal attacker = address(0xBAD1);
    address internal feeRec = address(0xFEE1);

    function setUp() public {
        vm.warp(T0);
        maker = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRec, 200);
        usdc = new MockERC20("USDC", 6);
        usdc.mint(maker, MAKER_START);
        vm.prank(maker);
        usdc.approve(address(rfq), type(uint256).max);
    }

    function _sign(QueueRFQ.QueueBid memory b) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, rfq.hashDigest(b));
        return abi.encodePacked(r, s, v);
    }

    function _bid(address qa, bool requireSafe, bool allowClaimable, uint32 discountCbp, uint256 nonce)
        internal
        view
        returns (QueueRFQ.QueueBid memory)
    {
        return QueueRFQ.QueueBid(
            maker, maker, qa, address(usdc), discountCbp, T0, 1, 2_000_000e6, 10_000_000e6, T0 + 600, nonce,
            requireSafe, allowClaimable, false
        );
    }

    function _assertNoMoneyMoved(string memory tag) internal view {
        assertEq(usdc.balanceOf(maker), MAKER_START, string.concat(tag, ": maker untouched"));
        assertEq(usdc.balanceOf(seller), 0, string.concat(tag, ": seller got nothing"));
        assertEq(usdc.balanceOf(feeRec), 0, string.concat(tag, ": no fee"));
    }

    // ------------------------------------------------------------------ R-16

    /// @notice R-16: on the vault shape R-03 targets, a `maxRedeem` that cannot be read used to count as "no
    ///         foreign shares", so the ticket stayed safe at the live value and a requireSafe bid overpaid by
    ///         the gap to the locked amount. Now it reads unsafe and the requireSafe bid reverts.
    function test_Fix_R16_UnreadableMaxRedeem_FailsClosed_RequireSafeBidReverts() public {
        R3PerRequestVaultNoMaxRedeem v = new R3PerRequestVaultNoMaxRedeem(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));

        v.mint(seller, 1_100_000e6);
        vm.startPrank(seller);
        v.approve(address(qa), 1_000_000e6);
        (uint256 tid, address clone) = qa.requestRedeemTicket(1_000_000e6);
        vm.stopPrank();

        v.setLivePrice(0.9e18);
        v.settle(1); // the ticket's request locks 900,000 USDC
        v.setLivePrice(1e18);
        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertEq(ci.faceValue, 900_000e6, "alone: face is the locked 900,000");
        assertTrue(!ci.isSafe && ci.isClaimable, "alone: an unreadable maxRedeem already reads unsafe");

        vm.prank(seller);
        v.requestRedeem(100_000e6, clone, seller); // second request on the same controller
        v.settle(2); // locks 100,000 USDC
        assertEq(v.maxWithdraw(clone), 1_000_000e6, "controller-wide maxWithdraw no longer caps the ticket");

        ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isSafe, "unsafe: the cap could not be attributed to this request");
        assertTrue(ci.isClaimable, "still claimable");

        QueueRFQ.QueueBid memory bid = _bid(address(qa), true, true, 100, 1);
        bytes memory sig = _sign(bid);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(bid, sig, tid, 0, "");
        _assertNoMoneyMoved("R-16");
        assertEq(qa.ownerOf(tid), seller, "ticket not moved");
    }

    // ------------------------------------------------------------------ R-17

    /// @notice R-17: a third party makes the vault push the settled 40% of a partly settled ticket into the
    ///         clone. The ticket's own 600,000 pending shares must stay in face and keep the ticket unsafe.
    ///         With the removed `autoClaimedForeign` term the ticket read safe at face 400,000 and a
    ///         settled-claims bid bought all of it for 40%.
    function test_Fix_R17_OwnPendingSharesNextToCash_StayInFace_AndUnsafe() public {
        R3AggregatedPartialAutoClaimVault v = new R3AggregatedPartialAutoClaimVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        v.mint(seller, 1_000_000e6);
        vm.startPrank(seller);
        v.approve(address(qa), 1_000_000e6);
        (uint256 tid, address clone) = qa.requestRedeemTicket(1_000_000e6);
        vm.stopPrank();

        v.fulfill(clone, 400_000e6); // 40% of the ticket settles, 60% stays pending
        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(ci.isClaimable && !ci.isSafe, "before: partly settled, not safe");
        assertEq(ci.faceValue, 1_000_000e6, "before: face covers the whole ticket");

        v.mint(attacker, 1);
        vm.prank(attacker);
        v.requestRedeem(1, clone, attacker); // anyone: the vault pushes the settled 400,000 into the clone
        assertEq(usdc.balanceOf(clone), 400_000e6, "settled part now sits in the clone");
        assertEq(v.claimableRedeemRequest(0, clone), 0, "nothing claimable any more");
        assertEq(v.pendingRedeemRequest(0, clone), 600_000e6 + 1, "600,000 own shares + 1 foreign wei pending");

        ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isSafe, "not safe: 600,000 of the ticket's own shares are still pending");
        assertTrue(!ci.isClaimable, "and not claimable as a whole");
        assertEq(ci.faceValue, 1_000_000e6 + 1, "face keeps the pending shares (plus the foreign wei)");

        // the settled-claims bid that used to buy the ticket at 40% reverts
        QueueRFQ.QueueBid memory safeBid = _bid(address(qa), true, true, 100, 1);
        bytes memory safeSig = _sign(safeBid);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(safeBid, safeSig, tid, 0, "");
        _assertNoMoneyMoved("R-17 safe bid");

        // a pending-request bid prices the whole ticket
        QueueRFQ.QueueBid memory pendBid = _bid(address(qa), false, false, 1000, 2);
        bytes memory pendSig = _sign(pendBid);
        (uint256 gross, uint256 expFee, uint256 expPaid) = rfq.quotePayout(1_000_000e6 + 1, 1000);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(pendBid, pendSig, tid, 999_000e6 - 300e6, "");
        assertEq(paid, expPaid, "seller is paid on the whole ticket");
        assertEq(fee, expFee, "fee on the whole ticket");
        assertEq(usdc.balanceOf(maker), MAKER_START - gross, "maker paid gross on 1,000,000");

        // the maker receives everything it paid for
        vm.prank(maker);
        assertEq(qa.claim(tid, maker), 400_000e6, "cash swept at once");
        v.fulfill(clone, 600_000e6 + 1);
        vm.prank(maker);
        assertEq(qa.claim(tid, maker), 600_000e6 + 1, "the rest once it settles");
        assertEq(usdc.balanceOf(maker), MAKER_START - gross + 1_000_000e6 + 1, "maker made the discount, no more");
    }

    /// @notice R-17: a vault that reports fewer pending shares than were requested (a fee in shares, rounding).
    ///         1 wei of cash in the clone must not flip the pending ticket to claimable or safe (R-01), and the
    ///         pending-only bid still fills.
    function test_Fix_R17_DustDoesNotFlipPendingTicket_WhenVaultUnderReportsPending() public {
        R2PuppetVault v = new R2PuppetVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        v.mint(seller, 1_000_000e6);
        vm.startPrank(seller);
        v.approve(address(qa), 1_000_000e6);
        (uint256 tid, address clone) = qa.requestRedeemTicket(1_000_000e6);
        vm.stopPrank();
        v.set(0, 1_000_000e6 - 1, 0, 0, false, 1e18); // vault reports one share less than was requested

        usdc.mint(attacker, 1);
        vm.prank(attacker);
        usdc.transfer(clone, 1);

        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isClaimable, "1 wei does not make a pending ticket claimable");
        assertTrue(!ci.isSafe, "nor safe");
        assertEq(ci.faceValue, 1_000_000e6, "face = pending shares at the live rate + the wei");

        QueueRFQ.QueueBid memory bid = _bid(address(qa), false, false, 1000, 1); // pending-only bid
        bytes memory sig = _sign(bid);
        (,, uint256 expPaid) = rfq.quotePayout(1_000_000e6, 1000);
        vm.prank(seller);
        (uint256 paid,) = rfq.fillBid(bid, sig, tid, 0, "");
        assertEq(paid, expPaid, "pending-only bid fills at the full face");
        assertEq(qa.ownerOf(tid), maker, "ticket delivered");
    }

    /// @notice R-17, the state the removed term was written for: the whole ticket was pushed into the clone and
    ///         1 foreign wei is pending. This reads unsafe and not claimable at every share price (accepted,
    ///         see R-14); the owner can take the cash at any time, after which the ticket holds only the wei.
    function test_Fix_R17_WholeTicketAutoClaimed_ReadsUnsafeAtAnyPrice_OwnerStillSweeps() public {
        R3AggregatedPartialAutoClaimVault v = new R3AggregatedPartialAutoClaimVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        v.mint(seller, 1_000_000e6);
        vm.startPrank(seller);
        v.approve(address(qa), 1_000_000e6);
        (uint256 tid, address clone) = qa.requestRedeemTicket(1_000_000e6);
        vm.stopPrank();

        v.fulfill(clone, 1_000_000e6);
        v.mint(attacker, 1);
        vm.prank(attacker);
        v.requestRedeem(1, clone, attacker);
        assertEq(usdc.balanceOf(clone), 1_000_000e6, "whole ticket auto-claimed into the clone");

        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isSafe && !ci.isClaimable, "at the settlement price: unsafe, not claimable");
        assertEq(ci.faceValue, 1_000_000e6 + 1, "face = cash + the wei at the live rate");
        v.setLivePrice(1.000002e18);
        ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isSafe && !ci.isClaimable, "after a price uptick: the same answer");
        v.setLivePrice(1e18);

        vm.prank(seller);
        assertEq(qa.claim(tid, seller), 1_000_000e6, "the owner sweeps the cash");
        assertEq(usdc.balanceOf(seller), 1_000_000e6, "at the receiver");
        assertEq(qa.ownerOf(tid), seller, "ticket kept: a pending balance remains on the controller");
        assertEq(qa.getClaimInfo(tid).faceValue, 1, "what is left is the foreign wei");
    }

    // ------------------------------------------------------------------ R-20

    /// @notice R-20: a ticket delivered to the bid's adapter, or a payout sent to it, has no way out: the adapter
    ///         never moves a ticket it owns outside its one-transaction wrapper and never forwards tokens.
    ///         Both shapes revert before anything moves; the one-transaction wrapper, in which the adapter
    ///         holds the ticket for the length of the call, still works.
    function test_Fix_R20_AdapterAsTicketOrPayoutRecipient_Reverts_WrapperStillFills() public {
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        v.mint(seller, 2_000_000e6);
        vm.startPrank(seller);
        v.approve(address(qa), 2_000_000e6);
        (uint256 tid,) = qa.requestRedeemTicket(1_000_000e6);
        vm.stopPrank();

        // (a) bid.recipient == bid.adapter
        QueueRFQ.QueueBid memory bad = _bid(address(qa), false, false, 1000, 1);
        bad.recipient = address(qa);
        bytes memory badSig = _sign(bad);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidTicketRecipient.selector);
        rfq.fillBid(bad, badSig, tid, 0, "");
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidTicketRecipient.selector);
        rfq.fillBidTo(bad, badSig, tid, 0, seller, "");

        // (b) payoutRecipient == bid.adapter
        QueueRFQ.QueueBid memory good = _bid(address(qa), false, false, 1000, 2);
        bytes memory goodSig = _sign(good);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidPayoutRecipient.selector);
        rfq.fillBidTo(good, goodSig, tid, 0, address(qa), "");
        _assertNoMoneyMoved("R-20");
        assertEq(qa.ownerOf(tid), seller, "ticket not moved");
        assertEq(usdc.balanceOf(address(qa)), 0, "adapter holds nothing");

        // (c) another adapter's address is an ordinary recipient: the rule is about the bid's own adapter
        ERC7540QueueAdapter other = new ERC7540QueueAdapter(address(rfq), address(v));
        (,, uint256 expPaid) = rfq.quotePayout(1_000_000e6, 1000);
        vm.prank(seller);
        (uint256 paid,) = rfq.fillBidTo(good, goodSig, tid, 0, address(other), "");
        assertEq(paid, expPaid, "fill to an unrelated address");
        assertEq(usdc.balanceOf(address(other)), expPaid, "paid there");
        assertEq(qa.ownerOf(tid), maker, "ticket with the maker");

        // (d) the one-transaction wrapper: the adapter owns the ticket only inside the call
        QueueRFQ.QueueBid memory wrap = _bid(address(qa), false, false, 1000, 3);
        bytes memory wrapSig = _sign(wrap);
        vm.prank(seller);
        (uint256 tid2,, uint256 paid2,) = qa.requestAndFill(1_000_000e6, wrap, wrapSig, 0, "");
        assertEq(paid2, expPaid, "wrapper fill");
        assertEq(usdc.balanceOf(seller), expPaid, "seller paid by the wrapper");
        assertEq(qa.ownerOf(tid2), maker, "wrapper ticket with the maker");
    }

    // ------------------------------------------------------------------ R-28

    /// @notice R-28: pins the EIP-712 domain. The name was changed from "QueueRFQ" to "Ingot" after the first
    ///         audit pass with no test noticing. Every signer (quoter, relay, maker vaults, wallets) must use the
    ///         same four fields; change this test and `scripts/queue_quoter.py` in the same commit.
    function test_Fix_R28_Eip712Domain_IsPinned_OldNameSignaturesAreRejected() public {
        bytes32 typeHash = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
        bytes32 expected = keccak256(abi.encode(typeHash, keccak256("Ingot"), keccak256("1"), block.chainid, address(rfq)));
        assertEq(rfq.domainSeparator(), expected, "domain = (Ingot, 1, chainId, singleton)");

        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        QueueRFQ.QueueBid memory bid = _bid(address(qa), false, false, 1000, 1);
        bytes32 structHash = rfq.hashBid(bid);
        assertEq(rfq.hashDigest(bid), keccak256(abi.encodePacked("\x19\x01", expected, structHash)), "digest");

        // a signature over the pre-rename domain does not fill
        bytes32 oldDomain =
            keccak256(abi.encode(typeHash, keccak256("QueueRFQ"), keccak256("1"), block.chainid, address(rfq)));
        (uint8 sv, bytes32 sr, bytes32 ss) =
            vm.sign(makerPk, keccak256(abi.encodePacked("\x19\x01", oldDomain, structHash)));
        bytes memory oldSig = abi.encodePacked(sr, ss, sv);

        v.mint(seller, 1_000_000e6);
        vm.startPrank(seller);
        v.approve(address(qa), 1_000_000e6);
        (uint256 tid,) = qa.requestRedeemTicket(1_000_000e6);
        vm.expectRevert(QueueRFQ.InvalidSignature.selector);
        rfq.fillBid(bid, oldSig, tid, 0, "");
        vm.stopPrank();
        _assertNoMoneyMoved("R-28");
    }
}
