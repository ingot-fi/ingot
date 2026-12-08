// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {SafeTransferLib} from "../src/interfaces/IERC20Minimal.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {ERC7540QueueAdapter} from "../src/adapters/ERC7540CloneFactory.sol";
import {LidoWithdrawalAdapter} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {AaveV3MakerVault} from "../src/maker/AaveV3MakerVault.sol";
import {MockERC20, MockQueueAdapter, MockAavePool} from "./QueueRFQ.t.sol";
import {V2Req0Vault, V2StETH, V2LidoQueue} from "./AuditV2Fixes.t.sol";

// Callback behaviours of `R2SCallbackMaker`
uint256 constant R2S_HONEST = 0; // approve `amountDue`, return nothing
uint256 constant R2S_INVALID = 1; // INVALID opcode: burns every unit of gas it was given
uint256 constant R2S_REVERT_RAW = 2; // revert(0, len): `len` bytes of revert data, content irrelevant
uint256 constant R2S_REVERT_CUSTOM = 3; // revert CallbackRejected(0xC0DE, payoutToken)
uint256 constant R2S_REVERT_STRING = 4; // revert(reason)
uint256 constant R2S_REVERT_PATTERN = 5; // revert with pattern(len), so the caller can check every byte
uint256 constant R2S_GAS_GUARD = 6; // cheap revert NeedMoreGas(got) below 900,000 gas; relies on a standing allowance
uint256 constant R2S_HEAVY = 7; // fixed 444,416 gas of work, then records the run; relies on a standing allowance
uint256 constant R2S_RETURN_RAW = 8; // approve `amountDue`, then return(0, len)

/// @dev Maker for the R-10 tests. `isValidSignature` returns the magic for anything, so a bid naming this
///      contract passes the EIP-1271 check for a few hundred gas and the fill reaches the callback.
contract R2SCallbackMaker {
    address public immutable rfq;
    uint256 public mode;
    uint256 public len;
    uint256 public callbackRuns;
    uint256 public gasAtEntry;
    string public reason;

    error CallbackRejected(uint256 code, address token);
    error NeedMoreGas(uint256 got);

    constructor(address _rfq) {
        rfq = _rfq;
    }

    function set(uint256 _mode, uint256 _len) external {
        mode = _mode;
        len = _len;
    }

    function setReason(string calldata r) external {
        reason = r;
    }

    function approveToken(address token, uint256 amount) external {
        MockERC20(token).approve(rfq, amount);
    }

    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0x1626ba7e;
    }

    function pattern(uint256 n) public pure returns (bytes memory p) {
        p = new bytes(n);
        for (uint256 i = 0; i < n; i++) {
            p[i] = bytes1(uint8(i * 31 + 7));
        }
    }

    function onQueueRFQFill(address token, uint256 amountDue, address, uint256, bytes calldata) external {
        uint256 g = gasleft();
        uint256 m = mode;
        if (m == R2S_INVALID) {
            assembly {
                invalid()
            }
        }
        if (m == R2S_REVERT_RAW) {
            uint256 n = len;
            assembly {
                revert(0, n)
            }
        }
        if (m == R2S_REVERT_CUSTOM) revert CallbackRejected(0xC0DE, token);
        if (m == R2S_REVERT_STRING) revert(reason);
        if (m == R2S_REVERT_PATTERN) {
            bytes memory p = pattern(len);
            assembly {
                revert(add(p, 0x20), mload(p))
            }
        }
        if (m == R2S_GAS_GUARD) {
            // What a maker that knows its own gas needs would do: refuse cheaply instead of running dry
            if (g < 900_000) revert NeedMoreGas(g);
            callbackRuns += 1;
            return;
        }
        if (m == R2S_HEAVY) {
            // Expanding memory to 0x70000 bytes costs 3 * 14,336 + 14,336^2 / 512 = 444,416 gas, whatever arrives
            assembly {
                mstore(0x6ffe0, 1)
            }
            gasAtEntry = g;
            callbackRuns += 1;
            return;
        }
        gasAtEntry = g;
        callbackRuns += 1;
        MockERC20(token).approve(rfq, amountDue);
        if (m == R2S_RETURN_RAW) {
            uint256 n = len;
            assembly {
                return(0, n)
            }
        }
    }
}

/// @dev The most a maker can cost a taker: spend the whole EIP-1271 stipend, answer correctly, then burn the
///      whole callback stipend.
contract R2SWorstCaseMaker {
    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        while (gasleft() > 1_500) {}
        return 0x1626ba7e;
    }

    function onQueueRFQFill(address, uint256, address, uint256, bytes calldata) external pure {
        assembly {
            invalid()
        }
    }
}

/// @dev Maker that records exactly what its callback was handed, then approves its caller for `amountDue`.
///      Only a hash and a length of `makerData` are stored, so the callback stays cheap for any length.
contract R2SRecordingMaker {
    address public caller;
    address public token;
    uint256 public amountDue;
    address public adapterSeen;
    uint256 public ticketId;
    bytes32 public dataHash;
    uint256 public dataLen;
    uint256 public calldataSize;
    uint256 public runs;

    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0x1626ba7e;
    }

    function onQueueRFQFill(address t, uint256 a, address ad, uint256 id, bytes calldata d) external {
        caller = msg.sender;
        token = t;
        amountDue = a;
        adapterSeen = ad;
        ticketId = id;
        dataHash = keccak256(d);
        dataLen = d.length;
        calldataSize = msg.data.length;
        runs += 1;
        MockERC20(t).approve(msg.sender, a);
    }
}

