// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Normalized read-only metadata for a pending exit-queue / async redemption ticket.
struct ClaimInfo {
    address owner;          // Address holding transfer authority over the ticket
    address payoutToken;    // Canonical ERC-20 underlying payout asset (e.g. WETH, USDC)
    uint256 faceValue;      // Exact locked claim face value (or preview assets for pending ERC-7540)
    uint256 queuePosition;  // Monotonic queue ID or settlement timestamp checked against bid.maxQueuePos
    bool isSafe;            // Protocol safety flag (e.g. Lido not in bunker mode and not paused, or finalized NAV)
    bool isClaimable;       // True once ready to claim 1:1 from underlying queue
    bool isClaimed;         // True if already claimed / invalidated (always rejected by QueueRFQ)
}

/// @notice Minimal adapter interface unifying Lido unstETH, ether.fi NFTs, and ERC-7540 clones.
interface IQueueAdapter {
    function getClaimInfo(uint256 ticketId) external view returns (ClaimInfo memory info);

    /// @dev MUST restrict caller strictly to the immutable QueueRFQ singleton.
    function transferClaim(uint256 ticketId, address from, address to) external;
}
