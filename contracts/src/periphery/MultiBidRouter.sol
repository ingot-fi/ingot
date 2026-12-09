// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20Minimal, SafeTransferLib} from "../interfaces/IERC20Minimal.sol";
import {QueueRFQ} from "../QueueRFQ.sol";
import {
    IEtherFiLiquidityPoolWithdraw,
    IEtherFiWithdrawNFTApprove,
    IWeETH
} from "./WeETHExitRouter.sol";

interface ILidoAdapterView {
    function queueRFQ() external view returns (address);
    function lidoQueue() external view returns (address);
    function stETH() external view returns (address);
    function wstETH() external view returns (address);
}

interface ILidoQueueRouter {
    function requestWithdrawals(uint256[] calldata _amounts, address _owner)
        external
        returns (uint256[] memory requestIds);
    function requestWithdrawalsWstETH(uint256[] calldata _amounts, address _owner)
        external
        returns (uint256[] memory requestIds);
    function approve(address to, uint256 tokenId) external;
}

interface IWeETHRouterView {
    function queueRFQ() external view returns (address);
    function etherFiAdapter() external view returns (address);
    function withdrawNFT() external view returns (address);
    function liquidityPool() external view returns (address);
    function eETH() external view returns (address);
    function weETH() external view returns (address);
}

interface IMapleAdapterRouter {
    function queueRFQ() external view returns (address);
    function pool() external view returns (address);
    function mintTicket(uint256 shares, address ticketReceiver) external returns (uint256 ticketId);
}

