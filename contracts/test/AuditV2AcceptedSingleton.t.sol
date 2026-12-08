// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {IERC20Minimal} from "../src/interfaces/IERC20Minimal.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {ERC7540QueueAdapter} from "../src/adapters/ERC7540CloneFactory.sol";
import {LidoWithdrawalAdapter} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {MockERC20, MockQueueAdapter} from "./QueueRFQ.t.sol";
import {V2Req0Vault, V2StETH, V2LidoQueue} from "./AuditV2Fixes.t.sol";
import {MockLidoQueue, MockSlashableStETH} from "./SecurityAttacks.t.sol";
import {R2SCallbackMaker, R2S_INVALID} from "./AuditV2ReviewSingleton.t.sol";

/// @dev Maker whose callback reverts with whatever bytes it was told to.
contract AcceptedSpoofMaker {
    bytes public data;

    function setData(bytes calldata d) external {
        data = d;
    }

    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0x1626ba7e;
    }

    function onQueueRFQFill(address, uint256, address, uint256, bytes calldata) external view {
        bytes memory d = data;
        assembly {
            revert(add(d, 0x20), mload(d))
        }
    }
}

/// @dev Maker that spends both stipends on every fill and still pays, so each fill succeeds at the
///      maximum price the two caps allow.
contract AcceptedBurnAndPayMaker {
    address public immutable rfq;

    constructor(address _rfq) {
        rfq = _rfq;
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        while (gasleft() > 1_500) {}
        return 0x1626ba7e;
    }

    function onQueueRFQFill(address token, uint256 amountDue, address, uint256, bytes calldata) external {
        MockERC20(token).approve(rfq, amountDue);
        while (gasleft() > 1_500) {}
    }
}

