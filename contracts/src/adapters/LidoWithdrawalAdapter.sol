// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20Minimal, SafeTransferLib} from "../interfaces/IERC20Minimal.sol";
import {ClaimInfo, IQueueAdapter} from "../interfaces/IQueueAdapter.sol";
import {QueueRFQ} from "../QueueRFQ.sol";

interface IStETHRate {
    function getPooledEthByShares(uint256 _sharesAmount) external view returns (uint256);
}

interface ILidoWithdrawalQueue {
    struct WithdrawalRequestStatus {
        uint256 amountOfStETH;
        uint256 amountOfShares;
        address owner;
        uint256 timestamp;
        bool isFinalized;
        bool isClaimed;
    }

    function getWithdrawalStatus(uint256[] calldata _requestIds)
        external
        view
        returns (WithdrawalRequestStatus[] memory statuses);
    function isBunkerModeActive() external view returns (bool);
    function isPaused() external view returns (bool);
    function getLastCheckpointIndex() external view returns (uint256);
    function findCheckpointHints(uint256[] calldata _requestIds, uint256 _firstIndex, uint256 _lastIndex)
        external
        view
        returns (uint256[] memory hintIds);
    function getClaimableEther(uint256[] calldata _requestIds, uint256[] calldata _hints)
        external
        view
        returns (uint256[] memory claimableEthValues);
    function ownerOf(uint256 _requestId) external view returns (address);
    function transferFrom(address _from, address _to, uint256 _requestId) external;
    function requestWithdrawals(uint256[] calldata _amounts, address _owner)
        external
        returns (uint256[] memory requestIds);
    function requestWithdrawalsWstETH(uint256[] calldata _amounts, address _owner)
        external
        returns (uint256[] memory requestIds);
}