/// @title MultiBidRouter
/// @notice Stateless periphery router splitting a single `stETH`, `wstETH`, `weETH`, or Maple
///         Syrup share exit across up to 20 maker bids in one atomic transaction.
/// @dev Routes every payout directly to `msg.sender` through frozen `QueueRFQ.fillBidTo`.
///      Holds zero funds, zero owner privileges, and clears residual ERC-20 allowances.
contract MultiBidRouter {
    using SafeTransferLib for address;

    struct SplitLeg {
        uint256 amount;
        QueueRFQ.QueueBid bid;
        bytes signature;
        bytes makerData;
    }

    uint256 public constant MAX_LEGS = 20;
    uint256 public constant MAX_LIDO_CHUNKS = 20;
    uint256 public constant LIDO_MAX_STETH_PER_REQUEST = 1_000 ether;
    uint256 public constant LIDO_MIN_STETH_PER_REQUEST = 100;
    uint256 public constant MAX_STETH_TRANSFER_SLACK = 4;

    bytes4 private constant ERC721_RECEIVED = 0x150b7a02;
    bytes32 private constant LOCK_SLOT =
        0x3b8f19c4d7a2e60591c3b7f2a4d8e106c9f3a7b2d5e8014a6c2f9b3e7d1a5c02;

    address public immutable queueRFQ;
    address public immutable lidoAdapter;
    address public immutable lidoQueue;
    address public immutable stETH;
    address public immutable wstETH;

    address public immutable etherFiAdapter;
    address public immutable etherFiWithdrawNFT;
    address public immutable etherFiLiquidityPool;
    address public immutable eETH;
    address public immutable weETH;

    error ZeroAddress();
    error QueueRFQMismatch();
    error RouterNotConfigured();
    error EmptyLegs();
    error TooManyLegs();
    error BatchTooLarge();
    error ZeroAmount();
    error AmountTooSmall();
    error AmountTooLarge();
    error AdapterMismatch();
    error PayoutTokenMismatch();
    error InsufficientReceived();
    error SplitSlippageExceeded();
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

    /// @param _queueRFQ Canonical `QueueRFQ` singleton (required).
    /// @param _lidoAdapter `LidoWithdrawalAdapter` (pass zero address to disable Lido splits).
    /// @param _weETHRouter `WeETHExitRouter` (pass zero address to disable `weETH` splits).
    constructor(address _queueRFQ, address _lidoAdapter, address _weETHRouter) {
        if (_queueRFQ == address(0)) revert ZeroAddress();
        queueRFQ = _queueRFQ;

        if (_lidoAdapter != address(0)) {
            if (ILidoAdapterView(_lidoAdapter).queueRFQ() != _queueRFQ) revert QueueRFQMismatch();
            address lq = ILidoAdapterView(_lidoAdapter).lidoQueue();
            address st = ILidoAdapterView(_lidoAdapter).stETH();
            address wst = ILidoAdapterView(_lidoAdapter).wstETH();
            if (lq == address(0) || st == address(0) || wst == address(0)) revert ZeroAddress();
            lidoAdapter = _lidoAdapter;
            lidoQueue = lq;
            stETH = st;
            wstETH = wst;
        }

        if (_weETHRouter != address(0)) {
            if (IWeETHRouterView(_weETHRouter).queueRFQ() != _queueRFQ) revert QueueRFQMismatch();
            address ea = IWeETHRouterView(_weETHRouter).etherFiAdapter();
            address nft = IWeETHRouterView(_weETHRouter).withdrawNFT();
            address lp = IWeETHRouterView(_weETHRouter).liquidityPool();
            address ee = IWeETHRouterView(_weETHRouter).eETH();
            address we = IWeETHRouterView(_weETHRouter).weETH();
            if (ea == address(0) || nft == address(0) || lp == address(0) || ee == address(0) || we == address(0)) {
                revert ZeroAddress();
            }
            etherFiAdapter = ea;
            etherFiWithdrawNFT = nft;
            etherFiLiquidityPool = lp;
            eETH = ee;
            weETH = we;
        }
    }

    /// @notice Split a `stETH` exit across multiple maker bids, auto-chunking legs > 1,000 stETH.
    function splitStETH(SplitLeg[] calldata legs, uint256 minTotalPayout)
        external
        nonReentrant
        returns (uint256[] memory requestIds, uint256 totalSellerPayout, uint256 totalFee)
    {
        if (lidoAdapter == address(0)) revert RouterNotConfigured();
        uint256 totalRequested = _validateLegs(legs, lidoAdapter);

        uint256 balBefore = IERC20Minimal(stETH).balanceOf(address(this));
        stETH.safeTransferFrom(msg.sender, address(this), totalRequested);
        uint256 received = IERC20Minimal(stETH).balanceOf(address(this)) - balBefore;

        uint256 deficit = received < totalRequested ? totalRequested - received : 0;
        if (deficit > MAX_STETH_TRANSFER_SLACK) revert InsufficientReceived();

        (uint256[] memory chunkAmounts, uint256[] memory legOfChunk, uint256 queuedTotal) =
            _buildStEthChunks(legs, deficit);

        stETH.safeApprove(lidoQueue, queuedTotal);
        requestIds = ILidoQueueRouter(lidoQueue).requestWithdrawals(chunkAmounts, address(this));
        _clearAllowance(stETH, lidoQueue);

        uint256 n = requestIds.length;
        for (uint256 i = 0; i < n; ++i) {
            SplitLeg calldata leg = legs[legOfChunk[i]];
            ILidoQueueRouter(lidoQueue).approve(lidoAdapter, requestIds[i]);
            (uint256 paid, uint256 f) = QueueRFQ(queueRFQ).fillBidTo(
                leg.bid, leg.signature, requestIds[i], 0, msg.sender, leg.makerData
            );
            totalSellerPayout += paid;
            totalFee += f;
        }
        if (totalSellerPayout < minTotalPayout) revert SplitSlippageExceeded();

        uint256 balAfter = IERC20Minimal(stETH).balanceOf(address(this));
        if (balAfter > balBefore) {
            uint256 refund = balAfter - balBefore;
            if (refund > 0) stETH.safeTransfer(msg.sender, refund);
        }
    }

    /// @notice Split a non-rebasing `wstETH` exit across multiple maker bids in one transaction.
    function splitWstETH(SplitLeg[] calldata legs, uint256 minTotalPayout)
        external
        nonReentrant
        returns (uint256[] memory requestIds, uint256 totalSellerPayout, uint256 totalFee)
    {
        if (lidoAdapter == address(0)) revert RouterNotConfigured();
        uint256 totalRequested = _validateLegs(legs, lidoAdapter);

        uint256 len = legs.length;
        uint256[] memory amounts = new uint256[](len);
        for (uint256 i = 0; i < len; ++i) {
            uint256 amt = legs[i].amount;
            if (amt < LIDO_MIN_STETH_PER_REQUEST) revert AmountTooSmall();
            amounts[i] = amt;
        }

        uint256 balBefore = IERC20Minimal(wstETH).balanceOf(address(this));
        wstETH.safeTransferFrom(msg.sender, address(this), totalRequested);
        uint256 received = IERC20Minimal(wstETH).balanceOf(address(this)) - balBefore;
        if (received != totalRequested) revert InsufficientReceived();

        wstETH.safeApprove(lidoQueue, received);
        requestIds = ILidoQueueRouter(lidoQueue).requestWithdrawalsWstETH(amounts, address(this));
        _clearAllowance(wstETH, lidoQueue);

        for (uint256 i = 0; i < len; ++i) {
            SplitLeg calldata leg = legs[i];
            ILidoQueueRouter(lidoQueue).approve(lidoAdapter, requestIds[i]);
            (uint256 paid, uint256 f) = QueueRFQ(queueRFQ).fillBidTo(
                leg.bid, leg.signature, requestIds[i], 0, msg.sender, leg.makerData
            );
            totalSellerPayout += paid;
            totalFee += f;
        }
        if (totalSellerPayout < minTotalPayout) revert SplitSlippageExceeded();
    }

    /// @notice Split a `weETH` exit across multiple maker bids in one transaction.
    function splitWeETH(SplitLeg[] calldata legs, uint256 minTotalPayout)
        external
        nonReentrant
        returns (uint256[] memory requestIds, uint256 totalSellerPayout, uint256 totalFee)
    {
        if (etherFiAdapter == address(0)) revert RouterNotConfigured();
        uint256 totalRequested = _validateLegs(legs, etherFiAdapter);

        uint256 wBefore = IERC20Minimal(weETH).balanceOf(address(this));
        weETH.safeTransferFrom(msg.sender, address(this), totalRequested);
        uint256 wReceived = IERC20Minimal(weETH).balanceOf(address(this)) - wBefore;
        if (wReceived != totalRequested) revert InsufficientReceived();

        uint256 len = legs.length;
        requestIds = new uint256[](len);
        for (uint256 i = 0; i < len; ++i) {
            SplitLeg calldata leg = legs[i];
            uint256 eBefore = IERC20Minimal(eETH).balanceOf(address(this));
            IWeETH(weETH).unwrap(leg.amount);
            uint256 eReceived = IERC20Minimal(eETH).balanceOf(address(this)) - eBefore;
            if (eReceived == 0) revert ZeroAmount();
            if (eReceived > type(uint96).max) revert AmountTooLarge();

            eETH.safeApprove(etherFiLiquidityPool, eReceived);
            uint256 reqId =
                IEtherFiLiquidityPoolWithdraw(etherFiLiquidityPool).requestWithdraw(address(this), eReceived);
            requestIds[i] = reqId;

            IEtherFiWithdrawNFTApprove(etherFiWithdrawNFT).approve(etherFiAdapter, reqId);
            (uint256 paid, uint256 f) = QueueRFQ(queueRFQ).fillBidTo(
                leg.bid, leg.signature, reqId, 0, msg.sender, leg.makerData
            );
            totalSellerPayout += paid;
            totalFee += f;
        }
        _clearAllowance(eETH, etherFiLiquidityPool);
        if (totalSellerPayout < minTotalPayout) revert SplitSlippageExceeded();
    }

    /// @notice Split a Maple Syrup pool exit (`syrupUSDC`, `syrupUSDT`, `syrupUSDG`) across multiple maker bids.
    function splitMaple(address mapleAdapter, SplitLeg[] calldata legs, uint256 minTotalPayout)
        external
        nonReentrant
        returns (uint256[] memory ticketIds, uint256 totalSellerPayout, uint256 totalFee)
    {
        if (mapleAdapter == address(0)) revert ZeroAddress();
        if (IMapleAdapterRouter(mapleAdapter).queueRFQ() != queueRFQ) revert QueueRFQMismatch();
        uint256 totalRequested = _validateLegs(legs, mapleAdapter);

        address pool = IMapleAdapterRouter(mapleAdapter).pool();
        if (pool == address(0)) revert ZeroAddress();

        uint256 balBefore = IERC20Minimal(pool).balanceOf(address(this));
        pool.safeTransferFrom(msg.sender, address(this), totalRequested);
        uint256 received = IERC20Minimal(pool).balanceOf(address(this)) - balBefore;
        if (received != totalRequested) revert InsufficientReceived();

        pool.safeApprove(mapleAdapter, received);
        uint256 len = legs.length;
        ticketIds = new uint256[](len);
        for (uint256 i = 0; i < len; ++i) {
            SplitLeg calldata leg = legs[i];
            uint256 ticketId = IMapleAdapterRouter(mapleAdapter).mintTicket(leg.amount, address(this));
            ticketIds[i] = ticketId;
            (uint256 paid, uint256 f) = QueueRFQ(queueRFQ).fillBidTo(
                leg.bid, leg.signature, ticketId, 0, msg.sender, leg.makerData
            );
            totalSellerPayout += paid;
            totalFee += f;
        }
        _clearAllowance(pool, mapleAdapter);
        if (totalSellerPayout < minTotalPayout) revert SplitSlippageExceeded();
    }

    /// @notice Accept `_safeMint` callbacks exclusively from configured queue NFTs inside an active split.
    function onERC721Received(address, address, uint256, bytes calldata) external view returns (bytes4) {
        uint256 locked;
        assembly ("memory-safe") {
            locked := tload(LOCK_SLOT)
        }
        bool allowedSender = (lidoQueue != address(0) && msg.sender == lidoQueue)
            || (etherFiWithdrawNFT != address(0) && msg.sender == etherFiWithdrawNFT);
        if (locked == 0 || !allowedSender) revert UnexpectedNFT();
        return ERC721_RECEIVED;
    }

    function _validateLegs(SplitLeg[] calldata legs, address expectedAdapter)
        internal
        pure
        returns (uint256 totalRequested)
    {
        uint256 len = legs.length;
        if (len == 0) revert EmptyLegs();
        if (len > MAX_LEGS) revert TooManyLegs();
        address expectedPayout = legs[0].bid.payoutToken;
        if (expectedPayout == address(0)) revert ZeroAddress();
        for (uint256 i = 0; i < len; ++i) {
            SplitLeg calldata leg = legs[i];
            if (leg.amount == 0) revert ZeroAmount();
            if (leg.bid.adapter != expectedAdapter) revert AdapterMismatch();
            if (leg.bid.payoutToken != expectedPayout) revert PayoutTokenMismatch();
            totalRequested += leg.amount;
        }
    }

    function _buildStEthChunks(SplitLeg[] calldata legs, uint256 deficit)
        internal
        pure
        returns (uint256[] memory chunkAmounts, uint256[] memory legOfChunk, uint256 queuedTotal)
    {
        uint256 len = legs.length;
        uint256 totalChunks = 0;
        for (uint256 i = 0; i < len; ++i) {
            uint256 amt = legs[i].amount;
            if (i == len - 1 && deficit != 0) {
                if (amt <= deficit) revert AmountTooSmall();
                amt -= deficit;
            }
            if (amt < LIDO_MIN_STETH_PER_REQUEST) revert AmountTooSmall();
            uint256 nFull = amt / LIDO_MAX_STETH_PER_REQUEST;
            uint256 rem = amt % LIDO_MAX_STETH_PER_REQUEST;
            uint256 c = rem >= LIDO_MIN_STETH_PER_REQUEST ? nFull + 1 : nFull;
            totalChunks += c;
            if (totalChunks > MAX_LIDO_CHUNKS) revert BatchTooLarge();
        }

        chunkAmounts = new uint256[](totalChunks);
        legOfChunk = new uint256[](totalChunks);
        uint256 cursor = 0;
        for (uint256 i = 0; i < len; ++i) {
            uint256 amt = legs[i].amount;
            if (i == len - 1 && deficit != 0) amt -= deficit;
            uint256 nFull = amt / LIDO_MAX_STETH_PER_REQUEST;
            uint256 rem = amt % LIDO_MAX_STETH_PER_REQUEST;
            for (uint256 j = 0; j < nFull; ++j) {
                chunkAmounts[cursor] = LIDO_MAX_STETH_PER_REQUEST;
                legOfChunk[cursor] = i;
                queuedTotal += LIDO_MAX_STETH_PER_REQUEST;
                ++cursor;
            }
            if (rem >= LIDO_MIN_STETH_PER_REQUEST) {
                chunkAmounts[cursor] = rem;
                legOfChunk[cursor] = i;
                queuedTotal += rem;
                ++cursor;
            }
        }
    }

    function _clearAllowance(address token, address spender) internal {
        if (IERC20Minimal(token).allowance(address(this), spender) != 0) {
            token.safeApprove(spender, 0);
        }
    }
}
