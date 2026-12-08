// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IQueueAdapter, ClaimInfo} from "../interfaces/IQueueAdapter.sol";
import {IERC20Minimal, SafeTransferLib} from "../interfaces/IERC20Minimal.sol";
import {QueueRFQ} from "../QueueRFQ.sol";

/// @notice Verified Maple V2 Syrup Pool interface (`syrupUSDC`, `syrupUSDT`, `syrupUSDG`).
interface IMapleSyrupPool is IERC20Minimal {
    function asset() external view returns (address);
    function manager() external view returns (address);
    function requestRedeem(uint256 shares_, address owner_) external returns (uint256 escrowedShares_);
    function redeem(uint256 shares_, address receiver_, address owner_) external returns (uint256 assets_);
    function maxRedeem(address owner_) external view returns (uint256 maxShares_);
    function convertToAssets(uint256 shares_) external view returns (uint256 assets_);
    function convertToExitAssets(uint256 shares_) external view returns (uint256 assets_);
    function unrealizedLosses() external view returns (uint256 unrealizedLosses_);
}

/// @notice Verified Maple V2 PoolManager interface.
interface IMaplePoolManager {
    function withdrawalManager() external view returns (address);
    function globals() external view returns (address);
    function active() external view returns (bool);
}

/// @notice Verified Maple V2 MapleWithdrawalManager (FIFO queue + automatic push payout).
interface IMapleWithdrawalManager {
    function pool() external view returns (address);
    function globals() external view returns (address);
    function queue() external view returns (uint128 nextRequestId, uint128 lastRequestId);
    function requestIds(address owner_) external view returns (uint256 requestId_);
    function requests(uint256 requestId_) external view returns (address owner_, uint256 shares_);
    function manualSharesAvailable(address owner_) external view returns (uint256);
    function isManualWithdrawal(address owner_) external view returns (bool);
}

/// @notice Verified Maple V2 Globals pause interface.
interface IMapleGlobals {
    function protocolPaused() external view returns (bool);
    function isFunctionPaused(bytes4 functionSig_) external view returns (bool);
}

/// @title MapleSyrupTicketClone
/// @notice Per-ticket EIP-1167 minimal proxy that acts as the isolated `owner_` inside Maple's
///         FIFO `MapleWithdrawalManager` queue.
/// @dev SECURITY:
///      - Intentionally exposes NO `removeShares` / `removeSharesById` and grants NO ERC-20
///        allowances, so neither the original seller nor any third party can cancel a ticket or
///        attach foreign requests to a clone (`MaplePool._requestRedeem` requires `msg.sender == owner_`
///        or allowance; `MapleWithdrawalManager.removeSharesById` requires `msg.sender == request_.owner`).
///      - Supports both normal Maple push payouts (`sweep` of underlying `USDC`/`USDT`/`USDG`),
///        Pool-Delegate manual-withdrawal mode (`execManualRedeem`), and recovery of shares forcibly
///        ejected via `onlyRedeemer` `removeRequest` (`sweep` of `pool` share token).
///      - Uses `SafeTransferLib` throughout to handle non-standard ERC-20s such as `USDT`.
contract MapleSyrupTicketClone {
    using SafeTransferLib for address;

    address public immutable ADAPTER;

    error OnlyAdapter();

    constructor(address adapter_) {
        ADAPTER = adapter_;
    }

    modifier onlyAdapter() {
        if (msg.sender != ADAPTER) revert OnlyAdapter();
        _;
    }

    /// @notice Submit a non-cancelable 2-arg Maple V2 `requestRedeem(shares, address(this))`.
    function execRequestRedeem(address pool, uint256 shares) external onlyAdapter returns (uint256 escrowed) {
        escrowed = IMapleSyrupPool(pool).requestRedeem(shares, address(this));
    }

    /// @notice Redeem `manualSharesAvailable` if a Pool Delegate set `isManualWithdrawal[clone] = true`.
    function execManualRedeem(address pool, uint256 shares, address receiver)
        external
        onlyAdapter
        returns (uint256 assets)
    {
        assets = IMapleSyrupPool(pool).redeem(shares, receiver, address(this));
    }

    /// @notice Sweep pushed underlying (`USDC`/`USDT`/`USDG`) or returned pool shares to `receiver`.
    function sweep(address token, address receiver) external onlyAdapter returns (uint256 amount) {
        amount = IERC20Minimal(token).balanceOf(address(this));
        if (amount != 0) token.safeTransfer(receiver, amount);
    }
}

