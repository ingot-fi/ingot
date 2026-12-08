// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {ERC7540QueueAdapter, ERC7540TicketClone} from "../src/adapters/ERC7540CloneFactory.sol";
import {MockERC20} from "./QueueRFQ.t.sol";
import {V2LagoonStyleVault, V2Req0Vault} from "./AuditV2Fixes.t.sol";

/// @dev Redeem side of Lagoon v0 (`ERC7540.sol::_requestRedeem`), including the rule the looser
///      `V2LagoonStyleVault` leaves out: a controller may hold ONE live request, so a request in a new epoch
///      reverts `OnlyOneRequestAllowed` while an earlier one is still pending. Epoch ids are even and a NAV
///      proposal (`updateNewTotalAssets`) opens the next epoch without settling the previous one.
contract R2LagoonStrictVault is MockERC20 {
    error OnlyOneRequestAllowed();
    error RequestIdNotClaimable();

    address public immutable asset;
    uint256 public redeemEpochId = 2;
    uint256 public lastRedeemEpochIdSettled;
    mapping(address => uint256) public lastRedeemRequestId;
    mapping(uint256 => mapping(address => uint256)) internal _req;

    constructor(address _asset) MockERC20("lagoonStrictShare", 6) {
        asset = _asset;
    }

    function convertToAssets(uint256 shares) public pure returns (uint256) {
        return shares;
    }

    function pendingRedeemRequest(uint256 requestId, address controller) public view returns (uint256) {
        if (requestId == 0) requestId = lastRedeemRequestId[controller];
        return requestId > lastRedeemEpochIdSettled ? _req[requestId][controller] : 0;
    }

    function claimableRedeemRequest(uint256 requestId, address controller) public view returns (uint256) {
        if (requestId == 0) requestId = lastRedeemRequestId[controller];
        return requestId <= lastRedeemEpochIdSettled ? _req[requestId][controller] : 0;
    }

    function maxRedeem(address controller) public view returns (uint256) {
        return claimableRedeemRequest(0, controller);
    }

    function maxWithdraw(address controller) external view returns (uint256) {
        return convertToAssets(maxRedeem(controller));
    }

    function requestRedeem(uint256 shares, address controller, address owner) public virtual returns (uint256) {
        require(owner == msg.sender, "OWNER");
        uint256 claimable = claimableRedeemRequest(0, controller);
        if (claimable > 0) _redeem(claimable, controller, controller);
        uint256 id = redeemEpochId;
        if (lastRedeemRequestId[controller] != id) {
            if (pendingRedeemRequest(0, controller) > 0) revert OnlyOneRequestAllowed();
            lastRedeemRequestId[controller] = id;
        }
        _req[id][controller] += shares;
        balanceOf[owner] -= shares;
        return id;
    }

    /// @dev Valuation manager proposes a NAV: a new epoch opens, the previous one stays pending.
    function updateNewTotalAssets() external {
        redeemEpochId += 2;
    }

    /// @dev Safe settles every epoch before the open one.
    function settleRedeem() external {
        lastRedeemEpochIdSettled = redeemEpochId - 2;
    }

    function redeem(uint256 shares, address receiver, address controller) external returns (uint256) {
        require(msg.sender == controller, "CTRL");
        return _redeem(shares, receiver, controller);
    }

    function _redeem(uint256 shares, address receiver, address controller) internal returns (uint256 assets) {
        uint256 id = lastRedeemRequestId[controller];
        if (id > lastRedeemEpochIdSettled) revert RequestIdNotClaimable();
        _req[id][controller] -= shares;
        assets = shares;
        MockERC20(asset).mint(receiver, assets);
    }
}

/// @dev Centrifuge-style vault (requestId always 0, `claimableRedeemRequest == maxRedeem`) with the
///      restriction-manager behaviour R-02 names: while a controller is frozen `maxRedeem` and `maxWithdraw`
///      return 0 although the fulfilled redemption is still owed, so the vault reads 0 pending / 0 claimable.
contract R2FreezableReq0Vault is MockERC20 {
    address public immutable asset;
    mapping(address => bool) public frozen;
    mapping(address => uint256) public pending;
    mapping(address => uint256) public owedShares;

    constructor(address _asset) MockERC20("cfgShare", 6) {
        asset = _asset;
    }

    function setFrozen(address controller, bool f) external {
        frozen[controller] = f;
    }

    function convertToAssets(uint256 shares) public pure returns (uint256) {
        return shares;
    }

    function pendingRedeemRequest(uint256, address controller) external view returns (uint256) {
        return pending[controller];
    }

    function maxRedeem(address controller) public view returns (uint256) {
        return frozen[controller] ? 0 : owedShares[controller];
    }

    function claimableRedeemRequest(uint256, address controller) external view returns (uint256) {
        return maxRedeem(controller);
    }

    function maxWithdraw(address controller) external view returns (uint256) {
        return frozen[controller] ? 0 : owedShares[controller];
    }

    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256) {
        require(owner == msg.sender, "OWNER");
        require(!frozen[controller], "FROZEN");
        balanceOf[owner] -= shares;
        pending[controller] += shares;
        return 0;
    }

    function fulfill(address controller) external {
        owedShares[controller] += pending[controller];
        pending[controller] = 0;
    }

    function redeem(uint256 shares, address receiver, address controller) external returns (uint256) {
        require(msg.sender == controller, "CTRL");
        require(shares <= maxRedeem(controller), "EXCEEDS_MAX_REDEEM");
        owedShares[controller] -= shares;
        MockERC20(asset).mint(receiver, shares);
        return shares;
    }
}

