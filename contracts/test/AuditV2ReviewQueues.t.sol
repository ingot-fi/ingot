// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {LidoWithdrawalAdapter} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {EtherFiWithdrawalAdapter, IEtherFiWithdrawRequestNFT} from "../src/adapters/EtherFiWithdrawalAdapter.sol";
import {MockERC20} from "./QueueRFQ.t.sol";
import {MockEtherFiLP, MockEtherFiNFT, MockLidoQueue, MockSlashableStETH} from "./SecurityAttacks.t.sol";
import {V2LidoQueue, V2StETH} from "./AuditV2Fixes.t.sol";

/// @dev Minimal unpaused eETH mock for R-19 constructor wiring in R-05 pool/NFT getter tests.
contract R2HealthyEETH {
    function paused() external pure returns (uint256) {
        return 0;
    }

    function pausedUntil() external pure returns (uint256) {
        return 0;
    }
}

/// @dev Healthy LP whose `eETH()` returns an EOA with no code (empty staticcall return data).
contract R2EoaEethLP {
    function eETH() external pure returns (address) {
        return address(0xE0A);
    }

    function paused() external pure returns (uint256) {
        return 0;
    }

    function pausedUntil() external pure returns (uint256) {
        return 0;
    }
}

/// @dev ether.fi pool with no pause getters and no fallback: both `paused()` and `pausedUntil()` revert.
contract R2BareEtherFiLP {
    address public immutable eETH;
    uint256 public rateWad = 1e18;

    constructor() {
        eETH = address(new R2HealthyEETH());
    }

    function setRate(uint256 r) external {
        rateWad = r;
    }

    function amountForShare(uint256 s) external view returns (uint256) {
        return (s * rateWad) / 1e18;
    }
}

/// @dev ether.fi WithdrawRequestNFT with no pause getters and no fallback.
contract R2BareEtherFiNFT {
    address public immutable liquidityPool;
    mapping(uint256 => IEtherFiWithdrawRequestNFT.WithdrawRequest) internal _reqs;
    mapping(uint256 => bool) public isFinalized;
    mapping(uint256 => uint256) public getClaimableAmount;
    mapping(uint256 => address) public ownerOf;

    constructor(address _lp) {
        liquidityPool = _lp;
    }

    function setReq(uint256 id, address owner, uint96 amt, uint96 sh, bool valid, uint32 feeGwei, bool fin, uint256 cl)
        external
    {
        ownerOf[id] = owner;
        _reqs[id] = IEtherFiWithdrawRequestNFT.WithdrawRequest(amt, sh, valid, feeGwei);
        isFinalized[id] = fin;
        getClaimableAmount[id] = cl;
    }

    function getRequest(uint256 id) external view returns (IEtherFiWithdrawRequestNFT.WithdrawRequest memory) {
        return _reqs[id];
    }

    function transferFrom(address from, address to, uint256 id) external {
        require(ownerOf[id] == from, "OWNER");
        ownerOf[id] = to;
    }
}

/// @dev What an OpenZeppelin-style pausable pool looks like: `paused()` exists, `pausedUntil()` does not.
contract R2PausedOnlyEtherFiLP is R2BareEtherFiLP {
    bool public paused;
}

/// @dev Same for the NFT.
contract R2PausedOnlyEtherFiNFT is R2BareEtherFiNFT {
    bool public paused;

    constructor(address _lp) R2BareEtherFiNFT(_lp) {}
}

/// @dev Serves `paused()` and `pausedUntil()` from a fallback so each getter can be made to misbehave on its own.
abstract contract R2PauseGetterModes {
    uint256 internal constant MODE_OK = 0; // 32-byte answer
    uint256 internal constant MODE_REVERT = 1; // revert with a reason
    uint256 internal constant MODE_EMPTY = 2; // succeed with no return data (what an address without code does)
    uint256 internal constant MODE_LONG = 3; // succeed with 64 bytes
    uint256 internal constant MODE_SHORT = 4; // succeed with 31 bytes
    uint256 internal constant MODE_INVALID = 5; // INVALID opcode: burns everything it was given
    uint256 internal constant MODE_SLOW = 6; // spend `burnGas`, then a correct 32-byte answer

    mapping(bytes4 => uint256) public modeOf;
    mapping(bytes4 => uint256) public wordOf;
    uint256 public burnGas;

    function setGetter(bytes4 sel, uint256 mode, uint256 word) external {
        modeOf[sel] = mode;
        wordOf[sel] = word;
    }

    function setBurnGas(uint256 g) external {
        burnGas = g;
    }

    fallback() external {
        bytes4 sel = msg.sig;
        if (sel != bytes4(keccak256("paused()")) && sel != bytes4(keccak256("pausedUntil()"))) revert("NO_FN");
        uint256 mode = modeOf[sel];
        uint256 word = wordOf[sel];
        if (mode == MODE_REVERT) revert("GETTER_REVERT");
        if (mode == MODE_INVALID) {
            assembly {
                invalid()
            }
        }
        if (mode == MODE_SLOW) {
            uint256 target = burnGas;
            uint256 g = gasleft();
            while (g - gasleft() < target) {}
        }
        assembly {
            mstore(0x00, word)
            mstore(0x20, 0)
            switch mode
            case 2 { return(0x00, 0x00) }
            case 3 { return(0x00, 0x40) }
            case 4 { return(0x00, 0x1f) }
            default { return(0x00, 0x20) }
        }
    }
}

