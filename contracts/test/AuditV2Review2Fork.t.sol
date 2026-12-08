// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {IERC20Minimal} from "../src/interfaces/IERC20Minimal.sol";
import {EtherFiWithdrawalAdapter} from "../src/adapters/EtherFiWithdrawalAdapter.sol";

interface IR3WETH is IERC20Minimal {
    function deposit() external payable;
}

interface IR3RoleRegistry {
    function GUARDIAN_ROLE() external view returns (bytes32);
    function SUPER_GUARDIAN_ROLE() external view returns (bytes32);
    function OPERATION_MULTISIG_ROLE() external view returns (bytes32);
    function roleHolders(bytes32 role) external view returns (address[] memory);
}

interface IR3Pausable {
    function paused() external view returns (bool);
    function pausedUntil() external view returns (uint256);
    function pauseUntil() external;
    function pause() external;
}

interface IR3LP is IR3Pausable {
    function eETH() external view returns (address);
    function roleRegistry() external view returns (address);
}

interface IR3NFT is IR3Pausable {
    function liquidityPool() external view returns (address);
    function ownerOf(uint256) external view returns (address);
    function approve(address, uint256) external;
    function claimWithdraw(uint256 tokenId) external;
    function getClaimableAmount(uint256 tokenId) external view returns (uint256);
    function isFinalized(uint256) external view returns (bool);
}

