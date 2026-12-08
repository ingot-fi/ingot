// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20Minimal, SafeTransferLib} from "../interfaces/IERC20Minimal.sol";
import {IERC1271, IQueueMakerCallback} from "../interfaces/IQueueMakerCallback.sol";
import {IQueueAdapter} from "../interfaces/IQueueAdapter.sol";

interface IAaveV3Pool {
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function withdraw(address asset, uint256 amount, address to) external returns (uint256);
}

interface IQueueRFQCancel {
    function cancelNonce(uint256 nonce) external;
    function setMinValidNonce(uint256 newMinValidNonce) external;
}

interface IERC721Transfer {
    function transferFrom(address from, address to, uint256 tokenId) external;
}

/// @title AaveV3MakerVault
/// @notice Self-custodied maker smart vault keeping 100% of WETH/USDC parked in Aave v3 earning
///         baseline supply APY, withdrawing JIT inside `onQueueRFQFill` ONLY when a signed
///         EIP-712 QueueBid authorized by `owner` settles.
/// @dev Hardening:
///      - H-02: pass-through `cancelNonce` / `setMinValidNonce` + `paused` kill-switch + per-fill cap
///        + `rescueERC721` (in case a bid routes a ticket directly to the vault address).
///      - L-03: checks `aavePool.withdraw` return value & enforces non-zero constructor addresses.
///      - N-04: the quoting key (`signer`) is separate from custody (`owner`) and rotatable; ownership moves
///        in two steps; the callback funds only allow-listed adapters, only when the ticket has landed at
///        `ticketRecipient`, and only inside a per-token outflow cap.
///      - N-06: `isValidSignature` answers QueueRFQ only.
///      - R-07: accepting ownership moves `signer` and `ticketRecipient` with it when they still name the
///        previous owner, so a retired owner key keeps no way to quote or to receive tickets.
///      - R-08: the outflow cap is a linear-refill bucket, not a fixed window, so two full caps can never
///        leave around a window boundary.
///      - R-09: the quoting key can stop itself (`cancelNonce`, one-way `pause`) but cannot restart or
///        configure anything.
contract AaveV3MakerVault is IERC1271, IQueueMakerCallback {
    using SafeTransferLib for address;

    bytes4 private constant EIP1271_MAGIC = 0x1626ba7e;
    uint256 private constant SECP256K1N_HALF =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    uint256 public constant CAP_PERIOD = 1 days;

    address public immutable queueRFQ;
    IAaveV3Pool public immutable aavePool;

    /// @notice Custody key: withdraws, configures, rotates the signer. Intended to be a Safe.
    address public owner;
    address public pendingOwner;
    /// @notice Quoting key whose signatures `isValidSignature` accepts. Holds no custody rights.
    address public signer;
    /// @notice Where a filled ticket must land before this vault pays for it.
    address public ticketRecipient;

    bool public paused;
    /// @notice Optional per-fill ceiling per token (`0` = uncapped).
    mapping(address token => uint256) public maxPerFill;
    /// @notice Outflow ceiling per token (`0` = uncapped): a bucket of this size that refills linearly over
    ///         `CAP_PERIOD`. Any interval of length `t` releases at most `cap * (1 + t / CAP_PERIOD)`.
    ///         The refill is rounded down at every fill, so a cap below `CAP_PERIOD` base units (86,400)
    ///         refills in whole units only.
    ///         This, not `maxPerFill`, bounds what a leaked signer key can move: a per-fill cap is bypassed
    ///         by looping fills.
    mapping(address token => uint256) public maxPerPeriod;
    /// @notice Bucket level per token as of `capUpdatedAt` (the amount of the cap currently in use).
    mapping(address token => uint256) public capUsed;
    mapping(address token => uint256) public capUpdatedAt;
    /// @notice Adapters this vault is willing to buy tickets from. Empty by default.
    mapping(address adapter => bool) public adapterAllowed;

    event Deposited(address indexed asset, uint256 amount);
    event Withdrawn(address indexed asset, uint256 amount, address indexed to);
    event PausedSet(bool paused);
    event MaxPerFillSet(address indexed token, uint256 cap);
    event MaxPerPeriodSet(address indexed token, uint256 cap);
    event AdapterAllowedSet(address indexed adapter, bool allowed);
    event SignerSet(address indexed signer);
    event TicketRecipientSet(address indexed recipient);
    event OwnershipTransferStarted(address indexed owner, address indexed pendingOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error ZeroAddress();
    error OnlyOwner();
    error OnlyQueueRFQ();
    error VaultPaused();
    error PerFillCapExceeded();
    error PeriodCapExceeded();
    error AdapterNotAllowed();
    error TicketNotReceived();
    error NotPendingOwner();
    error InsufficientAaveWithdraw();

    constructor(address _owner, address _queueRFQ, address _aavePool) {
        if (_owner == address(0) || _queueRFQ == address(0) || _aavePool == address(0)) {
            revert ZeroAddress();
        }
        owner = _owner;
        signer = _owner;
        ticketRecipient = _owner;
        queueRFQ = _queueRFQ;
        aavePool = IAaveV3Pool(_aavePool);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    modifier onlyOwnerOrSigner() {
        if (msg.sender != owner && msg.sender != signer) revert OnlyOwner();
        _;
    }

    function setPaused(bool _paused) external onlyOwner {
        paused = _paused;
        emit PausedSet(_paused);
    }

    /// @notice One-way stop the quoting key may also pull (R-09). Only the owner resumes, with `setPaused(false)`.
    function pause() external onlyOwnerOrSigner {
        paused = true;
        emit PausedSet(true);
    }

    function setMaxPerFill(address token, uint256 cap) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        maxPerFill[token] = cap;
        emit MaxPerFillSet(token, cap);
    }

    function setMaxPerPeriod(address token, uint256 cap) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        uint256 prevCap = maxPerPeriod[token];
        if (prevCap != 0 && capUsed[token] != 0) {
            capUsed[token] = _currentCapUsed(token, prevCap);
            // forge-lint: disable-next-line(block-timestamp)
            capUpdatedAt[token] = block.timestamp;
        }
        maxPerPeriod[token] = cap;
        emit MaxPerPeriodSet(token, cap);
    }

    function setAdapterAllowed(address adapter, bool allowed) external onlyOwner {
        if (adapter == address(0)) revert ZeroAddress();
        adapterAllowed[adapter] = allowed;
        emit AdapterAllowedSet(adapter, allowed);
    }

    /// @notice Rotate the quoting key. Every bid signed by the previous key stops validating immediately.
    function setSigner(address newSigner) external onlyOwner {
        if (newSigner == address(0)) revert ZeroAddress();
        signer = newSigner;
        emit SignerSet(newSigner);
    }

    function setTicketRecipient(address recipient) external onlyOwner {
        if (recipient == address(0)) revert ZeroAddress();
        ticketRecipient = recipient;
        emit TicketRecipientSet(recipient);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    /// @dev R-07: roles that still name the previous owner move with ownership. A new owner that cannot sign
    ///      (a Safe) therefore quotes nothing until it calls `setSigner`; roles set explicitly are kept.
    ///      Everything else the previous owner configured is also kept (a signer or ticket recipient it set
    ///      explicitly, caps, the allow-list, `paused`). A new owner must re-assert `setSigner`,
    ///      `setTicketRecipient` and the caps in the same transaction as this call, before depositing.
    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        address previous = owner;
        emit OwnershipTransferred(previous, msg.sender);
        owner = msg.sender;
        delete pendingOwner;
        if (signer == previous) {
            signer = msg.sender;
            emit SignerSet(msg.sender);
        }
        if (ticketRecipient == previous) {
            ticketRecipient = msg.sender;
            emit TicketRecipientSet(msg.sender);
        }
    }

    /// @notice Cancel a single signed bid nonce on QueueRFQ (H-02). The quoting key may revoke its own quotes
    ///         (R-09); `setMinValidNonce` stays owner-only because it can only ever be raised.
    function cancelNonce(uint256 nonce) external onlyOwnerOrSigner {
        IQueueRFQCancel(queueRFQ).cancelNonce(nonce);
    }

    /// @notice Bulk-invalidate all signed bid nonces `< newMinValidNonce` on QueueRFQ (H-02).
    function setMinValidNonce(uint256 newMinValidNonce) external onlyOwner {
        IQueueRFQCancel(queueRFQ).setMinValidNonce(newMinValidNonce);
    }

    function depositToAave(address asset, uint256 amount) external onlyOwner {
        if (asset == address(0)) revert ZeroAddress();
        asset.safeTransferFrom(msg.sender, address(this), amount);
        asset.safeApprove(address(aavePool), amount);
        aavePool.supply(asset, amount, address(this), 0);
        // Only owner can call; trusted Aave v3 pool
        // forge-lint: disable-next-line(reentrancy-events)
        emit Deposited(asset, amount);
    }

    function withdrawFromAave(address asset, uint256 amount, address to) external onlyOwner returns (uint256 out) {
        if (asset == address(0) || to == address(0)) revert ZeroAddress();
        out = aavePool.withdraw(asset, amount, to);
        // forge-lint: disable-next-line(reentrancy-events)
        emit Withdrawn(asset, out, to);
    }

    function rescueToken(address asset, uint256 amount, address to) external onlyOwner {
        if (asset == address(0) || to == address(0)) revert ZeroAddress();
        asset.safeTransfer(to, amount);
    }

    function rescueERC721(address nft, uint256 tokenId, address to) external onlyOwner {
        if (nft == address(0) || to == address(0)) revert ZeroAddress();
        IERC721Transfer(nft).transferFrom(address(this), to, tokenId);
    }

    /// @inheritdoc IERC1271
    function isValidSignature(bytes32 digest, bytes calldata signature) external view returns (bytes4) {
        // N-06: vouch for QueueRFQ digests only, so a signer signature cannot be replayed as a vault
        //       approval on another protocol that speaks EIP-1271.
        if (msg.sender != queueRFQ || paused || signature.length != 65) return 0xffffffff;
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 0x20))
            v := byte(0, calldataload(add(signature.offset, 0x40)))
        }
        if (uint256(s) > SECP256K1N_HALF || (v != 27 && v != 28)) return 0xffffffff;
        address recovered = ecrecover(digest, v, r, s);
        return (recovered != address(0) && recovered == signer) ? EIP1271_MAGIC : bytes4(0xffffffff);
    }

    /// @inheritdoc IQueueMakerCallback
    /// @dev Withdraws exact shortfall from Aave v3 and grants bounded allowance to QueueRFQ.
    function onQueueRFQFill(address payoutToken, uint256 amountDue, address adapter, uint256 ticketId, bytes calldata)
        external
    {
        if (msg.sender != queueRFQ) revert OnlyQueueRFQ();
        if (paused) revert VaultPaused();
        // N-04: pay only for a ticket from a known adapter that has already landed where the owner wants it.
        //       QueueRFQ transfers the ticket before this callback runs.
        if (!adapterAllowed[adapter]) revert AdapterNotAllowed();
        if (IQueueAdapter(adapter).getClaimInfo(ticketId).owner != ticketRecipient) revert TicketNotReceived();
        uint256 cap = maxPerFill[payoutToken];
        if (cap != 0 && amountDue > cap) revert PerFillCapExceeded();
        uint256 periodCap = maxPerPeriod[payoutToken];
        if (periodCap != 0) {
            uint256 used = _currentCapUsed(payoutToken, periodCap);
            if (used > periodCap || amountDue > periodCap - used) revert PeriodCapExceeded();
            capUsed[payoutToken] = used + amountDue;
            // forge-lint: disable-next-line(block-timestamp)
            capUpdatedAt[payoutToken] = block.timestamp;
        }

        uint256 bal = IERC20Minimal(payoutToken).balanceOf(address(this));
        if (bal < amountDue) {
            uint256 shortfall = amountDue - bal;
            uint256 pulled = aavePool.withdraw(payoutToken, shortfall, address(this));
            if (pulled < shortfall) revert InsufficientAaveWithdraw();
        }
        payoutToken.safeApprove(queueRFQ, amountDue);
    }

    /// @dev R-08: linear-refill bucket. `used` drains at `periodCap / CAP_PERIOD` per second, rounded down.
    ///      Settled inside both `setMaxPerPeriod` and `onQueueRFQFill` so raising a cap mid-window cannot
    ///      retroactively apply the higher refill rate across elapsed time.
    function _currentCapUsed(address token, uint256 periodCap) internal view returns (uint256 used) {
        used = capUsed[token];
        if (used == 0) return 0;
        // forge-lint: disable-next-line(block-timestamp)
        uint256 elapsed = block.timestamp - capUpdatedAt[token];
        // forge-lint: disable-next-line(block-timestamp)
        if (elapsed >= CAP_PERIOD) return 0;
        // Quotient and remainder are scaled separately so no cap can overflow; the result rounds down.
        // forge-lint: disable-next-line(divide-before-multiply)
        uint256 refill = (periodCap / CAP_PERIOD) * elapsed + ((periodCap % CAP_PERIOD) * elapsed) / CAP_PERIOD;
        // forge-lint: disable-next-line(block-timestamp)
        return used > refill ? used - refill : 0;
    }
}
