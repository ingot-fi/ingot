// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ClaimInfo, IQueueAdapter} from "../interfaces/IQueueAdapter.sol";

interface IEtherFiLiquidityPool {
    function amountForShare(uint256 _share) external view returns (uint256);
    function eETH() external view returns (address);
}

interface IEtherFiWithdrawRequestNFT {
    struct WithdrawRequest {
        uint96 amountOfEEth;
        uint96 shareOfEEth;
        bool isValid;
        uint32 feeGwei;
    }

    function liquidityPool() external view returns (address);
    function getRequest(uint256 requestId) external view returns (WithdrawRequest memory);
    function getClaimableAmount(uint256 requestId) external view returns (uint256);
    function isFinalized(uint256 requestId) external view returns (bool);
    function ownerOf(uint256 requestId) external view returns (address);
    function transferFrom(address from, address to, uint256 requestId) external;
}

/// @title EtherFiWithdrawalAdapter
/// @notice Connects ether.fi WithdrawRequestNFT (`0x7d5706f6ef3F89B3951E23e557CDFBC3239D4E2c`) to QueueRFQ.
/// @dev Hardening (M-02): uses `getClaimableAmount()` once finalized, and
///      `min(amountOfEEth, liquidityPool.amountForShare(shareOfEEth)) - feeGwei * 1e9`
///      while unfinalized to defend makers against negative eETH slashing rebases.
contract EtherFiWithdrawalAdapter is IQueueAdapter {
    address public immutable queueRFQ;
    IEtherFiWithdrawRequestNFT public immutable withdrawNFT;
    IEtherFiLiquidityPool public immutable liquidityPool;
    /// @notice eETH token. Its pause is the one that blocks `claimWithdraw` (R-19).
    address public immutable eETH;
    address public immutable weth;

    error ZeroAddress();
    error OnlyQueueRFQ();

    constructor(address _queueRFQ, address _withdrawNFT, address _weth) {
        if (_queueRFQ == address(0) || _withdrawNFT == address(0) || _weth == address(0)) {
            revert ZeroAddress();
        }
        address lp = IEtherFiWithdrawRequestNFT(_withdrawNFT).liquidityPool();
        if (lp == address(0)) revert ZeroAddress();
        address token = IEtherFiLiquidityPool(lp).eETH();
        if (token == address(0)) revert ZeroAddress();
        eETH = token;
        queueRFQ = _queueRFQ;
        withdrawNFT = IEtherFiWithdrawRequestNFT(_withdrawNFT);
        liquidityPool = IEtherFiLiquidityPool(lp);
        weth = _weth;
    }

    function getClaimInfo(uint256 ticketId) external view returns (ClaimInfo memory info) {
        IEtherFiWithdrawRequestNFT.WithdrawRequest memory r = withdrawNFT.getRequest(ticketId);
        if (!r.isValid) {
            return ClaimInfo(address(0), weth, 0, ticketId, false, false, true);
        }

        bool finalized = withdrawNFT.isFinalized(ticketId);
        uint256 netAmount;
        if (finalized) {
            netAmount = withdrawNFT.getClaimableAmount(ticketId);
        } else {
            uint256 gross = uint256(r.amountOfEEth);
            uint256 shareVal = liquidityPool.amountForShare(uint256(r.shareOfEEth));
            if (shareVal < gross) gross = shareVal;
            uint256 feeWei = uint256(r.feeGwei) * 1e9;
            netAmount = gross > feeWei ? gross - feeWei : 0;
        }

        info = ClaimInfo({
            owner: withdrawNFT.ownerOf(ticketId),
            payoutToken: weth,
            faceValue: netAmount,
            queuePosition: ticketId,
            isSafe: r.isValid && !_paused(address(withdrawNFT)) && !_paused(address(liquidityPool)) && !_paused(eETH),
            isClaimable: finalized,
            isClaimed: false
        });
    }

    function transferClaim(uint256 ticketId, address from, address to) external {
        if (msg.sender != queueRFQ) revert OnlyQueueRFQ();
        withdrawNFT.transferFrom(from, to, ticketId);
    }

    /// @dev N-08: `requireSafe` must mean something here. A target is unsafe when it is paused indefinitely
    ///      (`paused()`), inside a timed guardian pause (`pausedUntil() >= block.timestamp`, the comparison
    ///      ether.fi's PausableUntil uses), or when either getter cannot be read. Three targets are read: the
    ///      WithdrawRequestNFT, the LiquidityPool and eETH (R-19: a paused eETH makes `claimWithdraw` revert).
    function _paused(address target) internal view returns (bool) {
        (bool ok, uint256 pausedVal) = _staticUint(target, bytes4(keccak256("paused()")));
        if (!ok || pausedVal != 0) return true;
        uint256 untilVal;
        (ok, untilVal) = _staticUint(target, bytes4(keccak256("pausedUntil()")));
        // forge-lint: disable-next-line(block-timestamp)
        return !ok || untilVal >= block.timestamp;
    }

    /// @dev Bounded-returndata uint256 staticcall (50k gas, copies at most 32 bytes to block return bombs).
    function _staticUint(address target, bytes4 selector) internal view returns (bool ok, uint256 val) {
        assembly ("memory-safe") {
            mstore(0x00, selector)
            let success := staticcall(50000, target, 0x00, 0x04, 0x00, 0x20)
            if and(success, eq(returndatasize(), 0x20)) {
                ok := 1
                val := mload(0x00)
            }
        }
    }
}