/// @title AuditV2Review2ForkTest
/// @notice R-19 on a mainnet fork (read-only, pinned block). The pauses are triggered through ether.fi's own
///         entry points by the real role holders read from the fork: no storage writes. Ticket #85057 is
///         finalized on mainnet at the pinned block; #85060 is pending.
contract AuditV2Review2ForkTest is TestBase {
    uint256 internal constant FORK_BLOCK = 26_581_401;
    uint256 internal constant FORK_TS = 1_796_683_307;
    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant ETHERFI_WQ = 0x7d5706f6ef3F89B3951E23e557CDFBC3239D4E2c;
    uint256 internal constant PENDING = 85_060;
    uint256 internal constant FINAL = 85_057;

    QueueRFQ internal rfq;
    EtherFiWithdrawalAdapter internal adapter;
    IR3NFT internal nft = IR3NFT(ETHERFI_WQ);
    IR3LP internal lp;
    IR3Pausable internal eeth;
    IR3RoleRegistry internal reg;

    uint256 internal makerPk = 0xC0FFEE2;
    address internal maker;
    address internal recipient = address(0x7EC1F2);
    address internal feeRecipient = address(0xFEE2028);

    function setUp() public {
        vm.createSelectFork(vm.envOr("ETH_RPC_URL", string("https://ethereum-rpc.publicnode.com")), FORK_BLOCK);
        assertEq(block.timestamp, FORK_TS, "pinned timestamp");
        maker = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRecipient, 200);
        adapter = new EtherFiWithdrawalAdapter(address(rfq), ETHERFI_WQ, WETH);
        lp = IR3LP(nft.liquidityPool());
        eeth = IR3Pausable(lp.eETH());
        reg = IR3RoleRegistry(lp.roleRegistry());
        vm.deal(maker, 2_000 ether);
        vm.startPrank(maker);
        IR3WETH(WETH).deposit{value: 2_000 ether}();
        IERC20Minimal(WETH).approve(address(rfq), type(uint256).max);
        vm.stopPrank();
    }

    function _bid(uint256 nonce, bool allowClaimable) internal view returns (QueueRFQ.QueueBid memory) {
        return QueueRFQ.QueueBid({
            maker: maker,
            recipient: recipient,
            adapter: address(adapter),
            payoutToken: WETH,
            discountCbp: 1200,
            maxQueuePos: 200_000,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 2_000 ether,
            deadline: FORK_TS + 40 days,
            nonce: nonce,
            requireSafe: true,
            allowClaimable: allowClaimable,
            useCallback: false
        });
    }

    function _sign(QueueRFQ.QueueBid memory bid) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, rfq.hashDigest(bid));
        return abi.encodePacked(r, s, v);
    }

    function _claims(uint256 id) internal returns (bool ok) {
        try nft.claimWithdraw(id) {
            ok = true;
        } catch {}
    }

    function _expectUnsafe(QueueRFQ.QueueBid memory bid, bytes memory sig, uint256 id, address seller) internal {
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(bid, sig, id, 0, "");
    }

    /// @notice The adapter pins mainnet eETH, and with nothing paused both tickets read safe.
    function testFork_Fix_R19_AdapterPinsMainnetEEth_HealthyReadsSafe() public {
        assertEq(adapter.eETH(), address(eeth), "adapter reads eETH from the LiquidityPool");
        assertTrue(address(eeth).code.length != 0, "eETH has code");
        assertTrue(!eeth.paused() && eeth.pausedUntil() == 0, "eETH not paused at the pinned block");

        uint256 g = gasleft();
        ClaimInfo memory cp = adapter.getClaimInfo(PENDING);
        emit log_named_uint("getClaimInfo gas, pending #85060, cold, with the eETH read", g - gasleft());
        g = gasleft();
        adapter.getClaimInfo(PENDING);
        emit log_named_uint("getClaimInfo gas, pending #85060, warm, with the eETH read", g - gasleft());
        ClaimInfo memory cf = adapter.getClaimInfo(FINAL);
        assertTrue(cp.isSafe && !cp.isClaimable, "pending ticket: safe");
        assertTrue(cf.isSafe && cf.isClaimable, "finalized ticket: safe and claimable");
        assertEq(cf.faceValue, nft.getClaimableAmount(FINAL), "finalized face = claimable amount");
    }

    /// @notice A real SUPER_GUARDIAN pauses eETH for a fixed time. Pool and NFT are untouched, upstream claims
    ///         revert, and the adapter now reports both tickets unsafe: `requireSafe` bids revert for the whole
    ///         pause including the boundary second, then the same signed bids fill and the claim pays.
    function testFork_Fix_R19_EEthTimedPause_Unsafe_RequireSafeReverts_ThenFillsAndClaims() public {
        address[] memory sg = reg.roleHolders(reg.SUPER_GUARDIAN_ROLE());
        assertTrue(sg.length != 0, "SUPER_GUARDIAN_ROLE has holders");
        vm.prank(sg[0]);
        eeth.pauseUntil();
        uint256 until = eeth.pausedUntil();
        assertTrue(until > FORK_TS && !eeth.paused(), "timed pause on eETH");
        assertTrue(
            !lp.paused() && !nft.paused() && lp.pausedUntil() == 0 && nft.pausedUntil() == 0, "pool and nft untouched"
        );
        assertTrue(!_claims(FINAL), "upstream: the finalized ticket cannot be claimed during the pause");

        ClaimInfo memory cp = adapter.getClaimInfo(PENDING);
        ClaimInfo memory cf = adapter.getClaimInfo(FINAL);
        assertTrue(!cp.isSafe, "pending ticket reads unsafe");
        assertTrue(!cf.isSafe && cf.isClaimable, "finalized ticket reads unsafe");
        assertEq(cf.faceValue, nft.getClaimableAmount(FINAL), "face unchanged");

        address sellerP = nft.ownerOf(PENDING);
        address sellerF = nft.ownerOf(FINAL);
        vm.prank(sellerP);
        nft.approve(address(adapter), PENDING);
        vm.prank(sellerF);
        nft.approve(address(adapter), FINAL);
        QueueRFQ.QueueBid memory b1 = _bid(1, false);
        bytes memory s1 = _sign(b1);
        QueueRFQ.QueueBid memory b2 = _bid(2, true);
        bytes memory s2 = _sign(b2);
        uint256 m0 = IERC20Minimal(WETH).balanceOf(maker);

        _expectUnsafe(b1, s1, PENDING, sellerP);
        _expectUnsafe(b2, s2, FINAL, sellerF);
        vm.warp(until);
        _expectUnsafe(b1, s1, PENDING, sellerP);
        _expectUnsafe(b2, s2, FINAL, sellerF);
        assertEq(IERC20Minimal(WETH).balanceOf(maker), m0, "maker paid nothing during the pause");
        assertEq(nft.ownerOf(PENDING), sellerP, "pending ticket not moved");
        assertEq(nft.ownerOf(FINAL), sellerF, "finalized ticket not moved");

        vm.warp(until + 1);
        assertTrue(adapter.getClaimInfo(PENDING).isSafe && adapter.getClaimInfo(FINAL).isSafe, "safe after the pause");
        vm.prank(sellerP);
        (uint256 paidP, uint256 feeP) = rfq.fillBid(b1, s1, PENDING, 0, "");
        vm.prank(sellerF);
        (uint256 paidF, uint256 feeF) = rfq.fillBid(b2, s2, FINAL, 0, "");
        assertEq(m0 - IERC20Minimal(WETH).balanceOf(maker), paidP + feeP + paidF + feeF, "maker paid for both");
        assertEq(nft.ownerOf(PENDING), recipient, "pending ticket delivered");
        assertEq(nft.ownerOf(FINAL), recipient, "finalized ticket delivered");

        uint256 claimable = nft.getClaimableAmount(FINAL);
        uint256 bal = recipient.balance;
        nft.claimWithdraw(FINAL);
        assertEq(recipient.balance - bal, claimable, "the maker claims what it bought");
    }

    /// @notice The indefinite flag (operating multisig) reads unsafe for as long as it is set.
    function testFork_Fix_R19_EEthFlagPause_UnsafeUntilLifted() public {
        address ms = reg.roleHolders(reg.OPERATION_MULTISIG_ROLE())[0];
        vm.prank(ms);
        eeth.pause();
        assertTrue(eeth.paused(), "eETH paused");
        assertTrue(!adapter.getClaimInfo(FINAL).isSafe && !adapter.getClaimInfo(PENDING).isSafe, "both unsafe");
        vm.warp(FORK_TS + 35 days);
        assertTrue(!_claims(FINAL), "upstream claim still blocked 35 days later");
        assertTrue(!adapter.getClaimInfo(FINAL).isSafe, "adapter still unsafe");

        address sellerF = nft.ownerOf(FINAL);
        vm.prank(sellerF);
        nft.approve(address(adapter), FINAL);
        QueueRFQ.QueueBid memory b = _bid(1, true);
        _expectUnsafe(b, _sign(b), FINAL, sellerF);
    }
}