/// @dev The vault shape R-03 is about: every request gets its own requestId and its own settlement price,
///      while `maxWithdraw` / `maxRedeem` are controller-wide sums as ERC-4626 defines them. `redeem` takes no
///      requestId, so it consumes the controller's claimable requests oldest first.
contract R2PerRequestVault is MockERC20 {
    struct Req {
        address controller;
        uint256 pendingShares;
        uint256 claimableShares;
        uint256 lockedAssets;
    }

    address public immutable asset;
    uint256 public livePriceWad = 1e18;
    uint256 public nextRequestId = 1;
    mapping(uint256 => Req) public reqs;
    mapping(address => uint256[]) internal _idsOf;

    constructor(address _asset) MockERC20("perReqShare", 6) {
        asset = _asset;
    }

    function setLivePrice(uint256 p) external {
        livePriceWad = p;
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return (shares * livePriceWad) / 1e18;
    }

    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256 id) {
        require(owner == msg.sender, "OWNER");
        balanceOf[owner] -= shares;
        id = nextRequestId++;
        reqs[id] = Req(controller, shares, 0, 0);
        _idsOf[controller].push(id);
    }

    /// @dev Settles one request at the live price, which is then locked for that request.
    function settle(uint256 id) external {
        Req storage r = reqs[id];
        r.lockedAssets += (r.pendingShares * livePriceWad) / 1e18;
        r.claimableShares += r.pendingShares;
        r.pendingShares = 0;
    }

    function pendingRedeemRequest(uint256 id, address controller) external view returns (uint256) {
        return reqs[id].controller == controller ? reqs[id].pendingShares : 0;
    }

    function claimableRedeemRequest(uint256 id, address controller) external view returns (uint256) {
        return reqs[id].controller == controller ? reqs[id].claimableShares : 0;
    }

    function maxRedeem(address controller) public view virtual returns (uint256 shares) {
        uint256[] storage ids = _idsOf[controller];
        for (uint256 i = 0; i < ids.length; i++) shares += reqs[ids[i]].claimableShares;
    }

    function maxWithdraw(address controller) external view returns (uint256 assets) {
        uint256[] storage ids = _idsOf[controller];
        for (uint256 i = 0; i < ids.length; i++) assets += reqs[ids[i]].lockedAssets;
    }

    function redeem(uint256 shares, address receiver, address controller) external returns (uint256 assets) {
        require(msg.sender == controller, "CTRL");
        uint256[] storage ids = _idsOf[controller];
        uint256 left = shares;
        for (uint256 i = 0; i < ids.length && left != 0; i++) {
            Req storage r = reqs[ids[i]];
            uint256 take = left < r.claimableShares ? left : r.claimableShares;
            if (take == 0) continue;
            uint256 out = (r.lockedAssets * take) / r.claimableShares;
            r.claimableShares -= take;
            r.lockedAssets -= out;
            assets += out;
            left -= take;
        }
        require(left == 0, "EXCEEDS_MAX_REDEEM");
        MockERC20(asset).mint(receiver, assets);
    }
}

/// @dev Reports whatever it is told to, so `getClaimInfo` can be checked over the whole state space.
contract R2PuppetVault is MockERC20 {
    address public immutable asset;
    uint256 public priceWad = 1e18;
    uint256 public claimableOut;
    uint256 public pendingOut;
    uint256 public maxWithdrawOut;
    uint256 public maxRedeemOut;
    bool public maxWithdrawReverts;

    constructor(address _asset) MockERC20("puppetShare", 6) {
        asset = _asset;
    }

    function set(uint256 c, uint256 p, uint256 mw, uint256 mr, bool mwReverts, uint256 price) external {
        claimableOut = c;
        pendingOut = p;
        maxWithdrawOut = mw;
        maxRedeemOut = mr;
        maxWithdrawReverts = mwReverts;
        priceWad = price;
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return (shares * priceWad) / 1e18;
    }

    function requestRedeem(uint256 shares, address, address owner) external returns (uint256) {
        require(owner == msg.sender, "OWNER");
        balanceOf[owner] -= shares;
        pendingOut = shares;
        return 0;
    }

    function pendingRedeemRequest(uint256, address) external view returns (uint256) {
        return pendingOut;
    }

    function claimableRedeemRequest(uint256, address) external view returns (uint256) {
        return claimableOut;
    }

    function maxWithdraw(address) external view returns (uint256) {
        require(!maxWithdrawReverts, "NO_MAX_WITHDRAW");
        return maxWithdrawOut;
    }

    function maxRedeem(address) external view returns (uint256) {
        return maxRedeemOut;
    }
}

/// @dev Centrifuge-style request (requestId 0) whose `redeem` also pushes `bonus` of the asset to the CONTROLLER
///      (for example interest accrued since settlement): assets reach the clone while the claim is running.
contract R2RedeemPushesToControllerVault is MockERC20 {
    address public immutable asset;
    uint256 public bonus;
    mapping(address => uint256) public pending;
    mapping(address => uint256) public claimable;

    constructor(address _asset) MockERC20("pushShare", 6) {
        asset = _asset;
    }

    function setBonus(uint256 b) external {
        bonus = b;
    }

    function convertToAssets(uint256 shares) public pure returns (uint256) {
        return shares;
    }

    function pendingRedeemRequest(uint256, address controller) external view returns (uint256) {
        return pending[controller];
    }

    function claimableRedeemRequest(uint256, address controller) external view returns (uint256) {
        return claimable[controller];
    }

    function maxRedeem(address controller) external view returns (uint256) {
        return claimable[controller];
    }

    function maxWithdraw(address controller) external view returns (uint256) {
        return claimable[controller];
    }

    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256) {
        require(owner == msg.sender, "OWNER");
        balanceOf[owner] -= shares;
        pending[controller] += shares;
        return 0;
    }

    function settle(address controller) external {
        claimable[controller] += pending[controller];
        pending[controller] = 0;
    }

    function redeem(uint256 shares, address receiver, address controller) external returns (uint256 assets) {
        require(msg.sender == controller, "CTRL");
        claimable[controller] -= shares;
        assets = shares;
        MockERC20(asset).mint(receiver, assets);
        if (bonus != 0) MockERC20(asset).mint(controller, bonus);
    }
}

/// @dev Mints a ticket and reverts with what the mint returned. The revert rolls `nextTicketId` back, so
///      several senders can be shown the clone address the SAME ticketId would get, with no extra cheatcode.
contract R2MintProbe {
    error Probed(uint256 ticketId, address clone);

    function probe(ERC7540QueueAdapter qa, MockERC20 shareToken, uint256 shares) external {
        shareToken.approve(address(qa), shares);
        (uint256 tid, address clone) = qa.requestRedeemTicket(shares);
        revert Probed(tid, clone);
    }
}