/// @title LidoWithdrawalAdapter
/// @notice Connects Lido's WithdrawalQueueERC721 (`unstETH`) to QueueRFQ for:
///         (1) Secondary instant exit of already-queued `unstETH` NFTs,
///         (2) 1-TX pre-queue instant exit (`stETH` / `wstETH` -> `unstETH` -> instant WETH), and
///         (3) 1-TX chunked whale exits (`requestAndFillStETHBatch` for > 1,000 stETH).
/// @dev Hardening (M-01): for unfinalized requests, caps `faceValue` at
///      `min(amountOfStETH, stETH.getPooledEthByShares(amountOfShares))` so makers cannot
///      overpay stale pre-slash balances after a negative Lido rebase.
contract LidoWithdrawalAdapter is IQueueAdapter {
    using SafeTransferLib for address;

    /// @notice Lido WithdrawalQueue maximum single request size (1,000 stETH).
    uint256 public constant MAX_STETH_PER_REQUEST = 1_000 ether;
    /// @notice Lido WithdrawalQueue minimum single request size (100 wei).
    uint256 public constant MIN_STETH_PER_REQUEST = 100;
    /// @notice Maximum chunk count per batch tx (20,000 stETH cap) to bound block gas.
    uint256 public constant MAX_BATCH_CHUNKS = 20;

    bytes32 private constant WRAPPER_LOCK_SLOT =
        0x91e6b4f3a8d2c7104e5b3f881a0c9d4e7f2b6a1503c8d4e1f9a2b3c4d5e6f704;

    address public immutable queueRFQ;
    ILidoWithdrawalQueue public immutable lidoQueue;
    address public immutable weth;
    address public immutable stETH;
    address public immutable wstETH;

    error ZeroAddress();
    error OnlyQueueRFQ();
    error ZeroAmount();
    error AmountTooSmall();
    error AdapterMismatch();
    error BatchSlippageExceeded();
    error BatchTooLarge();
    error Reentrancy();

    modifier nonReentrantWrapper() {
        uint256 locked;
        assembly ("memory-safe") {
            locked := tload(WRAPPER_LOCK_SLOT)
        }
        if (locked != 0) revert Reentrancy();
        assembly ("memory-safe") {
            tstore(WRAPPER_LOCK_SLOT, 1)
        }
        _;
        assembly ("memory-safe") {
            tstore(WRAPPER_LOCK_SLOT, 0)
        }
    }

    constructor(address _queueRFQ, address _lidoQueue, address _weth, address _stETH, address _wstETH) {
        if (
            _queueRFQ == address(0) || _lidoQueue == address(0) || _weth == address(0) || _stETH == address(0)
                || _wstETH == address(0)
        ) {
            revert ZeroAddress();
        }
        queueRFQ = _queueRFQ;
        lidoQueue = ILidoWithdrawalQueue(_lidoQueue);
        weth = _weth;
        stETH = _stETH;
        wstETH = _wstETH;
    }

    function getClaimInfo(uint256 ticketId) external view returns (ClaimInfo memory info) {
        uint256[] memory ids = new uint256[](1);
        ids[0] = ticketId;
        ILidoWithdrawalQueue.WithdrawalRequestStatus memory s = lidoQueue.getWithdrawalStatus(ids)[0];

        uint256 face = s.amountOfStETH;
        // M-01: protect maker against negative rebase / slashing while request is unfinalized
        if (!s.isFinalized && !s.isClaimed) {
            uint256 shareValue = IStETHRate(stETH).getPooledEthByShares(s.amountOfShares);
            if (shareValue < face) face = shareValue;
        } else if (s.isFinalized && !s.isClaimed) {
            // N-02: a batch finalized below 1:1 pays `shares * maxShareRate`, fixed at its checkpoint.
            //       `amountOfStETH` stays nominal, so ask the queue what it will actually pay.
            uint256 lastCp = lidoQueue.getLastCheckpointIndex();
            if (lastCp != 0) {
                uint256[] memory hints = lidoQueue.findCheckpointHints(ids, 1, lastCp);
                uint256 claimable = lidoQueue.getClaimableEther(ids, hints)[0];
                if (claimable < face) face = claimable;
            }
        }

        info = ClaimInfo({
            owner: s.isClaimed ? address(0) : lidoQueue.ownerOf(ticketId),
            payoutToken: weth,
            faceValue: face,
            queuePosition: ticketId,
            // R-06: a paused queue cannot finalize anything, so it is unsafe in the same way bunker mode is
            isSafe: !lidoQueue.isBunkerModeActive() && !lidoQueue.isPaused(),
            isClaimable: s.isFinalized,
            isClaimed: s.isClaimed
        });
    }

    function transferClaim(uint256 ticketId, address from, address to) external {
        if (msg.sender != queueRFQ) revert OnlyQueueRFQ();
        lidoQueue.transferFrom(from, to, ticketId);
    }

    /// @notice 1-TX pre-queue instant exit for up to 1,000 stETH (handles 1-3 wei share rounding).
    function requestAndFillStETH(
        uint256 stETHAmount,
        QueueRFQ.QueueBid calldata bid,
        bytes calldata signature,
        uint256 minSellerPayout,
        bytes calldata makerData
    ) external nonReentrantWrapper returns (uint256 requestId, uint256 sellerPayout, uint256 fee) {
        if (stETHAmount == 0) revert ZeroAmount();
        if (bid.adapter != address(this)) revert AdapterMismatch();
        uint256 balBefore = IERC20Minimal(stETH).balanceOf(address(this));
        stETH.safeTransferFrom(msg.sender, address(this), stETHAmount);
        uint256 received = IERC20Minimal(stETH).balanceOf(address(this)) - balBefore;
        if (received < MIN_STETH_PER_REQUEST) revert AmountTooSmall();
        stETH.safeApprove(address(lidoQueue), received);

        uint256[] memory amounts = new uint256[](1);
        amounts[0] = received;
        requestId = lidoQueue.requestWithdrawals(amounts, address(this))[0];

        (sellerPayout, fee) =
            QueueRFQ(queueRFQ).fillBidTo(bid, signature, requestId, minSellerPayout, msg.sender, makerData);
    }

    /// @notice 1-TX whale exit automatically splitting > 1,000 stETH into Lido-compliant chunks.
    function requestAndFillStETHBatch(
        uint256 stETHAmount,
        QueueRFQ.QueueBid calldata bid,
        bytes calldata signature,
        uint256 minTotalPayout,
        bytes calldata makerData
    ) external nonReentrantWrapper returns (uint256[] memory requestIds, uint256 totalSellerPayout, uint256 totalFee) {
        if (stETHAmount == 0) revert ZeroAmount();
        if (bid.adapter != address(this)) revert AdapterMismatch();

        uint256 balBefore = IERC20Minimal(stETH).balanceOf(address(this));
        stETH.safeTransferFrom(msg.sender, address(this), stETHAmount);
        uint256 received = IERC20Minimal(stETH).balanceOf(address(this)) - balBefore;
        if (received < MIN_STETH_PER_REQUEST) revert AmountTooSmall();

        uint256 nFull = received / MAX_STETH_PER_REQUEST;
        uint256 rem = received % MAX_STETH_PER_REQUEST;
        // Avoid trailing dust < MIN_STETH_PER_REQUEST by refunding it back to caller
        uint256 nChunks = rem >= MIN_STETH_PER_REQUEST ? nFull + 1 : nFull;
        if (nChunks > MAX_BATCH_CHUNKS) revert BatchTooLarge();
        uint256[] memory amounts = new uint256[](nChunks);
        uint256 queuedTotal = 0;
        for (uint256 i = 0; i < nFull; i++) {
            amounts[i] = MAX_STETH_PER_REQUEST;
            queuedTotal += MAX_STETH_PER_REQUEST;
        }
        if (rem >= MIN_STETH_PER_REQUEST) {
            amounts[nFull] = rem;
            queuedTotal += rem;
        }

        stETH.safeApprove(address(lidoQueue), queuedTotal);
        requestIds = lidoQueue.requestWithdrawals(amounts, address(this));

        for (uint256 i = 0; i < requestIds.length; i++) {
            (uint256 paid, uint256 f) =
                QueueRFQ(queueRFQ).fillBidTo(bid, signature, requestIds[i], 0, msg.sender, makerData);
            totalSellerPayout += paid;
            totalFee += f;
        }
        if (totalSellerPayout < minTotalPayout) revert BatchSlippageExceeded();
        if (received > queuedTotal) {
            stETH.safeTransfer(msg.sender, received - queuedTotal);
        }
    }

    /// @notice 1-TX pre-queue instant exit for `wstETH` (aggregator-compatible single atomic swap).
    function requestAndFillWstETH(
        uint256 wstETHAmount,
        QueueRFQ.QueueBid calldata bid,
        bytes calldata signature,
        uint256 minSellerPayout,
        bytes calldata makerData
    ) external nonReentrantWrapper returns (uint256 requestId, uint256 sellerPayout, uint256 fee) {
        if (wstETHAmount == 0) revert ZeroAmount();
        if (bid.adapter != address(this)) revert AdapterMismatch();
        uint256 balBefore = IERC20Minimal(wstETH).balanceOf(address(this));
        wstETH.safeTransferFrom(msg.sender, address(this), wstETHAmount);
        uint256 received = IERC20Minimal(wstETH).balanceOf(address(this)) - balBefore;
        if (received < MIN_STETH_PER_REQUEST) revert AmountTooSmall();
        wstETH.safeApprove(address(lidoQueue), received);

        uint256[] memory amounts = new uint256[](1);
        amounts[0] = received;
        requestId = lidoQueue.requestWithdrawalsWstETH(amounts, address(this))[0];

        (sellerPayout, fee) =
            QueueRFQ(queueRFQ).fillBidTo(bid, signature, requestId, minSellerPayout, msg.sender, makerData);
    }
}
