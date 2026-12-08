// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20Minimal, SafeTransferLib} from "./interfaces/IERC20Minimal.sol";
import {ClaimInfo, IQueueAdapter} from "./interfaces/IQueueAdapter.sol";
import {IERC1271, IQueueMakerCallback} from "./interfaces/IQueueMakerCallback.sol";

/// @title QueueRFQ (Ingot) — Immutable, Zero-TVL Stateless Exit-Queue RFQ Singleton
/// @notice Enables makers to sign uncommitted EIP-712 / EIP-1271 centi-basis-point discount bids
///         covering pending withdrawal NFTs (Lido unstETH, ether.fi WithdrawRequestNFT) or
///         vault-pinned EIP-1167 ERC-7540 redemption clones without locking TVL.
/// @dev Formal & security invariants:
///      1. Zero-TVL: no withdraw path and no protocol-controlled funds. Fills settle maker -> recipient
///         directly, and neither a payout nor a ticket can be routed to this contract.
///      2. Conservation: sellerPayout + protocolFee == grossPayout <= faceValue (overflow-free 512-bit math).
///      3. Payer auth: `bid.maker` is signed inside the EIP-712 digest (EOA low-s ecrecover or strict EIP-1271).
///      4. Seller auth: ticket `from` is always `msg.sender` (never an arbitrary address).
///      5. No self-payout grief: `payoutRecipient != bid.maker` prevents lingering callback allowances.
///      6. Transient-storage reentrancy guard (EIP-1153) on all mutating entrypoints.
contract QueueRFQ {
    using SafeTransferLib for address;

    /// @notice Centi-basis-point denominator: 1 bp = 100 cbp, 1% = 10_000 cbp, 100% = 1_000_000 cbp.
    uint256 public constant CBP_DENOM = 1_000_000;

    /// @notice Immutable hard ceiling on protocol fee: 5.00 bps (500 cbp).
    uint256 public constant MAX_FEE_CBP = 500;

    /// @dev Upper bound on ECDSA `s` value to prevent signature malleability (secp256k1n / 2).
    uint256 private constant SECP256K1N_HALF =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    /// @dev EIP-1271 magic return value: bytes4(keccak256("isValidSignature(bytes32,bytes)")).
    bytes4 private constant EIP1271_MAGIC = 0x1626ba7e;
    /// @dev N-05: gas forwarded to a maker's `isValidSignature`. Bounds what a hostile maker can make a taker burn.
    uint256 private constant EIP1271_GAS = 200_000;
    /// @dev R-10: gas forwarded to a maker's `onQueueRFQFill`, the other maker-controlled call on the fill path.
    ///      A callback that needs more must pre-fund the maker instead of unwinding just in time.
    uint256 private constant CALLBACK_GAS = 1_000_000;
    /// @dev R-10: bytes of callback revert data bubbled to the taker (enough for a short `Error(string)`).
    uint256 private constant CALLBACK_REVERT_BYTES = 0x104;

    /// @dev Transient storage slot for EIP-1153 reentrancy lock: keccak256("QueueRFQ.lock").
    bytes32 private constant LOCK_SLOT =
        0x5a7f0e61c7c23d95bb0f1422829db1609c41f7cf54c6f9c7e4e2a66ef1324b01;

    bytes32 private constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Ingot");
    bytes32 private constant VERSION_HASH = keccak256("1");

    bytes32 public constant BID_TYPEHASH = keccak256(
        "QueueBid("
        "address maker,"
        "address recipient,"
        "address adapter,"
        "address payoutToken,"
        "uint32 discountCbp,"
        "uint256 maxQueuePos,"
        "uint256 minFaceValue,"
        "uint256 maxFaceValue,"
        "uint256 maxTotalFace,"
        "uint256 deadline,"
        "uint256 nonce,"
        "bool requireSafe,"
        "bool allowClaimable,"
        "bool useCallback)"
    );

    struct QueueBid {
        address maker;          // Exact payer & EIP-712/EIP-1271 signer
        address recipient;      // Receiver of the transferred exit-queue ticket
        address adapter;        // IQueueAdapter verifying & moving the ticket
        address payoutToken;    // Canonical ERC-20 paid by maker (e.g. WETH or USDC)
        uint32 discountCbp;     // Discount below face value in cbp (e.g. 1000 = 10.00 bps)
        uint256 maxQueuePos;    // Max acceptable requestId or settlement timestamp
        uint256 minFaceValue;   // Minimum single-ticket face value
        uint256 maxFaceValue;   // Maximum single-ticket face value
        uint256 maxTotalFace;   // Cumulative face-value budget across fills of this bid
        uint256 deadline;       // Expiration unix timestamp (inclusive)
        uint256 nonce;          // Unique maker nonce (cancellable individually or via minValidNonce)
        bool requireSafe;       // If true, requires adapter claim.isSafe == true
        bool allowClaimable;    // If false, rejects already-finalized tickets
        bool useCallback;       // If true, invokes IQueueMakerCallback on maker before pulling funds
    }

    address public immutable feeRecipient;
    uint256 public immutable protocolFeeCbp;

    uint256 private immutable _initialChainId;
    bytes32 private immutable _initialDomainSeparator;

    mapping(bytes32 bidHash => uint256 filled) public filledFaceValue;
    mapping(address maker => mapping(uint256 nonce => bool)) public isNonceCancelled;
    mapping(address maker => uint256) public minValidNonce;

    event BidFilled(
        bytes32 indexed bidHash,
        address indexed maker,
        address indexed seller,
        address payoutRecipient,
        address adapter,
        uint256 ticketId,
        address payoutToken,
        uint256 faceValue,
        uint256 grossPayout,
        uint256 sellerPayout,
        uint256 protocolFee
    );
    event NonceCancelled(address indexed maker, uint256 indexed nonce);
    event MinNonceUpdated(address indexed maker, uint256 newMinValidNonce);

    error ZeroAddress();
    error FeeTooHigh();
    error Reentrancy();
    error BidExpired();
    error InvalidDiscount();
    error NonceInvalidated();
    error InvalidSignature();
    error AlreadyClaimed();
    error NotTicketOwner();
    error PayoutTokenMismatch();
    error UnsafeQueueState();
    error AlreadyClaimable();
    error QueuePositionTooFar();
    error FaceValueOutOfBounds();
    error BudgetExceeded();
    error FeeExceedsPayout();
    error SlippageExceeded();
    error InsufficientDelivery();
    error NonceNotIncreased();
    error SelfPayoutForbidden();
    error InvalidPayoutRecipient();
    error InvalidTicketRecipient();
    error MakerCallbackFailed();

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

    constructor(address _feeRecipient, uint256 _protocolFeeCbp) {
        if (_protocolFeeCbp > MAX_FEE_CBP) revert FeeTooHigh();
        if (_protocolFeeCbp > 0 && _feeRecipient == address(0)) revert ZeroAddress();
        // Zero address is intentionally permitted when _protocolFeeCbp == 0 (no-fee deployment)
        // forge-lint: disable-next-line(missing-zero-check)
        feeRecipient = _feeRecipient;
        protocolFeeCbp = _protocolFeeCbp;
        _initialChainId = block.chainid;
        _initialDomainSeparator = _computeDomainSeparator();
    }

    function domainSeparator() public view returns (bytes32) {
        return block.chainid == _initialChainId ? _initialDomainSeparator : _computeDomainSeparator();
    }

    function hashBid(QueueBid calldata bid) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                BID_TYPEHASH,
                bid.maker,
                bid.recipient,
                bid.adapter,
                bid.payoutToken,
                bid.discountCbp,
                bid.maxQueuePos,
                bid.minFaceValue,
                bid.maxFaceValue,
                bid.maxTotalFace,
                bid.deadline,
                bid.nonce,
                bid.requireSafe,
                bid.allowClaimable,
                bid.useCallback
            )
        );
    }

    function hashDigest(QueueBid calldata bid) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), hashBid(bid)));
    }

    /// @notice Exact deterministic pricing function: sellerPayout + fee == grossPayout <= faceValue.
    function quotePayout(uint256 faceValue, uint32 discountCbp)
        public
        view
        returns (uint256 grossPayout, uint256 fee, uint256 sellerPayout)
    {
        if (discountCbp >= CBP_DENOM) revert InvalidDiscount();
        grossPayout = _mulDivDown(faceValue, CBP_DENOM - uint256(discountCbp), CBP_DENOM);
        fee = protocolFeeCbp == 0 ? 0 : _mulDivUp(faceValue, protocolFeeCbp, CBP_DENOM);
        if (fee > grossPayout) revert FeeExceedsPayout();
        sellerPayout = grossPayout - fee;
    }

    /// @notice Fill a maker's signed bps-discount bid with a ticket owned by `msg.sender`.
    function fillBid(
        QueueBid calldata bid,
        bytes calldata signature,
        uint256 ticketId,
        uint256 minSellerPayout,
        bytes calldata makerData
    ) external nonReentrant returns (uint256 sellerPayout, uint256 fee) {
        return _fillBid(bid, signature, ticketId, minSellerPayout, msg.sender, makerData);
    }

    /// @notice Fill a bid transferring payout to `payoutRecipient` (used by 1-tx pre-queue wrappers).
    /// @dev Ticket ownership is still strictly verified against `msg.sender`.
    function fillBidTo(
        QueueBid calldata bid,
        bytes calldata signature,
        uint256 ticketId,
        uint256 minSellerPayout,
        address payoutRecipient,
        bytes calldata makerData
    ) external nonReentrant returns (uint256 sellerPayout, uint256 fee) {
        if (payoutRecipient == address(0)) revert ZeroAddress();
        // N-07: the singleton has no withdraw path; a payout routed here would be locked forever.
        // R-20: the same holds for the bid's adapter, which never forwards tokens it holds.
        if (payoutRecipient == address(this) || payoutRecipient == bid.adapter) revert InvalidPayoutRecipient();
        return _fillBid(bid, signature, ticketId, minSellerPayout, payoutRecipient, makerData);
    }

    /// @notice Cancel a single maker nonce permanently.
    function cancelNonce(uint256 nonce) external nonReentrant {
        isNonceCancelled[msg.sender][nonce] = true;
        emit NonceCancelled(msg.sender, nonce);
    }

    /// @notice Bulk-invalidate all maker nonces strictly less than `newMinValidNonce`.
    function setMinValidNonce(uint256 newMinValidNonce) external nonReentrant {
        if (newMinValidNonce <= minValidNonce[msg.sender]) revert NonceNotIncreased();
        minValidNonce[msg.sender] = newMinValidNonce;
        emit MinNonceUpdated(msg.sender, newMinValidNonce);
    }

    function _fillBid(
        QueueBid calldata bid,
        bytes calldata signature,
        uint256 ticketId,
        uint256 minSellerPayout,
        address payoutRecipient,
        bytes calldata makerData
    ) internal returns (uint256 sellerPayout, uint256 fee) {
        // Standard EIP-712 quote expiration check (validator skew of <=12s is negligible vs quote TTLs)
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > bid.deadline) revert BidExpired();
        if (
            bid.maker == address(0) || bid.recipient == address(0) || bid.adapter == address(0)
                || bid.payoutToken == address(0)
        ) {
            revert ZeroAddress();
        }
        // R-11 / R-20: neither the singleton nor the adapter can move or claim a ticket it owns, so one
        //               routed to either is lost
        if (bid.recipient == address(this) || bid.recipient == bid.adapter) revert InvalidTicketRecipient();
        // Reject self-payout so callback vaults never leave withdrawn funds / allowances unspent (M-03)
        if (payoutRecipient == bid.maker) revert SelfPayoutForbidden();
        if (bid.nonce < minValidNonce[bid.maker] || isNonceCancelled[bid.maker][bid.nonce]) {
            revert NonceInvalidated();
        }

        uint256 faceValue = _validateClaim(bid, ticketId);
        uint256 grossPayout;
        (grossPayout, fee, sellerPayout) = quotePayout(faceValue, bid.discountCbp);
        if (sellerPayout < minSellerPayout) revert SlippageExceeded();

        bytes32 bHash = _consumeBid(bid, signature, faceValue);

        // Transfer exit-queue claim ticket from caller to maker's recipient
        IQueueAdapter(bid.adapter).transferClaim(ticketId, msg.sender, bid.recipient);

        // Optional JIT liquidity unwind (e.g. withdraw from Aave v3 / Morpho Blue)
        if (bid.useCallback) {
            _makerCallback(bid, feeRecipient == bid.maker ? sellerPayout : grossPayout, ticketId, makerData);
        }

        _settleTokens(bid.payoutToken, bid.maker, payoutRecipient, sellerPayout, fee);

        // Protected by EIP-1153 nonReentrant lock on all mutating entrypoints
        // forge-lint: disable-next-line(reentrancy-events)
        emit BidFilled(
            bHash,
            bid.maker,
            msg.sender,
            payoutRecipient,
            bid.adapter,
            ticketId,
            bid.payoutToken,
            faceValue,
            grossPayout,
            sellerPayout,
            fee
        );
    }

    /// @dev R-10: the callback runs maker-chosen code, so it gets a fixed gas stipend and a bounded
    ///      revert-data window, the same treatment N-05 gave `isValidSignature`.
    ///      The bubbled revert data is untrusted: it may be empty (out of gas), it is cut at 260 bytes (a
    ///      reason string over 192 bytes will not decode), and a maker can make it look like any error of
    ///      this contract. `MakerCallbackFailed` means only that the maker has no code.
    function _makerCallback(QueueBid calldata bid, uint256 amountDue, uint256 ticketId, bytes calldata makerData)
        internal
    {
        address maker = bid.maker;
        // A call to an address without code succeeds; a maker that asked for a callback must be a contract
        if (maker.code.length == 0) revert MakerCallbackFailed();
        bytes memory cd = abi.encodeCall(
            IQueueMakerCallback.onQueueRFQFill, (bid.payoutToken, amountDue, bid.adapter, ticketId, makerData)
        );
        assembly ("memory-safe") {
            if iszero(call(CALLBACK_GAS, maker, 0, add(cd, 0x20), mload(cd), 0, 0)) {
                let n := returndatasize()
                if gt(n, CALLBACK_REVERT_BYTES) { n := CALLBACK_REVERT_BYTES }
                let p := mload(0x40)
                returndatacopy(p, 0, n)
                revert(p, n)
            }
        }
    }

    function _consumeBid(QueueBid calldata bid, bytes calldata signature, uint256 faceValue)
        internal
        returns (bytes32 bHash)
    {
        bHash = hashBid(bid);
        uint256 alreadyFilled = filledFaceValue[bHash];
        // Subtraction check avoids raw Panic(0x11) on extreme faceValue near uint256.max (L-01)
        if (alreadyFilled > bid.maxTotalFace || faceValue > bid.maxTotalFace - alreadyFilled) {
            revert BudgetExceeded();
        }
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator(), bHash));
        _verifySignature(bid.maker, digest, signature);
        filledFaceValue[bHash] = alreadyFilled + faceValue;
    }

    function _validateClaim(QueueBid calldata bid, uint256 ticketId) internal view returns (uint256 faceValue) {
        ClaimInfo memory info = IQueueAdapter(bid.adapter).getClaimInfo(ticketId);
        if (info.isClaimed) revert AlreadyClaimed();
        if (info.owner != msg.sender) revert NotTicketOwner();
        if (info.payoutToken != bid.payoutToken) revert PayoutTokenMismatch();
        if (bid.requireSafe && !info.isSafe) revert UnsafeQueueState();
        if (!bid.allowClaimable && info.isClaimable) revert AlreadyClaimable();
        if (info.queuePosition > bid.maxQueuePos) revert QueuePositionTooFar();
        faceValue = info.faceValue;
        if (faceValue == 0 || faceValue < bid.minFaceValue || faceValue > bid.maxFaceValue) {
            revert FaceValueOutOfBounds();
        }
    }

    function _settleTokens(address token, address maker, address payoutRecipient, uint256 sellerPayout, uint256 fee)
        internal
    {
        // `maker` is strictly authenticated via EIP-712/EIP-1271 signature in `_consumeBid` before transfer.
        // Direct atomic settlement guarantees QueueRFQ retains 0 tokens before and after execution.
        if (sellerPayout > 0) {
            uint256 balBefore = IERC20Minimal(token).balanceOf(payoutRecipient);
            // forge-lint: disable-next-line(arbitrary-send-erc20)
            token.safeTransferFrom(maker, payoutRecipient, sellerPayout);
            if (IERC20Minimal(token).balanceOf(payoutRecipient) - balBefore < sellerPayout) {
                revert InsufficientDelivery();
            }
        }
        if (fee > 0 && feeRecipient != maker) {
            uint256 feeBefore = IERC20Minimal(token).balanceOf(feeRecipient);
            // forge-lint: disable-next-line(arbitrary-send-erc20)
            token.safeTransferFrom(maker, feeRecipient, fee);
            if (IERC20Minimal(token).balanceOf(feeRecipient) - feeBefore < fee) {
                revert InsufficientDelivery();
            }
        }
    }

    function _verifySignature(address maker, bytes32 digest, bytes calldata signature) internal view {
        if (maker.code.length > 0) {
            bytes memory cd = abi.encodeCall(IERC1271.isValidSignature, (digest, signature));
            bool ok;
            bytes32 word;
            // N-05: fixed gas stipend and a 32-byte output window, so neither an INVALID opcode nor a
            //       multi-megabyte return can make the taker pay for more than EIP1271_GAS.
            assembly ("memory-safe") {
                mstore(0x00, 0)
                ok := staticcall(EIP1271_GAS, maker, add(cd, 0x20), mload(cd), 0x00, 0x20)
                ok := and(ok, eq(returndatasize(), 0x20))
                word := mload(0x00)
            }
            // Strict 32-byte ABI-encoded bytes4 return per EIP-1271 (L-01): padding must be clean
            if (!ok || word != bytes32(EIP1271_MAGIC)) revert InvalidSignature();
            return;
        }
        if (signature.length != 65) revert InvalidSignature();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 0x20))
            v := byte(0, calldataload(add(signature.offset, 0x40)))
        }
        if (uint256(s) > SECP256K1N_HALF || (v != 27 && v != 28)) revert InvalidSignature();
        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0) || recovered != maker) revert InvalidSignature();
    }

    function _computeDomainSeparator() internal view returns (bytes32) {
        return keccak256(abi.encode(EIP712_DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    /// @dev Overflow-free 512-bit floor(x * y / d).
    function _mulDivDown(uint256 x, uint256 y, uint256 d) internal pure returns (uint256 z) {
        assembly ("memory-safe") {
            let mm := mulmod(x, y, not(0))
            let prod0 := mul(x, y)
            let prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            if iszero(gt(d, prod1)) { revert(0, 0) }
            if iszero(prod1) {
                z := div(prod0, d)
            }
            if prod1 {
                let rem := mulmod(x, y, d)
                prod1 := sub(prod1, gt(rem, prod0))
                prod0 := sub(prod0, rem)
                let twos := and(d, sub(0, d))
                d := div(d, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
                prod0 := or(prod0, mul(prod1, twos))
                let inv := xor(mul(3, d), 2)
                inv := mul(inv, sub(2, mul(d, inv)))
                inv := mul(inv, sub(2, mul(d, inv)))
                inv := mul(inv, sub(2, mul(d, inv)))
                inv := mul(inv, sub(2, mul(d, inv)))
                inv := mul(inv, sub(2, mul(d, inv)))
                inv := mul(inv, sub(2, mul(d, inv)))
                z := mul(prod0, inv)
            }
        }
    }

    /// @dev Overflow-free 512-bit ceil(x * y / d).
    function _mulDivUp(uint256 x, uint256 y, uint256 d) internal pure returns (uint256 z) {
        z = _mulDivDown(x, y, d);
        assembly ("memory-safe") {
            if mulmod(x, y, d) {
                if iszero(lt(z, not(0))) { revert(0, 0) }
                z := add(z, 1)
            }
        }
    }
}
