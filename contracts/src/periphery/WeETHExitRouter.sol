// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20Minimal, SafeTransferLib} from "../interfaces/IERC20Minimal.sol";
import {QueueRFQ} from "../QueueRFQ.sol";

interface IWeETH {
    function eETH() external view returns (address);
    function liquidityPool() external view returns (address);
    function getEETHByWeETH(uint256 _weETHAmount) external view returns (uint256);
    function unwrap(uint256 _weETHAmount) external returns (uint256);
}

interface IEtherFiAdapterView {
    function queueRFQ() external view returns (address);
    function withdrawNFT() external view returns (address);
    function liquidityPool() external view returns (address);
    function eETH() external view returns (address);
}

interface IEtherFiLiquidityPoolWithdraw {
    function requestWithdraw(address recipient, uint256 amount) external returns (uint256);
}

interface IEtherFiWithdrawNFTApprove {
    function approve(address to, uint256 tokenId) external;
}

/// @title WeETHExitRouter
/// @notice Stateless periphery router enabling 1-TX atomic pre-queue instant exits for
///         `weETH` and `eETH` via frozen `EtherFiWithdrawalAdapter` and `QueueRFQ.fillBidTo`.
/// @dev Holds zero funds, zero admin roles, and rejects unrelated ERC-721 transfers outside
///      an active `nonReentrant` execution.
contract WeETHExitRouter {
    using SafeTransferLib for address;

    bytes4 private constant ERC721_RECEIVED = 0x150b7a02;
    bytes32 private constant LOCK_SLOT =
        0x7a4c91e2b5d0f3186c2e8a4d1f9b7035e2c4a8d1f6b3094c7e1a5d2f8b4c6e01;

    address public immutable queueRFQ;
    address public immutable etherFiAdapter;
    address public immutable withdrawNFT;
    address public immutable liquidityPool;
    address public immutable eETH;
    address public immutable weETH;

    error ZeroAddress();
    error QueueRFQMismatch();
    error TokenMismatch();
    error ZeroAmount();
    error AmountTooLarge();
    error AdapterMismatch();
    error Reentrancy();
    error UnexpectedNFT();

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

    constructor(address _queueRFQ, address _etherFiAdapter, address _weETH) {
        if (_queueRFQ == address(0) || _etherFiAdapter == address(0) || _weETH == address(0)) {
            revert ZeroAddress();
        }
        if (IEtherFiAdapterView(_etherFiAdapter).queueRFQ() != _queueRFQ) {
            revert QueueRFQMismatch();
        }

        address nft = IEtherFiAdapterView(_etherFiAdapter).withdrawNFT();
        address lp = IEtherFiAdapterView(_etherFiAdapter).liquidityPool();
        address eEthAddr = IEtherFiAdapterView(_etherFiAdapter).eETH();
        if (nft == address(0) || lp == address(0) || eEthAddr == address(0)) {
            revert ZeroAddress();
        }
        if (IWeETH(_weETH).eETH() != eEthAddr || IWeETH(_weETH).liquidityPool() != lp) {
            revert TokenMismatch();
        }

        queueRFQ = _queueRFQ;
        etherFiAdapter = _etherFiAdapter;
        withdrawNFT = nft;
        liquidityPool = lp;
        eETH = eEthAddr;
        weETH = _weETH;
    }

    /// @notice 1-TX atomic exit: pull `weETH`, unwrap to `eETH`, mint ether.fi WithdrawRequestNFT,
    ///         and fill a signed maker bid sending `WETH` straight to `msg.sender`.
    function requestAndFillWeETH(
        uint256 weETHAmount,
        QueueRFQ.QueueBid calldata bid,
        bytes calldata signature,
        uint256 minSellerPayout,
        bytes calldata makerData
    ) external nonReentrant returns (uint256 requestId, uint256 sellerPayout, uint256 fee) {
        if (weETHAmount == 0) revert ZeroAmount();
        if (bid.adapter != etherFiAdapter) revert AdapterMismatch();

        uint256 wBefore = IERC20Minimal(weETH).balanceOf(address(this));
        weETH.safeTransferFrom(msg.sender, address(this), weETHAmount);
        uint256 wReceived = IERC20Minimal(weETH).balanceOf(address(this)) - wBefore;
        if (wReceived == 0) revert ZeroAmount();

        uint256 eBefore = IERC20Minimal(eETH).balanceOf(address(this));
        IWeETH(weETH).unwrap(wReceived);
        uint256 eReceived = IERC20Minimal(eETH).balanceOf(address(this)) - eBefore;

        (requestId, sellerPayout, fee) =
            _requestAndFillEETH(eReceived, bid, signature, minSellerPayout, makerData);
    }

    /// @notice 1-TX atomic exit for rebasing `eETH` (measures exact received balance delta).
    function requestAndFillEETH(
        uint256 eETHAmount,
        QueueRFQ.QueueBid calldata bid,
        bytes calldata signature,
        uint256 minSellerPayout,
        bytes calldata makerData
    ) external nonReentrant returns (uint256 requestId, uint256 sellerPayout, uint256 fee) {
        if (eETHAmount == 0) revert ZeroAmount();
        if (bid.adapter != etherFiAdapter) revert AdapterMismatch();

        uint256 eBefore = IERC20Minimal(eETH).balanceOf(address(this));
        eETH.safeTransferFrom(msg.sender, address(this), eETHAmount);
        uint256 eReceived = IERC20Minimal(eETH).balanceOf(address(this)) - eBefore;

        (requestId, sellerPayout, fee) =
            _requestAndFillEETH(eReceived, bid, signature, minSellerPayout, makerData);
    }

    /// @notice Accept `_safeMint` callbacks exclusively from `withdrawNFT` during an active exit.
    function onERC721Received(address, address, uint256, bytes calldata) external view returns (bytes4) {
        uint256 locked;
        assembly ("memory-safe") {
            locked := tload(LOCK_SLOT)
        }
        if (locked == 0 || msg.sender != withdrawNFT) revert UnexpectedNFT();
        return ERC721_RECEIVED;
    }

    function _requestAndFillEETH(
        uint256 eReceived,
        QueueRFQ.QueueBid calldata bid,
        bytes calldata signature,
        uint256 minSellerPayout,
        bytes calldata makerData
    ) internal returns (uint256 requestId, uint256 sellerPayout, uint256 fee) {
        if (eReceived == 0) revert ZeroAmount();
        // ether.fi WithdrawRequest packs amountOfEEth as uint96.
        if (eReceived > type(uint96).max) revert AmountTooLarge();

        eETH.safeApprove(liquidityPool, eReceived);
        requestId = IEtherFiLiquidityPoolWithdraw(liquidityPool).requestWithdraw(address(this), eReceived);
        if (IERC20Minimal(eETH).allowance(address(this), liquidityPool) != 0) {
            eETH.safeApprove(liquidityPool, 0);
        }

        IEtherFiWithdrawNFTApprove(withdrawNFT).approve(etherFiAdapter, requestId);
        (sellerPayout, fee) =
            QueueRFQ(queueRFQ).fillBidTo(bid, signature, requestId, minSellerPayout, msg.sender, makerData);
    }
}
