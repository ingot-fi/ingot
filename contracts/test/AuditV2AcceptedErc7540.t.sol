// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ERC7540QueueAdapter} from "../src/adapters/ERC7540CloneFactory.sol";
import {MockERC20} from "./QueueRFQ.t.sol";
import {R2LagoonStrictVault} from "./AuditV2ReviewErc7540.t.sol";

/// @dev Lagoon redeem side with the allow-list ON, as in `ERC7540.sol::_requestRedeem` of v0.5.x
///      (`_doubleWhitelistedCheck(owner, controller)`) and v0.6.0 in whitelist mode (`isAllowed(owner)`,
///      `isAllowed(controller)`, `isAllowed(msg.sender)`). Share transfers are not restricted in that mode.
contract AcceptedAllowListLagoonVault is R2LagoonStrictVault {
    error NotWhitelisted();

    mapping(address => bool) public isWhitelisted;

    constructor(address _asset) R2LagoonStrictVault(_asset) {}

    function addToWhitelist(address[] memory accounts) external {
        for (uint256 i = 0; i < accounts.length; i++) isWhitelisted[accounts[i]] = true;
    }

    function requestRedeem(uint256 shares, address controller, address owner) public override returns (uint256) {
        if (!isWhitelisted[owner] || !isWhitelisted[controller]) revert NotWhitelisted();
        return super.requestRedeem(shares, controller, owner);
    }
}

/// @title AuditV2AcceptedErc7540Test
/// @notice Characterisation tests for the two accepted consequences of the R-04 clone salt (ledger R-21, R-22).
///         They PASS on the current code and pin the behaviour the ledger describes. If either is fixed, invert
///         the matching test, do not delete it.
contract AuditV2AcceptedErc7540Test is TestBase {
    uint256 internal constant T0 = 1_796_680_000;
    uint256 internal constant MAKER_START = 10_000_000e6;

    QueueRFQ internal rfq;
    MockERC20 internal usdc;

    uint256 internal makerPk = 0xAA44;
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

    function _cloneAt(ERC7540QueueAdapter qa, bytes32 salt) internal view returns (address) {
        bytes memory initcode = abi.encodePacked(
            hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", qa.cloneImpl(), hex"5af43d82803e903d91602b57fd5bf3"
        );
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(qa), salt, keccak256(initcode)))))
        );
    }

    function _legacyClone(ERC7540QueueAdapter qa, uint256 ticketId) internal view returns (address) {
        return _cloneAt(qa, bytes32(ticketId));
    }

    function _r04Clone(ERC7540QueueAdapter qa, uint256 ticketId, address from) internal view returns (address) {
        return _cloneAt(qa, keccak256(abi.encode(ticketId, from, blockhash(block.number - 1), block.prevrandao)));
    }

    /// @notice R-22 (residual of R-04, accepted). The clone address is fixed by the parent block hash and `prevrandao`, both
    ///         public one slot before the mint executes. Whoever orders the block can therefore still plant a
    ///         request for the real controller and place the vault's epoch roll between the plant and the mint:
    ///         that one mint reverts. The grief is bound to (ticketId, sender, block), not permanent.
    function test_Accepted_R22_SameBlockPlantThenEpochRoll_RevertsThatOneMint() public {
        R2LagoonStrictVault lv = new R2LagoonStrictVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(lv));
        lv.mint(seller, 1_000_000e6);
        vm.prank(seller);
        lv.approve(address(qa), 1_000_000e6);

        address real = _r04Clone(qa, qa.nextTicketId(), seller);
        lv.mint(attacker, 1);
        vm.prank(attacker);
        lv.requestRedeem(1, real, attacker); // tx 1 of the block: plant
        lv.updateNewTotalAssets(); // tx 2 of the block: the valuation manager's NAV proposal rolls the epoch

        vm.prank(seller); // tx 3 of the block: the victim's mint
        vm.expectRevert(R2LagoonStrictVault.OnlyOneRequestAllowed.selector);
        qa.requestRedeemTicket(1_000_000e6);

        QueueRFQ.QueueBid memory bid = _bid(address(qa), false, false, 1000, 1);
        bytes memory sig = _sign(bid);
        vm.prank(seller);
        vm.expectRevert(R2LagoonStrictVault.OnlyOneRequestAllowed.selector);
        qa.requestAndFill(1_000_000e6, bid, sig, 0, "");
        assertEq(qa.nextTicketId(), 1, "no ticket was minted");
        assertEq(lv.balanceOf(seller), 1_000_000e6, "seller keeps the shares");

        // Bound of the grief: another sender in the same block gets another controller and is not affected
        address other = address(0x0717E2);
        lv.mint(other, 5e6);
        vm.startPrank(other);
        lv.approve(address(qa), 5e6);
        (uint256 tid, address clone) = qa.requestRedeemTicket(5e6);
        vm.stopPrank();
        assertEq(tid, 1, "ticket 1 goes to the other sender");
        assertTrue(clone != real, "at a different controller");
    }

    /// @notice R-21 (side effect of R-04, open product decision). On an allow-listed vault the controller must be authorised BEFORE it
    ///         opens a request. With the legacy salt the vault's whitelist manager could authorise the next
    ///         clone addresses ahead of time. With the R-04 salt no address is known before the mint's block,
    ///         so every mint reverts unless the authorisation lands in the very block of the mint.
    function test_Accepted_R21_AllowListedVault_ControllerCannotBePreAuthorised() public {
        AcceptedAllowListLagoonVault lv = new AcceptedAllowListLagoonVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(lv));

        // The whitelist manager authorises everything that can be computed in advance
        address[] memory pre = new address[](12);
        pre[0] = seller;
        pre[1] = address(qa);
        for (uint256 i = 1; i <= 10; i++) pre[i + 1] = _legacyClone(qa, i);
        lv.addToWhitelist(pre);

        lv.mint(seller, 1_000_000e6);
        vm.startPrank(seller);
        lv.approve(address(qa), 1_000_000e6);
        vm.expectRevert(AcceptedAllowListLagoonVault.NotWhitelisted.selector);
        qa.requestRedeemTicket(1_000_000e6);
        vm.stopPrank();

        QueueRFQ.QueueBid memory bid = _bid(address(qa), false, false, 1000, 1);
        bytes memory sig = _sign(bid);
        vm.prank(seller);
        vm.expectRevert(AcceptedAllowListLagoonVault.NotWhitelisted.selector);
        qa.requestAndFill(1_000_000e6, bid, sig, 0, "");
        assertEq(qa.nextTicketId(), 1, "no ticket can be minted on the allow-listed vault");

        // Only an authorisation issued inside the mint's own block (same parent hash, same prevrandao) works
        address[] memory now_ = new address[](1);
        now_[0] = _r04Clone(qa, 1, seller);
        lv.addToWhitelist(now_);
        vm.prank(seller);
        (uint256 tid, address clone) = qa.requestRedeemTicket(1_000_000e6);
        assertEq(tid, 1, "minted once the in-block address is authorised");
        assertEq(clone, now_[0], "at the in-block address");
    }

}