/// @title MapleSyrupAdapter
/// @notice Non-cancelable, zero-TVL Ingot `IQueueAdapter` wrapping Maple V2 Syrup Pools
///         (`syrupUSDC`, `syrupUSDT`, `syrupUSDG` — FIFO push-payout withdrawal queues).
/// @dev Audit v2 protections applied throughout:
///      - N-10: Dedicated 2-arg `requestRedeem(uint256, address)` + automatic push-payout sweep.
///      - N-01: Handles partial & full pushed underlying balances + post-redeem sweep.
///      - R-01: Direct token dust sent to a pending clone cannot flip `isClaimable = true`.
///      - R-02: Ticket burns ONLY once queued shares, manual shares, pushed assets, and returned shares are all 0.
///      - M-05: EIP-1153 `nonReentrant` and `claimLock` guard against cross-function & read-only reentrancy.
///      - Credit-impairment safety: values pending shares with `min(convertToExitAssets, convertToAssets)`
///        and sets `isSafe = false` whenever `unrealizedLosses() > 0`, `!poolManager.active()`,
///        `protocolPaused()`, or `withdrawalManager` has been rotated since ticket creation.
///        Note: pending Maple shares settle at the `convertToExitAssets` rate when the keeper runs
///        `processRedemptions`, so `isSafe = true` indicates current healthy pool state (like Lido non-bunker),
///        not a pre-locked exchange rate.
contract MapleSyrupAdapter is IQueueAdapter {
    using SafeTransferLib for address;

    /// @dev Transient storage slots (EIP-1153).
    bytes32 private constant LOCK_SLOT =
        0x48a2b1c0e4f91b3a6d5c8e2f1098a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e101;
    bytes32 private constant CLAIM_LOCK_SLOT =
        0x48a2b1c0e4f91b3a6d5c8e2f1098a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e102;

    bytes4 private constant PROCESS_REDEMPTIONS_SIG = bytes4(keccak256("processRedemptions(uint256)"));

    struct TicketMeta {
        address clone;
        address withdrawalManager; // Pinned at mint so WM upgrades cannot strand existing tickets
        uint128 wmRequestId;       // Exact Maple FIFO queue position (used as `queuePosition`)
        uint256 initialShares;     // Escrowed shares confirmed on creation
        bool fullyClaimed;
    }

    address public immutable queueRFQ;
    address public immutable pool;
    address public immutable asset;
    address public immutable cloneImpl;

    uint256 public nextTicketId = 1;
    mapping(uint256 ticketId => TicketMeta) public tickets;
    mapping(uint256 ticketId => address) public ownerOf;
    mapping(address owner => uint256) public balanceOf;
    mapping(uint256 ticketId => address) public getApproved;

    event TicketMinted(
        uint256 indexed ticketId,
        address indexed owner,
        address clone,
        address withdrawalManager,
        uint128 wmRequestId,
        uint256 shares
    );
    event TicketTransferred(uint256 indexed ticketId, address indexed from, address indexed to);
    event TicketApproved(uint256 indexed ticketId, address indexed approved);
    event TicketClaimed(
        uint256 indexed ticketId,
        address indexed receiver,
        uint256 manualSharesRedeemed,
        uint256 assetsOut,
        bool finalClaim
    );
    event ReturnedSharesClaimed(
        uint256 indexed ticketId,
        address indexed receiver,
        uint256 sharesOut,
        uint256 assetsOut,
        bool finalClaim
    );

    error ZeroAddress();
    error ZeroAmount();
    error OnlyQueueRFQ();
    error NotAuthorized();
    error AlreadyClaimed();
    error NotClaimable();
    error CloneDeployFailed();
    error InvalidMaplePool();
    error RequestMismatch();
    error Reentrancy();
    error ReentrantClaimView();
    error AdapterMismatch();

    modifier nonReentrant() {
        uint256 locked;
        assembly ("memory-safe") {
            locked := tload(LOCK_SLOT)
        }
        if (locked != 0) revert Reentrancy();
        assembly ("memory-safe") {
            tstore(LOCK_SLOT, 1)
        }
        _;
        assembly ("memory-safe") {
            tstore(LOCK_SLOT, 0)
        }
    }

    modifier claimLock() {
        assembly ("memory-safe") {
            tstore(CLAIM_LOCK_SLOT, 1)
        }
        _;
        assembly ("memory-safe") {
            tstore(CLAIM_LOCK_SLOT, 0)
        }
    }

    modifier notInClaim() {
        uint256 active;
        assembly ("memory-safe") {
            active := tload(CLAIM_LOCK_SLOT)
        }
        if (active != 0) revert ReentrantClaimView();
        _;
    }

    constructor(address _queueRFQ, address _pool) {
        if (_queueRFQ == address(0) || _pool == address(0)) revert ZeroAddress();
        address _asset = IMapleSyrupPool(_pool).asset();
        address _mgr = IMapleSyrupPool(_pool).manager();
        if (_asset == address(0) || _mgr == address(0)) revert InvalidMaplePool();
        address _wm = IMaplePoolManager(_mgr).withdrawalManager();
        if (_wm == address(0) || IMapleWithdrawalManager(_wm).pool() != _pool) revert InvalidMaplePool();

        queueRFQ = _queueRFQ;
        pool = _pool;
        asset = _asset;
        cloneImpl = address(new MapleSyrupTicketClone(address(this)));
    }

    // ───────────────────────── Ticket Mint & 1-TX Exit ─────────────────────────

    /// @notice Lock `shares` of the Maple Syrup pool into an isolated, non-cancelable FIFO withdrawal ticket.
    function mintTicket(uint256 shares, address ticketReceiver)
        external
        nonReentrant
        returns (uint256 ticketId)
    {
        if (shares == 0) revert ZeroAmount();
        if (ticketReceiver == address(0)) revert ZeroAddress();
        ticketId = _mintTicket(msg.sender, ticketReceiver, shares);
    }

    /// @notice 1-TX instant exit: lock `shares` (`syrupUSDC`/`syrupUSDT`/`syrupUSDG`) and atomically
    ///         fill a maker's signed bid via `QueueRFQ`, sending underlying payout directly to `msg.sender`.
    function requestAndFill(
        uint256 shares,
        QueueRFQ.QueueBid calldata bid,
        bytes calldata signature,
        uint256 minSellerPayout,
        bytes calldata makerData
    ) external nonReentrant returns (uint256 ticketId, uint256 sellerPayout, uint256 fee) {
        if (shares == 0) revert ZeroAmount();
        if (bid.adapter != address(this)) revert AdapterMismatch();
        ticketId = _mintTicket(msg.sender, address(this), shares);
        (sellerPayout, fee) =
            QueueRFQ(queueRFQ).fillBidTo(bid, signature, ticketId, minSellerPayout, msg.sender, makerData);
    }

    // ───────────────────────── Minimal Ticket Ownership ────────────────────────

    function approve(address to, uint256 ticketId) external notInClaim {
        if (ownerOf[ticketId] != msg.sender) revert NotAuthorized();
        getApproved[ticketId] = to;
        emit TicketApproved(ticketId, to);
    }

    function transferFrom(address from, address to, uint256 ticketId) external notInClaim {
        if (to == address(0)) revert ZeroAddress();
        if (ownerOf[ticketId] != from) revert NotAuthorized();
        if (msg.sender != from && msg.sender != getApproved[ticketId]) revert NotAuthorized();
        _transferTicket(from, to, ticketId);
    }

    // ────────────────────────── Claim & Share Recovery ─────────────────────────

    /// @notice Claim settled underlying (`USDC`/`USDT`/`USDG`) pushed to the ticket clone by Maple's
    ///         `processRedemptions`, and/or redeem `manualSharesAvailable` if manual withdrawal is set.
    /// @dev Supports partial settlement: sweeps whatever has arrived and only burns the ticket once
    ///      queued shares, manual shares, pushed assets, and returned pool shares all read 0.
    function claim(uint256 ticketId, address receiver)
        external
        nonReentrant
        claimLock
        returns (uint256 assets)
    {
        if (receiver == address(0)) revert ZeroAddress();
        address owner = ownerOf[ticketId];
        if (owner != msg.sender) revert NotAuthorized();
        TicketMeta storage t = tickets[ticketId];
        if (t.fullyClaimed) revert AlreadyClaimed();

        uint256 manualShares = IMapleWithdrawalManager(t.withdrawalManager).manualSharesAvailable(t.clone);
        uint256 manualRedeemed = 0;
        if (manualShares != 0) {
            try MapleSyrupTicketClone(t.clone).execManualRedeem(pool, manualShares, receiver) returns (
                uint256 out
            ) {
                assets = out;
                manualRedeemed = manualShares;
            } catch {
                // Fall back to pool.maxRedeem if rounding or partial liquidity caps the claim,
                // without blocking sweeping any underlying already pushed to the clone.
                uint256 maxSh = IMapleSyrupPool(pool).maxRedeem(t.clone);
                if (maxSh != 0 && maxSh < manualShares) {
                    try MapleSyrupTicketClone(t.clone).execManualRedeem(pool, maxSh, receiver) returns (
                        uint256 out2
                    ) {
                        assets = out2;
                        manualRedeemed = maxSh;
                    } catch {}
                }
            }
        }

        // Sweep any underlying pushed by Maple's automatic FIFO settlement (including post-redeem balance).
        uint256 bal = IERC20Minimal(asset).balanceOf(t.clone);
        if (bal != 0) {
            assets += MapleSyrupTicketClone(t.clone).sweep(asset, receiver);
        }
        if (assets == 0 && manualRedeemed == 0) revert NotClaimable();

        bool finalClaim = _maybeBurn(ticketId, owner, t);
        // Protected by EIP-1153 nonReentrant lock
        // forge-lint: disable-next-line(reentrancy-events)
        emit TicketClaimed(ticketId, receiver, manualRedeemed, assets, finalClaim);
    }

    /// @notice Recover Maple pool shares returned to the clone (e.g. if Maple's `onlyRedeemer` called
    ///         `MapleWithdrawalManager.removeRequest`). Also sweeps any pushed underlying.
    function claimReturnedShares(uint256 ticketId, address receiver)
        external
        nonReentrant
        claimLock
        returns (uint256 sharesOut, uint256 assetsOut)
    {
        if (receiver == address(0)) revert ZeroAddress();
        address owner = ownerOf[ticketId];
        if (owner != msg.sender) revert NotAuthorized();
        TicketMeta storage t = tickets[ticketId];
        if (t.fullyClaimed) revert AlreadyClaimed();

        sharesOut = MapleSyrupTicketClone(t.clone).sweep(pool, receiver);
        assetsOut = MapleSyrupTicketClone(t.clone).sweep(asset, receiver);
        if (sharesOut == 0 && assetsOut == 0) revert NotClaimable();

        bool finalClaim = _maybeBurn(ticketId, owner, t);
        // Protected by EIP-1153 nonReentrant lock
        // forge-lint: disable-next-line(reentrancy-events)
        emit ReturnedSharesClaimed(ticketId, receiver, sharesOut, assetsOut, finalClaim);
    }

    // ────────────────────────────── IQueueAdapter ──────────────────────────────

    /// @inheritdoc IQueueAdapter
    function getClaimInfo(uint256 ticketId) external view notInClaim returns (ClaimInfo memory info) {
        TicketMeta memory t = tickets[ticketId];
        if (t.clone == address(0) || t.fullyClaimed) {
            return ClaimInfo(address(0), address(0), 0, 0, false, false, true);
        }

        (address reqOwner, uint256 rawQueued) = IMapleWithdrawalManager(t.withdrawalManager).requests(t.wmRequestId);
        uint256 queuedShares = reqOwner == t.clone ? rawQueued : 0;
        if (queuedShares > t.initialShares) queuedShares = t.initialShares;

        uint256 manualShares = IMapleWithdrawalManager(t.withdrawalManager).manualSharesAvailable(t.clone);
        if (manualShares > t.initialShares - queuedShares) {
            manualShares = t.initialShares - queuedShares;
        }

        uint256 pushedAssets = IERC20Minimal(asset).balanceOf(t.clone);
        uint256 returnedShares = IERC20Minimal(pool).balanceOf(t.clone);
        uint256 activeShares = queuedShares + manualShares;

        // Value queued + manual shares conservatively: min(convertToExitAssets, convertToAssets).
        // Returned shares (from `onlyRedeemer` removeRequest or donations) are excluded from RFQ faceValue.
        uint256 shareAssets = 0;
        if (activeShares != 0) {
            uint256 exitAssets = IMapleSyrupPool(pool).convertToExitAssets(activeShares);
            uint256 liveAssets = IMapleSyrupPool(pool).convertToAssets(activeShares);
            shareAssets = exitAssets < liveAssets ? exitAssets : liveAssets;
        }

        // R-01: dust pushed directly to a pending clone never marks the ticket claimable.
        bool isClaimable = manualShares != 0 || (pushedAssets != 0 && queuedShares == 0);
        bool fullySettledCash = activeShares == 0 && pushedAssets != 0;
        bool healthy = fullySettledCash || (activeShares != 0 && _isPoolHealthy(t.withdrawalManager));
        bool isClaimed = activeShares == 0 && pushedAssets == 0 && returnedShares == 0;

        info = ClaimInfo({
            owner: ownerOf[ticketId],
            payoutToken: asset,
            faceValue: shareAssets + pushedAssets,
            queuePosition: uint256(t.wmRequestId),
            isSafe: healthy,
            isClaimable: isClaimable,
            isClaimed: isClaimed
        });
    }

    /// @inheritdoc IQueueAdapter
    function transferClaim(uint256 ticketId, address from, address to) external notInClaim {
        if (msg.sender != queueRFQ) revert OnlyQueueRFQ();
        if (ownerOf[ticketId] != from) revert NotAuthorized();
        if (to == address(0)) revert ZeroAddress();
        _transferTicket(from, to, ticketId);
    }

    // ─────────────────────────────── Internals ─────────────────────────────────

    function _mintTicket(address from, address ticketReceiver, uint256 shares)
        internal
        returns (uint256 ticketId)
    {
        address mgr = IMapleSyrupPool(pool).manager();
        address wm = IMaplePoolManager(mgr).withdrawalManager();
        if (wm == address(0) || IMapleWithdrawalManager(wm).pool() != pool) revert InvalidMaplePool();

        ticketId = nextTicketId++;
        // Salt incorporates recent block entropy to prevent pre-funding griefing before clone deploy.
        // forge-lint: disable-next-line(weak-prng)
        bytes32 salt = keccak256(abi.encode(ticketId, from, blockhash(block.number - 1), block.prevrandao));
        address clone = _deployClone(cloneImpl, salt);

        uint256 beforeBal = IERC20Minimal(pool).balanceOf(clone);
        pool.safeTransferFrom(from, clone, shares);
        uint256 received = IERC20Minimal(pool).balanceOf(clone) - beforeBal;
        if (received == 0) revert ZeroAmount();

        uint256 escrowed = MapleSyrupTicketClone(clone).execRequestRedeem(pool, received);
        if (escrowed == 0 || escrowed != received) revert RequestMismatch();

        uint256 reqId = IMapleWithdrawalManager(wm).requestIds(clone);
        if (reqId == 0 || reqId > type(uint128).max) revert RequestMismatch();
        (address reqOwner, uint256 reqShares) = IMapleWithdrawalManager(wm).requests(reqId);
        if (reqOwner != clone || reqShares != escrowed) revert RequestMismatch();

        tickets[ticketId] = TicketMeta({
            clone: clone,
            withdrawalManager: wm,
            wmRequestId: uint128(reqId),
            initialShares: escrowed,
            fullyClaimed: false
        });
        ownerOf[ticketId] = ticketReceiver;
        unchecked {
            ++balanceOf[ticketReceiver];
        }

        // Protected by EIP-1153 nonReentrant lock
        // forge-lint: disable-next-line(reentrancy-events)
        emit TicketMinted(ticketId, ticketReceiver, clone, wm, uint128(reqId), escrowed);
        // forge-lint: disable-next-line(reentrancy-events)
        emit TicketTransferred(ticketId, address(0), ticketReceiver);
    }

    function _maybeBurn(uint256 ticketId, address owner, TicketMeta storage t) internal returns (bool finalClaim) {
        (address reqOwner, uint256 rawQueued) = IMapleWithdrawalManager(t.withdrawalManager).requests(t.wmRequestId);
        uint256 remQueued = reqOwner == t.clone ? rawQueued : 0;
        uint256 remManual = IMapleWithdrawalManager(t.withdrawalManager).manualSharesAvailable(t.clone);
        uint256 remAssets = IERC20Minimal(asset).balanceOf(t.clone);
        uint256 remShares = IERC20Minimal(pool).balanceOf(t.clone);

        finalClaim = (remQueued == 0 && remManual == 0 && remAssets == 0 && remShares == 0);
        if (finalClaim) {
            t.fullyClaimed = true;
            delete getApproved[ticketId];
            // forge-lint: disable-next-line(missing-events-access-control)
            delete ownerOf[ticketId];
            unchecked {
                --balanceOf[owner];
            }
            // forge-lint: disable-next-line(reentrancy-events)
            emit TicketTransferred(ticketId, owner, address(0));
        }
    }

    function _transferTicket(address from, address to, uint256 ticketId) internal {
        delete getApproved[ticketId];
        ownerOf[ticketId] = to;
        unchecked {
            --balanceOf[from];
            ++balanceOf[to];
        }
        emit TicketTransferred(ticketId, from, to);
    }

    function _isPoolHealthy(address ticketWm) internal view returns (bool) {
        address mgr = IMapleSyrupPool(pool).manager();
        if (mgr == address(0)) return false;
        if (!IMaplePoolManager(mgr).active()) return false;
        if (IMaplePoolManager(mgr).withdrawalManager() != ticketWm) return false;
        if (IMapleSyrupPool(pool).unrealizedLosses() != 0) return false;

        address g = IMaplePoolManager(mgr).globals();
        if (g != address(0)) {
            (bool okP, bool isPaused) = _staticBool(g, abi.encodeCall(IMapleGlobals.protocolPaused, ()));
            if (!okP || isPaused) return false;

            (bool okF, bool fnPaused) =
                _staticBool(g, abi.encodeCall(IMapleGlobals.isFunctionPaused, (PROCESS_REDEMPTIONS_SIG)));
            if (okF && fnPaused) return false;
        }
        return true;
    }

    /// @dev Bounded-returndata boolean staticcall (50k gas, copies at most 32 bytes — immune to return bombs).
    function _staticBool(address target, bytes memory cd) internal view returns (bool ok, bool val) {
        assembly ("memory-safe") {
            let success := staticcall(50000, target, add(cd, 0x20), mload(cd), 0x00, 0x20)
            if and(success, eq(returndatasize(), 0x20)) {
                let word := mload(0x00)
                if lt(word, 2) {
                    ok := 1
                    val := word
                }
            }
        }
    }

    /// @dev Standard EIP-1167 minimal proxy deployed via CREATE2.
    function _deployClone(address impl, bytes32 salt) internal returns (address instance) {
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, 0x3d602d80600a3d3981f3363d3d373d3d3d363d73000000000000000000000000)
            mstore(add(ptr, 0x14), shl(0x60, impl))
            mstore(add(ptr, 0x28), 0x5af43d82803e903d91602b57fd5bf30000000000000000000000000000000000)
            instance := create2(0, ptr, 0x37, salt)
        }
        if (instance == address(0)) revert CloneDeployFailed();
    }
}

/// @title MapleSyrupAdapterFactory
/// @notice Permissionless CREATE2 factory deploying one canonical `MapleSyrupAdapter` per Maple V2
///         Syrup pool (`syrupUSDC`, `syrupUSDT`, `syrupUSDG`, etc.).
contract MapleSyrupAdapterFactory {
    address public immutable queueRFQ;
    mapping(address pool => address adapter) public adapterFor;

    event AdapterCreated(address indexed pool, address indexed asset, address adapter);

    error ZeroAddress();
    error AdapterExists();

    constructor(address _queueRFQ) {
        if (_queueRFQ == address(0)) revert ZeroAddress();
        queueRFQ = _queueRFQ;
    }

    function createAdapter(address pool) external returns (address adapter) {
        if (pool == address(0)) revert ZeroAddress();
        if (adapterFor[pool] != address(0)) revert AdapterExists();

        bytes32 salt = keccak256(abi.encode(queueRFQ, pool));
        adapter = address(new MapleSyrupAdapter{salt: salt}(queueRFQ, pool));
        adapterFor[pool] = adapter;
        emit AdapterCreated(pool, IMapleSyrupPool(pool).asset(), adapter);
    }
}