/// @dev EIP-1271 maker whose `isValidSignature` answer has a selectable shape (R-13). Everything that is not
///      one of the three named functions lands in the fallback, including `isValidSignature`.
contract R2SShapeMaker {
    uint256 public mode;

    function set(uint256 m) external {
        mode = m;
    }

    function approveToken(address token, address spender, uint256 amount) external {
        MockERC20(token).approve(spender, amount);
    }

    fallback() external {
        uint256 m = mode;
        bytes32 magic = bytes32(bytes4(0x1626ba7e));
        assembly {
            switch m
            case 0 {
                // canonical: abi.encode(bytes4(0x1626ba7e))
                mstore(0x00, magic)
                return(0x00, 0x20)
            }
            case 1 {
                // 32 bytes, magic with a dirty low byte
                mstore(0x00, or(magic, 1))
                return(0x00, 0x20)
            }
            case 2 {
                // the 4 magic bytes and nothing else
                mstore(0x00, magic)
                return(0x00, 0x04)
            }
            case 3 {
                // 64 bytes: the canonical word followed by a zero word
                mstore(0x00, magic)
                mstore(0x20, 0)
                return(0x00, 0x40)
            }
            case 4 {
                // REVERT whose data is the canonical word
                mstore(0x00, magic)
                revert(0x00, 0x20)
            }
            case 5 { return(0x00, 0x00) }
            case 6 {
                // first 31 bytes of the canonical word
                mstore(0x00, magic)
                return(0x00, 0x1f)
            }
            case 7 {
                // the canonical word plus one zero byte
                mstore(0x00, magic)
                mstore(0x20, 0)
                return(0x00, 0x21)
            }
            case 8 {
                // right-aligned: uint256(0x1626ba7e)
                mstore(0x00, shr(224, magic))
                return(0x00, 0x20)
            }
            case 9 {
                // 32 bytes, magic with a dirty byte directly after the selector
                mstore(0x00, or(magic, shl(216, 1)))
                return(0x00, 0x20)
            }
            default { revert(0x00, 0x00) }
        }
    }
}

