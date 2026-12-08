// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {AaveV3MakerVault} from "../src/maker/AaveV3MakerVault.sol";
import {MockQueueAdapter} from "./QueueRFQ.t.sol";
import {AuditV2ReviewVaultBase} from "./AuditV2ReviewVault.t.sol";

/// @title AuditV2AcceptedVaultTest
/// @notice Characterisation tests for two accepted properties of the maker vault (ledger R-24, R-25). Each test
///         PASSES on the current tree and pins the behaviour it describes; none of them is a loss of funds on
///         the default configuration.
contract AuditV2AcceptedVaultTest is AuditV2ReviewVaultBase {
    /// @notice V-1 (R-07): roles the outgoing owner key sets before `acceptOwnership` lands are "explicit" and
    ///         survive the handover. A key that controls the old owner can therefore keep a quoting key and a
    ///         ticket recipient of its choice, and spend whatever the new owner deposits later.
    function test_Accepted_R24_RolesPlantedBeforeAcceptSurviveTheHandover() public {
        uint256 plantedPk = 0x9A57ED;
        address planted = vm.addr(plantedPk);
        QueueRFQ.QueueBid memory bid = _bid(planted, 1);
        bytes memory sig = _sign(plantedPk, bid);

        // The outgoing owner empties the vault and offers it to the new owner
        vm.startPrank(ownerA);
        mv.withdrawFromAave(address(weth), 1_000 ether, ownerA);
        mv.transferOwnership(newOwner);
        // ... then, ahead of the new owner's acceptOwnership, points both roles at a second key
        mv.setSigner(planted);
        mv.setTicketRecipient(planted);
        vm.stopPrank();

        vm.prank(newOwner);
        mv.acceptOwnership();
        assertEq(mv.owner(), newOwner, "ownership moved");
        assertEq(mv.signer(), planted, "planted signer kept");
        assertEq(mv.ticketRecipient(), planted, "planted ticket recipient kept");

        // The new owner funds the vault it now owns
        weth.mint(newOwner, 500 ether);
        vm.startPrank(newOwner);
        weth.approve(address(mv), 500 ether);
        mv.depositToAave(address(weth), 500 ether);
        vm.stopPrank();

        // The planted key sells itself a ticket: it is paid the deposit and keeps the ticket
        _ticket(1, planted, 500 ether);
        vm.prank(planted);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 1, 0, "");
        assertEq(paid, 499.9 ether, "planted key received 499.9 WETH of the new owner's deposit");
        assertEq(fee, 0.1 ether, "fee");
        assertEq(weth.balanceOf(planted), 499.9 ether, "balance of the planted key");
        assertEq(adapter.getClaimInfo(1).owner, planted, "and it still holds the ticket");
        assertEq(_supplied(), 0, "vault drained");
    }

    /// @notice V-2 (R-08): the bucket restamps `capUpdatedAt` on every fill and floors the refill, so the
    ///         fractional unit that had accrued is discarded each time. With a cap below 86,400 base units
    ///         and one zero-amount fill per second the bucket never drains. Fail-closed.
    function test_Accepted_R25_RefillRemainderDiscardedOnEveryFill() public {
        address busy = address(capTok);
        address idle = _newCapToken();
        uint256 cap = 43_200; // half a base unit per second
        vm.startPrank(ownerA);
        mv.setMaxPerPeriod(busy, cap);
        mv.setMaxPerPeriod(idle, cap);
        vm.stopPrank();
        _cb(busy, cap);
        _cb(idle, cap);

        for (uint256 i = 1; i <= 600; i++) {
            vm.warp(T0 + i);
            _cb(busy, 0); // floor(43_200 * 1 / 86_400) == 0, and the stamp moves to now
        }
        _expectBucket(busy, cap, T0 + 600, "nothing drained in ten minutes of zero-amount fills");
        _cbReverts(busy, 1, AaveV3MakerVault.PeriodCapExceeded.selector);

        // The same history without the zero-amount fills: 300 units have drained
        _cbReverts(idle, 301, AaveV3MakerVault.PeriodCapExceeded.selector);
        _cb(idle, 300);
        _expectBucket(idle, cap, T0 + 600, "idle bucket had exactly 300 of room");
    }

    /// @notice V-2, end to end: on a zero-fee QueueRFQ a 1-wei ticket filled at any non-zero discount has
    ///         `amountDue == 0`, so any holder of a live bid can restamp the bucket for free.
    function test_Accepted_R25_ZeroAmountFillReachableOnZeroFeeDeployment() public {
        QueueRFQ rfq0 = new QueueRFQ(address(0), 0);
        MockQueueAdapter adapter0 = new MockQueueAdapter(address(rfq0));
        AaveV3MakerVault mv0 = new AaveV3MakerVault(ownerA, address(rfq0), address(aave));
        vm.startPrank(ownerA);
        mv0.setAdapterAllowed(address(adapter0), true);
        mv0.setMaxPerPeriod(address(weth), 43_200);
        vm.stopPrank();
        weth.mint(address(mv0), 43_200);

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid({
            maker: address(mv0),
            recipient: ownerA,
            adapter: address(adapter0),
            payoutToken: address(weth),
            discountCbp: 1_000, // 10 bps
            maxQueuePos: type(uint256).max,
            minFaceValue: 1,
            maxFaceValue: type(uint256).max,
            maxTotalFace: type(uint256).max,
            deadline: T0 + 30 days,
            nonce: 1,
            requireSafe: false,
            allowClaimable: true,
            useCallback: true
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerPk, rfq0.hashDigest(bid));
        bytes memory sig = abi.encodePacked(r, s, v);

        // A 43_243-wei ticket pays floor(43_243 * 0.999) = 43_199: bucket one wei below full
        adapter0.setClaim(1, ClaimInfo(seller, address(weth), 43_243, 1, true, false, false));
        vm.prank(seller);
        rfq0.fillBid(bid, sig, 1, 0, "");
        assertEq(mv0.capUsed(address(weth)), 43_199, "bucket at cap - 1");

        // Ten 1-wei tickets, one per second, each paying floor(1 * 0.999) = 0
        for (uint256 i = 1; i <= 10; i++) {
            adapter0.setClaim(100 + i, ClaimInfo(seller, address(weth), 1, 100 + i, true, false, false));
            vm.warp(T0 + i);
            vm.prank(seller);
            (uint256 paid, uint256 fee) = rfq0.fillBid(bid, sig, 100 + i, 0, "");
            assertEq(paid + fee, 0, "zero-amount fill");
        }
        assertEq(mv0.capUsed(address(weth)), 43_199, "ten seconds later nothing has drained");
        assertEq(mv0.capUpdatedAt(address(weth)), T0 + 10, "the stamp followed every fill");
        assertEq(adapter0.getClaimInfo(110).owner, ownerA, "the maker did receive the 1-wei tickets");
    }
}
