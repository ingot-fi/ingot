// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {AaveV3MakerVault} from "../src/maker/AaveV3MakerVault.sol";
import {MockERC20, MockQueueAdapter, MockAavePool} from "./QueueRFQ.t.sol";
import {MockERC721Simple} from "./SecurityAttacks.t.sol";

/// @dev Shared fixture for the vault review tests. Two harnesses are used:
///      - end to end: a seller calls `QueueRFQ.fillBid` against a vault funded in the mock Aave pool;
///      - direct: the test calls `onQueueRFQFill` as QueueRFQ, with `capTok` pre-funded in the vault so no
///        Aave leg runs. This gives exact control of `amountDue` and of the block timestamp.
///      Timestamps are literals derived from `T0`; `block.timestamp` is never re-read after a warp.
abstract contract AuditV2ReviewVaultBase is TestBase {
    uint256 internal constant T0 = 1_796_680_000;
    uint256 internal constant DAY = 86_400;
    uint256 internal constant TKT = 7_777;
    uint256 internal constant STEPS = 16;
    bytes4 internal constant MAGIC = 0x1626ba7e;
    bytes4 internal constant NOT_MAGIC = 0xffffffff;

    QueueRFQ internal rfq;
    MockERC20 internal weth;
    MockERC20 internal capTok;
    MockQueueAdapter internal adapter;
    MockAavePool internal aave;
    MockERC721Simple internal nft;
    AaveV3MakerVault internal mv;

    uint256 internal ownerPk = 0xA11CE7;
    uint256 internal newOwnerPk = 0xB0B7;
    uint256 internal hotPk = 0xBEEF7;
    uint256 internal hot2Pk = 0xC0DE7;
    address internal ownerA;
    address internal newOwner;
    address internal hot;
    address internal hot2;
    address internal seller = address(0x5E11);
    address internal outsider = address(0xBAD1);
    address internal feeRec = address(0xFEE1);

    function setUp() public {
        vm.warp(T0);
        ownerA = vm.addr(ownerPk);
        newOwner = vm.addr(newOwnerPk);
        hot = vm.addr(hotPk);
        hot2 = vm.addr(hot2Pk);

        rfq = new QueueRFQ(feeRec, 200); // 2.00 bps
        weth = new MockERC20("WETH", 18);
        capTok = new MockERC20("CAPTOK", 6);
        adapter = new MockQueueAdapter(address(rfq));
        aave = new MockAavePool();
        nft = new MockERC721Simple();
        mv = new AaveV3MakerVault(ownerA, address(rfq), address(aave));

        weth.mint(ownerA, 1_000 ether);
        vm.startPrank(ownerA);
        weth.approve(address(mv), 1_000 ether);
        mv.depositToAave(address(weth), 1_000 ether);
        mv.setAdapterAllowed(address(adapter), true);
        vm.stopPrank();

        // Direct harness: the vault holds every unit of `capTok`, and ticket TKT sits at the ticket recipient
        capTok.mint(address(mv), type(uint256).max);
        adapter.setClaim(TKT, ClaimInfo(ownerA, address(capTok), 1, TKT, true, false, false));
        nft.mint(address(mv), 42);
    }

    // ------------------------------------------------------------------------------------------------
    // helpers
    // ------------------------------------------------------------------------------------------------

    /// @dev WETH bid at zero discount, so `amountDue` in the callback equals the ticket's face value.
    function _bid(address recipient, uint256 nonce) internal view returns (QueueRFQ.QueueBid memory) {
        return QueueRFQ.QueueBid({
            maker: address(mv),
            recipient: recipient,
            adapter: address(adapter),
            payoutToken: address(weth),
            discountCbp: 0,
            maxQueuePos: type(uint256).max,
            minFaceValue: 1,
            maxFaceValue: type(uint256).max,
            maxTotalFace: type(uint256).max,
            deadline: T0 + 30 days,
            nonce: nonce,
            requireSafe: false,
            allowClaimable: true,
            useCallback: true
        });
    }

    function _sign(uint256 pk, QueueRFQ.QueueBid memory b) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, rfq.hashDigest(b));
        return abi.encodePacked(r, s, v);
    }

    function _ticket(uint256 id, address owner, uint256 face) internal {
        adapter.setClaim(id, ClaimInfo(owner, address(weth), face, id, true, false, false));
    }

    function _fill(QueueRFQ.QueueBid memory bid, bytes memory sig, uint256 id)
        internal
        returns (uint256 paid, uint256 fee)
    {
        vm.prank(seller);
        (paid, fee) = rfq.fillBid(bid, sig, id, 0, "");
    }

    function _fillReverts(QueueRFQ.QueueBid memory bid, bytes memory sig, uint256 id, address from, bytes4 sel)
        internal
    {
        vm.prank(from);
        vm.expectRevert(sel);
        rfq.fillBid(bid, sig, id, 0, "");
    }

    function _handover() internal {
        vm.prank(ownerA);
        mv.transferOwnership(newOwner);
        vm.prank(newOwner);
        mv.acceptOwnership();
    }

    function _supplied() internal view returns (uint256) {
        return aave.supplied(address(weth), address(mv));
    }

    /// @dev Direct harness: call the callback as QueueRFQ.
    function _cb(address token, uint256 amount) internal {
        vm.prank(address(rfq));
        mv.onQueueRFQFill(token, amount, address(adapter), TKT, "");
    }

    function _cbReverts(address token, uint256 amount, bytes4 sel) internal {
        vm.prank(address(rfq));
        vm.expectRevert(sel);
        mv.onQueueRFQFill(token, amount, address(adapter), TKT, "");
    }

    /// @dev Returns the raw revert data of a direct callback, or empty bytes when it succeeded.
    function _cbTry(address token, uint256 amount) internal returns (bool ok, bytes memory err) {
        vm.prank(address(rfq));
        try mv.onQueueRFQFill(token, amount, address(adapter), TKT, "") {
            ok = true;
        } catch (bytes memory e) {
            err = e;
        }
    }

    function _isPeriodCapExceeded(bytes memory err) internal pure returns (bool) {
        return err.length == 4 && bytes4(err) == AaveV3MakerVault.PeriodCapExceeded.selector;
    }

    function _expectBucket(address token, uint256 used, uint256 updatedAt, string memory what) internal view {
        assertEq(mv.capUsed(token), used, what);
        assertEq(mv.capUpdatedAt(token), updatedAt, what);
    }

    function _newCapToken() internal returns (address token) {
        MockERC20 t = new MockERC20("CAPTOK2", 6);
        t.mint(address(mv), type(uint256).max);
        token = address(t);
    }

    /// @dev Precondition: the bucket of `token` is full. Warps to `ts` and checks that exactly `refill` has
    ///      drained: `refill + 1` is refused and leaves the bucket untouched, `refill` is accepted.
    function _stepFull(address token, uint256 cap, uint256 ts, uint256 refill) internal {
        uint256 prevAt = mv.capUpdatedAt(token);
        vm.warp(ts);
        _cbReverts(token, refill + 1, AaveV3MakerVault.PeriodCapExceeded.selector);
        _expectBucket(token, cap, prevAt, "a refused fill leaves the bucket untouched");
        _cb(token, refill);
        _expectBucket(token, cap, ts, "bucket full again, stamped with the fill time");
    }

    /// @dev floor(a * e / 86_400) for any `a` and `e < 2**100`, by long division in base 2**128. This is a
    ///      different route from the quotient/remainder split in the vault, so it serves as the reference.
    function _mulDivDay(uint256 a, uint256 e) internal pure returns (uint256) {
        uint256 hi = (a >> 128) * e;
        uint256 lo = (a & type(uint128).max) * e;
        return ((hi / DAY) << 128) + (((hi % DAY) << 128) + lo) / DAY;
    }

    function _pickGap(uint256 r) internal pure returns (uint256) {
        uint256 k = r % 12;
        r >>= 8;
        if (k == 0) return 0;
        if (k == 1) return 1;
        if (k == 2) return 12;
        if (k == 3) return r % 600;
        if (k == 4) return 43_200;
        if (k == 5) return 86_399;
        if (k == 6) return 86_400;
        if (k == 7) return 86_401;
        if (k == 8) return r % 86_400;
        if (k == 9) return 86_400 - (r % 600);
        if (k == 10) return r % (3 * 86_400);
        return r % 7_200;
    }

    function _assertNoOwnerRights(address who) internal {
        bytes4 sel = AaveV3MakerVault.OnlyOwner.selector;
        vm.prank(who);
        vm.expectRevert(sel);
        mv.setPaused(false);
        vm.prank(who);
        vm.expectRevert(sel);
        mv.setPaused(true);
        vm.prank(who);
        vm.expectRevert(sel);
        mv.setMinValidNonce(100);
        vm.prank(who);
        vm.expectRevert(sel);
        mv.withdrawFromAave(address(weth), 1 ether, who);
        vm.prank(who);
        vm.expectRevert(sel);
        mv.depositToAave(address(weth), 1);
        vm.prank(who);
        vm.expectRevert(sel);
        mv.rescueToken(address(capTok), 1, who);
        vm.prank(who);
        vm.expectRevert(sel);
        mv.rescueERC721(address(nft), 42, who);
        vm.prank(who);
        vm.expectRevert(sel);
        mv.setMaxPerFill(address(weth), 1);
        vm.prank(who);
        vm.expectRevert(sel);
        mv.setMaxPerPeriod(address(weth), 1);
        vm.prank(who);
        vm.expectRevert(sel);
        mv.setAdapterAllowed(address(0xADA), true);
        vm.prank(who);
        vm.expectRevert(sel);
        mv.setSigner(who);
        vm.prank(who);
        vm.expectRevert(sel);
        mv.setTicketRecipient(who);
        vm.prank(who);
        vm.expectRevert(sel);
        mv.transferOwnership(who);
    }
}