contract R2ModalEtherFiLP is R2BareEtherFiLP, R2PauseGetterModes {}

contract R2ModalEtherFiNFT is R2BareEtherFiNFT, R2PauseGetterModes {
    constructor(address _lp) R2BareEtherFiNFT(_lp) {}
}

/// @dev The repo's Lido mocks expose `isPaused` / `isBunkerModeActive` as public flags without setters.
contract R2LidoQueue is MockLidoQueue {
    function setPaused(bool p) external {
        isPaused = p;
    }

    function setBunker(bool b) external {
        isBunkerModeActive = b;
    }
}

contract R2V2LidoQueue is V2LidoQueue {
    function setPaused(bool p) external {
        isPaused = p;
    }

    function setBunker(bool b) external {
        isBunkerModeActive = b;
    }
}

/// @title AuditV2ReviewQueuesTest
/// @notice Regression tests for the review findings R-05 (ether.fi `_paused`: timed pause + fail closed) and
///         R-06 (Lido `isSafe` also requires `!isPaused()`).
contract AuditV2ReviewQueuesTest is TestBase {
    /// @dev Literal clock. With via_ir a re-read of `block.timestamp` after `vm.warp` can return the cached
    ///      pre-warp value, so every time in this file is derived from this constant.
    uint256 internal constant T0 = 1_796_680_000;
    uint256 internal constant DEADLINE = T0 + 30 days;

    bytes4 internal constant SEL_PAUSED = bytes4(keccak256("paused()"));
    bytes4 internal constant SEL_PAUSED_UNTIL = bytes4(keccak256("pausedUntil()"));

    uint256 internal constant MODE_OK = 0;
    uint256 internal constant MODE_REVERT = 1;
    uint256 internal constant MODE_EMPTY = 2;
    uint256 internal constant MODE_LONG = 3;
    uint256 internal constant MODE_SHORT = 4;
    uint256 internal constant MODE_INVALID = 5;
    uint256 internal constant MODE_SLOW = 6;

    QueueRFQ internal rfq;
    MockERC20 internal weth;

    uint256 internal makerPk = 0xAA55;
    address internal maker;
    address internal seller = address(0x5E11);
    address internal feeRec = address(0xFEE1);
    address internal ticketRecipient = address(0x7EC1);

    uint256 internal constant MAKER_FUNDS = 10_000 ether;

    function setUp() public {
        vm.warp(T0);
        maker = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRec, 200); // 2 bps protocol fee
        weth = new MockERC20("WETH", 18);
        weth.mint(maker, MAKER_FUNDS);
        vm.prank(maker);
        weth.approve(address(rfq), type(uint256).max);
    }

    // ------------------------------------------------------------------ helpers

    function _bid(address adapter, uint256 nonce, bool requireSafe, bool allowClaimable)
        internal
        view
        returns (QueueRFQ.QueueBid memory)
    {
        return QueueRFQ.QueueBid({
            maker: maker,
            recipient: ticketRecipient,
            adapter: adapter,
            payoutToken: address(weth),
            discountCbp: 1000, // 10 bps
            maxQueuePos: 1_000_000,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 5_000 ether,
            deadline: DEADLINE,
            nonce: nonce,
            requireSafe: requireSafe,
            allowClaimable: allowClaimable,
            useCallback: false
        });
    }

    function _sign(QueueRFQ.QueueBid memory b) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, rfq.hashDigest(b));
        return abi.encodePacked(r, s, v);
    }

    function _assertInfo(
        ClaimInfo memory ci,
        address owner,
        uint256 face,
        uint256 pos,
        bool safe,
        bool claimable,
        string memory tag
    ) internal view {
        assertEq(ci.owner, owner, string.concat(tag, ": owner"));
        assertEq(ci.payoutToken, address(weth), string.concat(tag, ": payoutToken"));
        assertEq(ci.faceValue, face, string.concat(tag, ": faceValue"));
        assertEq(ci.queuePosition, pos, string.concat(tag, ": queuePosition"));
        assertTrue(ci.isSafe == safe, string.concat(tag, ": isSafe"));
        assertTrue(ci.isClaimable == claimable, string.concat(tag, ": isClaimable"));
        assertTrue(!ci.isClaimed, string.concat(tag, ": isClaimed"));
    }

    /// @dev Asserts that no fill has moved any money so far: maker still holds everything.
    function _assertNoMoneyMoved(string memory tag) internal view {
        assertEq(weth.balanceOf(maker), MAKER_FUNDS, string.concat(tag, ": maker balance untouched"));
        assertEq(weth.balanceOf(seller), 0, string.concat(tag, ": seller got nothing"));
        assertEq(weth.balanceOf(feeRec), 0, string.concat(tag, ": no fee taken"));
    }

    function _expectUnsafe(QueueRFQ.QueueBid memory bid, bytes memory sig, uint256 id) internal {
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(bid, sig, id, 0, "");
    }

    function _etherFi() internal returns (MockEtherFiLP lp, MockEtherFiNFT en, EtherFiWithdrawalAdapter ea) {
        lp = new MockEtherFiLP();
        en = new MockEtherFiNFT(address(lp));
        ea = new EtherFiWithdrawalAdapter(address(rfq), address(en), address(weth));
    }

    // ------------------------------------------------------------------ R-05

    /// @notice R-05 baseline: with neither flag set on either target the ticket is safe, a `pausedUntil` in the
    ///         past changes nothing, and a `requireSafe` bid fills at the exact price.
    function test_Fix_R05_NothingPaused_IsSafe_AndRequireSafeFills() public {
        (MockEtherFiLP lp, MockEtherFiNFT en, EtherFiWithdrawalAdapter ea) = _etherFi();
        en.setReq(7, seller, 100 ether, 100 ether, true, 0, false, 0);

        assertTrue(!lp.paused() && lp.pausedUntil() == 0, "pool: no flag set");
        assertTrue(!en.paused() && en.pausedUntil() == 0, "nft: no flag set");
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, true, false, "nothing paused");

        // A timed pause that ended long ago (and the oldest possible non-zero stamp) is not a pause
        lp.setPausedUntil(1);
        en.setPausedUntil(T0 - 30 days);
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, true, false, "expired timed pauses");

        QueueRFQ.QueueBid memory bid = _bid(address(ea), 1, true, false);
        bytes memory sig = _sign(bid);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 7, 0, "");

        assertEq(paid, 99.88 ether, "seller payout = 100 - 10 bps - 2 bps");
        assertEq(fee, 0.02 ether, "protocol fee = 2 bps of face");
        assertEq(weth.balanceOf(seller), 99.88 ether, "seller balance");
        assertEq(weth.balanceOf(feeRec), 0.02 ether, "fee recipient balance");
        assertEq(weth.balanceOf(maker), MAKER_FUNDS - 99.9 ether, "maker paid gross 99.9");
        assertEq(en.ownerOf(7), ticketRecipient, "ticket delivered to bid.recipient");
        assertEq(weth.balanceOf(address(rfq)), 0, "singleton holds nothing");
    }

    /// @notice R-05: the indefinite `paused()` flag on EITHER target makes the ticket unsafe (and only that:
    ///         face, owner and claimability are unchanged), and clearing it restores safety.
    function test_Fix_R05_PausedFlag_OnEitherTarget_IsUnsafe() public {
        (MockEtherFiLP lp, MockEtherFiNFT en, EtherFiWithdrawalAdapter ea) = _etherFi();
        en.setReq(7, seller, 100 ether, 100 ether, true, 0, false, 0);
        QueueRFQ.QueueBid memory bid = _bid(address(ea), 1, true, false);
        bytes memory sig = _sign(bid);

        // pool only
        lp.setPaused(true);
        assertTrue(!en.paused(), "nft not paused");
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, false, false, "pool paused");
        _expectUnsafe(bid, sig, 7);
        lp.setPaused(false);
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, true, false, "pool unpaused");

        // nft only
        en.setPaused(true);
        assertTrue(!lp.paused(), "pool not paused");
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, false, false, "nft paused");
        _expectUnsafe(bid, sig, 7);
        en.setPaused(false);
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, true, false, "nft unpaused");

        // both
        lp.setPaused(true);
        en.setPaused(true);
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, false, false, "both paused");
        _expectUnsafe(bid, sig, 7);

        _assertNoMoneyMoved("paused flag");
        assertEq(en.ownerOf(7), seller, "ticket never moved");
        assertEq(rfq.filledFaceValue(rfq.hashBid(bid)), 0, "bid budget untouched");
    }

    /// @notice R-05: the timed guardian pause. `pausedUntil == now` is still paused (ether.fi reverts while
    ///         `pausedUntil >= block.timestamp`), `pausedUntil == now - 1` is not. Checked on each target alone
    ///         and by moving the clock across a fixed `pausedUntil`.
    function test_Fix_R05_PausedUntil_Boundary_NowIsUnsafe_NowMinusOneIsSafe() public {
        (MockEtherFiLP lp, MockEtherFiNFT en, EtherFiWithdrawalAdapter ea) = _etherFi();
        en.setReq(7, seller, 100 ether, 100 ether, true, 0, false, 0);

        // ---- pool: move the stamp, clock fixed at T0
        lp.setPausedUntil(T0 - 1);
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, true, false, "pool pausedUntil = now - 1");
        lp.setPausedUntil(T0);
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, false, false, "pool pausedUntil = now");
        lp.setPausedUntil(T0 + 1);
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, false, false, "pool pausedUntil = now + 1");
        lp.setPausedUntil(type(uint256).max);
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, false, false, "pool pausedUntil = max");
        lp.setPausedUntil(0);
        assertTrue(!lp.paused() && !en.paused(), "the indefinite flag was never set");

        // ---- nft: move the stamp, clock fixed at T0
        en.setPausedUntil(T0 - 1);
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, true, false, "nft pausedUntil = now - 1");
        en.setPausedUntil(T0);
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, false, false, "nft pausedUntil = now");
        en.setPausedUntil(T0 + 1);
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, false, false, "nft pausedUntil = now + 1");
        en.setPausedUntil(0);

        // ---- pool: fixed stamp, move the clock
        lp.setPausedUntil(T0 + 100);
        vm.warp(T0 + 99);
        assertTrue(!ea.getClaimInfo(7).isSafe, "clock = pausedUntil - 1: paused");
        vm.warp(T0 + 100);
        assertTrue(!ea.getClaimInfo(7).isSafe, "clock = pausedUntil: still paused");
        vm.warp(T0 + 101);
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, true, false, "clock = pausedUntil + 1");
    }

    /// @notice R-05 fail closed, missing getters: a pool or an NFT that has no `paused()` / `pausedUntil()` at
    ///         all (or a pool address with no code) reads unsafe. Pricing is untouched: face is the same M-02
    ///         value, `requireSafe = true` reverts UnsafeQueueState and `requireSafe = false` fills at that face.
    function test_Fix_R05_MissingGetters_FailClosed_FaceUnchanged() public {
        // ---- (a) pool without getters, NFT with healthy getters
        R2BareEtherFiLP bareLp = new R2BareEtherFiLP();
        MockEtherFiNFT en = new MockEtherFiNFT(address(bareLp));
        EtherFiWithdrawalAdapter ea = new EtherFiWithdrawalAdapter(address(rfq), address(en), address(weth));
        // 100 eETH requested, 10% slash, 0.001 ETH fee: M-02 face = 90 - 0.001
        en.setReq(7, seller, 100 ether, 100 ether, true, 1_000_000, false, 0);
        bareLp.setRate(0.9e18);
        assertTrue(!en.paused() && en.pausedUntil() == 0, "nft itself is not paused");
        _assertInfo(ea.getClaimInfo(7), seller, 89.999 ether, 7, false, false, "pool without getters");

        QueueRFQ.QueueBid memory safeBid = _bid(address(ea), 1, true, false);
        bytes memory safeSig = _sign(safeBid);
        _expectUnsafe(safeBid, safeSig, 7);
        _assertNoMoneyMoved("pool without getters");
        assertEq(en.ownerOf(7), seller, "ticket not moved by the reverted fill");

        QueueRFQ.QueueBid memory anyBid = _bid(address(ea), 2, false, false);
        bytes memory anySig = _sign(anyBid);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(anyBid, anySig, 7, 0, "");
        // gross = 89.999 * 0.999 = 89.909001; fee = 89.999 * 2 bps = 0.0179998
        assertEq(paid, 89.8910012 ether, "requireSafe=false bid still prices at the M-02 face");
        assertEq(fee, 0.0179998 ether, "fee on the same face");
        assertEq(weth.balanceOf(seller), 89.8910012 ether, "seller paid");
        assertEq(weth.balanceOf(feeRec), 0.0179998 ether, "fee paid");
        assertEq(weth.balanceOf(maker), MAKER_FUNDS - 89.909001 ether, "maker paid gross");
        assertEq(en.ownerOf(7), ticketRecipient, "ticket delivered");

        // ---- (b) NFT without getters, pool with healthy getters
        MockEtherFiLP lp = new MockEtherFiLP();
        R2BareEtherFiNFT bareNft = new R2BareEtherFiNFT(address(lp));
        EtherFiWithdrawalAdapter eb = new EtherFiWithdrawalAdapter(address(rfq), address(bareNft), address(weth));
        bareNft.setReq(8, seller, 100 ether, 100 ether, true, 0, false, 0);
        assertTrue(!lp.paused() && lp.pausedUntil() == 0, "pool itself is not paused");
        _assertInfo(eb.getClaimInfo(8), seller, 100 ether, 8, false, false, "nft without getters");
        QueueRFQ.QueueBid memory safeBidB = _bid(address(eb), 3, true, false);
        _expectUnsafe(safeBidB, _sign(safeBidB), 8);
        assertEq(bareNft.ownerOf(8), seller, "ticket 8 not moved");

        // ---- (c) EOA pool reverts at construction (R-19 reads lp.eETH()); EOA eETH succeeds with empty
        //      staticcall return data and fails closed to isSafe == false with unchanged face.
        MockEtherFiNFT en2 = new MockEtherFiNFT(address(0xE0A));
        vm.expectRevert();
        new EtherFiWithdrawalAdapter(address(rfq), address(en2), address(weth));

        R2EoaEethLP eoaEethLp = new R2EoaEethLP();
        MockEtherFiNFT en3 = new MockEtherFiNFT(address(eoaEethLp));
        EtherFiWithdrawalAdapter ec = new EtherFiWithdrawalAdapter(address(rfq), address(en3), address(weth));
        en3.setReq(9, seller, 100 ether, 100 ether, true, 0, true, 99.5 ether);
        assertEq(address(0xE0A).code.length, 0, "eETH target has no code");
        _assertInfo(ec.getClaimInfo(9), seller, 99.5 ether, 9, false, true, "eETH without code");
        QueueRFQ.QueueBid memory safeBidC = _bid(address(ec), 4, true, true);
        _expectUnsafe(safeBidC, _sign(safeBidC), 9);
        assertEq(en3.ownerOf(9), seller, "ticket 9 not moved");
    }

    /// @notice R-05 fail closed, broken getters: for each target, each getter and each way of being unreadable
    ///         (revert, empty return, 64-byte return, 31-byte return, INVALID) the ticket reads unsafe with an
    ///         unchanged face, and reads safe again as soon as the getter answers properly.
    function test_Fix_R05_UnreadableGetter_OnEitherTarget_FailsClosed_FaceUnchanged() public {
        R2ModalEtherFiLP lp = new R2ModalEtherFiLP();
        R2ModalEtherFiNFT en = new R2ModalEtherFiNFT(address(lp));
        EtherFiWithdrawalAdapter ea = new EtherFiWithdrawalAdapter(address(rfq), address(en), address(weth));
        en.setReq(7, seller, 100 ether, 100 ether, true, 1_000_000, false, 0);
        lp.setRate(0.9e18);

        // The modal mocks answer both getters with a clean 32-byte zero by default
        _assertInfo(ea.getClaimInfo(7), seller, 89.999 ether, 7, true, false, "modal mocks healthy");

        uint256[5] memory modes = [MODE_REVERT, MODE_EMPTY, MODE_LONG, MODE_SHORT, MODE_INVALID];
        bytes4[2] memory sels = [SEL_PAUSED, SEL_PAUSED_UNTIL];
        uint256 cases;
        for (uint256 t = 0; t < 2; t++) {
            R2PauseGetterModes target = t == 0 ? R2PauseGetterModes(address(en)) : R2PauseGetterModes(address(lp));
            for (uint256 s = 0; s < 2; s++) {
                for (uint256 m = 0; m < 5; m++) {
                    // The broken getter would report "not paused" (word 0) if anything were decoded from it
                    target.setGetter(sels[s], modes[m], 0);
                    ClaimInfo memory ci = ea.getClaimInfo(7);
                    assertTrue(!ci.isSafe, "unreadable getter must read unsafe");
                    assertEq(ci.faceValue, 89.999 ether, "face unchanged by an unreadable getter");
                    assertEq(ci.owner, seller, "owner unchanged");
                    assertTrue(!ci.isClaimable && !ci.isClaimed, "claim flags unchanged");

                    target.setGetter(sels[s], MODE_OK, 0);
                    assertTrue(ea.getClaimInfo(7).isSafe, "readable again -> safe again");
                    cases++;
                }
            }
        }
        assertEq(cases, 20, "2 targets x 2 getters x 5 failure modes");

        // A readable getter that answers with a non-boolean, non-zero word is paused, not an error
        lp.setGetter(SEL_PAUSED, MODE_OK, 2);
        assertTrue(!ea.getClaimInfo(7).isSafe, "paused() = 2 reads paused");
        lp.setGetter(SEL_PAUSED, MODE_OK, 0);

        // End to end with one broken getter (pool.pausedUntil reverts): requireSafe=true cannot fill,
        // requireSafe=false fills at the unchanged face.
        lp.setGetter(SEL_PAUSED_UNTIL, MODE_REVERT, 0);
        QueueRFQ.QueueBid memory safeBid = _bid(address(ea), 1, true, false);
        _expectUnsafe(safeBid, _sign(safeBid), 7);
        _assertNoMoneyMoved("reverting pausedUntil");
        assertEq(en.ownerOf(7), seller, "ticket not moved");

        QueueRFQ.QueueBid memory anyBid = _bid(address(ea), 2, false, false);
        bytes memory anySig = _sign(anyBid);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(anyBid, anySig, 7, 0, "");
        assertEq(paid, 89.8910012 ether, "requireSafe=false still fills at face 89.999");
        assertEq(fee, 0.0179998 ether, "fee");
        assertEq(weth.balanceOf(maker), MAKER_FUNDS - 89.909001 ether, "maker paid gross");
        assertEq(en.ownerOf(7), ticketRecipient, "ticket delivered");
    }

    /// @notice R-05, the cost of failing closed: if a target keeps `paused()` but has no `pausedUntil()` (an
    ///         upstream upgrade that drops the timed pause), the ticket reads unsafe for good although nothing is
    ///         paused. `requireSafe = true` bids stop filling on that adapter; `requireSafe = false` bids still
    ///         fill at the unchanged face.
    function test_Fix_R05_PausedUntilRemovedUpstream_RequireSafeNeverFills_OtherBidsStillPrice() public {
        // ---- pool lost pausedUntil()
        R2PausedOnlyEtherFiLP lp = new R2PausedOnlyEtherFiLP();
        MockEtherFiNFT en = new MockEtherFiNFT(address(lp));
        EtherFiWithdrawalAdapter ea = new EtherFiWithdrawalAdapter(address(rfq), address(en), address(weth));
        en.setReq(7, seller, 100 ether, 100 ether, true, 0, false, 0);
        assertTrue(!lp.paused() && !en.paused() && en.pausedUntil() == 0, "nothing is paused");
        _assertInfo(ea.getClaimInfo(7), seller, 100 ether, 7, false, false, "pool without pausedUntil()");

        QueueRFQ.QueueBid memory safeBid = _bid(address(ea), 1, true, false);
        bytes memory safeSig = _sign(safeBid);
        _expectUnsafe(safeBid, safeSig, 7);
        vm.warp(T0 + 29 days); // it never lapses: there is no stamp to outlive
        _expectUnsafe(safeBid, safeSig, 7);
        assertTrue(!ea.getClaimInfo(7).isSafe, "still unsafe 29 days later");
        _assertNoMoneyMoved("pool without pausedUntil()");
        assertEq(en.ownerOf(7), seller, "ticket not moved");

        QueueRFQ.QueueBid memory anyBid = _bid(address(ea), 2, false, false);
        bytes memory anySig = _sign(anyBid);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(anyBid, anySig, 7, 0, "");
        assertEq(paid, 99.88 ether, "requireSafe=false bid fills at face 100");
        assertEq(fee, 0.02 ether, "fee");
        assertEq(weth.balanceOf(maker), MAKER_FUNDS - 99.9 ether, "maker paid gross");
        assertEq(en.ownerOf(7), ticketRecipient, "ticket delivered");

        // ---- NFT lost pausedUntil()
        MockEtherFiLP lp2 = new MockEtherFiLP();
        R2PausedOnlyEtherFiNFT en2 = new R2PausedOnlyEtherFiNFT(address(lp2));
        EtherFiWithdrawalAdapter eb = new EtherFiWithdrawalAdapter(address(rfq), address(en2), address(weth));
        en2.setReq(8, seller, 100 ether, 100 ether, true, 0, false, 0);
        assertTrue(!en2.paused() && !lp2.paused() && lp2.pausedUntil() == 0, "nothing is paused");
        _assertInfo(eb.getClaimInfo(8), seller, 100 ether, 8, false, false, "nft without pausedUntil()");
        QueueRFQ.QueueBid memory safeBid2 = _bid(address(eb), 3, true, false);
        _expectUnsafe(safeBid2, _sign(safeBid2), 8);
        assertEq(en2.ownerOf(8), seller, "ticket 8 not moved");
    }

    /// @notice R-05: each getter gets a fixed 50,000 gas stipend. A getter that burns everything costs the
    ///         caller one stipend (not the transaction's gas) and reads unsafe; a getter that needs 30,000 gas
    ///         of work is still read; one that needs 60,000 is not.
    function test_Fix_R05_GetterGasStipend_BoundsBurn_AndFailsClosed() public {
        R2ModalEtherFiLP lp = new R2ModalEtherFiLP();
        R2ModalEtherFiNFT en = new R2ModalEtherFiNFT(address(lp));
        EtherFiWithdrawalAdapter ea = new EtherFiWithdrawalAdapter(address(rfq), address(en), address(weth));
        en.setReq(7, seller, 100 ether, 100 ether, true, 0, false, 0);

        // Warm-up read, so that the two measurements below see the same warm accounts and slots
        assertTrue(ea.getClaimInfo(7).isSafe, "healthy (warm-up)");
        uint256 g0 = gasleft();
        ClaimInfo memory ci = ea.getClaimInfo{gas: 5_000_000}(7);
        uint256 healthy = g0 - gasleft();
        assertTrue(ci.isSafe, "healthy");

        // The LAST getter read (pool.pausedUntil) burns all it is given: worst case for total gas
        lp.setGetter(SEL_PAUSED_UNTIL, MODE_INVALID, 0);
        g0 = gasleft();
        ci = ea.getClaimInfo{gas: 5_000_000}(7);
        uint256 burned = g0 - gasleft();
        emit log_named_uint("getClaimInfo gas, healthy mocks", healthy);
        emit log_named_uint("getClaimInfo gas, pool.pausedUntil() = INVALID", burned);
        assertTrue(!ci.isSafe, "burning getter reads unsafe");
        assertEq(ci.faceValue, 100 ether, "face unchanged");
        // burned = healthy - (cost of the healthy getter, about 5,100 when its slots are cold) + one whole stipend
        assertTrue(burned > healthy + 40_000, "one whole 50,000 stipend was consumed");
        assertTrue(burned < healthy + 51_000, "and nothing beyond one stipend");

        // A slow but honest getter: 30,000 gas of work fits the stipend, 60,000 does not
        lp.setGetter(SEL_PAUSED_UNTIL, MODE_SLOW, 0);
        lp.setBurnGas(30_000);
        assertTrue(ea.getClaimInfo(7).isSafe, "30k-gas getter is still read");
        lp.setBurnGas(60_000);
        assertTrue(!ea.getClaimInfo(7).isSafe, "60k-gas getter cannot be read -> unsafe");
        en.setGetter(SEL_PAUSED, MODE_SLOW, 0);
        en.setBurnGas(60_000);
        lp.setBurnGas(0);
        assertTrue(!ea.getClaimInfo(7).isSafe, "same on the nft's paused()");
        en.setBurnGas(30_000);
        assertTrue(ea.getClaimInfo(7).isSafe, "and 30k is read there too");
    }

    /// @notice R-05 end to end: during a timed pause on the pool a `requireSafe = true` fill reverts
    ///         UnsafeQueueState (also in the boundary second), and the SAME signed bid fills one second later.
    function test_Fix_R05_RequireSafeFill_RevertsDuringTimedPause_FillsAfter_Pool() public {
        (MockEtherFiLP lp, MockEtherFiNFT en, EtherFiWithdrawalAdapter ea) = _etherFi();
        en.setReq(7, seller, 100 ether, 100 ether, true, 0, false, 0);
        QueueRFQ.QueueBid memory bid = _bid(address(ea), 1, true, false);
        bytes memory sig = _sign(bid);
        bytes32 bidHash = rfq.hashBid(bid);

        lp.setPausedUntil(T0 + 1 days); // guardian pauseUntil(): `paused()` stays false
        assertTrue(!lp.paused() && !en.paused(), "timed pause only");

        _expectUnsafe(bid, sig, 7);
        vm.warp(T0 + 12 hours);
        _expectUnsafe(bid, sig, 7);
        vm.warp(T0 + 1 days); // boundary second: ether.fi still reverts ContractPausedUntil here
        _expectUnsafe(bid, sig, 7);

        _assertNoMoneyMoved("timed pause on pool");
        assertEq(en.ownerOf(7), seller, "ticket still with the seller");
        assertEq(rfq.filledFaceValue(bidHash), 0, "bid budget untouched");

        vm.warp(T0 + 1 days + 1);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 7, 99.88 ether, "");
        assertEq(paid, 99.88 ether, "seller payout");
        assertEq(fee, 0.02 ether, "fee");
        assertEq(weth.balanceOf(seller), 99.88 ether, "seller balance");
        assertEq(weth.balanceOf(feeRec), 0.02 ether, "fee balance");
        assertEq(weth.balanceOf(maker), MAKER_FUNDS - 99.9 ether, "maker balance");
        assertEq(en.ownerOf(7), ticketRecipient, "ticket delivered");
        assertEq(rfq.filledFaceValue(bidHash), 100 ether, "bid budget consumed by the face");
    }

    /// @notice R-05 end to end, same as above with the timed pause on the WithdrawRequestNFT.
    function test_Fix_R05_RequireSafeFill_RevertsDuringTimedPause_FillsAfter_NFT() public {
        (MockEtherFiLP lp, MockEtherFiNFT en, EtherFiWithdrawalAdapter ea) = _etherFi();
        en.setReq(7, seller, 100 ether, 100 ether, true, 0, false, 0);
        QueueRFQ.QueueBid memory bid = _bid(address(ea), 1, true, false);
        bytes memory sig = _sign(bid);

        en.setPausedUntil(T0 + 8 hours);
        assertTrue(!lp.paused() && !en.paused() && lp.pausedUntil() == 0, "timed pause on the nft only");

        _expectUnsafe(bid, sig, 7);
        vm.warp(T0 + 8 hours);
        _expectUnsafe(bid, sig, 7);
        _assertNoMoneyMoved("timed pause on nft");
        assertEq(en.ownerOf(7), seller, "ticket still with the seller");

        // While the timed pause runs, a maker that does not ask for safety is still served at the same face
        QueueRFQ.QueueBid memory anyBid = _bid(address(ea), 2, false, false);
        bytes memory anySig = _sign(anyBid);
        en.setReq(8, seller, 50 ether, 50 ether, true, 0, false, 0);
        vm.prank(seller);
        (uint256 paidAny,) = rfq.fillBid(anyBid, anySig, 8, 0, "");
        assertEq(paidAny, 49.94 ether, "requireSafe=false fills during the pause: 50 - 12 bps");

        vm.warp(T0 + 8 hours + 1);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 7, 0, "");
        assertEq(paid, 99.88 ether, "seller payout");
        assertEq(fee, 0.02 ether, "fee");
        assertEq(weth.balanceOf(seller), 99.88 ether + 49.94 ether, "seller balance");
        assertEq(weth.balanceOf(maker), MAKER_FUNDS - 99.9 ether - 49.95 ether, "maker balance");
        assertEq(en.ownerOf(7), ticketRecipient, "ticket delivered");
    }

    // ------------------------------------------------------------------ R-06

    function _lido() internal returns (MockSlashableStETH st, R2LidoQueue lq, LidoWithdrawalAdapter la) {
        st = new MockSlashableStETH();
        lq = new R2LidoQueue();
        la = new LidoWithdrawalAdapter(address(rfq), address(lq), address(weth), address(st), address(0x999));
    }

    /// @notice R-06: a paused WithdrawalQueue reads unsafe and a `requireSafe` fill reverts UnsafeQueueState;
    ///         face, owner and claim flags do not change; once resumed the same bid fills at the exact price.
    function test_Fix_R06_PausedQueue_IsUnsafe_RequireSafeFillReverts_ThenFills() public {
        (, R2LidoQueue lq, LidoWithdrawalAdapter la) = _lido();
        lq.setReq(10, seller, 1_000 ether, 1_000 ether, false, false);
        QueueRFQ.QueueBid memory bid = _bid(address(la), 1, true, false);
        bytes memory sig = _sign(bid);
        bytes32 bidHash = rfq.hashBid(bid);

        _assertInfo(la.getClaimInfo(10), seller, 1_000 ether, 10, true, false, "resumed");

        lq.setPaused(true);
        assertTrue(lq.isPaused() && !lq.isBunkerModeActive(), "paused, not in bunker mode");
        _assertInfo(la.getClaimInfo(10), seller, 1_000 ether, 10, false, false, "paused");
        _expectUnsafe(bid, sig, 10);
        _assertNoMoneyMoved("paused queue");
        assertEq(lq.ownerOf(10), seller, "ticket still with the seller");
        assertEq(rfq.filledFaceValue(bidHash), 0, "bid budget untouched");

        lq.setPaused(false);
        _assertInfo(la.getClaimInfo(10), seller, 1_000 ether, 10, true, false, "resumed again");
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 10, 998.8 ether, "");
        assertEq(paid, 998.8 ether, "seller payout = 1000 - 10 bps - 2 bps");
        assertEq(fee, 0.2 ether, "protocol fee");
        assertEq(weth.balanceOf(seller), 998.8 ether, "seller balance");
        assertEq(weth.balanceOf(feeRec), 0.2 ether, "fee balance");
        assertEq(weth.balanceOf(maker), MAKER_FUNDS - 999 ether, "maker balance");
        assertEq(lq.ownerOf(10), ticketRecipient, "ticket delivered");
        assertEq(rfq.filledFaceValue(bidHash), 1_000 ether, "bid budget consumed");
    }

    /// @notice R-06 did not replace the bunker check: bunker alone, pause alone and both are unsafe, neither is
    ///         safe. Shown on a finalized, discounted request (N-02 pricing), whose face of 850 is the same in
    ///         all four states.
    function test_Fix_R06_PauseAndBunker_AreIndependent_FinalizedFaceUnchanged() public {
        V2StETH st = new V2StETH();
        R2V2LidoQueue lq = new R2V2LidoQueue();
        LidoWithdrawalAdapter la =
            new LidoWithdrawalAdapter(address(rfq), address(lq), address(weth), address(st), address(0x999));
        lq.setReq(10, seller, 1_000 ether, 1_000 ether);
        lq.finalize(10, 0.85e18);

        _assertInfo(la.getClaimInfo(10), seller, 850 ether, 10, true, true, "neither");
        lq.setBunker(true);
        _assertInfo(la.getClaimInfo(10), seller, 850 ether, 10, false, true, "bunker only");
        lq.setPaused(true);
        _assertInfo(la.getClaimInfo(10), seller, 850 ether, 10, false, true, "bunker and paused");
        lq.setBunker(false);
        _assertInfo(la.getClaimInfo(10), seller, 850 ether, 10, false, true, "paused only");

        QueueRFQ.QueueBid memory bid = _bid(address(la), 1, true, true);
        bytes memory sig = _sign(bid);
        _expectUnsafe(bid, sig, 10);
        _assertNoMoneyMoved("paused, finalized ticket");
        assertEq(lq.ownerOf(10), seller, "ticket still with the seller");

        lq.setPaused(false);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 10, 0, "");
        assertEq(paid, 848.98 ether, "850 - 10 bps - 2 bps");
        assertEq(fee, 0.17 ether, "2 bps of 850");
        assertEq(weth.balanceOf(maker), MAKER_FUNDS - 849.15 ether, "maker paid gross on claimable ether");
        assertEq(lq.ownerOf(10), ticketRecipient, "ticket delivered");
    }

    /// @notice R-06 only touches `isSafe`: a maker that did not ask for safety is still filled while the queue
    ///         is paused, at the unchanged face.
    function test_Fix_R06_PausedQueue_RequireSafeFalseBidStillFills() public {
        (MockSlashableStETH st, R2LidoQueue lq, LidoWithdrawalAdapter la) = _lido();
        lq.setReq(10, seller, 1_000 ether, 1_000 ether, false, false);
        st.setRate(0.95e18); // M-01 cap still applies while paused
        lq.setPaused(true);
        _assertInfo(la.getClaimInfo(10), seller, 950 ether, 10, false, false, "paused and slashed");

        QueueRFQ.QueueBid memory bid = _bid(address(la), 1, false, false);
        bytes memory sig = _sign(bid);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, 10, 0, "");
        assertEq(paid, 948.86 ether, "950 - 10 bps - 2 bps");
        assertEq(fee, 0.19 ether, "2 bps of 950");
        assertEq(weth.balanceOf(seller), 948.86 ether, "seller balance");
        assertEq(weth.balanceOf(maker), MAKER_FUNDS - 949.05 ether, "maker balance");
        assertEq(lq.ownerOf(10), ticketRecipient, "ticket delivered");
    }

    /// @notice R-06 through the 1-tx wrapper: with the queue paused a `requireSafe` bid makes the whole
    ///         `requestAndFillStETH` revert UnsafeQueueState, so the seller keeps the stETH and no request is
    ///         left behind; after the resume the same call fills.
    function test_Fix_R06_PausedQueue_OneTxWrapperRevertsAtomically() public {
        (MockSlashableStETH st, R2LidoQueue lq, LidoWithdrawalAdapter la) = _lido();
        lq.setStETH(address(st));
        st.mint(seller, 100 ether);
        vm.prank(seller);
        st.approve(address(la), 100 ether);

        QueueRFQ.QueueBid memory bid = _bid(address(la), 1, true, false);
        bytes memory sig = _sign(bid);
        uint256 nextBefore = lq.nextId();

        lq.setPaused(true);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        la.requestAndFillStETH(100 ether, bid, sig, 0, "");
        assertEq(st.balanceOf(seller), 100 ether, "seller keeps the stETH");
        assertEq(st.balanceOf(address(la)), 0, "nothing stranded in the adapter");
        assertEq(st.balanceOf(address(lq)), 0, "nothing queued");
        assertEq(lq.nextId(), nextBefore, "no request minted");
        _assertNoMoneyMoved("wrapper while paused");

        lq.setPaused(false);
        vm.prank(seller);
        (uint256 reqId, uint256 paid, uint256 fee) = la.requestAndFillStETH(100 ether, bid, sig, 0, "");
        assertEq(reqId, nextBefore + 1, "fresh request");
        assertEq(paid, 99.88 ether, "seller payout");
        assertEq(fee, 0.02 ether, "fee");
        assertEq(weth.balanceOf(seller), 99.88 ether, "seller got WETH");
        assertEq(st.balanceOf(seller), 0, "stETH queued");
        assertEq(lq.ownerOf(reqId), ticketRecipient, "ticket delivered");
    }
}
