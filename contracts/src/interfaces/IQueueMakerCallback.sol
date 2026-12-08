// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice EIP-1271 smart-contract signature validation interface.
interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4 magicValue);
}

/// @notice Optional uncommitted-capital callback (e.g., unwind Aave v3 aWETH/aUSDC JIT on fill).
interface IQueueMakerCallback {
    function onQueueRFQFill(
        address payoutToken,
        uint256 amountDue,
        address adapter,
        uint256 ticketId,
        bytes calldata makerData
    ) external;
}