/// @title AuditV2AcceptedSingletonTest
/// @notice Characterisation tests for two accepted properties of the gas-capped fill path (ledger R-26, R-27).
///         They PASS on the current code because they assert the accepted behaviour. If either is changed,
///         invert the matching test, do not delete it.
contract AuditV2AcceptedSingletonTest is TestBase {
    uint256 internal constant T0 = 1_796_680_000;

    QueueRFQ internal rfq;
    MockERC20 internal weth;
    MockERC20 internal usdc;
    MockQueueAdapter internal adapter;

    uint256 internal makerPk = 0xA11CE5;
    address internal maker;
    address internal seller = address(0x5E11);
    address internal feeRec = address(0xFEE1);

    function setUp() public {
        vm.warp(T0);
        maker = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRec, 200);
        weth = new MockERC20("WETH", 18);
        usdc = new MockERC20("USDC", 6);
        adapter = new MockQueueAdapter(address(rfq));
    }

    function _sign(uint256 pk, QueueRFQ.QueueBid memory b) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, rfq.hashDigest(b));
        return abi.encodePacked(r, s, v);
    }

    function _wethBid(address maker_, address recipient_, address adapter_, bool useCallback)
        internal
        view
        returns (QueueRFQ.QueueBid memory)
    {
        return QueueRFQ.QueueBid(
            maker_, recipient_, adapter_, address(weth), 1000, type(uint256).max, 1 ether, 1_000 ether,
            1_000_000 ether, T0 + 600, 1, true, true, useCallback
        );
    }

    function decodeString(bytes calldata b) external pure returns (string memory) {
        return abi.decode(b, (string));
    }

    /// @notice F-2: `MakerCallbackFailed` is raised only for a maker without code. Every real callback failure
    ///         reaches the taker as empty data or as bytes the maker chose, including QueueRFQ's own errors.
    function test_Accepted_R26_CallbackFailureSurfaceIsAmbiguous() public {
        adapter.setClaim(1, ClaimInfo(seller, address(weth), 100 ether, 1, true, false, false));

        // (a) out of gas / INVALID: empty revert data, not MakerCallbackFailed
        R2SCallbackMaker burner = new R2SCallbackMaker(address(rfq));
        burner.set(R2S_INVALID, 0);
        QueueRFQ.QueueBid memory bid = _wethBid(address(burner), address(burner), address(adapter), true);
        vm.prank(seller);
        try rfq.fillBid{gas: 3_000_000}(bid, "", 1, 0, "") {
            assertTrue(false, "must fail");
        } catch (bytes memory err) {
            assertEq(err.length, 0, "empty revert data");
        }

        // (b) the maker picks the error: a live nonce reads as cancelled, a live bid as expired
        AcceptedSpoofMaker spoof = new AcceptedSpoofMaker();
        bid = _wethBid(address(spoof), address(spoof), address(adapter), true);
        assertTrue(!rfq.isNonceCancelled(address(spoof), 1) && rfq.minValidNonce(address(spoof)) == 0, "nonce live");
        spoof.setData(abi.encodeWithSelector(QueueRFQ.NonceInvalidated.selector));
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.NonceInvalidated.selector);
        rfq.fillBid(bid, "", 1, 0, "");
        spoof.setData(abi.encodeWithSelector(QueueRFQ.BidExpired.selector));
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.BidExpired.selector);
        rfq.fillBid(bid, "", 1, 0, "");
        spoof.setData(abi.encodeWithSelector(QueueRFQ.InvalidSignature.selector));
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidSignature.selector);
        rfq.fillBid(bid, "", 1, 0, "");

        // (c) a 193-byte Error(string) is cut to 0x104 bytes, which is no longer a decodable Error(string)
        bytes memory longReason = new bytes(193);
        for (uint256 i = 0; i < 193; i++) {
            longReason[i] = "x";
        }
        spoof.setData(abi.encodeWithSignature("Error(string)", string(longReason)));
        vm.prank(seller);
        try rfq.fillBid(bid, "", 1, 0, "") {
            assertTrue(false, "must fail");
        } catch (bytes memory err) {
            assertEq(err.length, 0x104, "truncated");
            assertTrue(bytes4(err) == bytes4(0x08c379a0), "still carries the Error(string) selector");
            bytes memory body = new bytes(err.length - 4);
            for (uint256 i = 0; i < body.length; i++) {
                body[i] = err[i + 4];
            }
            try this.decodeString(body) {
                assertTrue(false, "truncated payload must not decode");
            } catch {}
        }
    }

    /// @notice F-3: the two caps bound one fill. `requestAndFillStETHBatch` runs up to 20 fills against the same
    ///         maker, so a maker that spends both stipends per fill and still pays makes a 20-chunk batch cost
    ///         more than a mainnet transaction may carry (EIP-7825 cap: 16,777,216 gas).
    function test_Accepted_R27_BatchMultipliesThePerFillBound() public {
        MockSlashableStETH st = new MockSlashableStETH();
        MockLidoQueue lq = new MockLidoQueue();
        lq.setStETH(address(st));
        LidoWithdrawalAdapter la =
            new LidoWithdrawalAdapter(address(rfq), address(lq), address(weth), address(st), address(0x999));

        AcceptedBurnAndPayMaker mk = new AcceptedBurnAndPayMaker(address(rfq));
        weth.mint(address(mk), 20_000 ether);
        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid(
            address(mk), address(mk), address(la), address(weth), 1000, type(uint256).max, 1 ether, 1_000 ether,
            25_000 ether, T0 + 600, 1, true, false, true
        );

        st.mint(seller, 20_000 ether);
        vm.startPrank(seller);
        st.approve(address(la), 20_000 ether);
        uint256 g0 = gasleft();
        (uint256[] memory ids, uint256 paid,) = la.requestAndFillStETHBatch(20_000 ether, bid, "", 0, "");
        uint256 used = g0 - gasleft();
        vm.stopPrank();

        emit log_named_uint("F-3 gas for a SUCCESSFUL 20-chunk batch against a stipend-burning maker", used);
        assertEq(ids.length, 20, "20 chunks");
        assertEq(paid, 20 * 998.8 ether, "every chunk was paid in full");
        assertTrue(used > 20 * 1_200_000, "each fill cost both stipends");
        assertTrue(used > 16_777_216, "more than one mainnet transaction can carry");
    }
}
