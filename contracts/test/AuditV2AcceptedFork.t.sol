// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {IERC20Minimal} from "../src/interfaces/IERC20Minimal.sol";
import {LidoWithdrawalAdapter} from "../src/adapters/LidoWithdrawalAdapter.sol";

interface IXWETH is IERC20Minimal {
    function deposit() external payable;
}

interface IXKernel {
    function acl() external view returns (address);
}

interface IXACL {
    function getPermissionManager(address _app, bytes32 _role) external view returns (address);
    function grantPermission(address _entity, address _app, bytes32 _role) external;
    function hasPermission(address _who, address _where, bytes32 _what) external view returns (bool);
}

interface IXLocator {
    function accounting() external view returns (address);
}

interface IXLido {
    function kernel() external view returns (address);
    function PAUSE_ROLE() external view returns (bytes32);
    function getLidoLocator() external view returns (address);
    function isStopped() external view returns (bool);
    function stop() external;
    function getBufferedEther() external view returns (uint256);
    function getPooledEthByShares(uint256) external view returns (uint256);
    function submit(address) external payable returns (uint256);
    function collectRewardsAndProcessWithdrawals(
        uint256 _reportTimestamp,
        uint256 _reportClBalance,
        uint256 _principalCLBalance,
        uint256 _withdrawalsToWithdraw,
        uint256 _elRewardsToWithdraw,
        uint256 _lastWithdrawalRequestToFinalize,
        uint256 _withdrawalsShareRate,
        uint256 _etherToLockOnWithdrawalQueue
    ) external;
}

interface IXWQ {
    function isPaused() external view returns (bool);
    function isBunkerModeActive() external view returns (bool);
    function ownerOf(uint256 tokenId) external view returns (address);
    function approve(address to, uint256 tokenId) external;
    function getLastFinalizedRequestId() external view returns (uint256);
    function prefinalize(uint256[] calldata _batches, uint256 _maxShareRate)
        external
        view
        returns (uint256 ethToLock, uint256 sharesToBurn);
    function claimWithdrawal(uint256 _requestId) external;
    function PAUSE_ROLE() external view returns (bytes32);
    function getRoleMember(bytes32 role, uint256 index) external view returns (address);
}