/// @title AuditV2ReviewVaultTest
/// @notice Regression tests for the review findings R-07, R-08 and R-09 in `AaveV3MakerVault`.
contract AuditV2ReviewVaultTest is AuditV2ReviewVaultBase {
    // ------------------------------------------------------------------------------------------------
    // R-07: acceptOwnership moves roles that still name the previous owner
    // ------------------------------------------------------------------------------------------------

    /// @notice R-07: with default roles, the retired owner key can neither quote nor buy its own ticket
    ///         with the vault's money, and the new owner's key takes over both roles.
    function test_Fix_R07_RetiredOwnerKeyCannotQuoteOrSelfFill() public {
        assertEq(mv.signer(), ownerA, "default signer is the owner");
        assertEq(mv.ticketRecipient(), ownerA, "default ticket recipient is the owner");

        // The retired key signs a zero-discount bid that routes the ticket to itself
        QueueRFQ.QueueBid memory selfBid = _bid(ownerA, 1);
        bytes memory oldSig = _sign(ownerPk, selfBid);
        bytes32 selfDigest = rfq.hashDigest(selfBid);
        // ... and one that routes the ticket to the new owner (so only the signature can stop it)
        QueueRFQ.QueueBid memory fwdBid = _bid(newOwner, 2);
        bytes memory oldSigFwd = _sign(ownerPk, fwdBid);
        // The new owner's quote
        QueueRFQ.QueueBid memory newBid = _bid(newOwner, 3);
        bytes memory newSig = _sign(newOwnerPk, newBid);
        bytes32 newDigest = rfq.hashDigest(newBid);

        vm.prank(address(rfq));
        assertTrue(mv.isValidSignature(selfDigest, oldSig) == MAGIC, "owner key quotes before the handover");
        vm.prank(address(rfq));
        assertTrue(mv.isValidSignature(newDigest, newSig) == NOT_MAGIC, "new key does not quote yet");

        _handover();

        // (1) the old key's signature is rejected
        vm.prank(address(rfq));
        assertTrue(mv.isValidSignature(selfDigest, oldSig) == NOT_MAGIC, "retired owner key no longer quotes");

        // (2) self-fill: the old key sells its own 100 WETH ticket to the vault and keeps the ticket
        _ticket(1, ownerA, 100 ether);
        _fillReverts(selfBid, oldSig, 1, ownerA, QueueRFQ.InvalidSignature.selector);
        // same with an honest seller, and with the ticket routed to the new owner
        _ticket(2, seller, 100 ether);
        _fillReverts(selfBid, oldSig, 2, seller, QueueRFQ.InvalidSignature.selector);
        _fillReverts(fwdBid, oldSigFwd, 2, seller, QueueRFQ.InvalidSignature.selector);

        assertEq(_supplied(), 1_000 ether, "vault funds untouched");
        assertEq(weth.balanceOf(ownerA), 0, "retired key received nothing");
        assertEq(weth.balanceOf(address(mv)), 0, "nothing left idle in the vault");
        assertEq(adapter.getClaimInfo(1).owner, ownerA, "ticket 1 not moved");
        assertEq(adapter.getClaimInfo(2).owner, seller, "ticket 2 not moved");

        // (3) final roles
        assertEq(mv.owner(), newOwner, "owner");
        assertEq(mv.pendingOwner(), address(0), "pending owner cleared");
        assertEq(mv.signer(), newOwner, "signer moved with ownership");
        assertEq(mv.ticketRecipient(), newOwner, "ticket recipient moved with ownership");

        // (4) the retired key holds no owner right and no signer right (R-09)
        _assertNoOwnerRights(ownerA);
        vm.prank(ownerA);
        vm.expectRevert(AaveV3MakerVault.OnlyOwner.selector);
        mv.pause();
        vm.prank(ownerA);
        vm.expectRevert(AaveV3MakerVault.OnlyOwner.selector);
        mv.cancelNonce(3);

        // (5) the new owner's key quotes and receives the ticket
        vm.prank(address(rfq));
        assertTrue(mv.isValidSignature(newDigest, newSig) == MAGIC, "new owner key quotes");
        (uint256 paid, uint256 fee) = _fill(newBid, newSig, 2);
        assertEq(paid, 99.98 ether, "seller paid 99.98 WETH");
        assertEq(fee, 0.02 ether, "fee 0.02 WETH");
        assertEq(weth.balanceOf(seller), 99.98 ether, "seller balance");
        assertEq(weth.balanceOf(feeRec), 0.02 ether, "fee recipient balance");
        assertEq(adapter.getClaimInfo(2).owner, newOwner, "ticket landed at the new owner");
        assertEq(_supplied(), 900 ether, "exactly 100 WETH left Aave");
    }

    /// @notice R-07: `ticketRecipient` moves even when the signer was rotated to a hot key earlier, so a
    ///         quote that still routes tickets to the retired owner key is no longer paid for.
    function test_Fix_R07_TicketRecipientLeavesRetiredOwnerWhenSignerWasRotated() public {
        vm.prank(ownerA);
        mv.setSigner(hot);

        QueueRFQ.QueueBid memory toOld = _bid(ownerA, 1);
        bytes memory sigToOld = _sign(hotPk, toOld);
        QueueRFQ.QueueBid memory toNew = _bid(newOwner, 2);
        bytes memory sigToNew = _sign(hotPk, toNew);

        _handover();

        // An honest seller hitting the stale quote: the ticket would land at the retired key
        _ticket(1, seller, 50 ether);
        _fillReverts(toOld, sigToOld, 1, seller, AaveV3MakerVault.TicketNotReceived.selector);
        // The retired key selling to itself through the still-valid hot-key quote
        _ticket(3, ownerA, 50 ether);
        _fillReverts(toOld, sigToOld, 3, ownerA, AaveV3MakerVault.TicketNotReceived.selector);

        assertEq(mv.owner(), newOwner, "owner");
        assertEq(mv.signer(), hot, "explicit signer kept");
        assertEq(mv.ticketRecipient(), newOwner, "ticket recipient moved off the retired key");
        assertEq(_supplied(), 1_000 ether, "vault funds untouched");
        assertEq(adapter.getClaimInfo(1).owner, seller, "ticket 1 not moved");
        assertEq(adapter.getClaimInfo(3).owner, ownerA, "ticket 3 not moved");
        assertEq(weth.balanceOf(ownerA), 0, "retired key received nothing");

        // The same hot key quoting to the new owner fills
        (uint256 paid, uint256 fee) = _fill(toNew, sigToNew, 1);
        assertEq(paid, 49.99 ether, "seller paid 49.99 WETH");
        assertEq(fee, 0.01 ether, "fee 0.01 WETH");
        assertEq(adapter.getClaimInfo(1).owner, newOwner, "ticket landed at the new owner");
        assertEq(_supplied(), 950 ether, "exactly 50 WETH left Aave");
    }

    /// @notice R-07: the mirror image of the test above. Only `ticketRecipient` was set explicitly, so the
    ///         default signer still moves with ownership: the retired owner key stops quoting even though its
    ///         quote routes the ticket to the right place, and the explicit recipient is kept.
    function test_Fix_R07_SignerLeavesRetiredOwnerWhenTicketRecipientWasExplicit() public {
        address custody = address(0xC057);
        vm.prank(ownerA);
        mv.setTicketRecipient(custody);

        QueueRFQ.QueueBid memory oldBid = _bid(custody, 1);
        bytes memory oldSig = _sign(ownerPk, oldBid);
        bytes32 oldDigest = rfq.hashDigest(oldBid);
        QueueRFQ.QueueBid memory newBid = _bid(custody, 2);
        bytes memory newSig = _sign(newOwnerPk, newBid);

        vm.prank(address(rfq));
        assertTrue(mv.isValidSignature(oldDigest, oldSig) == MAGIC, "owner key quotes before the handover");

        _handover();

        assertEq(mv.owner(), newOwner, "owner");
        assertEq(mv.signer(), newOwner, "default signer moved with ownership");
        assertEq(mv.ticketRecipient(), custody, "explicit ticket recipient kept");

        // The retired key's quote is dead, although the ticket would have landed at the ticket recipient
        vm.prank(address(rfq));
        assertTrue(mv.isValidSignature(oldDigest, oldSig) == NOT_MAGIC, "retired owner key no longer quotes");
        _ticket(1, seller, 30 ether);
        _fillReverts(oldBid, oldSig, 1, seller, QueueRFQ.InvalidSignature.selector);
        assertEq(adapter.getClaimInfo(1).owner, seller, "ticket 1 not moved");
        assertEq(_supplied(), 1_000 ether, "vault funds untouched");

        // The new owner's key quotes, and the ticket still goes to the explicit recipient
        (uint256 paid, uint256 fee) = _fill(newBid, newSig, 1);
        assertEq(paid, 29.994 ether, "seller paid 29.994 WETH");
        assertEq(fee, 0.006 ether, "fee 0.006 WETH");
        assertEq(adapter.getClaimInfo(1).owner, custody, "ticket landed at the explicit recipient");
        assertEq(_supplied(), 970 ether, "exactly 30 WETH left Aave");
    }

    /// @notice R-07: roles set explicitly to something other than the owner survive the handover.
    function test_Fix_R07_ExplicitSignerAndTicketRecipientSurviveHandover() public {
        address custody = address(0xC057);
        vm.startPrank(ownerA);
        mv.setSigner(hot);
        mv.setTicketRecipient(custody);
        vm.stopPrank();

        QueueRFQ.QueueBid memory bid = _bid(custody, 1);
        bytes memory sig = _sign(hotPk, bid);
        QueueRFQ.QueueBid memory newBid = _bid(newOwner, 2);
        bytes memory newSig = _sign(newOwnerPk, newBid);
        bytes32 newDigest = rfq.hashDigest(newBid);

        _handover();

        assertEq(mv.owner(), newOwner, "owner");
        assertEq(mv.pendingOwner(), address(0), "pending owner cleared");
        assertEq(mv.signer(), hot, "explicit signer survives");
        assertEq(mv.ticketRecipient(), custody, "explicit ticket recipient survives");

        // The hot key's quote, signed before the handover, still fills and the ticket goes to custody
        _ticket(1, seller, 40 ether);
        (uint256 paid, uint256 fee) = _fill(bid, sig, 1);
        assertEq(paid, 39.992 ether, "seller paid 39.992 WETH");
        assertEq(fee, 0.008 ether, "fee 0.008 WETH");
        assertEq(adapter.getClaimInfo(1).owner, custody, "ticket landed at the explicit recipient");
        assertEq(_supplied(), 960 ether, "exactly 40 WETH left Aave");

        // The new owner did not become signer or ticket recipient
        vm.prank(address(rfq));
        assertTrue(mv.isValidSignature(newDigest, newSig) == NOT_MAGIC, "new owner key is not the signer");
        _ticket(2, seller, 40 ether);
        _fillReverts(newBid, newSig, 2, seller, QueueRFQ.InvalidSignature.selector);
        assertEq(adapter.getClaimInfo(2).owner, seller, "ticket 2 not moved");
        assertEq(_supplied(), 960 ether, "no further outflow");
        assertEq(weth.balanceOf(newOwner), 0, "new owner received nothing");
    }

    /// @notice R-07: starting a handover changes nothing until the pending owner accepts.
    function test_Fix_R07_PendingOwnerThatNeverAcceptsChangesNothing() public {
        QueueRFQ.QueueBid memory bid = _bid(ownerA, 1);
        bytes memory sig = _sign(ownerPk, bid);
        QueueRFQ.QueueBid memory pendBid = _bid(newOwner, 2);
        bytes memory pendSig = _sign(newOwnerPk, pendBid);
        bytes32 pendDigest = rfq.hashDigest(pendBid);

        vm.prank(ownerA);
        mv.transferOwnership(newOwner);

        assertEq(mv.owner(), ownerA, "owner unchanged");
        assertEq(mv.pendingOwner(), newOwner, "pending owner recorded");
        assertEq(mv.signer(), ownerA, "signer unchanged");
        assertEq(mv.ticketRecipient(), ownerA, "ticket recipient unchanged");

        // The pending owner has no right of any kind yet
        _assertNoOwnerRights(newOwner);
        vm.prank(newOwner);
        vm.expectRevert(AaveV3MakerVault.OnlyOwner.selector);
        mv.pause();
        vm.prank(newOwner);
        vm.expectRevert(AaveV3MakerVault.OnlyOwner.selector);
        mv.cancelNonce(1);
        vm.prank(address(rfq));
        assertTrue(mv.isValidSignature(pendDigest, pendSig) == NOT_MAGIC, "pending owner key does not quote");
        _ticket(2, seller, 10 ether);
        _fillReverts(pendBid, pendSig, 2, seller, QueueRFQ.InvalidSignature.selector);

        // Nobody else can accept
        vm.prank(outsider);
        vm.expectRevert(AaveV3MakerVault.NotPendingOwner.selector);
        mv.acceptOwnership();
        vm.prank(ownerA);
        vm.expectRevert(AaveV3MakerVault.NotPendingOwner.selector);
        mv.acceptOwnership();

        // The current owner still quotes, receives tickets and has custody
        _ticket(1, seller, 10 ether);
        (uint256 paid, uint256 fee) = _fill(bid, sig, 1);
        assertEq(paid, 9.998 ether, "seller paid 9.998 WETH");
        assertEq(fee, 0.002 ether, "fee 0.002 WETH");
        assertEq(adapter.getClaimInfo(1).owner, ownerA, "ticket landed at the current owner");
        vm.prank(ownerA);
        mv.withdrawFromAave(address(weth), 5 ether, ownerA);
        assertEq(weth.balanceOf(ownerA), 5 ether, "owner still withdraws");
        assertEq(_supplied(), 985 ether, "10 WETH filled and 5 WETH withdrawn");

        // The owner withdraws the offer; the former pending owner can no longer accept
        vm.prank(ownerA);
        mv.transferOwnership(address(0));
        assertEq(mv.pendingOwner(), address(0), "offer withdrawn");
        vm.prank(newOwner);
        vm.expectRevert(AaveV3MakerVault.NotPendingOwner.selector);
        mv.acceptOwnership();

        assertEq(mv.owner(), ownerA, "owner unchanged at the end");
        assertEq(mv.signer(), ownerA, "signer unchanged at the end");
        assertEq(mv.ticketRecipient(), ownerA, "ticket recipient unchanged at the end");
    }

    // ------------------------------------------------------------------------------------------------
    // R-08: the per-token outflow cap is a linear-refill bucket
    // ------------------------------------------------------------------------------------------------

    /// @notice R-08: 1 wei at T0, cap - 1 one second before T0 + 1 day, then a full cap at T0 + 1 day.
    ///         A fixed window let the third fill through (two caps, one second apart). The bucket refuses
    ///         it and releases exactly one second of refill instead.
    function test_Fix_R08_WindowBoundaryReleasesOneCapNotTwo() public {
        uint256 cap = 3 ether;
        uint256 oneSecond = 34_722_222_222_222; // floor(3e18 / 86_400)
        vm.prank(ownerA);
        mv.setMaxPerPeriod(address(weth), cap);

        QueueRFQ.QueueBid memory bid = _bid(ownerA, 1);
        bytes memory sig = _sign(ownerPk, bid);
        _ticket(1, seller, 1);
        _ticket(2, seller, cap - 1);
        _ticket(3, seller, cap);
        _ticket(4, seller, oneSecond + 2);
        _ticket(5, seller, oneSecond + 1);

        _fill(bid, sig, 1);
        uint256 usedAfter1 = mv.capUsed(address(weth));
        uint256 stampAfter1 = mv.capUpdatedAt(address(weth));

        vm.warp(T0 + 86_399);
        _fill(bid, sig, 2);
        uint256 usedAfter2 = mv.capUsed(address(weth));
        uint256 stampAfter2 = mv.capUpdatedAt(address(weth));
        assertEq(_supplied(), 1_000 ether - cap, "exactly one cap has left so far");

        // The attack: a second full cap one second after the first
        vm.warp(T0 + 86_400);
        _fillReverts(bid, sig, 3, seller, AaveV3MakerVault.PeriodCapExceeded.selector);
        assertEq(adapter.getClaimInfo(3).owner, seller, "ticket 3 not moved");
        assertEq(_supplied(), 1_000 ether - cap, "no second cap released");

        // Bucket bookkeeping along the way
        assertEq(usedAfter1, 1, "1 wei in use after the fill at T0");
        assertEq(stampAfter1, T0, "stamped T0");
        assertEq(usedAfter2, cap - 1, "the 1 wei drained, cap - 1 in use");
        assertEq(stampAfter2, T0 + 86_399, "stamped T0 + 86_399");
        _expectBucket(address(weth), cap - 1, T0 + 86_399, "refused fill leaves the bucket untouched");

        // One second refilled floor(cap / 86_400); with the 1 wei of headroom that is the exact limit
        _fillReverts(bid, sig, 4, seller, AaveV3MakerVault.PeriodCapExceeded.selector);
        _fill(bid, sig, 5);
        _expectBucket(address(weth), cap, T0 + 86_400, "bucket exactly full");

        // [T0 + 86_399, T0 + 86_400] released cap + floor(cap / 86_400) = floor(cap * (1 + 1 / 86_400))
        uint256 total = cap + oneSecond + 1;
        assertEq(_supplied(), 1_000 ether - total, "total outflow");
        assertEq(weth.balanceOf(seller) + weth.balanceOf(feeRec), total, "all of it went to seller and fee");
        assertEq(weth.balanceOf(address(mv)), 0, "nothing left idle in the vault");
        assertEq(weth.allowance(address(mv), address(rfq)), 0, "no allowance left behind");
    }

    /// @notice R-08: refill is exactly floor(cap * elapsed / 86_400) for a cap that 86_400 does not divide.
    function test_Fix_R08_PartialRefillExactForCapNotDivisibleByPeriod() public {
        address tok = address(capTok);
        uint256 cap = 1_000_000_007; // 1_000_000_007 % 86_400 == 6_407
        assertEq(cap % DAY, 6_407, "cap is not a multiple of CAP_PERIOD");
        vm.prank(ownerA);
        mv.setMaxPerPeriod(tok, cap);

        _cb(tok, cap);
        _expectBucket(tok, cap, T0, "full at T0");
        assertEq(capTok.allowance(address(mv), address(rfq)), cap, "QueueRFQ approved for exactly amountDue");

        _stepFull(tok, cap, T0 + 1, 11_574); // 1 s
        _stepFull(tok, cap, T0 + 8, 81_018); // 7 s
        _stepFull(tok, cap, T0 + 3_608, 41_666_666); // 1 h
        _stepFull(tok, cap, T0 + 46_808, 500_000_003); // 12 h
        _stepFull(tok, cap, T0 + 133_207, 999_988_432); // 86_399 s: one second short of a full refill
        _stepFull(tok, cap, T0 + 219_607, cap); // exactly one period: everything is back

        // A bucket that is not topped up keeps the drained level
        vm.warp(T0 + 223_207); // + 1 h
        _cb(tok, 1_666_666);
        _expectBucket(tok, 960_000_007, T0 + 223_207, "cap - 41_666_666 + 1_666_666");
        vm.warp(T0 + 223_208); // + 1 s
        _cb(tok, 0);
        _expectBucket(tok, 959_988_433, T0 + 223_208, "960_000_007 - 11_574");
        // 40_011_574 of room is left: one more is refused, exactly that is accepted
        _cbReverts(tok, 40_011_575, AaveV3MakerVault.PeriodCapExceeded.selector);
        _cb(tok, 40_011_574);
        _expectBucket(tok, cap, T0 + 223_208, "full again");
    }

    /// @notice R-08: the refill arithmetic does not overflow for caps up to type(uint256).max and stays exact.
    function test_Fix_R08_HugeCapRefillExactAndOverflowFree() public {
        address tok = address(capTok);
        uint256 max = type(uint256).max;
        uint256 perSecond = 1340186218024493002587627141304258192746180378074543565271499814906401963;
        assertEq(perSecond, max / DAY, "floor((2**256 - 1) / 86_400)");
        vm.prank(ownerA);
        mv.setMaxPerPeriod(tok, max);

        _cb(tok, max);
        _expectBucket(tok, max, T0, "the whole cap in one fill");
        // The bucket holds 2**256 - 1: any further amount would overflow the sum, and gets the cap error
        _cbReverts(tok, 1, AaveV3MakerVault.PeriodCapExceeded.selector);
        _cbReverts(tok, max, AaveV3MakerVault.PeriodCapExceeded.selector);
        _expectBucket(tok, max, T0, "refused fills leave the bucket untouched");

        vm.warp(T0 + 1);
        _cb(tok, 0);
        _expectBucket(tok, max - perSecond, T0 + 1, "1 s drained floor(max / 86_400)");
        _cb(tok, perSecond);
        _expectBucket(tok, max, T0 + 1, "full again");

        vm.warp(T0 + 43_201);
        _cb(tok, 0);
        _expectBucket(tok, 1 << 255, T0 + 43_201, "12 h drained floor(max / 2) = 2**255 - 1");
        _cb(tok, (1 << 255) - 1);
        _expectBucket(tok, max, T0 + 43_201, "full again");

        vm.warp(T0 + 129_600);
        _cb(tok, 0);
        _expectBucket(tok, perSecond + 1, T0 + 129_600, "86_399 s drained max - floor(max / 86_400) - 1");

        vm.warp(T0 + 216_000);
        _cb(tok, max);
        _expectBucket(tok, max, T0 + 216_000, "a full period empties the bucket");

        // A cap one below the maximum still refuses with the cap error at the exact boundary
        address tok2 = _newCapToken();
        vm.prank(ownerA);
        mv.setMaxPerPeriod(tok2, max - 1);
        _cbReverts(tok2, max, AaveV3MakerVault.PeriodCapExceeded.selector);
        _cb(tok2, max - 1);
        _cbReverts(tok2, 1, AaveV3MakerVault.PeriodCapExceeded.selector);
        vm.warp(T0 + 216_001);
        _cbReverts(tok2, perSecond + 1, AaveV3MakerVault.PeriodCapExceeded.selector);
        _cb(tok2, perSecond); // floor((max - 1) / 86_400) == floor(max / 86_400)
        _expectBucket(tok2, max - 1, T0 + 216_001, "tok2 full");
    }

    /// @notice R-08: an amount that would carry the bucket past 2**256 - 1 is refused with the cap error. The
    ///         sum is never formed, so the taker never sees a bare Panic(0x11) and no wrapped sum can pass.
    function test_Fix_R08_SumPastUint256MaxRevertsPeriodCapExceeded() public {
        bytes4 capErr = AaveV3MakerVault.PeriodCapExceeded.selector;
        uint256 max = type(uint256).max;

        // End to end: 1 WETH of a 3 WETH cap is in use, then a ticket whose face value is 2**256 - 1
        vm.prank(ownerA);
        mv.setMaxPerPeriod(address(weth), 3 ether);
        QueueRFQ.QueueBid memory bid1 = _bid(ownerA, 1);
        bytes memory sig1 = _sign(ownerPk, bid1);
        QueueRFQ.QueueBid memory bid2 = _bid(ownerA, 2);
        bytes memory sig2 = _sign(ownerPk, bid2);
        _ticket(1, seller, 1 ether);
        _ticket(2, seller, max);
        _ticket(3, seller, 2 ether + 1);
        _ticket(4, seller, 2 ether);

        _fill(bid1, sig1, 1);
        _expectBucket(address(weth), 1 ether, T0, "1 WETH in use");

        _fillReverts(bid2, sig2, 2, seller, capErr); // 1e18 + (2**256 - 1) does not fit a uint256
        _fillReverts(bid2, sig2, 3, seller, capErr); // one wei over the cap, no overflow involved
        _expectBucket(address(weth), 1 ether, T0, "refused fills leave the bucket untouched");
        assertEq(adapter.getClaimInfo(2).owner, seller, "ticket 2 not moved");
        assertEq(adapter.getClaimInfo(3).owner, seller, "ticket 3 not moved");
        assertEq(_supplied(), 999 ether, "only the first fill was paid");

        (uint256 paid, uint256 fee) = _fill(bid2, sig2, 4); // exactly the room that is left
        assertEq(paid + fee, 2 ether, "2 WETH released");
        _expectBucket(address(weth), 3 ether, T0, "bucket exactly full");
        assertEq(_supplied(), 997 ether, "one cap in total");

        // Direct harness, small cap: 3 of 5 in use
        address tok = address(capTok);
        vm.prank(ownerA);
        mv.setMaxPerPeriod(tok, 5);
        _cb(tok, 3);
        _cbReverts(tok, 3, capErr);
        _cbReverts(tok, max - 3, capErr); // 3 + (max - 3) == max: the largest sum that still fits a uint256
        _cbReverts(tok, max - 2, capErr); // 3 + (max - 2) would wrap to 0
        _cbReverts(tok, max, capErr); // 3 + max would wrap to 2, which is below the cap
        _expectBucket(tok, 3, T0, "refused fills leave the bucket untouched");
        _cb(tok, 2);
        _expectBucket(tok, 5, T0, "bucket exactly full");
        _cbReverts(tok, max, capErr);
    }

    /// @notice R-08 interval property, black box: over random fill sequences, every window of successful
    ///         fills [i, j] releases at most cap + floor(cap * (t_j - t_i) / 86_400).
    /// @dev The caller plays an attacker that sees the vault's public bucket state. No model of the bucket
    ///      decides pass or fail; only the released amounts and their timestamps are checked.
    function test_Fix_R08_Fuzz_IntervalNeverReleasesMoreThanCapPlusRefill(uint256 capSeed, uint256 seed) public {
        address tok = address(capTok);
        uint256 cap = _pickCap(capSeed);
        vm.prank(ownerA);
        mv.setMaxPerPeriod(tok, cap);

        uint256[] memory at = new uint256[](2 * STEPS);
        uint256[] memory amt = new uint256[](2 * STEPS);
        uint256 n;
        uint256 t = T0;
        for (uint256 i = 0; i < STEPS; i++) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            t += _pickGap(seed);
            vm.warp(t);

            // A strategy picked at random, then, in half of the steps, a top-up of whatever is left under the
            // cap. Steps without the top-up leave the bucket partly used, so both regimes are explored.
            uint256 attempts = 1 + ((seed >> 200) & 1);
            for (uint256 attempt = 0; attempt < attempts; attempt++) {
                uint256 a = attempt == 0 ? _attackAmount(seed >> 40, cap, t, tok) : _roomNoRefill(cap, tok);
                (bool ok, bytes memory err) = _cbTry(tok, a);
                if (!ok) {
                    assertTrue(_isPeriodCapExceeded(err), "a refused fill reverts PeriodCapExceeded");
                    continue;
                }
                at[n] = t;
                amt[n] = a;
                n++;
                uint256 sum;
                for (uint256 k = n; k > 0; k--) {
                    sum += amt[k - 1];
                    uint256 bound = cap + _mulDivDay(cap, t - at[k - 1]);
                    assertTrue(sum <= bound, "window released more than cap * (1 + t / CAP_PERIOD)");
                }
            }
        }
    }

    /// @notice R-08 exact accounting: after every step the bucket equals a reference model that uses
    ///         floor(cap * elapsed / 86_400) computed by long division, for caps up to type(uint256).max.
    ///         A fill passes if and only if the reference bucket has room for it, and every refusal is
    ///         `PeriodCapExceeded`.
    function test_Fix_R08_Fuzz_BucketMatchesExactReferenceModel(uint256 capSeed, uint256 seed) public {
        address tok = address(capTok);
        uint256 cap = _pickAnyCap(capSeed);
        vm.prank(ownerA);
        mv.setMaxPerPeriod(tok, cap);

        uint256 mUsed;
        uint256 mAt;
        uint256 t = T0;
        for (uint256 i = 0; i < STEPS; i++) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            t += _pickGap(seed);
            vm.warp(t);

            uint256 level;
            {
                uint256 e = t - mAt;
                uint256 refill = e >= DAY ? cap : _mulDivDay(cap, e);
                level = mUsed > refill ? mUsed - refill : 0;
            }
            uint256 room = cap - level;
            uint256 a = _modelAmount(seed >> 40, cap, room);

            (bool ok, bytes memory err) = _cbTry(tok, a);
            if (a <= room) {
                assertTrue(ok, "fill inside the reference room must pass");
                mUsed = level + a;
                mAt = t;
            } else {
                assertTrue(!ok, "fill beyond the reference room must be refused");
                // also when `level + a` would pass 2**256 - 1: the cap error, never a Panic(0x11)
                assertTrue(_isPeriodCapExceeded(err), "refused fill reverts PeriodCapExceeded");
            }
            assertEq(mv.capUsed(tok), mUsed, "capUsed equals the reference level");
            assertEq(mv.capUpdatedAt(tok), mAt, "capUpdatedAt equals the last successful fill");
        }
    }

    function _pickCap(uint256 r) internal pure returns (uint256 cap) {
        uint256 k = r % 6;
        r >>= 8;
        if (k == 0) return 1 + r % 86_400; // less than one unit per second
        if (k == 1) return 1 + r % 1e12; // 6-decimals scale
        if (k == 2) return 1 + r % 1e24; // 18-decimals scale
        if (k == 3) return 86_400 * (1 + r % 1e18); // exact multiple of the period
        if (k == 4) return 1 + r % type(uint128).max;
        return 3 ether;
    }

    function _pickAnyCap(uint256 r) internal pure returns (uint256 cap) {
        uint256 k = r % 4;
        if (k == 0) return type(uint256).max - ((r >> 8) % 100_000);
        if (k == 1) return 1 + (r >> 8) % type(uint256).max;
        return _pickCap(r >> 8);
    }

    function _roomNoRefill(uint256 cap, address tok) internal view returns (uint256) {
        uint256 used = mv.capUsed(tok);
        return used >= cap ? 0 : cap - used;
    }

    /// @dev Attacker strategies. They may read the vault's public state; none of them is trusted.
    function _attackAmount(uint256 r, uint256 cap, uint256 t, address tok) internal view returns (uint256) {
        uint256 k = r % 8;
        r >>= 8;
        if (k == 0) return cap;
        if (k == 1) return _roomNoRefill(cap, tok);
        if (k == 2 || k == 3) {
            // room including an optimistic refill guess, rounded up (k == 2) or down (k == 3)
            uint256 used = mv.capUsed(tok);
            uint256 e = t - mv.capUpdatedAt(tok);
            uint256 refill = e >= DAY ? cap : _mulDivDay(cap, e) + (k == 2 ? 1 : 0);
            uint256 level = used > refill ? used - refill : 0;
            return level >= cap ? 0 : cap - level;
        }
        if (k == 4) return 1 + r % 3;
        if (k == 5) return r % (cap + 1);
        if (k == 6) return 0;
        return cap - (r % (cap / 16 + 1));
    }

    function _modelAmount(uint256 r, uint256 cap, uint256 room) internal pure returns (uint256) {
        uint256 k = r % 7;
        r >>= 8;
        if (k == 0) return room; // exactly what is left: must pass
        if (k == 1) return room == type(uint256).max ? room : room + 1; // one too many: must be refused
        if (k == 2) return room == 0 ? 0 : r % room;
        if (k == 3) return cap;
        if (k == 4) return 0;
        if (k == 5) return type(uint256).max - (r % 1_000); // level + amount would not fit a uint256
        return r % (cap == type(uint256).max ? cap : cap + 1);
    }

    /// @notice R-08: what `setMaxPerPeriod` does to a bucket that is already in use.
    ///         Raised: elapsed time is settled at the previous rate first so the new rate cannot retroactively
    ///         over-credit refill. Lowered below the level in use: every fill, even of zero, is refused until
    ///         the level has drained under the new cap at the new rate, or one full period has passed since
    ///         the last fill. Set to zero and back: fills in between are not counted and the settled bucket resumes.
    function test_Fix_R08_SetMaxPerPeriodMidBucket() public {
        bytes4 capErr = AaveV3MakerVault.PeriodCapExceeded.selector;

        // --- raised in the same second: exactly new cap - used is available
        address a = _newCapToken();
        vm.startPrank(ownerA);
        mv.setMaxPerPeriod(a, 100);
        vm.stopPrank();
        _cb(a, 100);
        vm.prank(ownerA);
        mv.setMaxPerPeriod(a, 250);
        _expectBucket(a, 100, T0, "changing the cap at elapsed=0 preserves bucket");
        _cbReverts(a, 151, capErr);
        _cb(a, 150);
        _expectBucket(a, 250, T0, "raised: 150 more in the same second");

        // --- raised after 12 h idle: 12 h settles at the OLD rate (50 refilled -> 50 still in use)
        address b = _newCapToken();
        vm.prank(ownerA);
        mv.setMaxPerPeriod(b, 100);
        _cb(b, 100);
        vm.warp(T0 + 43_200);
        vm.prank(ownerA);
        mv.setMaxPerPeriod(b, 1_000);
        _expectBucket(b, 50, T0 + 43_200, "settled at old rate before raising cap");
        _cbReverts(b, 951, capErr);
        _cb(b, 950);
        _expectBucket(b, 1_000, T0 + 43_200, "raised after 12 h: remaining new cap after settled used");

        // --- lowered below the level in use
        address c = _newCapToken();
        vm.prank(ownerA);
        mv.setMaxPerPeriod(c, 1_000);
        _cb(c, 1_000); // at T0 + 43_200
        vm.prank(ownerA);
        mv.setMaxPerPeriod(c, 100);
        _expectBucket(c, 1_000, T0 + 43_200, "capUsed now reads above the cap");
        _cbReverts(c, 0, capErr); // even a zero fill
        vm.warp(T0 + 86_400); // 12 h later: 1_000 - floor(100 * 43_200 / 86_400) = 950 still in use
        _cbReverts(c, 0, capErr);
        vm.warp(T0 + 129_599); // 86_399 s later: 1_000 - 99 = 901 still in use
        _cbReverts(c, 0, capErr);
        _expectBucket(c, 1_000, T0 + 43_200, "refused fills never touch the bucket");
        vm.warp(T0 + 129_600); // one full period after the last fill: empty
        _cbReverts(c, 101, capErr);
        _cb(c, 100);
        _expectBucket(c, 100, T0 + 129_600, "lowered: the new cap, one period after the last fill");

        // --- lowered slightly: unblocks as soon as the level drains under the new cap at the new rate
        address d = _newCapToken();
        vm.prank(ownerA);
        mv.setMaxPerPeriod(d, 1_000);
        _cb(d, 1_000); // at T0 + 129_600
        vm.prank(ownerA);
        mv.setMaxPerPeriod(d, 900);
        vm.warp(T0 + 139_199); // 9_599 s: refill floor(900 * 9_599 / 86_400) = 99 -> 901 in use
        _cbReverts(d, 0, capErr);
        vm.warp(T0 + 139_200); // 9_600 s: refill 100 -> 900 in use, zero room
        _cbReverts(d, 1, capErr);
        _cb(d, 0);
        _expectBucket(d, 900, T0 + 139_200, "lowered slightly: drained to the new cap after 9_600 s");

        // --- set to zero and back
        address z = _newCapToken();
        vm.prank(ownerA);
        mv.setMaxPerPeriod(z, 100);
        _cb(z, 100); // at T0 + 139_200
        vm.prank(ownerA);
        mv.setMaxPerPeriod(z, 0);
        vm.warp(T0 + 142_800); // + 1 h
        _cb(z, 500); // uncapped
        _expectBucket(z, 100, T0 + 139_200, "uncapped fills are not recorded");
        vm.prank(ownerA);
        mv.setMaxPerPeriod(z, 100);
        _cbReverts(z, 5, capErr); // 100 - floor(100 * 3_600 / 86_400) = 96 in use
        _cb(z, 4);
        _expectBucket(z, 100, T0 + 142_800, "the old bucket resumed where it was");
    }

    /// @notice R-08: `maxPerPeriod == 0` still means uncapped, and leaves the bucket state untouched.
    function test_Fix_R08_ZeroCapStillMeansUncapped() public {
        assertEq(mv.maxPerPeriod(address(weth)), 0, "no cap configured");
        QueueRFQ.QueueBid memory bid = _bid(ownerA, 1);
        bytes memory sig = _sign(ownerPk, bid);
        _ticket(1, seller, 300 ether);
        _ticket(2, seller, 300 ether);
        _ticket(3, seller, 400 ether);

        // The whole 1,000 WETH position leaves in one block
        _fill(bid, sig, 1);
        _fill(bid, sig, 2);
        _fill(bid, sig, 3);
        assertEq(_supplied(), 0, "everything left Aave");
        assertEq(weth.balanceOf(seller) + weth.balanceOf(feeRec), 1_000 ether, "to seller and fee");
        _expectBucket(address(weth), 0, 0, "no bucket state is written while uncapped");

        // Direct harness: arbitrary amounts, repeatedly, in the same second
        address tok = address(capTok);
        _cb(tok, type(uint256).max);
        _cb(tok, type(uint256).max);
        _cb(tok, 1);
        _expectBucket(tok, 0, 0, "no bucket state is written while uncapped");

        // A cap set afterwards starts from an empty bucket
        vm.prank(ownerA);
        mv.setMaxPerPeriod(tok, 10);
        _cbReverts(tok, 11, AaveV3MakerVault.PeriodCapExceeded.selector);
        _cb(tok, 10);
        _expectBucket(tok, 10, T0, "first capped fill");
    }

    /// @notice R-08: the first fill ever, with `capUpdatedAt == 0`, sees an empty bucket.
    function test_Fix_R08_FirstFillWithZeroCapUpdatedAt() public {
        bytes4 capErr = AaveV3MakerVault.PeriodCapExceeded.selector;
        address tok = address(capTok);
        vm.prank(ownerA);
        mv.setMaxPerPeriod(tok, 5_000_000);
        _expectBucket(tok, 0, 0, "untouched bucket");

        _cbReverts(tok, 5_000_001, capErr);
        _expectBucket(tok, 0, 0, "refused first fill writes nothing");
        _cb(tok, 5_000_000);
        _expectBucket(tok, 5_000_000, T0, "first fill takes the whole cap");
        _cbReverts(tok, 1, capErr);

        // Huge cap: elapsed is the full block timestamp here, so the refill product must not be evaluated
        address big = _newCapToken();
        vm.prank(ownerA);
        mv.setMaxPerPeriod(big, type(uint256).max);
        _cb(big, type(uint256).max);
        _expectBucket(big, type(uint256).max, T0, "first fill of a huge cap");

        // A chain whose timestamp is below one period (elapsed < CAP_PERIOD with capUpdatedAt == 0)
        address early = _newCapToken();
        vm.prank(ownerA);
        mv.setMaxPerPeriod(early, 5_000_000);
        vm.warp(5);
        _cbReverts(early, 5_000_001, capErr);
        _cb(early, 5_000_000);
        _expectBucket(early, 5_000_000, 5, "first fill at timestamp 5");
    }

    // ------------------------------------------------------------------------------------------------
    // R-09: the quoting key can stop itself, and nothing else
    // ------------------------------------------------------------------------------------------------

    /// @notice R-09: the signer cancels its own quote; the bid then reverts NonceInvalidated.
    function test_Fix_R09_SignerCancelsItsOwnQuote() public {
        vm.prank(ownerA);
        mv.setSigner(hot);
        QueueRFQ.QueueBid memory bid = _bid(ownerA, 7);
        bytes memory sig = _sign(hotPk, bid);
        QueueRFQ.QueueBid memory bid8 = _bid(ownerA, 8);
        bytes memory sig8 = _sign(hotPk, bid8);
        _ticket(1, seller, 10 ether);
        _ticket(2, seller, 10 ether);

        _fill(bid, sig, 1); // the quote is live
        assertEq(_supplied(), 990 ether, "first fill paid");
        assertTrue(!rfq.isNonceCancelled(address(mv), 7), "nonce 7 live");

        vm.prank(hot);
        mv.cancelNonce(7);
        assertTrue(rfq.isNonceCancelled(address(mv), 7), "cancelled in the vault's nonce space");
        assertTrue(!rfq.isNonceCancelled(hot, 7), "not in the signer's own nonce space");

        _fillReverts(bid, sig, 2, seller, QueueRFQ.NonceInvalidated.selector);
        assertEq(adapter.getClaimInfo(2).owner, seller, "ticket 2 not moved");
        assertEq(_supplied(), 990 ether, "no outflow after the cancel");

        // Other nonces are unaffected; the owner can cancel too; nobody else can
        assertTrue(!rfq.isNonceCancelled(address(mv), 8), "nonce 8 live");
        (uint256 paid,) = _fill(bid8, sig8, 2);
        assertEq(paid, 9.998 ether, "nonce 8 still fills");
        vm.prank(ownerA);
        mv.cancelNonce(8);
        assertTrue(rfq.isNonceCancelled(address(mv), 8), "owner cancels");
        vm.prank(outsider);
        vm.expectRevert(AaveV3MakerVault.OnlyOwner.selector);
        mv.cancelNonce(9);
        assertTrue(!rfq.isNonceCancelled(address(mv), 9), "outsider cannot cancel");
    }

    /// @notice R-09: the signer can pause; bids then fail on both the signature and the callback path.
    function test_Fix_R09_SignerCanPauseAndBidsThenFail() public {
        vm.prank(ownerA);
        mv.setSigner(hot);
        QueueRFQ.QueueBid memory bid = _bid(ownerA, 1);
        bytes memory sig = _sign(hotPk, bid);
        bytes32 digest = rfq.hashDigest(bid);
        _ticket(1, seller, 10 ether);
        _ticket(2, seller, 10 ether);

        _fill(bid, sig, 1);
        assertEq(_supplied(), 990 ether, "the quote is live before the pause");
        assertTrue(!mv.paused(), "not paused");

        vm.prank(hot);
        mv.pause();
        assertTrue(mv.paused(), "signer paused the vault");

        vm.prank(address(rfq));
        assertTrue(mv.isValidSignature(digest, sig) == NOT_MAGIC, "paused vault vouches for nothing");
        _fillReverts(bid, sig, 2, seller, QueueRFQ.InvalidSignature.selector);
        _cbReverts(address(capTok), 1, AaveV3MakerVault.VaultPaused.selector);
        assertEq(adapter.getClaimInfo(2).owner, seller, "ticket 2 not moved");
        assertEq(_supplied(), 990 ether, "no outflow while paused");

        // Pausing again is harmless, from either key. `pause()` only ever sets the flag: the state is checked
        // after EACH call, so an implementation that toggles (and would let the signer resume) fails here.
        vm.prank(hot);
        mv.pause();
        assertTrue(mv.paused(), "a second pause() from the signer does not resume");
        vm.prank(ownerA);
        mv.pause();
        assertTrue(mv.paused(), "pause() from the owner does not resume");
        vm.prank(address(rfq));
        assertTrue(mv.isValidSignature(digest, sig) == NOT_MAGIC, "still vouches for nothing");
        _fillReverts(bid, sig, 2, seller, QueueRFQ.InvalidSignature.selector);
        assertEq(_supplied(), 990 ether, "no outflow after repeated pause() calls");
    }

    /// @notice R-09: the pause is one-way for the signer. Only the owner resumes.
    function test_Fix_R09_SignerCannotUnpauseOnlyOwnerResumes() public {
        vm.prank(ownerA);
        mv.setSigner(hot);
        QueueRFQ.QueueBid memory bid = _bid(ownerA, 1);
        bytes memory sig = _sign(hotPk, bid);
        _ticket(1, seller, 10 ether);

        vm.prank(hot);
        mv.pause();
        vm.prank(hot);
        vm.expectRevert(AaveV3MakerVault.OnlyOwner.selector);
        mv.setPaused(false);
        assertTrue(mv.paused(), "signer cannot resume");
        // ... nor by calling pause() a second time: it is a one-way stop, not a toggle
        vm.prank(hot);
        mv.pause();
        assertTrue(mv.paused(), "a repeated pause() from the signer does not resume");
        _fillReverts(bid, sig, 1, seller, QueueRFQ.InvalidSignature.selector);

        vm.prank(ownerA);
        mv.setPaused(false);
        assertTrue(!mv.paused(), "owner resumed");
        (uint256 paid, uint256 fee) = _fill(bid, sig, 1);
        assertEq(paid, 9.998 ether, "seller paid 9.998 WETH");
        assertEq(fee, 0.002 ether, "fee 0.002 WETH");
        assertEq(adapter.getClaimInfo(1).owner, ownerA, "ticket landed at the ticket recipient");
        assertEq(_supplied(), 990 ether, "exactly 10 WETH left Aave");

        // `setPaused(true)` is not the signer's path either, and a stranger cannot pause at all
        vm.prank(hot);
        vm.expectRevert(AaveV3MakerVault.OnlyOwner.selector);
        mv.setPaused(true);
        vm.prank(outsider);
        vm.expectRevert(AaveV3MakerVault.OnlyOwner.selector);
        mv.pause();
        assertTrue(!mv.paused(), "still running");
    }

    /// @notice R-09: besides `cancelNonce` and `pause`, the signer holds no right: no bulk nonce bump, no
    ///         withdrawal, no rescue, no configuration.
    function test_Fix_R09_SignerCannotBumpNonceWithdrawOrConfigure() public {
        vm.prank(ownerA);
        mv.setSigner(hot);

        _assertNoOwnerRights(hot);

        assertTrue(!mv.paused(), "not paused");
        assertEq(rfq.minValidNonce(address(mv)), 0, "min valid nonce untouched");
        assertEq(_supplied(), 1_000 ether, "Aave position untouched");
        assertEq(weth.balanceOf(hot), 0, "signer received no WETH");
        assertEq(capTok.balanceOf(address(mv)), type(uint256).max, "idle tokens untouched");
        assertEq(capTok.balanceOf(hot), 0, "signer received no tokens");
        assertEq(nft.ownerOf(42), address(mv), "NFT untouched");
        assertEq(mv.maxPerFill(address(weth)), 0, "per-fill cap untouched");
        assertEq(mv.maxPerPeriod(address(weth)), 0, "period cap untouched");
        assertTrue(!mv.adapterAllowed(address(0xADA)), "allow-list untouched");
        assertEq(mv.owner(), ownerA, "owner untouched");
        assertEq(mv.pendingOwner(), address(0), "no handover started");
        assertEq(mv.signer(), hot, "signer untouched");
        assertEq(mv.ticketRecipient(), ownerA, "ticket recipient untouched");

        // The owner can do the bulk bump the signer was refused
        vm.prank(ownerA);
        mv.setMinValidNonce(100);
        assertEq(rfq.minValidNonce(address(mv)), 100, "owner bumps the min valid nonce");
    }

    /// @notice R-09: a signer that was rotated out can do none of it.
    function test_Fix_R09_RotatedOutSignerCanDoNothing() public {
        vm.prank(ownerA);
        mv.setSigner(hot);
        QueueRFQ.QueueBid memory bid = _bid(ownerA, 5);
        bytes memory sig = _sign(hotPk, bid);
        bytes32 digest = rfq.hashDigest(bid);
        QueueRFQ.QueueBid memory bid2 = _bid(ownerA, 6);
        bytes memory sig2 = _sign(hot2Pk, bid2);
        _ticket(1, seller, 10 ether);

        vm.prank(ownerA);
        mv.setSigner(hot2);

        vm.prank(hot);
        vm.expectRevert(AaveV3MakerVault.OnlyOwner.selector);
        mv.cancelNonce(6);
        vm.prank(hot);
        vm.expectRevert(AaveV3MakerVault.OnlyOwner.selector);
        mv.pause();
        _assertNoOwnerRights(hot);
        assertTrue(!rfq.isNonceCancelled(address(mv), 6), "the new signer's quote was not cancelled");
        assertTrue(!mv.paused(), "not paused");
        vm.prank(address(rfq));
        assertTrue(mv.isValidSignature(digest, sig) == NOT_MAGIC, "rotated-out key no longer quotes");
        _fillReverts(bid, sig, 1, seller, QueueRFQ.InvalidSignature.selector);

        // The current signer's quote is alive, and the current signer holds the two stop rights
        (uint256 paid,) = _fill(bid2, sig2, 1);
        assertEq(paid, 9.998 ether, "current signer's quote fills");
        assertEq(_supplied(), 990 ether, "exactly 10 WETH left Aave");
        vm.prank(hot2);
        mv.cancelNonce(6);
        assertTrue(rfq.isNonceCancelled(address(mv), 6), "current signer cancels");
        vm.prank(hot2);
        mv.pause();
        assertTrue(mv.paused(), "current signer pauses");
    }
}