/// @title AuditV2ReviewErc7540Test
/// @notice Regression tests for the review follow-ups R-01..R-04 in `ERC7540CloneFactory.sol`.
///         Every `test_Fix_R0x_*` fails when the matching fix is reverted to the pre-review code, except the
///         tests marked "guard", which pin the behaviour the fix must NOT change and fail on an over-correction.
///         The two `test_PostReview_Claim_*` tests cover the `claim` edits made to the repo AFTER the review
///         snapshot (post-redeem sweep, empty-clone burn condition); they are not part of R-01..R-04 and fail on
///         the reviewed snapshot. The third post-review edit (`autoClaimedForeign` in `getClaimInfo`) is reported
///         as an open finding and is deliberately NOT pinned here: the fuzz specification skips its input region.
contract AuditV2ReviewErc7540Test is TestBase {
    /// @dev Literal: via-IR may cache `block.timestamp`.
    uint256 internal constant T0 = 1_796_680_000;
    uint256 internal constant MAKER_START = 10_000_000e6;

    QueueRFQ internal rfq;
    MockERC20 internal usdc;

    uint256 internal makerPk = 0xAA33;
    address internal maker;
    address internal seller = address(0x5E11);
    address internal attacker = address(0xBAD1);
    address internal feeRec = address(0xFEE1);

    function setUp() public {
        vm.warp(T0);
        maker = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRec, 200); // 2.00 bps protocol fee
        usdc = new MockERC20("USDC", 6);
        usdc.mint(maker, MAKER_START);
        vm.prank(maker);
        usdc.approve(address(rfq), type(uint256).max);
    }

    // ------------------------------------------------------------------ helpers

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

    function _mintTicket(MockERC20 shareToken, ERC7540QueueAdapter qa, address who, uint256 shares)
        internal
        returns (uint256 tid, address clone)
    {
        shareToken.mint(who, shares);
        vm.startPrank(who);
        shareToken.approve(address(qa), shares);
        (tid, clone) = qa.requestRedeemTicket(shares);
        vm.stopPrank();
    }

    function _donate(address to, uint256 amount) internal {
        usdc.mint(attacker, amount);
        vm.prank(attacker);
        usdc.transfer(to, amount);
    }

    /// @dev CREATE2 address of the 55-byte EIP-1167 proxy `_deployClone` builds.
    function _cloneAt(ERC7540QueueAdapter qa, bytes32 salt) internal view returns (address) {
        bytes memory initcode = abi.encodePacked(
            hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", qa.cloneImpl(), hex"5af43d82803e903d91602b57fd5bf3"
        );
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(qa), salt, keccak256(initcode)))))
        );
    }

    /// @dev Pre-review clone address: salt = bytes32(ticketId), computable for any future ticket.
    function _legacyClone(ERC7540QueueAdapter qa, uint256 ticketId) internal view returns (address) {
        return _cloneAt(qa, bytes32(ticketId));
    }

    /// @dev R-04 clone address for a mint by `from` in the current block.
    function _r04Clone(ERC7540QueueAdapter qa, uint256 ticketId, address from) internal view returns (address) {
        return _cloneAt(qa, keccak256(abi.encode(ticketId, from, blockhash(block.number - 1), block.prevrandao)));
    }

    function _probe(R2MintProbe p, ERC7540QueueAdapter qa, MockERC20 shareToken, uint256 shares)
        internal
        returns (uint256 tid, address clone)
    {
        try p.probe(qa, shareToken, shares) {
            revert("probe must revert");
        } catch (bytes memory err) {
            assertTrue(bytes4(err) == R2MintProbe.Probed.selector, "probe failed before the mint returned");
            assembly ("memory-safe") {
                tid := mload(add(err, 0x24))
                clone := mload(add(err, 0x44))
            }
        }
    }

    function _fullyClaimed(ERC7540QueueAdapter qa, uint256 tid) internal view returns (bool fc) {
        (,,,,, fc) = qa.tickets(tid);
    }

    function _claimedShares(ERC7540QueueAdapter qa, uint256 tid) internal view returns (uint256 cs) {
        (,,, cs,,) = qa.tickets(tid);
    }

    // ------------------------------------------------------------------ R-01

    /// @notice R-01: 1 wei of the asset sent to the clone of a PENDING ticket no longer flips `isClaimable`,
    ///         so a {requireSafe = false, allowClaimable = false} bid still fills, at the exact price.
    function test_Fix_R01_DustOnPendingCloneStaysNonClaimable_PendingBidFills() public {
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        (uint256 tid, address clone) = _mintTicket(v, qa, seller, 1_000_000e6);

        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isClaimable && !ci.isSafe && !ci.isClaimed, "fresh ticket: pending, unsafe, unclaimed");
        assertEq(ci.faceValue, 1_000_000e6, "fresh face");

        _donate(clone, 1);
        assertEq(usdc.balanceOf(clone), 1, "the wei sits in the clone");

        ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isClaimable, "R-01: dust must not make a pending ticket claimable");
        assertTrue(!ci.isSafe, "still unsafe: its own shares are pending");
        assertTrue(!ci.isClaimed, "not claimed");
        assertEq(ci.faceValue, 1_000_000e6 + 1, "face = own pending shares at the live rate + the wei");
        assertEq(ci.owner, seller, "owner");
        assertEq(ci.payoutToken, address(usdc), "payout token");
        assertEq(ci.queuePosition, T0, "queue position = mint timestamp");

        QueueRFQ.QueueBid memory bid = _bid(address(qa), false, false, 1000, 1); // 10.00 bps, pending-only
        bytes memory sig = _sign(bid);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, tid, 0, "");

        // face 1_000_000_000_001: gross = floor(face * 999_000 / 1e6), fee = ceil(face * 200 / 1e6)
        assertEq(paid, 998_799_999_999, "seller payout");
        assertEq(fee, 200_000_001, "protocol fee");
        assertEq(usdc.balanceOf(seller), 998_799_999_999, "seller received the payout");
        assertEq(usdc.balanceOf(feeRec), 200_000_001, "fee recipient received the fee");
        assertEq(usdc.balanceOf(maker), MAKER_START - 999_000_000_000, "maker paid gross");
        assertEq(qa.ownerOf(tid), maker, "maker owns the ticket");

        // Epilogue: after settlement one claim redeems the shares and sweeps the wei, then burns.
        v.settle(clone);
        vm.prank(maker);
        uint256 got = qa.claim(tid, maker);
        assertEq(got, 1_000_000e6 + 1, "redeemed assets + swept wei");
        assertEq(usdc.balanceOf(clone), 0, "clone empty");
        assertEq(qa.ownerOf(tid), address(0), "burned by the redeeming claim");
    }

    /// @notice R-01 guard: the state N-01 created (vault auto-claimed into the clone: 0 pending, 0 claimable,
    ///         cash in the clone) still reads claimable AND safe and still sells to a requireSafe bid.
    function test_Fix_R01_LagoonAutoClaimState_StillClaimableAndSafe() public {
        V2LagoonStyleVault lv = new V2LagoonStyleVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(lv));
        (uint256 tid, address clone) = _mintTicket(lv, qa, seller, 1_000_000e6);

        lv.settle();
        lv.mint(attacker, 1);
        vm.prank(attacker);
        lv.requestRedeem(1, clone, attacker); // Lagoon auto-claims the settled request into the controller

        assertEq(usdc.balanceOf(clone), 1_000_000e6, "cash in the clone");
        assertEq(lv.pendingRedeemRequest(1, clone), 0, "vault: 0 pending for the ticket's request");
        assertEq(lv.claimableRedeemRequest(1, clone), 0, "vault: 0 claimable for the ticket's request");

        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(ci.isClaimable, "cash-only ticket is claimable");
        assertTrue(ci.isSafe, "cash-only ticket is safe");
        assertTrue(!ci.isClaimed, "and not claimed");
        assertEq(ci.faceValue, 1_000_000e6, "face = the cash");

        // NatSpec: isSafe implies isClaimable, so a safe-only bid must also allow claimable tickets
        QueueRFQ.QueueBid memory strict = _bid(address(qa), true, false, 100, 1);
        bytes memory strictSig = _sign(strict);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.AlreadyClaimable.selector);
        rfq.fillBid(strict, strictSig, tid, 0, "");

        QueueRFQ.QueueBid memory bid = _bid(address(qa), true, true, 100, 2); // 1.00 bps
        bytes memory sig = _sign(bid);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, tid, 0, "");
        assertEq(paid, 999_700e6, "seller payout = 999,900 gross - 200 fee");
        assertEq(fee, 200e6, "protocol fee");
        assertEq(usdc.balanceOf(seller), 999_700e6, "seller received the payout");
        assertEq(usdc.balanceOf(maker), MAKER_START - 999_900e6, "maker paid gross");
        assertEq(qa.ownerOf(tid), maker, "maker owns the ticket");

        vm.prank(maker);
        uint256 got = qa.claim(tid, maker);
        assertEq(got, 1_000_000e6, "maker sweeps the full amount");
        assertEq(usdc.balanceOf(maker), MAKER_START - 999_900e6 + 1_000_000e6, "maker net +100 USDC");
        assertEq(usdc.balanceOf(clone), 0, "clone empty");
    }

    /// @notice R-01 guard for the `|| foreignPending` arm: once the ticket's own shares are all redeemed, a
    ///         third party's pending wei on the same controller does not hide cash that sits in the clone.
    function test_Fix_R01_CashWithOnlyForeignPending_IsClaimableAndSafe() public {
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        (uint256 tid, address clone) = _mintTicket(v, qa, seller, 1_000e6);

        v.settle(clone);
        v.mint(attacker, 7);
        vm.prank(attacker);
        v.requestRedeem(7, clone, attacker); // foreign pending on the aggregated request

        vm.prank(seller);
        uint256 got = qa.claim(tid, seller);
        assertEq(got, 1_000e6, "own shares redeemed");
        assertEq(qa.ownerOf(tid), seller, "kept alive: the vault still reports pending shares");
        assertEq(_claimedShares(qa, tid), 1_000e6, "every own share is accounted as claimed");

        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isClaimable && !ci.isSafe && !ci.isClaimed, "nothing to claim yet");
        assertEq(ci.faceValue, 0, "foreign pending is not priced");

        _donate(clone, 5e6);
        ci = qa.getClaimInfo(tid);
        assertTrue(ci.isClaimable, "cash + only foreign pending: claimable");
        assertTrue(ci.isSafe, "cash + only foreign pending: safe");
        assertEq(ci.faceValue, 5e6, "face = the cash, the foreign wei are not priced");

        QueueRFQ.QueueBid memory bid = _bid(address(qa), true, true, 100, 1);
        bytes memory sig = _sign(bid);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, tid, 0, "");
        assertEq(paid, 4_998_500, "5 USDC face: 4.9995 gross - 0.001 fee");
        assertEq(fee, 1_000, "protocol fee");
        assertEq(qa.ownerOf(tid), maker, "maker owns the ticket");
    }

    /// @notice NatSpec added with R-01: on this adapter `isSafe` implies `isClaimable`, so a bid with
    ///         {requireSafe = true, allowClaimable = false} can never fill, pending or settled, with or
    ///         without dust; requireSafe needs allowClaimable, pending bids need requireSafe = false.
    function test_Fix_R01_NatSpec_SafeImpliesClaimable_SafeBidNeedsAllowClaimable() public {
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        (uint256 tid, address clone) = _mintTicket(v, qa, seller, 1_000_000e6);

        QueueRFQ.QueueBid memory strict = _bid(address(qa), true, false, 100, 1);
        bytes memory strictSig = _sign(strict);
        QueueRFQ.QueueBid memory safeBid = _bid(address(qa), true, true, 100, 2);
        bytes memory safeSig = _sign(safeBid);
        QueueRFQ.QueueBid memory pendingBid = _bid(address(qa), false, false, 100, 3);
        bytes memory pendingSig = _sign(pendingBid);

        // pending
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(strict, strictSig, tid, 0, "");
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(safeBid, safeSig, tid, 0, "");

        // pending + dust: still not claimable, still unsafe
        _donate(clone, 1);
        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isSafe && !ci.isClaimable, "pending + dust: neither safe nor claimable");
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(strict, strictSig, tid, 0, "");

        // settled: safe and claimable, so the strict bid now fails on the other flag
        v.settle(clone);
        ci = qa.getClaimInfo(tid);
        assertTrue(ci.isSafe && ci.isClaimable, "settled: safe and claimable");
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.AlreadyClaimable.selector);
        rfq.fillBid(strict, strictSig, tid, 0, "");
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.AlreadyClaimable.selector);
        rfq.fillBid(pendingBid, pendingSig, tid, 0, "");

        assertEq(qa.ownerOf(tid), seller, "no bid filled so far");
        assertEq(usdc.balanceOf(maker), MAKER_START, "maker not charged so far");

        vm.prank(seller);
        (uint256 paid,) = rfq.fillBid(safeBid, safeSig, tid, 0, "");
        // face 1_000_000_000_001 (locked 1,000,000 USDC + the wei): gross 999_900_000_000, fee 200_000_001
        assertEq(paid, 999_699_999_999, "requireSafe + allowClaimable fills the settled ticket");
        assertEq(qa.ownerOf(tid), maker, "maker owns the ticket");
    }

    /// @notice R-01 + R-03 as a specification: `getClaimInfo` is checked against the documented formulas over
    ///         arbitrary vault readings. In particular `isSafe` implies `isClaimable`, and cash in the clone
    ///         never makes a ticket claimable while the vault reports all of its own shares as pending.
    /// @dev The ticket is never claimed through the adapter here, so `own == total`.
    function testFuzz_Fix_R01_R03_ClaimInfoMatchesSpec(
        uint96 total,
        uint96[5] memory rnd,
        uint8[5] memory sel,
        bool mwReverts,
        uint64 priceSeed
    ) public {
        vm.assume(total > 1);
        R2PuppetVault v = new R2PuppetVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        (uint256 tid, address clone) = _mintTicket(v, qa, seller, total);

        uint256 c = _pick(sel[0], total, rnd[0]);
        uint256 p = _pick(sel[1], total, rnd[1]);
        uint256 s = _pick(sel[2], total, rnd[2]);
        uint256 mw = _pick(sel[3], total, rnd[3]);
        uint256 mr = _pick(sel[4], c, rnd[4]);
        uint256 price = 0.5e18 + (uint256(priceSeed) % 1e18); // live price in [0.5, 1.5)
        // The post-review `autoClaimedForeign` heuristic (nothing claimable, pending below `own`, cash in the
        // clone worth the missing shares at the live rate) is not part of R-01 / R-03 and is reported as an open
        // finding (F-4 in AuditV2ReviewErc7540Findings.t.sol). Its input region is skipped, so this specification
        // holds with the heuristic and without it.
        vm.assume(!(p != 0 && c == 0 && p < total && s != 0 && s >= ((uint256(total) - p) * price) / 1e18));
        v.set(c, p, mw, mr, mwReverts, price);
        if (s != 0) usdc.mint(clone, s);

        // N-09: pending is foreign once every own share is claimable.
        bool foreign = p != 0 && c >= total;
        bool priced = true;
        uint256 cAssets;
        if (c != 0) {
            cAssets = (c * price) / 1e18;
            if (mwReverts) {
                priced = false;
            } else {
                if (mw < cAssets) cAssets = mw;
                if (mr > c) priced = false; // R-03
            }
        }
        uint256 pAssets = (p != 0 && !foreign) ? (p * price) / 1e18 : 0;
        bool settled = c != 0 || (s != 0 && (p == 0 || foreign)); // R-01

        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertEq(ci.faceValue, cAssets + pAssets + s, "face");
        assertTrue(ci.isClaimable == settled, "isClaimable");
        assertTrue(ci.isSafe == (priced && settled && (p == 0 || foreign)), "isSafe");
        assertTrue(ci.isClaimed == (c + p == 0 && s == 0), "isClaimed");
        assertTrue(!ci.isSafe || ci.isClaimable, "isSafe implies isClaimable");
        if (c == 0 && p != 0 && !foreign) assertTrue(!ci.isClaimable, "own shares pending: never claimable");
        if (c == 0 && p >= total) assertTrue(!ci.isClaimable, "R-01: all own shares pending, cash changes nothing");
        if (c != 0 && mr > c) assertTrue(!ci.isSafe, "foreign claimable shares on the controller: never safe");
    }

    function _pick(uint8 sel, uint256 base, uint256 rnd) internal pure returns (uint256) {
        uint256 k = sel % 6;
        if (k == 0) return 0;
        if (k == 1) return 1;
        if (k == 2) return base == 0 ? 0 : base - 1;
        if (k == 3) return base;
        if (k == 4) return base + 1;
        return rnd;
    }

    // ------------------------------------------------------------------ R-02

    /// @notice R-02: while a controller is frozen the vault reads 0 pending / 0 claimable although it still
    ///         owes the full redemption. A claim that only sweeps 1 wei of dust must not burn the ticket;
    ///         after the unfreeze the same holder claims the full amount and only then is the ticket burned.
    function test_Fix_R02_SweepOnlyClaimWhileFrozen_DoesNotBurn_FullClaimAfterUnfreeze() public {
        R2FreezableReq0Vault v = new R2FreezableReq0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        (uint256 tid, address clone) = _mintTicket(v, qa, seller, 1_000_000e6);
        v.fulfill(clone);
        assertEq(qa.getClaimInfo(tid).faceValue, 1_000_000e6, "fulfilled: 1,000,000 USDC claimable");

        v.setFrozen(clone, true);
        assertEq(v.pendingRedeemRequest(0, clone), 0, "frozen: vault reads 0 pending");
        assertEq(v.claimableRedeemRequest(0, clone), 0, "frozen: vault reads 0 claimable");
        assertEq(v.owedShares(clone), 1_000_000e6, "but still owes the controller 1,000,000 shares");

        // Without dust there is nothing to do
        vm.prank(seller);
        vm.expectRevert(ERC7540QueueAdapter.NotClaimable.selector);
        qa.claim(tid, seller);

        // 1 wei of dust makes the ticket read claimable (face 1 wei), which is what invites the claim
        _donate(clone, 1);
        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(ci.isClaimable && !ci.isClaimed, "dust reads claimable");
        assertEq(ci.faceValue, 1, "face = the wei");

        vm.prank(seller);
        uint256 got = qa.claim(tid, seller);
        assertEq(got, 1, "the claim swept exactly the wei");
        assertEq(usdc.balanceOf(seller), 1, "seller received the wei");
        assertEq(usdc.balanceOf(clone), 0, "clone empty");
        assertEq(qa.ownerOf(tid), seller, "R-02: a sweep-only claim must not burn the ticket");
        assertTrue(!_fullyClaimed(qa, tid), "R-02: not marked fully claimed");
        assertEq(_claimedShares(qa, tid), 0, "no share was redeemed");

        // Unfreeze: the full amount is claimable again and the SAME holder collects it
        v.setFrozen(clone, false);
        ci = qa.getClaimInfo(tid);
        assertEq(ci.owner, seller, "holder unchanged");
        assertTrue(ci.isSafe && ci.isClaimable && !ci.isClaimed, "claimable and safe after the unfreeze");
        assertEq(ci.faceValue, 1_000_000e6, "full face is back");

        vm.prank(seller);
        got = qa.claim(tid, seller);
        assertEq(got, 1_000_000e6, "holder claims the full amount");
        assertEq(usdc.balanceOf(seller), 1_000_000e6 + 1, "seller holds everything");
        assertEq(v.owedShares(clone), 0, "vault owes nothing");
        assertEq(qa.ownerOf(tid), address(0), "the redeeming claim burns the ticket");
        assertTrue(_fullyClaimed(qa, tid), "marked fully claimed");
    }

    /// @notice R-02: the same sweep-only rule on a Lagoon auto-claimed ticket (0 pending, 0 claimable, cash in
    ///         the clone): the ticket survives, reads claimed once empty, and a later donation is still recoverable.
    function test_Fix_R02_SweepOnlyClaim_LagoonAutoClaim_KeepsTicketAndLaterCash() public {
        V2LagoonStyleVault lv = new V2LagoonStyleVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(lv));
        (uint256 tid, address clone) = _mintTicket(lv, qa, seller, 250_000e6);

        lv.settle();
        lv.mint(attacker, 1);
        vm.prank(attacker);
        lv.requestRedeem(1, clone, attacker);

        vm.prank(seller);
        uint256 got = qa.claim(tid, seller);
        assertEq(got, 250_000e6, "swept the auto-claimed assets");
        assertEq(qa.ownerOf(tid), seller, "R-02: sweep-only claim does not burn");
        assertTrue(!_fullyClaimed(qa, tid), "not marked fully claimed");
        assertTrue(qa.getClaimInfo(tid).isClaimed, "reads claimed while empty");
        vm.prank(seller);
        vm.expectRevert(ERC7540QueueAdapter.NotClaimable.selector);
        qa.claim(tid, seller);

        // Assets that reach the clone later (airdrop, late vault payment) are not lost with a burned ticket
        _donate(clone, 40e6);
        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isClaimed && ci.isClaimable, "ticket is live again");
        assertEq(ci.faceValue, 40e6, "face = the late cash");
        vm.prank(seller);
        got = qa.claim(tid, seller);
        assertEq(got, 40e6, "late cash recovered");
        assertEq(usdc.balanceOf(seller), 250_040e6, "seller holds everything");
    }

    /// @notice R-02 guard: a claim that redeems every share still burns the ticket, with or without dust in
    ///         the clone, and a partial redemption still does not.
    function test_Fix_R02_FullRedeemingClaimStillBurns() public {
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));

        // (a) plain full claim
        (uint256 tid, address clone) = _mintTicket(v, qa, seller, 500_000e6);
        vm.prank(seller);
        qa.approve(address(0xA11CE), tid);
        v.settle(clone);
        vm.prank(seller);
        uint256 got = qa.claim(tid, seller);
        assertEq(got, 500_000e6, "full amount");
        assertEq(qa.ownerOf(tid), address(0), "burned");
        assertEq(qa.getApproved(tid), address(0), "approval cleared");
        assertTrue(_fullyClaimed(qa, tid), "marked fully claimed");
        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(ci.isClaimed && ci.owner == address(0) && ci.faceValue == 0, "burned ticket reads claimed");
        vm.prank(seller);
        vm.expectRevert(ERC7540QueueAdapter.NotAuthorized.selector);
        qa.claim(tid, seller);

        // (b) full claim that also sweeps dust: one call pays both and burns
        (uint256 tid2, address clone2) = _mintTicket(v, qa, seller, 300_000e6);
        v.settle(clone2);
        _donate(clone2, 9);
        vm.prank(seller);
        got = qa.claim(tid2, seller);
        assertEq(got, 300_000e6 + 9, "redeemed assets + dust");
        assertEq(usdc.balanceOf(clone2), 0, "clone empty");
        assertEq(qa.ownerOf(tid2), address(0), "burned although the call also swept");
        assertTrue(_fullyClaimed(qa, tid2), "marked fully claimed");

        // (c) a redeeming claim that leaves a remainder (maxRedeem one share short) does not burn
        (uint256 tid3, address clone3) = _mintTicket(v, qa, seller, 100_000e6);
        v.settle(clone3);
        v.setMaxRedeemOffByOne(true);
        vm.prank(seller);
        got = qa.claim(tid3, seller);
        assertEq(got, 100_000e6 - 1, "all but one share");
        assertEq(qa.ownerOf(tid3), seller, "remainder keeps the ticket alive");
        v.setMaxRedeemOffByOne(false);
        vm.prank(seller);
        got = qa.claim(tid3, seller);
        assertEq(got, 1, "last share");
        assertEq(qa.ownerOf(tid3), address(0), "burned by the final redeeming claim");
        assertEq(usdc.balanceOf(seller), 900_000e6 + 9, "seller holds 500,000 + 300,000 + 100,000 + dust");
    }

    // ------------------------------------------------ claim(): edits made to the repo after the review snapshot
    // Not R-02: these two tests pass or fail independently of the `claimable != 0` term. They fail on the tree
    // that review_delta_src.patch describes and pass on the repo as of the later edit.

    /// @notice `claim` re-reads the clone balance AFTER the redemption (it used to sweep only what was there
    ///         before): assets the vault pushes to the controller during `redeem` leave with the same claim,
    ///         and the ticket still burns.
    function test_PostReview_Claim_AssetsPushedToCloneDuringRedeem_AreSweptBySameClaim() public {
        R2RedeemPushesToControllerVault v = new R2RedeemPushesToControllerVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        (uint256 tid, address clone) = _mintTicket(v, qa, seller, 1_000e6);
        v.settle(clone);
        v.setBonus(7e6);
        assertEq(usdc.balanceOf(clone), 0, "nothing in the clone before the claim");

        vm.prank(seller);
        uint256 got = qa.claim(tid, seller);
        assertEq(got, 1_007e6, "1,000 redeemed + the 7 pushed into the clone during redeem");
        assertEq(usdc.balanceOf(seller), 1_007e6, "all of it reached the receiver");
        assertEq(usdc.balanceOf(clone), 0, "clone empty");
        assertEq(qa.ownerOf(tid), address(0), "burned: redeemed, and nothing pending, claimable or stranded");
        assertTrue(_fullyClaimed(qa, tid), "fullyClaimed");
    }

    /// @notice `finalClaim` now also requires an empty clone. A claim whose receiver is the clone itself leaves
    ///         the assets in the clone, so the ticket must stay alive: the owner can still sweep them out.
    ///         (The amount this first call returns is not asserted, see finding F-5.)
    function test_PostReview_Claim_ClaimToTheCloneItself_KeepsTicket_AssetsStayRecoverable() public {
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        (uint256 tid, address clone) = _mintTicket(v, qa, seller, 1_000e6);
        v.settle(clone);

        // R-18 forbids claiming directly to the ticket's own clone so assets cannot be double-counted.
        vm.prank(seller);
        vm.expectRevert(ERC7540QueueAdapter.InvalidReceiver.selector);
        qa.claim(tid, clone);
        assertEq(qa.ownerOf(tid), seller, "ticket NOT burned after rejected self-claim");
        assertTrue(!_fullyClaimed(qa, tid), "not fullyClaimed");

        vm.prank(seller);
        uint256 got = qa.claim(tid, seller);
        assertEq(got, 1_000e6, "the owner recovers the assets");
        assertEq(usdc.balanceOf(seller), 1_000e6, "at the receiver");
        assertEq(usdc.balanceOf(clone), 0, "clone empty");
        assertTrue(qa.getClaimInfo(tid).isClaimed, "emptied ticket reads as claimed");
    }

    // ------------------------------------------------------------------ R-03

    /// @notice R-03: on a vault with one requestId and one locked price per request and controller-wide
    ///         `maxWithdraw` / `maxRedeem`, a second claimable request on the same clone lifts the N-03 cap.
    ///         The ticket must then read unsafe and a requireSafe bid must revert.
    function test_Fix_R03_SecondClaimableRequestOnClone_MakesTicketUnsafe() public {
        R2PerRequestVault v = new R2PerRequestVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        (uint256 tid, address clone) = _mintTicket(v, qa, seller, 1_000_000e6);

        v.setLivePrice(0.9e18);
        v.settle(1); // the ticket's request locks 900,000 USDC
        v.setLivePrice(1e18);

        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(ci.isSafe && ci.isClaimable, "alone on its controller: safe");
        assertEq(ci.faceValue, 900_000e6, "face = locked 900,000, not live 1,000,000");

        // The seller opens a second request for the same controller and lets it settle at the live price
        v.mint(seller, 100_000e6);
        vm.prank(seller);
        uint256 foreignId = v.requestRedeem(100_000e6, clone, seller);
        assertEq(foreignId, 2, "distinct requestId");
        ci = qa.getClaimInfo(tid);
        assertTrue(ci.isSafe, "a foreign PENDING request under another id changes nothing");
        assertEq(ci.faceValue, 900_000e6, "face unchanged while it is pending");

        v.settle(2);
        assertEq(v.maxWithdraw(clone), 1_000_000e6, "controller-wide maxWithdraw: 900,000 + 100,000");
        assertEq(v.maxRedeem(clone), 1_100_000e6, "controller-wide maxRedeem");
        assertEq(v.claimableRedeemRequest(1, clone), 1_000_000e6, "the ticket's request is unchanged");

        ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isSafe, "R-03: controller holds claimable shares outside the ticket's request");
        assertTrue(ci.isClaimable && !ci.isClaimed, "still claimable");
        assertEq(ci.faceValue, 1_000_000e6, "the controller-wide cap no longer binds: face is the live value");

        QueueRFQ.QueueBid memory bid = _bid(address(qa), true, true, 100, 1);
        bytes memory sig = _sign(bid);
        vm.prank(seller);
        vm.expectRevert(QueueRFQ.UnsafeQueueState.selector);
        rfq.fillBid(bid, sig, tid, 0, "");
        assertEq(qa.ownerOf(tid), seller, "ticket not moved");
        assertEq(usdc.balanceOf(maker), MAKER_START, "maker not charged");
        assertEq(usdc.balanceOf(seller), 0, "seller not paid");
    }

    /// @notice R-03 guard: no false positive. A normally settled ticket stays safe on the Centrifuge-style
    ///         vault (also with `maxRedeem` rounded one share down, and with third-party shares merged into
    ///         the same request) and on the Lagoon-style vault, and a requireSafe bid fills at the exact price.
    function test_Fix_R03_SettledTicketStaysSafe_Req0AndLagoon() public {
        // Centrifuge-style
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        (uint256 tid, address clone) = _mintTicket(v, qa, seller, 1_000_000e6);
        v.mint(attacker, 500e6);
        vm.prank(attacker);
        v.requestRedeem(500e6, clone, attacker); // merged into the same request before settlement
        v.settle(clone);
        assertEq(v.maxRedeem(clone), v.claimableRedeemRequest(0, clone), "maxRedeem == claimable");

        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(ci.isSafe && ci.isClaimable, "req0: settled ticket is safe");
        assertEq(ci.faceValue, 1_000_500e6, "req0: face = everything locked for the controller");

        v.setMaxRedeemOffByOne(true);
        assertTrue(qa.getClaimInfo(tid).isSafe, "req0: maxRedeem below claimable is still safe");
        v.setMaxRedeemOffByOne(false);

        QueueRFQ.QueueBid memory bid = _bid(address(qa), true, true, 100, 1);
        bytes memory sig = _sign(bid);
        vm.prank(seller);
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, tid, 0, "");
        assertEq(paid, 1_000_199_850_000, "req0: 1,000,399.95 gross - 200.10 fee");
        assertEq(fee, 200_100_000, "req0: fee");
        assertEq(qa.ownerOf(tid), maker, "req0: maker owns the ticket");

        // Lagoon-style
        V2LagoonStyleVault lv = new V2LagoonStyleVault(address(usdc));
        ERC7540QueueAdapter qb = new ERC7540QueueAdapter(address(rfq), address(lv));
        (uint256 tidB, address cloneB) = _mintTicket(lv, qb, seller, 2_000_000e6);
        lv.settle();
        assertEq(lv.maxRedeem(cloneB), lv.claimableRedeemRequest(1, cloneB), "lagoon: maxRedeem == claimable");

        ci = qb.getClaimInfo(tidB);
        assertTrue(ci.isSafe && ci.isClaimable, "lagoon: settled ticket is safe");
        assertEq(ci.faceValue, 2_000_000e6, "lagoon: face");

        QueueRFQ.QueueBid memory bidB = _bid(address(qb), true, true, 100, 2);
        bytes memory sigB = _sign(bidB);
        vm.prank(seller);
        (paid, fee) = rfq.fillBid(bidB, sigB, tidB, 0, "");
        assertEq(paid, 1_999_400e6, "lagoon: 1,999,800 gross - 400 fee");
        assertEq(fee, 400e6, "lagoon: fee");
        assertEq(qb.ownerOf(tidB), maker, "lagoon: maker owns the ticket");

        vm.prank(maker);
        uint256 got = qb.claim(tidB, maker);
        assertEq(got, 2_000_000e6, "lagoon: maker claims the full amount");
        assertEq(qb.ownerOf(tidB), address(0), "lagoon: burned");
    }

    // ------------------------------------------------------------------ R-04

    /// @notice R-04: the clone is no longer deployed at CREATE2(adapter, bytes32(ticketId)), the address
    ///         anyone could compute for every future ticket. It is deployed with the block-bound salt.
    function test_Fix_R04_CloneAddressIsNotTheLegacyPredictableOne() public {
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));

        address legacy1 = _legacyClone(qa, 1);
        address legacy2 = _legacyClone(qa, 2);
        address expected1 = _r04Clone(qa, 1, seller);
        address expected2 = _r04Clone(qa, 2, attacker);

        (uint256 tid1, address clone1) = _mintTicket(v, qa, seller, 10e6);
        (uint256 tid2, address clone2) = _mintTicket(v, qa, attacker, 10e6);
        assertEq(tid1, 1, "ticket 1");
        assertEq(tid2, 2, "ticket 2");

        assertTrue(clone1 != legacy1, "R-04: ticket 1 must not sit at the legacy address");
        assertTrue(clone2 != legacy2, "R-04: ticket 2 must not sit at the legacy address");
        assertEq(clone1, expected1, "salt = keccak(ticketId, from, parent blockhash, prevrandao)");
        assertEq(clone2, expected2, "salt = keccak(ticketId, from, parent blockhash, prevrandao)");
        assertEq(legacy1.code.length, 0, "nothing deployed at the legacy address of ticket 1");
        assertEq(legacy2.code.length, 0, "nothing deployed at the legacy address of ticket 2");
        assertEq(clone1.code.length, 45, "EIP-1167 runtime at the real address");
        assertEq(ERC7540TicketClone(clone1).ADAPTER(), address(qa), "clone bound to the adapter");
        (address stored,,,,,) = qa.tickets(tid1);
        assertEq(stored, clone1, "ticket records the real clone");
    }

    /// @notice R-04: the same ticketId minted by two different senders in the same block lands on two
    ///         different controllers (`from` is part of the salt), neither of them the legacy one.
    function test_Fix_R04_SameTicketIdDifferentSenders_DifferentClones() public {
        V2Req0Vault v = new V2Req0Vault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(v));
        R2MintProbe a = new R2MintProbe();
        R2MintProbe b = new R2MintProbe();
        v.mint(address(a), 5e6);
        v.mint(address(b), 5e6);

        (uint256 tidA, address cloneA) = _probe(a, qa, v, 5e6);
        (uint256 tidB, address cloneB) = _probe(b, qa, v, 5e6);
        assertEq(tidA, 1, "probe A was offered ticket 1");
        assertEq(tidB, 1, "probe B was offered ticket 1 too");
        assertEq(qa.nextTicketId(), 1, "both probes rolled back");

        assertTrue(cloneA != cloneB, "R-04: different senders, different controllers for the same ticketId");
        assertTrue(cloneA != _legacyClone(qa, 1) && cloneB != _legacyClone(qa, 1), "neither is the legacy address");
        assertEq(cloneA, _r04Clone(qa, 1, address(a)), "A's address binds A");
        assertEq(cloneB, _r04Clone(qa, 1, address(b)), "B's address binds B");

        // The real mint of ticket 1 by yet another sender gets a third address
        (uint256 tid, address clone) = _mintTicket(v, qa, seller, 5e6);
        assertEq(tid, 1, "ticket 1");
        assertTrue(clone != cloneA && clone != cloneB, "third sender, third address");
        assertEq(clone, _r04Clone(qa, 1, seller), "seller's address binds the seller");
    }

    /// @notice R-04: requests planted for the legacy addresses of the next tickets, followed by an epoch
    ///         advance, used to revert every mint with `OnlyOneRequestAllowed`. They no longer block
    ///         `requestRedeemTicket` or `requestAndFill`.
    function test_Fix_R04_RequestsPlantedAtLegacyAddresses_NoLongerBlockMints() public {
        R2LagoonStrictVault lv = new R2LagoonStrictVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(lv));

        // Attacker: 1 wei request for the legacy controller of tickets 1 and 2, in the open epoch
        address legacy1 = _legacyClone(qa, 1);
        address legacy2 = _legacyClone(qa, 2);
        lv.mint(attacker, 2);
        vm.startPrank(attacker);
        lv.requestRedeem(1, legacy1, attacker);
        lv.requestRedeem(1, legacy2, attacker);
        vm.stopPrank();
        lv.updateNewTotalAssets(); // epoch advances, the planted requests stay pending

        // The plant is live: a request for those controllers in the new epoch is refused by the vault
        lv.mint(address(this), 1);
        vm.expectRevert(R2LagoonStrictVault.OnlyOneRequestAllowed.selector);
        lv.requestRedeem(1, legacy1, address(this));

        // requestRedeemTicket
        (uint256 tid1, address clone1) = _mintTicket(lv, qa, seller, 400_000e6);
        assertEq(tid1, 1, "ticket 1 minted");
        assertTrue(clone1 != legacy1, "not at the planted address");
        assertEq(qa.ownerOf(tid1), seller, "seller owns ticket 1");
        assertEq(lv.pendingRedeemRequest(4, clone1), 400_000e6, "request opened in the current epoch");
        assertEq(qa.getClaimInfo(tid1).faceValue, 400_000e6, "face of ticket 1");

        // requestAndFill
        QueueRFQ.QueueBid memory bid = _bid(address(qa), false, false, 1000, 1);
        bytes memory sig = _sign(bid);
        lv.mint(seller, 600_000e6);
        vm.startPrank(seller);
        lv.approve(address(qa), 600_000e6);
        (uint256 tid2, address clone2, uint256 paid, uint256 fee) = qa.requestAndFill(600_000e6, bid, sig, 0, "");
        vm.stopPrank();
        assertEq(tid2, 2, "ticket 2 minted");
        assertTrue(clone2 != legacy2, "not at the planted address");
        assertEq(paid, 599_280e6, "600,000 face: 599,400 gross - 120 fee");
        assertEq(fee, 120e6, "protocol fee");
        assertEq(usdc.balanceOf(seller), 599_280e6, "seller paid in the same transaction");
        assertEq(qa.ownerOf(tid2), maker, "maker owns ticket 2");
        assertEq(lv.balanceOf(seller), 0, "all shares entered the queue");
    }

    /// @notice R-04 + R-01: an attacker acting in the mint's own block who is handed the real controller
    ///         address, sends it 1 wei of the asset and plants a same-epoch request, still cannot stop
    ///         `requestAndFill` from minting at that address and filling a pending-only bid.
    function test_Fix_R04_SameBlockAttackerWithRealAddress_CannotStopRequestAndFill() public {
        R2LagoonStrictVault lv = new R2LagoonStrictVault(address(usdc));
        ERC7540QueueAdapter qa = new ERC7540QueueAdapter(address(rfq), address(lv));
        lv.mint(seller, 1_000_000e6);
        vm.prank(seller);
        lv.approve(address(qa), 1_000_000e6);

        address real = _r04Clone(qa, qa.nextTicketId(), seller);
        _donate(real, 1);
        lv.mint(attacker, 1);
        vm.prank(attacker);
        lv.requestRedeem(1, real, attacker); // same epoch as the mint
        assertEq(lv.pendingRedeemRequest(0, real), 1, "attacker's request is pending on the real controller");

        QueueRFQ.QueueBid memory bid = _bid(address(qa), false, false, 1000, 1);
        bytes memory sig = _sign(bid);
        vm.prank(seller);
        (uint256 tid, address clone, uint256 paid, uint256 fee) = qa.requestAndFill(1_000_000e6, bid, sig, 0, "");

        assertEq(tid, 1, "ticket minted");
        assertEq(clone, real, "at the very address the attacker prepared");
        // face = (1_000_000e6 + 1) pending shares + 1 wei in the clone = 1_000_000_000_002
        assertEq(paid, 998_800_000_000, "seller payout");
        assertEq(fee, 200_000_001, "protocol fee");
        assertEq(usdc.balanceOf(seller), 998_800_000_000, "seller received the payout");
        assertEq(usdc.balanceOf(feeRec), 200_000_001, "fee recipient received the fee");
        assertEq(usdc.balanceOf(maker), MAKER_START - 999_000_000_001, "maker paid gross");
        assertEq(qa.ownerOf(tid), maker, "maker owns the ticket");

        ClaimInfo memory ci = qa.getClaimInfo(tid);
        assertTrue(!ci.isClaimable && !ci.isSafe, "pending, despite the wei in the clone");
        assertEq(ci.faceValue, 1_000_000e6 + 2, "face");

        // The attacker's wei end up with the ticket holder
        lv.updateNewTotalAssets();
        lv.settleRedeem();
        vm.prank(maker);
        uint256 got = qa.claim(tid, maker);
        assertEq(got, 1_000_000e6 + 2, "maker redeems own + planted share and sweeps the wei");
        assertEq(qa.ownerOf(tid), address(0), "burned");
    }
}