/// @title AuditV2AcceptedForkTest
/// @notice Characterisation of the accepted finding R-23 ("Lido core stop() is not read"). The report path is exercised
///         with a REAL finalization of ticket #143580 (prefinalize -> collectRewardsAndProcessWithdrawals as the
///         accounting contract), not with an all-zero call.
contract AuditV2AcceptedForkTest is TestBase {
    uint256 internal constant FORK_BLOCK = 26_581_401;
    uint256 internal constant FORK_TS = 1_796_683_307;
    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant STETH = 0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84;
    address internal constant WSTETH = 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0;
    address internal constant LIDO_WQ = 0x889edC2eDab5f40e902b864aD4d7AdE8E412F9B1;
    address internal constant ANY_ENTITY = address(type(uint160).max);
    uint256 internal constant TICKET = 143_580;
    uint256 internal constant FINALIZED = 143_579;

    QueueRFQ internal rfq;
    LidoWithdrawalAdapter internal adapter;
    IXLido internal lido = IXLido(STETH);
    IXWQ internal wq = IXWQ(LIDO_WQ);

    uint256 internal makerPk = 0xC0FFEE2;
    address internal maker;
    address internal recipient = address(0x7EC1F2);

    function setUp() public {
        vm.createSelectFork(vm.envOr("ETH_RPC_URL", string("https://ethereum-rpc.publicnode.com")), FORK_BLOCK);
        assertEq(block.timestamp, FORK_TS, "pinned timestamp");
        maker = vm.addr(makerPk);
        rfq = new QueueRFQ(address(0xFEE2028), 200);
        adapter = new LidoWithdrawalAdapter(address(rfq), LIDO_WQ, WETH, STETH, WSTETH);
        vm.deal(maker, 2_000 ether);
        vm.startPrank(maker);
        IXWETH(WETH).deposit{value: 2_000 ether}();
        IERC20Minimal(WETH).approve(address(rfq), type(uint256).max);
        vm.stopPrank();
    }

    function _finalizeArgs() internal view returns (uint256 rate, uint256 ethToLock) {
        rate = lido.getPooledEthByShares(1e27);
        uint256[] memory batch = new uint256[](1);
        batch[0] = TICKET;
        (ethToLock,) = wq.prefinalize(batch, rate);
    }

    function _report(address accounting, uint256 rate, uint256 ethToLock) internal returns (bool ok, bytes memory err) {
        vm.prank(accounting);
        try lido.collectRewardsAndProcessWithdrawals(FORK_TS, 0, 0, 0, 0, TICKET, rate, ethToLock) {
            ok = true;
        } catch (bytes memory e) {
            err = e;
        }
    }

    /// control: with Lido running, the accounting contract finalizes #143580 through the report path
    function testFork_Accepted_R23_Control_ReportPathFinalizesTicket() public {
        address accounting = IXLocator(lido.getLidoLocator()).accounting();
        (uint256 rate, uint256 ethToLock) = _finalizeArgs();
        emit log_named_uint("buffered ether", lido.getBufferedEther());
        emit log_named_uint("ethToLock for #143580", ethToLock);
        assertTrue(lido.getBufferedEther() >= ethToLock, "buffer covers the ticket");
        (bool ok,) = _report(accounting, rate, ethToLock);
        assertTrue(ok, "report path open");
        assertEq(wq.getLastFinalizedRequestId(), TICKET, "ticket finalized by the report");
        assertTrue(adapter.getClaimInfo(TICKET).isClaimable, "adapter sees it claimable");
    }

    function testFork_Accepted_R23_LidoStopped_FinalizationFrozen_AdapterSafe_RequireSafeFills() public {
        address accounting = IXLocator(lido.getLidoLocator()).accounting();
        IXACL acl = IXACL(IXKernel(lido.kernel()).acl());
        bytes32 role = lido.PAUSE_ROLE();
        address manager = acl.getPermissionManager(STETH, role);
        emit log_named_address("accounting", accounting);
        emit log_named_address("ACL", address(acl));
        emit log_named_address("permission manager of Lido PAUSE_ROLE", manager);
        emit log_named_uint("manager code size", manager.code.length);

        // standing permission: none for the usual suspects
        address wqPauser0 = wq.getRoleMember(wq.PAUSE_ROLE(), 0);
        address wqPauser1 = wq.getRoleMember(wq.PAUSE_ROLE(), 1);
        assertTrue(!acl.hasPermission(manager, STETH, role), "manager");
        assertTrue(!acl.hasPermission(wqPauser0, STETH, role), "WQ pauser 0");
        assertTrue(!acl.hasPermission(wqPauser1, STETH, role), "WQ pauser 1");
        assertTrue(!acl.hasPermission(ANY_ENTITY, STETH, role), "ANY_ENTITY");
        assertTrue(!acl.hasPermission(accounting, STETH, role), "accounting");
        // the WQ pausers cannot stop Lido core
        vm.prank(wqPauser0);
        try lido.stop() {
            revert("WQ pauser stopped Lido");
        } catch {}

        (uint256 rate, uint256 ethToLock) = _finalizeArgs();

        address pauser = address(0x57095701);
        vm.prank(manager);
        acl.grantPermission(pauser, STETH, role);
        vm.prank(pauser);
        lido.stop();
        assertTrue(lido.isStopped(), "stopped");

        (bool ok, bytes memory err) = _report(accounting, rate, ethToLock);
        assertTrue(!ok, "report path closed");
        assertEq(keccak256(err), keccak256(abi.encodeWithSignature("Error(string)", "CONTRACT_IS_STOPPED")), "CONTRACT_IS_STOPPED");
        assertEq(wq.getLastFinalizedRequestId(), FINALIZED, "nothing finalized");

        assertTrue(!wq.isPaused() && !wq.isBunkerModeActive(), "queue flags unchanged");
        ClaimInfo memory ci = adapter.getClaimInfo(TICKET);
        assertTrue(ci.isSafe && !ci.isClaimable, "adapter: safe, pending");
        assertEq(ci.faceValue, 1_000 ether, "face");

        address seller = wq.ownerOf(TICKET);
        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid({
            maker: maker,
            recipient: recipient,
            adapter: address(adapter),
            payoutToken: WETH,
            discountCbp: 1000,
            maxQueuePos: 200_000,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 1_000 ether,
            deadline: FORK_TS + 1 days,
            nonce: 1,
            requireSafe: true,
            allowClaimable: false,
            useCallback: false
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, rfq.hashDigest(bid));
        bytes memory sig = abi.encodePacked(r, s, v);
        vm.prank(seller);
        wq.approve(address(adapter), TICKET);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, TICKET, 0, "");
        assertEq(paid, 998.8 ether, "paid");
        assertEq(fee, 0.2 ether, "fee");
        assertEq(wq.ownerOf(TICKET), recipient, "ticket with the maker");

        // already-finalized tickets still claim while Lido is stopped
        address fOwner = wq.ownerOf(FINALIZED);
        uint256 b = fOwner.balance;
        vm.prank(fOwner);
        wq.claimWithdrawal(FINALIZED);
        emit log_named_uint("finalized #143579 claimed while stopped (wei)", fOwner.balance - b);
        assertTrue(fOwner.balance > b, "claim of a finalized ticket unaffected by stop()");
    }
}