/// @title AuditV2ReviewSingletonTest
/// @notice Regression tests for the follow-up review fixes in QueueRFQ.sol:
///         R-10 (bounded maker callback), R-11 (no ticket into the singleton) and the R-13 test-quality item
///         (strict EIP-1271 return shape).
contract AuditV2ReviewSingletonTest is TestBase {
    uint256 internal constant T0 = 1_796_680_000;
    uint256 internal constant CALLBACK_GAS = 1_000_000; // QueueRFQ.CALLBACK_GAS (private there)
    uint256 internal constant CALLBACK_REVERT_BYTES = 0x104; // QueueRFQ.CALLBACK_REVERT_BYTES (private there)

    // One 100 WETH ticket at a 10.00 bps discount and a 2.00 bps protocol fee
    uint256 internal constant FACE = 100 ether;
    uint256 internal constant GROSS = 99.9 ether;
    uint256 internal constant FEE = 0.02 ether;
    uint256 internal constant PAYOUT = 99.88 ether;

    QueueRFQ internal rfq;
    MockERC20 internal weth;
    MockERC20 internal usdc;
    MockQueueAdapter internal adapter;
    MockAavePool internal aave;

    uint256 internal makerPk = 0xA11CE5;
    address internal eoaMaker;
    address internal seller = address(0x5E11);
    address internal feeRec = address(0xFEE1);

    function setUp() public {
        vm.warp(T0);
        eoaMaker = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRec, 200);
        weth = new MockERC20("WETH", 18);
        usdc = new MockERC20("USDC", 6);
        adapter = new MockQueueAdapter(address(rfq));
        aave = new MockAavePool();
    }

    // ------------------------------------------------------------------ helpers

    function _sign(uint256 pk, QueueRFQ.QueueBid memory b) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, rfq.hashDigest(b));
        return abi.encodePacked(r, s, v);
    }

    function _bid(address maker_, address recipient_, bool useCallback)
        internal
        view
        returns (QueueRFQ.QueueBid memory)
    {
        return QueueRFQ.QueueBid({
            maker: maker_,
            recipient: recipient_,
            adapter: address(adapter),
            payoutToken: address(weth),
            discountCbp: 1000,
            maxQueuePos: type(uint256).max,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 1_000_000 ether,
            deadline: T0 + 600,
            nonce: 1,
            requireSafe: true,
            allowClaimable: true,
            useCallback: useCallback
        });
    }

    function _mintTicket(uint256 id) internal {
        adapter.setClaim(id, ClaimInfo(seller, address(weth), FACE, id, true, false, false));
    }

    function _newMaker(uint256 mode, uint256 len) internal returns (R2SCallbackMaker mk) {
        mk = new R2SCallbackMaker(address(rfq));
        mk.set(mode, len);
        weth.mint(address(mk), 100_000 ether);
    }

    /// @dev `seller` fills `tid` with exactly `gasLimit` gas. `burned` is what the call cost the taker.
    function _tryFill(QueueRFQ.QueueBid memory bid, bytes memory sig, uint256 tid, uint256 gasLimit)
        internal
        returns (bool ok, bytes memory err, uint256 burned)
    {
        vm.prank(seller);
        uint256 g0 = gasleft();
        try rfq.fillBid{gas: gasLimit}(bid, sig, tid, 0, "") returns (uint256 paid, uint256 fee) {
            burned = g0 - gasleft();
            assertEq(paid, PAYOUT, "sellerPayout");
            assertEq(fee, FEE, "fee");
            ok = true;
        } catch (bytes memory e) {
            burned = g0 - gasleft();
            err = e;
        }
    }

    function _head(bytes memory b, uint256 n) internal pure returns (bytes memory out) {
        out = new bytes(n);
        for (uint256 i = 0; i < n; i++) {
            out[i] = b[i];
        }
    }

    function _tail(bytes memory b, uint256 from) internal pure returns (bytes memory out) {
        out = new bytes(b.length - from);
        for (uint256 i = 0; i < out.length; i++) {
            out[i] = b[from + i];
        }
    }

    /// @dev A failed fill left nothing behind: ticket, maker funds, seller, fee recipient and bid budget.
    function _assertNothingMoved(uint256 tid, address maker_, uint256 makerBal, QueueRFQ.QueueBid memory bid)
        internal
        view
    {
        assertEq(adapter.getClaimInfo(tid).owner, seller, "ticket stays with the seller");
        assertEq(weth.balanceOf(maker_), makerBal, "maker not charged");
        assertEq(weth.balanceOf(seller), 0, "seller not paid");
        assertEq(weth.balanceOf(feeRec), 0, "no fee taken");
        assertEq(weth.balanceOf(address(rfq)), 0, "singleton holds nothing");
        assertEq(rfq.filledFaceValue(rfq.hashBid(bid)), 0, "bid budget not consumed");
    }

    // ------------------------------------------------------------------ R-10

    /// @notice R-10: an INVALID opcode in `onQueueRFQFill` burns the callback stipend, not the taker's gas limit.
    function test_Fix_R10_InvalidOpcodeCallbackCostsOnlyTheStipend() public {
        R2SCallbackMaker mk = _newMaker(R2S_INVALID, 0);
        _mintTicket(1);
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), true);

        (bool ok, bytes memory err, uint256 burned) = _tryFill(bid, "", 1, 10_000_000);
        emit log_named_uint("R-10 gas: INVALID callback, 10M limit", burned);

        assertTrue(!ok, "fill must fail");
        assertEq(err.length, 0, "INVALID leaves no revert data, and none is invented");
        assertTrue(burned > CALLBACK_GAS, "the whole stipend was burned");
        assertTrue(burned < 1_200_000, "taker pays the stipend plus the fill overhead, not 10M");
        _assertNothingMoved(1, address(mk), 100_000 ether, bid);
    }

    /// @notice R-10: a 0xA8000-byte (688 KiB) revert bomb fits inside the stipend, so the data really exists;
    ///         the taker copies 0x104 bytes of it and pays for nothing else.
    function test_Fix_R10_RevertBombCostsOnlyTheStipendAndIsTruncated() public {
        R2SCallbackMaker mk = _newMaker(R2S_REVERT_RAW, 0xA8000);
        _mintTicket(1);
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), true);

        (bool ok, bytes memory err, uint256 burned) = _tryFill(bid, "", 1, 10_000_000);
        emit log_named_uint("R-10 gas: 0xA8000-byte revert bomb, 10M limit", burned);
        emit log_named_uint("R-10 revert bytes reaching the taker", err.length);

        assertTrue(!ok, "fill must fail");
        // Exactly 0x104 proves both halves: the callee produced the data (not an out-of-gas with no data)
        // and the singleton bubbled a bounded prefix of it.
        assertEq(err.length, CALLBACK_REVERT_BYTES, "bounded revert window");
        assertTrue(burned < 1_200_000, "revert data is not copied beyond the window");
        _assertNothingMoved(1, address(mk), 100_000 ether, bid);
    }

    /// @notice R-10: with gas to spare the callback starts with exactly CALLBACK_GAS, never the taker's limit.
    function test_Fix_R10_CallbackReceivesExactlyTheStipend() public {
        R2SCallbackMaker mk = _newMaker(R2S_HONEST, 0);
        _mintTicket(1);
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), true);

        (bool ok,,) = _tryFill(bid, "", 1, 10_000_000);
        assertTrue(ok, "honest callback fills");
        uint256 g = mk.gasAtEntry();
        emit log_named_uint("R-10 gasleft() at callback entry, 10M limit", g);
        assertTrue(g <= CALLBACK_GAS, "never more than the stipend");
        assertTrue(g > CALLBACK_GAS - 1_000, "and all of it when the taker can afford it");
        assertEq(mk.callbackRuns(), 1, "callback ran once");
    }

    /// @notice R-10: the callback is now encoded by hand (`abi.encodeCall` plus an assembly `call`) instead of
    ///         through the typed interface call. It must still hand the maker the same five arguments,
    ///         `makerData` included, as canonical calldata, through both entrypoints.
    /// @dev Added by the verifier: before this test, replacing `makerData` with "" in `_makerCallback` passed
    ///      every test in the repo.
    function test_Fix_R10_CallbackReceivesExactArguments() public {
        R2SRecordingMaker mk = new R2SRecordingMaker();
        weth.mint(address(mk), 100_000 ether);
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), true);

        uint256[7] memory lens = [uint256(0), 1, 31, 32, 33, 260, 3_000];
        for (uint256 i = 0; i < lens.length; i++) {
            bytes memory md = new bytes(lens[i]);
            for (uint256 j = 0; j < md.length; j++) {
                md[j] = bytes1(uint8(j * 13 + i + 1));
            }
            uint256 tid = 0xABC0 + i;
            _mintTicket(tid);

            uint256 paid;
            uint256 fee;
            vm.prank(seller);
            if (i % 2 == 0) {
                (paid, fee) = rfq.fillBid(bid, "", tid, 0, md);
            } else {
                (paid, fee) = rfq.fillBidTo(bid, "", tid, 0, address(0xCAFE), md);
            }
            assertEq(paid, PAYOUT, "sellerPayout");
            assertEq(fee, FEE, "fee");

            assertEq(mk.runs(), i + 1, "callback ran once per fill");
            assertEq(mk.caller(), address(rfq), "called by the singleton");
            assertEq(mk.token(), address(weth), "payoutToken");
            assertEq(mk.amountDue(), GROSS, "amountDue is the gross payout when the maker is not the fee recipient");
            assertEq(mk.adapterSeen(), address(adapter), "adapter");
            assertEq(mk.ticketId(), tid, "ticketId");
            assertEq(mk.dataLen(), lens[i], "makerData length");
            assertEq(mk.dataHash(), keccak256(md), "makerData bytes");
            // selector, five head words, the length word and the data padded to a word: nothing more or less
            assertEq(mk.calldataSize(), 4 + 5 * 32 + 32 + ((lens[i] + 31) / 32) * 32, "canonical calldata");
            assertEq(weth.allowance(address(mk), address(rfq)), 0, "the allowance for amountDue was used up exactly");
            assertEq(adapter.getClaimInfo(tid).owner, address(mk), "ticket moved");
        }
        assertEq(weth.balanceOf(address(mk)), 100_000 ether - 7 * GROSS, "maker paid gross seven times");
        assertEq(weth.balanceOf(seller) + weth.balanceOf(address(0xCAFE)), 7 * PAYOUT, "payouts delivered");
        assertEq(weth.balanceOf(feeRec), 7 * FEE, "fees delivered");
    }

    /// @notice R-10 (the line that moved into the `_makerCallback` call): when the maker is also the fee
    ///         recipient no fee is transferred, so the callback is asked for the seller's payout only and no
    ///         allowance is left behind.
    /// @dev Added by the verifier.
    function test_Fix_R10_CallbackAmountDueSkipsFeeWhenMakerIsFeeRecipient() public {
        R2SRecordingMaker mk = new R2SRecordingMaker();
        QueueRFQ rfq2 = new QueueRFQ(address(mk), 200);
        MockQueueAdapter adapter2 = new MockQueueAdapter(address(rfq2));
        weth.mint(address(mk), 1_000 ether);
        adapter2.setClaim(1, ClaimInfo(seller, address(weth), FACE, 1, true, false, false));
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), true);
        bid.adapter = address(adapter2);

        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq2.fillBid(bid, "", 1, 0, hex"c0ffee");
        assertEq(paid, PAYOUT, "sellerPayout");
        assertEq(fee, FEE, "fee is still reported");
        assertEq(mk.runs(), 1, "callback ran");
        assertEq(mk.caller(), address(rfq2), "called by the singleton");
        assertEq(mk.amountDue(), PAYOUT, "amountDue leaves out the fee the maker would pay itself");
        assertEq(mk.dataHash(), keccak256(hex"c0ffee"), "makerData bytes");
        assertEq(weth.balanceOf(seller), PAYOUT, "seller paid");
        assertEq(weth.balanceOf(address(mk)), 1_000 ether - PAYOUT, "maker keeps the fee");
        assertEq(weth.allowance(address(mk), address(rfq2)), 0, "no allowance left behind");
        assertEq(adapter2.getClaimInfo(1).owner, address(mk), "ticket moved");
    }

    /// @notice R-10: a custom error from the callback reaches the taker byte for byte.
    function test_Fix_R10_CustomErrorReachesCallerIntact() public {
        R2SCallbackMaker mk = _newMaker(R2S_REVERT_CUSTOM, 0);
        _mintTicket(1);
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), true);

        (bool ok, bytes memory err,) = _tryFill(bid, "", 1, 10_000_000);
        assertTrue(!ok, "fill must fail");
        assertEq(err.length, 4 + 64, "selector + two words");
        assertTrue(bytes4(err) == R2SCallbackMaker.CallbackRejected.selector, "custom error selector");
        (uint256 code, address token) = abi.decode(_tail(err, 4), (uint256, address));
        assertEq(code, 0xC0DE, "first argument");
        assertEq(token, address(weth), "second argument");
        assertEq(
            keccak256(err),
            keccak256(abi.encodeWithSelector(R2SCallbackMaker.CallbackRejected.selector, 0xC0DE, address(weth))),
            "identical bytes"
        );
        _assertNothingMoved(1, address(mk), 100_000 ether, bid);
    }

    /// @notice R-10: a short `Error(string)` reaches the taker intact, up to the longest string that fits the
    ///         window (192 bytes: 4 + 32 + 32 + 192 == 0x104).
    function test_Fix_R10_ShortErrorStringReachesCallerIntact() public {
        R2SCallbackMaker mk = _newMaker(R2S_REVERT_STRING, 0);
        _mintTicket(1);
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), true);

        mk.setReason("maker: no liquidity");
        (bool ok, bytes memory err,) = _tryFill(bid, "", 1, 10_000_000);
        assertTrue(!ok, "fill must fail");
        assertTrue(bytes4(err) == bytes4(0x08c379a0), "Error(string) selector");
        assertEq(err.length, 4 + 32 + 32 + 32, "selector, offset, length, one data word");
        string memory got = abi.decode(_tail(err, 4), (string));
        assertEq(keccak256(bytes(got)), keccak256("maker: no liquidity"), "reason decodes to the original");

        bytes memory longest = new bytes(192);
        for (uint256 i = 0; i < 192; i++) {
            longest[i] = bytes1(uint8(0x41 + (i % 26)));
        }
        mk.setReason(string(longest));
        (ok, err,) = _tryFill(bid, "", 1, 10_000_000);
        assertTrue(!ok, "fill must fail");
        assertEq(err.length, CALLBACK_REVERT_BYTES, "a 192-byte reason fills the window exactly");
        got = abi.decode(_tail(err, 4), (string));
        assertEq(keccak256(bytes(got)), keccak256(longest), "and still decodes to the original");
        _assertNothingMoved(1, address(mk), 100_000 ether, bid);
    }

    /// @notice R-10: revert data up to 0x104 bytes is bubbled whole; anything longer is cut to exactly 0x104
    ///         bytes, and those bytes are the first 0x104 of what the callback reverted with.
    function test_Fix_R10_LongRevertDataIsTruncatedToExactly0x104() public {
        R2SCallbackMaker mk = _newMaker(R2S_REVERT_PATTERN, 0);
        _mintTicket(1);
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), true);

        uint256[6] memory lens = [uint256(1), 0x103, 0x104, 0x105, 0x200, 0x800];
        for (uint256 i = 0; i < lens.length; i++) {
            mk.set(R2S_REVERT_PATTERN, lens[i]);
            (bool ok, bytes memory err,) = _tryFill(bid, "", 1, 10_000_000);
            assertTrue(!ok, "fill must fail");
            uint256 expected = lens[i] < CALLBACK_REVERT_BYTES ? lens[i] : CALLBACK_REVERT_BYTES;
            assertEq(err.length, expected, "min(len, 0x104) bytes reach the taker");
            assertEq(keccak256(err), keccak256(_head(mk.pattern(lens[i]), expected)), "a prefix of the original data");
        }
        _assertNothingMoved(1, address(mk), 100_000 ether, bid);
    }

    /// @notice R-10: a bid that asks for a callback from a maker without code reverts MakerCallbackFailed
    ///         instead of silently skipping the callback.
    function test_Fix_R10_EOAMakerWithCallbackReverts() public {
        weth.mint(eoaMaker, 1_000 ether);
        vm.prank(eoaMaker);
        weth.approve(address(rfq), type(uint256).max);
        _mintTicket(1);

        QueueRFQ.QueueBid memory bid = _bid(eoaMaker, eoaMaker, true);
        bytes memory sig = _sign(makerPk, bid);
        (bool ok, bytes memory err,) = _tryFill(bid, sig, 1, 10_000_000);
        assertTrue(!ok, "fill must fail");
        assertEq(err.length, 4, "bare selector");
        assertTrue(bytes4(err) == QueueRFQ.MakerCallbackFailed.selector, "MakerCallbackFailed");
        _assertNothingMoved(1, eoaMaker, 1_000 ether, bid);

        // Control: the same maker, ticket and approval fill once the bid does not ask for a callback
        bid.useCallback = false;
        sig = _sign(makerPk, bid);
        (ok,,) = _tryFill(bid, sig, 1, 10_000_000);
        assertTrue(ok, "plain EOA bid fills");
        assertEq(weth.balanceOf(eoaMaker), 1_000 ether - GROSS, "maker paid gross");
        assertEq(weth.balanceOf(seller), PAYOUT, "seller paid");
        assertEq(weth.balanceOf(feeRec), FEE, "fee paid");
        assertEq(adapter.getClaimInfo(1).owner, eoaMaker, "ticket moved to the maker");
    }

    /// @notice R-10: the honest just-in-time callback (AaveV3MakerVault over MockAavePool) still fills.
    function test_Fix_R10_HonestAaveVaultCallbackStillFills() public {
        AaveV3MakerVault vault = new AaveV3MakerVault(eoaMaker, address(rfq), address(aave));
        weth.mint(eoaMaker, 1_000 ether);
        vm.startPrank(eoaMaker);
        weth.approve(address(vault), 1_000 ether);
        vault.depositToAave(address(weth), 1_000 ether);
        vault.setAdapterAllowed(address(adapter), true);
        vm.stopPrank();
        assertEq(weth.balanceOf(address(vault)), 0, "vault holds no idle WETH");

        adapter.setClaim(7, ClaimInfo(seller, address(weth), 500 ether, 7, true, false, false));
        QueueRFQ.QueueBid memory bid = _bid(address(vault), eoaMaker, true);
        bytes memory sig = _sign(makerPk, bid);

        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 7, 499.4 ether, "");

        // 500 * (1 - 10 bps) = 499.5 gross; 2 bps of face = 0.1 fee; 499.4 to the seller
        assertEq(paid, 499.4 ether, "sellerPayout");
        assertEq(fee, 0.1 ether, "fee");
        assertEq(weth.balanceOf(seller), 499.4 ether, "seller received");
        assertEq(weth.balanceOf(feeRec), 0.1 ether, "fee recipient received");
        assertEq(aave.supplied(address(weth), address(vault)), 500.5 ether, "exactly the gross left Aave");
        assertEq(weth.balanceOf(address(vault)), 0, "vault back to zero idle");
        assertEq(weth.allowance(address(vault), address(rfq)), 0, "callback allowance fully consumed");
        assertEq(weth.balanceOf(address(rfq)), 0, "singleton holds nothing");
        assertEq(adapter.getClaimInfo(7).owner, eoaMaker, "ticket at the vault's ticketRecipient");
        assertEq(rfq.filledFaceValue(rfq.hashBid(bid)), 500 ether, "budget tracked");
    }

    /// @notice R-10: return data of a SUCCESSFUL callback is never copied. 640 KiB is close to the most the
    ///         stipend can pay for (0xAAE00 bytes); a 2 MiB return cannot be produced at all, so that fill fails
    ///         for the price of the stipend instead of succeeding for 8.6M gas of the taker's money.
    function test_Fix_R10_SuccessReturnDataIsNeverCopied() public {
        R2SCallbackMaker mk = _newMaker(R2S_RETURN_RAW, 0xA0000);
        _mintTicket(1);
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), true);

        (bool ok,, uint256 burned) = _tryFill(bid, "", 1, 10_000_000);
        emit log_named_uint("R-10 gas: 0xA0000-byte return on success, 10M limit", burned);
        assertTrue(ok, "fill succeeds");
        // The callee itself pays 880,640 gas to build the return data; copying it would cost that again
        assertTrue(burned > 880_640, "the return data was really produced");
        assertTrue(burned < 1_200_000, "and never copied by the singleton");
        assertEq(mk.callbackRuns(), 1, "callback ran once");
        assertEq(weth.balanceOf(seller), PAYOUT, "seller paid");
        assertEq(weth.balanceOf(feeRec), FEE, "fee paid");
        assertEq(weth.balanceOf(address(mk)), 100_000 ether - GROSS, "maker paid gross");
        assertEq(adapter.getClaimInfo(1).owner, address(mk), "ticket moved");

        _mintTicket(2);
        mk.set(R2S_RETURN_RAW, 0x200000);
        bytes memory err;
        (ok, err, burned) = _tryFill(bid, "", 2, 10_000_000);
        emit log_named_uint("R-10 gas: 2 MiB return on success, 10M limit", burned);
        assertTrue(!ok, "a 2 MiB return does not fit the stipend");
        assertEq(err.length, 0, "out of gas inside the callback: no revert data");
        assertTrue(burned < 1_200_000, "taker pays the stipend, not the 8.6M the return would cost");
        assertEq(mk.callbackRuns(), 1, "second callback rolled back");
        assertEq(adapter.getClaimInfo(2).owner, seller, "second ticket stays with the seller");
        assertEq(rfq.filledFaceValue(rfq.hashBid(bid)), FACE, "only the first fill counted");
    }

    /// @notice R-10: the upper bound for a maker that also spends the whole EIP-1271 stipend before burning
    ///         the callback stipend: EIP1271_GAS + CALLBACK_GAS plus the fill overhead.
    function test_Fix_R10_WorstCaseHostileMakerTotalIsBounded() public {
        R2SWorstCaseMaker mk = new R2SWorstCaseMaker();
        _mintTicket(1);
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), true);

        (bool ok, bytes memory err, uint256 burned) = _tryFill(bid, "", 1, 10_000_000);
        emit log_named_uint("R-10 gas: 200k isValidSignature burn + INVALID callback, 10M limit", burned);
        assertTrue(!ok, "fill must fail");
        assertEq(err.length, 0, "no revert data");
        assertTrue(burned > 200_000 + CALLBACK_GAS - 10_000, "both stipends were spent");
        assertTrue(burned < 200_000 + CALLBACK_GAS + 150_000, "and nothing beyond them but the fill overhead");
    }

    /// @dev Shared body of the two low-gas tests. The maker holds a standing max allowance, so the callback
    ///      is the only thing a taker could want to skip. Returns the smallest gas limit that fills.
    function _lowGasSearch(R2SCallbackMaker mk, QueueRFQ.QueueBid memory bid) internal returns (uint256 minGas) {
        mk.approveToken(address(weth), type(uint256).max);
        // Warm-up fill: every later probe then sees the same storage shape (non-zero budget and balances)
        _mintTicket(1);
        (bool ok,,) = _tryFill(bid, "", 1, 10_000_000);
        assertTrue(ok, "fills with ample gas");
        assertEq(mk.callbackRuns(), 1, "callback ran");

        uint256 lo = 50_000;
        uint256 hi = 10_000_000;
        uint256 next = 2;
        assertTrue(!_probe(mk, bid, next++, lo), "50k is not enough for any fill");
        while (hi - lo > 1) {
            uint256 mid = (lo + hi) / 2;
            if (_probe(mk, bid, next++, mid)) hi = mid;
            else lo = mid;
        }
        minGas = hi;
    }

    /// @dev One fill attempt with `gasLimit`. Asserts the all-or-nothing property and returns whether it filled.
    function _probe(R2SCallbackMaker mk, QueueRFQ.QueueBid memory bid, uint256 tid, uint256 gasLimit)
        internal
        returns (bool ok)
    {
        _mintTicket(tid);
        uint256 runs = mk.callbackRuns();
        uint256 filled = rfq.filledFaceValue(rfq.hashBid(bid));
        uint256 makerBal = weth.balanceOf(address(mk));
        uint256 sellerBal = weth.balanceOf(seller);

        (ok,,) = _tryFill(bid, "", tid, gasLimit);

        if (ok) {
            // The property under test: a fill that went through always ran the maker's callback
            assertEq(mk.callbackRuns(), runs + 1, "fill succeeded while the callback did not run");
            assertEq(adapter.getClaimInfo(tid).owner, address(mk), "ticket moved");
            assertEq(weth.balanceOf(address(mk)), makerBal - GROSS, "maker paid gross");
            assertEq(weth.balanceOf(seller), sellerBal + PAYOUT, "seller paid");
            assertEq(rfq.filledFaceValue(rfq.hashBid(bid)), filled + FACE, "budget consumed");
        } else {
            assertEq(mk.callbackRuns(), runs, "callback effects rolled back");
            assertEq(adapter.getClaimInfo(tid).owner, seller, "ticket stays with the seller");
            assertEq(weth.balanceOf(address(mk)), makerBal, "maker not charged");
            assertEq(weth.balanceOf(seller), sellerBal, "seller not paid");
            assertEq(rfq.filledFaceValue(rfq.hashBid(bid)), filled, "budget not consumed");
        }
    }

    /// @notice R-10: a taker cannot starve the callback into a cheap failure and still get filled. The maker
    ///         here refuses to run below 900,000 gas and reverts for a few hundred gas, so after the failed
    ///         callback the singleton has almost its whole gas left: only the explicit revert stops the fill.
    function test_Fix_R10_LowGasTakerCannotSkipCallback_CheapRevert() public {
        R2SCallbackMaker mk = _newMaker(R2S_GAS_GUARD, 0);
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), true);
        uint256 minGas = _lowGasSearch(mk, bid);
        emit log_named_uint("R-10 smallest gas limit that fills (maker needs 900k at entry)", minGas);
        // 63/64 rule: the callee gets min(CALLBACK_GAS, 63/64 of what is left), so 900k at entry needs more
        // than 900k * 64 / 63 = 914,286 at the CALL
        assertTrue(minGas > 914_286, "threshold is above 64/63 of the maker's requirement");

        // One gas below the threshold the callback is entered with just under 900k and its error is bubbled
        _mintTicket(900);
        (bool ok, bytes memory err,) = _tryFill(bid, "", 900, minGas - 1);
        assertTrue(!ok, "one gas short: no fill");
        assertEq(err.length, 4 + 32, "selector + one word");
        assertTrue(bytes4(err) == R2SCallbackMaker.NeedMoreGas.selector, "the maker's own error reaches the taker");
        uint256 got = abi.decode(_tail(err, 4), (uint256));
        assertTrue(got < 900_000 && got > 899_000, "callback was entered with 63/64 of the remaining gas");

        // Every gas limit in the 400k below the threshold: the fill reverts as a whole, with the maker's error
        uint256 tid = 1_000;
        for (uint256 g = minGas - 400_000; g < minGas; g += 20_000) {
            assertTrue(!_probe(mk, bid, tid, g), "below the threshold: no fill");
            (, err,) = _tryFill(bid, "", tid++, g);
            assertTrue(bytes4(err) == R2SCallbackMaker.NeedMoreGas.selector, "starved callback, clean revert");
        }
        for (uint256 g = minGas - 64; g < minGas; g += 8) {
            assertTrue(!_probe(mk, bid, tid++, g), "just below the threshold: no fill");
        }
        for (uint256 g = minGas; g <= minGas + 64; g += 8) {
            assertTrue(_probe(mk, bid, tid++, g), "at and above the threshold: fill with callback");
        }
    }

    /// @notice R-10: the same property when the starved callback runs out of gas instead of reverting cheaply.
    ///         The stipend is a ceiling, not a floor: at the smallest gas limit that fills, the callback got
    ///         63/64 of what was left (less than CALLBACK_GAS) and completed; below it the whole fill reverts.
    function test_Fix_R10_LowGasTakerCannotSkipCallback_OutOfGas() public {
        R2SCallbackMaker mk = _newMaker(R2S_HEAVY, 0);
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), true);
        uint256 minGas = _lowGasSearch(mk, bid);
        emit log_named_uint("R-10 smallest gas limit that fills (callback does 444k of work)", minGas);

        _mintTicket(900);
        (bool ok, bytes memory err,) = _tryFill(bid, "", 900, minGas - 1);
        assertTrue(!ok, "one gas short: no fill");
        assertEq(err.length, 0, "out of gas carries no revert data");
        assertEq(adapter.getClaimInfo(900).owner, seller, "ticket stays with the seller");

        (ok,,) = _tryFill(bid, "", 900, minGas);
        assertTrue(ok, "threshold fills");
        uint256 starved = mk.gasAtEntry();
        emit log_named_uint("R-10 gasleft() at callback entry at that limit", starved);
        assertTrue(starved < CALLBACK_GAS, "below the stipend: the taker's limit, not the constant, set it");
        assertTrue(starved > 444_416, "but enough for the callback's work");

        _mintTicket(901);
        (ok,,) = _tryFill(bid, "", 901, 10_000_000);
        assertTrue(ok, "ample gas fills");
        assertTrue(mk.gasAtEntry() > CALLBACK_GAS - 1_000 && mk.gasAtEntry() <= CALLBACK_GAS, "full stipend");

        uint256 tid = 1_000;
        for (uint256 g = minGas - 100_000; g < minGas; g += 5_000) {
            assertTrue(!_probe(mk, bid, tid++, g), "below the threshold: no fill");
        }
        for (uint256 g = minGas; g <= minGas + 100_000; g += 5_000) {
            assertTrue(_probe(mk, bid, tid++, g), "at and above the threshold: fill with callback");
        }
    }

    // ------------------------------------------------------------------ R-11

    /// @notice R-11 on the mock adapter: a bid whose recipient is the singleton cannot be filled through
    ///         either entrypoint, with or without a callback.
    function test_Fix_R11_TicketToSingletonReverts_MockAdapter() public {
        weth.mint(eoaMaker, 1_000 ether);
        vm.prank(eoaMaker);
        weth.approve(address(rfq), type(uint256).max);
        _mintTicket(1);

        QueueRFQ.QueueBid memory bid = _bid(eoaMaker, address(rfq), false);
        bytes memory sig = _sign(makerPk, bid);

        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidTicketRecipient.selector);
        rfq.fillBid(bid, sig, 1, 0, "");
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidTicketRecipient.selector);
        rfq.fillBidTo(bid, sig, 1, 0, address(0xCAFE), "");
        _assertNothingMoved(1, eoaMaker, 1_000 ether, bid);
        assertEq(weth.balanceOf(address(0xCAFE)), 0, "payout recipient not paid");

        // A contract maker with a callback is rejected the same way, before the callback can run
        R2SCallbackMaker mk = _newMaker(R2S_HONEST, 0);
        QueueRFQ.QueueBid memory cbBid = _bid(address(mk), address(rfq), true);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidTicketRecipient.selector);
        rfq.fillBid(cbBid, "", 1, 0, "");
        assertEq(mk.callbackRuns(), 0, "callback never reached");
        _assertNothingMoved(1, address(mk), 100_000 ether, cbBid);

        // Control: the same bid with the maker as recipient fills, so the recipient is what was rejected
        bid.recipient = eoaMaker;
        sig = _sign(makerPk, bid);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 1, 0, "");
        assertEq(paid, PAYOUT, "sellerPayout");
        assertEq(fee, FEE, "fee");
        assertEq(adapter.getClaimInfo(1).owner, eoaMaker, "ticket at the maker");
        assertEq(weth.balanceOf(eoaMaker), 1_000 ether - GROSS, "maker paid gross");
    }

    /// @notice R-11 on the real ERC7540QueueAdapter: secondary fill, fillBidTo and the 1-tx wrapper all revert,
    ///         the ticket stays with the seller and the maker is not charged.
    function test_Fix_R11_TicketToSingletonReverts_RealERC7540Adapter() public {
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        v.mint(seller, 1_500_000e6);
        vm.startPrank(seller);
        v.approve(address(qa), 1_500_000e6);
        (uint256 tid,) = qa.requestRedeemTicket(1_000_000e6);
        vm.stopPrank();

        usdc.mint(eoaMaker, 3_000_000e6);
        vm.prank(eoaMaker);
        usdc.approve(address(rfq), type(uint256).max);

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid(
            eoaMaker, address(rfq), address(qa), address(usdc), 1000, T0, 1e6, 2_000_000e6, 2_000_000e6, T0 + 600, 1,
            false, false, false
        );
        bytes memory sig = _sign(makerPk, bid);
        bytes32 bHash = rfq.hashBid(bid);

        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidTicketRecipient.selector);
        rfq.fillBid(bid, sig, tid, 0, "");
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidTicketRecipient.selector);
        rfq.fillBidTo(bid, sig, tid, 0, address(0xCAFE), "");
        // 1-tx path: the adapter mints the ticket to itself, then the singleton rejects the bid; all unwinds
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidTicketRecipient.selector);
        qa.requestAndFill(500_000e6, bid, sig, 0, "");

        assertEq(qa.ownerOf(tid), seller, "ticket stays with the seller");
        assertEq(usdc.balanceOf(eoaMaker), 3_000_000e6, "maker not charged");
        assertEq(usdc.balanceOf(seller), 0, "seller not paid");
        assertEq(usdc.balanceOf(feeRec), 0, "no fee taken");
        assertEq(usdc.balanceOf(address(rfq)), 0, "singleton holds nothing");
        assertEq(rfq.filledFaceValue(bHash), 0, "bid budget not consumed");
        assertEq(v.balanceOf(seller), 500_000e6, "shares offered to the wrapper were returned");
        assertEq(qa.nextTicketId(), 2, "the wrapper's ticket was never minted");

        // Control: the same ticket fills once the bid names a real recipient
        bid.recipient = eoaMaker;
        sig = _sign(makerPk, bid);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, tid, 0, "");
        // 1,000,000 * (1 - 10 bps) = 999,000 gross; 2 bps of face = 200; 998,800 to the seller
        assertEq(paid, 998_800e6, "sellerPayout");
        assertEq(fee, 200e6, "fee");
        assertEq(qa.ownerOf(tid), eoaMaker, "ticket at the maker");
        assertEq(usdc.balanceOf(eoaMaker), 3_000_000e6 - 999_000e6, "maker paid gross");
    }

    /// @notice R-11 on the real LidoWithdrawalAdapter (over the queue mock): the unstETH request stays put.
    function test_Fix_R11_TicketToSingletonReverts_LidoAdapter() public {
        V2StETH st = new V2StETH();
        V2LidoQueue lq = new V2LidoQueue();
        LidoWithdrawalAdapter la =
            new LidoWithdrawalAdapter(address(rfq), address(lq), address(weth), address(st), address(0x999));
        lq.setReq(10, seller, FACE, FACE);

        weth.mint(eoaMaker, 1_000 ether);
        vm.prank(eoaMaker);
        weth.approve(address(rfq), type(uint256).max);
        QueueRFQ.QueueBid memory bid = _bid(eoaMaker, address(rfq), false);
        bid.adapter = address(la);
        bytes memory sig = _sign(makerPk, bid);

        vm.prank(seller);
        vm.expectRevert(QueueRFQ.InvalidTicketRecipient.selector);
        rfq.fillBid(bid, sig, 10, 0, "");
        assertEq(lq.ownerOf(10), seller, "unstETH request stays with the seller");
        assertEq(weth.balanceOf(eoaMaker), 1_000 ether, "maker not charged");
        assertEq(weth.balanceOf(seller), 0, "seller not paid");
        assertEq(rfq.filledFaceValue(rfq.hashBid(bid)), 0, "bid budget not consumed");

        bid.recipient = eoaMaker;
        sig = _sign(makerPk, bid);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 10, 0, "");
        assertEq(paid, PAYOUT, "sellerPayout");
        assertEq(fee, FEE, "fee");
        assertEq(lq.ownerOf(10), eoaMaker, "request at the maker");
    }

    // ------------------------------------------------------------------ R-13

    /// @notice R-13: only a successful call returning exactly the 32-byte ABI encoding of the magic value is a
    ///         valid EIP-1271 answer. The maker is unfunded, so the canonical answer gets past the signature
    ///         check and fails at the token pull; every other shape fails with InvalidSignature.
    function test_Fix_R13_StrictEIP1271ReturnShapeMatrix() public {
        R2SShapeMaker mk = new R2SShapeMaker();
        _mintTicket(1);
        QueueRFQ.QueueBid memory bid = _bid(address(mk), address(mk), false);

        for (uint256 m = 0; m <= 9; m++) {
            mk.set(m);
            (bool ok, bytes memory err,) = _tryFill(bid, hex"00", 1, 10_000_000);
            assertTrue(!ok, "unfunded maker: every mode fails");
            assertEq(err.length, 4, "bare selector");
            if (m == 0) {
                assertTrue(
                    bytes4(err) == SafeTransferLib.TransferFromFailed.selector,
                    "canonical magic passes the 1271 check and fails at the token pull"
                );
            } else {
                assertTrue(bytes4(err) == QueueRFQ.InvalidSignature.selector, "non-canonical answer rejected");
            }
            _assertNothingMoved(1, address(mk), 0, bid);
        }

        // Funded, the canonical answer fills; a non-canonical one still does not
        weth.mint(address(mk), 1_000 ether);
        mk.approveToken(address(weth), address(rfq), type(uint256).max);
        for (uint256 m = 1; m <= 9; m++) {
            mk.set(m);
            (bool ok, bytes memory err,) = _tryFill(bid, hex"00", 1, 10_000_000);
            assertTrue(!ok && bytes4(err) == QueueRFQ.InvalidSignature.selector, "rejected even when funded");
        }
        _assertNothingMoved(1, address(mk), 1_000 ether, bid);
        mk.set(0);
        (bool filled,,) = _tryFill(bid, hex"00", 1, 10_000_000);
        assertTrue(filled, "canonical answer fills");
        assertEq(weth.balanceOf(address(mk)), 1_000 ether - GROSS, "maker paid gross");
        assertEq(weth.balanceOf(seller), PAYOUT, "seller paid");
        assertEq(weth.balanceOf(feeRec), FEE, "fee paid");
        assertEq(adapter.getClaimInfo(1).owner, address(mk), "ticket moved");
    }
}
