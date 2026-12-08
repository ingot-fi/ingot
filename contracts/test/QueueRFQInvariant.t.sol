// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {MockERC20, MockQueueAdapter} from "./QueueRFQ.t.sol";

contract QueueRFQHandler is TestBase {
    QueueRFQ public immutable rfq;
    MockERC20 public immutable weth;
    MockQueueAdapter public immutable adapter;
    uint256 public immutable makerPk;
    address public immutable maker;
    address public immutable sellerA;
    address public immutable sellerB;
    address public immutable feeRecipient;

    uint256 public nextId = 1;
    uint256 public ghostTotalFees;
    uint256 public ghostTotalGross;
    uint256 public ghostTotalFaceFilled;
    uint256 public ghostFills;
    uint256 public ghostLastMinNonce;
    bytes32[] public seenBidHashes;
    mapping(bytes32 => uint256) public bidBudget;

    constructor(
        QueueRFQ _rfq,
        MockERC20 _weth,
        MockQueueAdapter _adapter,
        uint256 _makerPk,
        address _sellerA,
        address _sellerB,
        address _feeRecipient
    ) {
        rfq = _rfq;
        weth = _weth;
        adapter = _adapter;
        makerPk = _makerPk;
        maker = vm.addr(_makerPk);
        sellerA = _sellerA;
        sellerB = _sellerB;
        feeRecipient = _feeRecipient;
    }

    function actFill(uint96 faceRaw, uint16 discRaw, uint8 nonceBucket, bool useSellerB, bool badSig) external {
        uint256 face = (uint256(faceRaw) % 200 ether) + 0.1 ether;
        uint32 disc = uint32(discRaw % 25_000); // 0 .. 250 bps
        uint256 nonce = (uint256(nonceBucket) % 6) + 1;
        address who = useSellerB ? sellerB : sellerA;

        uint256 tid = nextId++;
        adapter.setClaim(
            tid,
            ClaimInfo({
                owner: who,
                payoutToken: address(weth),
                faceValue: face,
                queuePosition: tid,
                isSafe: true,
                isClaimable: false,
                isClaimed: false
            })
        );

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid({
            maker: maker,
            recipient: maker,
            adapter: address(adapter),
            payoutToken: address(weth),
            discountCbp: disc,
            maxQueuePos: type(uint256).max,
            minFaceValue: 0.1 ether,
            maxFaceValue: 250 ether,
            maxTotalFace: 500 ether,
            deadline: block.timestamp + 3600,
            nonce: nonce,
            requireSafe: true,
            allowClaimable: true,
            useCallback: false
        });

        bytes32 bHash = rfq.hashBid(bid);
        if (bidBudget[bHash] == 0) {
            bidBudget[bHash] = bid.maxTotalFace;
            seenBidHashes.push(bHash);
        }

        uint256 signPk = badSig ? 0xBAD99 : makerPk;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signPk, rfq.hashDigest(bid));
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.prank(who);
        try rfq.fillBid(bid, sig, tid, 0, "") returns (uint256 out, uint256 fee) {
            ghostFills++;
            ghostTotalFees += fee;
            ghostTotalGross += (out + fee);
            ghostTotalFaceFilled += face;
        } catch {}
    }

    function actCancel(uint8 nonceBucket) external {
        uint256 nonce = (uint256(nonceBucket) % 6) + 1;
        vm.prank(maker);
        rfq.cancelNonce(nonce);
    }

    function actBumpMinNonce(uint8 step) external {
        uint256 cur = rfq.minValidNonce(maker);
        uint256 nxt = cur + (uint256(step) % 2) + 1;
        if (nxt > 4) return;
        vm.prank(maker);
        rfq.setMinValidNonce(nxt);
        ghostLastMinNonce = nxt;
    }

    function seenBidCount() external view returns (uint256) {
        return seenBidHashes.length;
    }
}

/// @title QueueRFQInvariantTest
/// @notice Stateful invariant campaign (256 runs x 32 calls = 8,192 random tx sequences).
contract QueueRFQInvariantTest is TestBase {
    uint256 internal constant INITIAL_SUPPLY = 1_000_000 ether;

    QueueRFQ internal rfq;
    MockERC20 internal weth;
    MockQueueAdapter internal adapter;
    QueueRFQHandler internal handler;

    uint256 internal makerPk = 0xC0FFEE;
    address internal maker;
    address internal sellerA = address(0xAAA1);
    address internal sellerB = address(0xBBB2);
    address internal feeRecipient = address(0xFEE9);

    function setUp() public {
        vm.warp(1_796_680_000);
        maker = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRecipient, 200);
        weth = new MockERC20("WETH", 18);
        adapter = new MockQueueAdapter(address(rfq));

        weth.mint(maker, INITIAL_SUPPLY);
        vm.prank(maker);
        weth.approve(address(rfq), type(uint256).max);

        handler = new QueueRFQHandler(rfq, weth, adapter, makerPk, sellerA, sellerB, feeRecipient);
    }

    function targetContracts() public view returns (address[] memory targets) {
        targets = new address[](1);
        targets[0] = address(handler);
    }

    function invariant_ZeroTVL() public view {
        assertEq(weth.balanceOf(address(rfq)), 0, "QueueRFQ must never hold tokens");
    }

    function invariant_ExactTokenConservation() public view {
        uint256 sum = weth.balanceOf(maker) + weth.balanceOf(sellerA) + weth.balanceOf(sellerB)
            + weth.balanceOf(feeRecipient) + weth.balanceOf(address(rfq));
        assertEq(sum, INITIAL_SUPPLY, "total supply must be conserved");
        assertEq(weth.balanceOf(feeRecipient), handler.ghostTotalFees(), "fees match ghost");
        assertEq(INITIAL_SUPPLY - weth.balanceOf(maker), handler.ghostTotalGross(), "maker spend matches ghost");
    }

    function invariant_BudgetNeverExceeded() public view {
        uint256 n = handler.seenBidCount();
        for (uint256 i = 0; i < n; i++) {
            bytes32 bh = handler.seenBidHashes(i);
            assertTrue(rfq.filledFaceValue(bh) <= handler.bidBudget(bh), "budget exceeded");
        }
    }

    function invariant_MinNonceMonotonic() public view {
        assertTrue(rfq.minValidNonce(maker) >= handler.ghostLastMinNonce(), "minValidNonce decreased");
    }
}
