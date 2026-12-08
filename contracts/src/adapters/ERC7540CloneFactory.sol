// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20Minimal, SafeTransferLib} from "../interfaces/IERC20Minimal.sol";
import {ClaimInfo, IQueueAdapter} from "../interfaces/IQueueAdapter.sol";
import {QueueRFQ} from "../QueueRFQ.sol";

interface IERC7540RedeemVault {
    function asset() external view returns (address);
    function convertToAssets(uint256 shares) external view returns (uint256);
    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256 requestId);
    function pendingRedeemRequest(uint256 requestId, address controller) external view returns (uint256 shares);
    function claimableRedeemRequest(uint256 requestId, address controller) external view returns (uint256 shares);
    function redeem(uint256 shares, address receiver, address controller) external returns (uint256 assets);
    function maxRedeem(address controller) external view returns (uint256 shares);
    function maxWithdraw(address controller) external view returns (uint256 assets);
}

/// @notice Minimal proxy target holding one isolated ERC-7540 redemption request.
/// @dev `ADAPTER` is an immutable bytecode constant — zero uninitialized proxy attack surface.
contract ERC7540TicketClone {
    using SafeTransferLib for address;

    address public immutable ADAPTER;

    error ZeroAddress();
    error OnlyAdapter();

    constructor(address _adapter) {
        if (_adapter == address(0)) revert ZeroAddress();
        ADAPTER = _adapter;
    }

    function execRequestRedeem(address vault, uint256 shares) external returns (uint256 requestId) {
        if (msg.sender != ADAPTER) revert OnlyAdapter();
        if (vault == address(0)) revert ZeroAddress();
        // M-04: per ERC-7540, owner == msg.sender needs no allowance; some vaults revert on self-approve.
        // Only issue best-effort approval if current allowance < shares.
        (bool okA, bytes memory dataA) =
            vault.staticcall(abi.encodeCall(IERC20Minimal.allowance, (address(this), vault)));
        if (okA && dataA.length == 32 && abi.decode(dataA, (uint256)) < shares) {
            (bool okApprove,) = vault.call(abi.encodeCall(IERC20Minimal.approve, (vault, shares)));
            if (!okApprove) {
                // Intentionally ignored: ERC-7540 vaults may reject self-approval when owner == msg.sender
            }
        }
        requestId = IERC7540RedeemVault(vault).requestRedeem(shares, address(this), address(this));
    }

    function execClaim(address vault, uint256 shares, address receiver) external returns (uint256 assets) {
        if (msg.sender != ADAPTER) revert OnlyAdapter();
        if (vault == address(0) || receiver == address(0)) revert ZeroAddress();
        assets = IERC7540RedeemVault(vault).redeem(shares, receiver, address(this));
    }

    /// @notice N-01: move tokens that a vault pushed to this controller (auto-claim inside `requestRedeem`,
    ///         airdrops, donations) to `to`. Only the adapter can call it, and only for the ticket owner.
    function sweep(address token, address to) external returns (uint256 amount) {
        if (msg.sender != ADAPTER) revert OnlyAdapter();
        if (token == address(0) || to == address(0)) revert ZeroAddress();
        amount = IERC20Minimal(token).balanceOf(address(this));
        if (amount != 0) token.safeTransfer(to, amount);
    }
}

/// @title ERC7540QueueAdapter
/// @notice Vault-isolated, permissionless EIP-1167 wrapper turning ONE specific ERC-7540 vault's
///         asynchronous redemption queue (Lagoon, Centrifuge, Maple, Mellow, infiniFi, Strata)
///         into transferable bearer tickets compatible with QueueRFQ — zero vault changes needed.
/// @dev Hardening:
///      - Immutable `vault` binds `bid.adapter` to a single vault (no fake-vault substitution).
///      - H-01: supports partial ERC-7540 epoch settlements without burning remaining pending shares.
///      - M-04: measures exact received share delta into clone; uses full uint256 timestamp.
///      - EIP-1153 transient reentrancy lock on minting and claiming.
contract ERC7540QueueAdapter is IQueueAdapter {
    using SafeTransferLib for address;

    bytes32 private constant LOCK_SLOT =
        0x91e6b4f3a8d2c7104e5b3f881a0c9d4e7f2b6a1503c8d4e1f9a2b3c4d5e6f702;
    /// @dev Separate transient lock held during `claim()` to block cross-function and read-only reentrancy (M-05)
    ///      without blocking the `requestAndFill -> QueueRFQ -> transferClaim` call path.
    bytes32 private constant CLAIM_LOCK_SLOT =
        0x91e6b4f3a8d2c7104e5b3f881a0c9d4e7f2b6a1503c8d4e1f9a2b3c4d5e6f703;

    struct TicketMeta {
        address clone;
        uint256 vaultRequestId;
        uint256 totalShares;
        uint256 claimedShares;
        uint256 createdAt;
        bool fullyClaimed;
    }

    address public immutable queueRFQ;
    address public immutable vault;
    address public immutable asset;
    address public immutable cloneImpl;

    uint256 public nextTicketId = 1;
    mapping(uint256 ticketId => address) public ownerOf;
    mapping(uint256 ticketId => address) public getApproved;
    mapping(uint256 ticketId => TicketMeta) public tickets;

    event TicketMinted(uint256 indexed ticketId, address indexed owner, address clone, uint256 shares);
    event TicketTransferred(uint256 indexed ticketId, address indexed from, address indexed to);
    event TicketApproval(uint256 indexed ticketId, address indexed owner, address indexed spender);
    event TicketClaimed(
        uint256 indexed ticketId, address indexed receiver, uint256 sharesRedeemed, uint256 assets, bool finalClaim
    );

    error OnlyQueueRFQ();
    error NotAuthorized();
    error ZeroAmount();
    error ZeroAddress();
    error AlreadyClaimed();
    error CloneDeployFailed();
    error NotClaimable();
    error AdapterMismatch();
    error Reentrancy();
    error InvalidReceiver();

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

    modifier notInClaim() {
        uint256 locked;
        assembly ("memory-safe") {
            locked := tload(CLAIM_LOCK_SLOT)
        }
        if (locked != 0) revert Reentrancy();
        _;
    }

    modifier claimLock() {
        uint256 locked;
        assembly ("memory-safe") {
            locked := tload(CLAIM_LOCK_SLOT)
        }
        if (locked != 0) revert Reentrancy();
        assembly ("memory-safe") {
            tstore(CLAIM_LOCK_SLOT, 1)
        }
        _;
        assembly ("memory-safe") {
            tstore(CLAIM_LOCK_SLOT, 0)
        }
    }

    constructor(address _queueRFQ, address _vault) {
        if (_queueRFQ == address(0) || _vault == address(0)) revert ZeroAddress();
        address _asset = IERC7540RedeemVault(_vault).asset();
        if (_asset == address(0)) revert ZeroAddress();
        queueRFQ = _queueRFQ;
        vault = _vault;
        asset = _asset;
        cloneImpl = address(new ERC7540TicketClone(address(this)));
    }

    /// @notice Enter the pinned ERC-7540 vault's async queue via an isolated EIP-1167 clone.
    function requestRedeemTicket(uint256 shares) external nonReentrant returns (uint256 ticketId, address clone) {
        (ticketId, clone) = _mintTicket(msg.sender, msg.sender, shares);
    }

    /// @notice 1-TX pre-queue instant exit for any ERC-7540 vault (shares -> clone queue -> instant asset).
    function requestAndFill(
        uint256 shares,
        QueueRFQ.QueueBid calldata bid,
        bytes calldata signature,
        uint256 minSellerPayout,
        bytes calldata makerData
    ) external nonReentrant returns (uint256 ticketId, address clone, uint256 sellerPayout, uint256 fee) {
        if (bid.adapter != address(this)) revert AdapterMismatch();
        (ticketId, clone) = _mintTicket(msg.sender, address(this), shares);
        (sellerPayout, fee) =
            QueueRFQ(queueRFQ).fillBidTo(bid, signature, ticketId, minSellerPayout, msg.sender, makerData);
    }

    function approve(address spender, uint256 ticketId) external notInClaim {
        address owner = ownerOf[ticketId];
        if (owner != msg.sender) revert NotAuthorized();
        getApproved[ticketId] = spender;
        emit TicketApproval(ticketId, owner, spender);
    }

    function transferFrom(address from, address to, uint256 ticketId) external notInClaim {
        if (to == address(0)) revert ZeroAddress();
        if (ownerOf[ticketId] != from) revert NotAuthorized();
        if (msg.sender != from && getApproved[ticketId] != msg.sender) revert NotAuthorized();
        delete getApproved[ticketId];
        ownerOf[ticketId] = to;
        emit TicketTransferred(ticketId, from, to);
    }

    /// @notice Claim settled underlying once an ERC-7540 epoch finalizes (supports partial claims, H-01).
    /// @dev Burns the ticket only when this call redeemed shares AND pending, claimable and the clone's asset
    ///      balance then all read 0.
    ///      R-02: a call that only swept assets out of the clone never burns, because a vault can read 0 / 0
    ///      while it still owes the controller (for example a frozen controller on Centrifuge).
    ///      The return value is what left the vault and the clone for `receiver` in this call.
    ///      Holds `claimLock` to prevent cross-function and read-only reentrancy into transfer/fill/view (M-05).
    function claim(uint256 ticketId, address receiver) external nonReentrant claimLock returns (uint256 assets) {
        if (receiver == address(0)) revert ZeroAddress();
        address owner = ownerOf[ticketId];
        if (owner != msg.sender) revert NotAuthorized();
        TicketMeta storage t = tickets[ticketId];
        if (t.fullyClaimed) revert AlreadyClaimed();
        // R-18: paying the ticket's own clone moves nothing out and would count the same assets twice
        if (receiver == t.clone) revert InvalidReceiver();

        uint256 claimable = IERC7540RedeemVault(vault).claimableRedeemRequest(t.vaultRequestId, t.clone);
        // N-01: assets already sitting in the clone belong to the ticket (see `ERC7540TicketClone.sweep`)
        uint256 stranded = IERC20Minimal(asset).balanceOf(t.clone);
        if (claimable == 0 && stranded == 0) revert NotClaimable();

        if (claimable != 0) {
            try ERC7540TicketClone(t.clone).execClaim(vault, claimable, receiver) returns (uint256 out) {
                assets = out;
            } catch {
                // N-01b: some vaults round `maxRedeem` below `claimableRedeemRequest`. Claim what the vault
                //        will pay now; the remainder stays on the ticket instead of bricking it.
                uint256 maxShares = IERC7540RedeemVault(vault).maxRedeem(t.clone);
                if (maxShares == 0 || maxShares >= claimable) revert NotClaimable();
                claimable = maxShares;
                assets = ERC7540TicketClone(t.clone).execClaim(vault, claimable, receiver);
            }
            t.claimedShares += claimable;
        }
        // Re-read clone balance after execClaim so assets pushed during redeem() are also swept (N-01).
        uint256 postBal = IERC20Minimal(asset).balanceOf(t.clone);
        if (postBal != 0) assets += ERC7540TicketClone(t.clone).sweep(asset, receiver);

        uint256 remPending = IERC7540RedeemVault(vault).pendingRedeemRequest(t.vaultRequestId, t.clone);
        uint256 remClaimable = IERC7540RedeemVault(vault).claimableRedeemRequest(t.vaultRequestId, t.clone);
        uint256 remStranded = IERC20Minimal(asset).balanceOf(t.clone);
        bool finalClaim = (claimable != 0 && remPending == 0 && remClaimable == 0 && remStranded == 0);
        if (finalClaim) {
            t.fullyClaimed = true;
            delete getApproved[ticketId];
            // TicketTransferred(..., address(0)) emitted immediately below
            // forge-lint: disable-next-line(missing-events-access-control)
            delete ownerOf[ticketId];
            // forge-lint: disable-next-line(reentrancy-events)
            emit TicketTransferred(ticketId, owner, address(0));
        }

        // Protected by EIP-1153 nonReentrant lock
        // forge-lint: disable-next-line(reentrancy-events)
        emit TicketClaimed(ticketId, receiver, claimable, assets, finalClaim);
    }

    /// @inheritdoc IQueueAdapter
    /// @dev `isSafe` is true ONLY when every share this ticket still owns is claimable at a locked price.
    ///      Makers set `requireSafe = true` for settled claims or `false` to bid on pending requests.
    ///      Face value = settled assets (N-03) + own pending shares at the live rate + assets in the clone (N-01).
    ///      On this adapter `isSafe` implies `isClaimable`: a bid with `requireSafe = true` also needs
    ///      `allowClaimable = true`, and a bid on pending requests needs `requireSafe = false`.
    function getClaimInfo(uint256 ticketId) external view notInClaim returns (ClaimInfo memory info) {
        TicketMeta memory t = tickets[ticketId];
        if (t.clone == address(0) || t.fullyClaimed) {
            return ClaimInfo(address(0), address(0), 0, 0, false, false, true);
        }
        uint256 claimableShares = IERC7540RedeemVault(vault).claimableRedeemRequest(t.vaultRequestId, t.clone);
        uint256 pendingShares = IERC7540RedeemVault(vault).pendingRedeemRequest(t.vaultRequestId, t.clone);
        uint256 stranded = IERC20Minimal(asset).balanceOf(t.clone);

        // N-03: claimable shares redeem at the rate fixed at settlement, which `maxWithdraw` reports.
        //       `convertToAssets` is the live rate and only an upper bound.
        uint256 claimableAssets;
        bool priced = true;
        if (claimableShares != 0) {
            claimableAssets = IERC7540RedeemVault(vault).convertToAssets(claimableShares);
            (bool ok, bytes memory ret) =
                vault.staticcall(abi.encodeCall(IERC7540RedeemVault.maxWithdraw, (t.clone)));
            if (ok && ret.length == 32) {
                uint256 locked = abi.decode(ret, (uint256));
                if (locked < claimableAssets) claimableAssets = locked;
                // R-03: `maxWithdraw` is controller-wide. If the controller holds claimable shares outside this
                //       ticket's request, the cap above proves nothing about this request's locked price.
                //       R-16: an unreadable `maxRedeem` fails closed, like an unreadable `maxWithdraw`.
                (ok, ret) = vault.staticcall(abi.encodeCall(IERC7540RedeemVault.maxRedeem, (t.clone)));
                if (!ok || ret.length != 32 || abi.decode(ret, (uint256)) > claimableShares) priced = false;
            } else {
                priced = false;
            }
        }

        // N-09: on vaults that aggregate requests per controller, anyone can add pending shares to this clone.
        //       Once the ticket's own shares are all claimable, any pending balance is foreign: it neither
        //       makes the ticket unsafe nor counts towards face (the ticket holder simply receives it later).
        // R-17: cash in the clone is NOT evidence that pending shares are foreign. A vault that partly fulfils
        //       a request leaves the ticket's own remainder pending next to the cash, and dropping it from
        //       face while reporting `isSafe` would misprice the ticket. See R-14 for the accepted remainder.
        uint256 own = t.totalShares > t.claimedShares ? t.totalShares - t.claimedShares : 0;
        bool foreignPending = pendingShares != 0 && claimableShares >= own;
        uint256 pendingAssets =
            (pendingShares != 0 && !foreignPending) ? IERC7540RedeemVault(vault).convertToAssets(pendingShares) : 0;

        // R-01: assets in the clone count as settled only once nothing of the ticket's own is still pending.
        //       Otherwise 1 wei sent to a clone would flip `isClaimable` on a pending ticket.
        bool settled = claimableShares != 0 || (stranded != 0 && (pendingShares == 0 || foreignPending));
        info = ClaimInfo({
            owner: ownerOf[ticketId],
            payoutToken: asset,
            faceValue: claimableAssets + pendingAssets + stranded,
            queuePosition: t.createdAt,
            isSafe: priced && settled && (pendingShares == 0 || foreignPending),
            isClaimable: settled,
            isClaimed: claimableShares + pendingShares == 0 && stranded == 0
        });
    }

    function transferClaim(uint256 ticketId, address from, address to) external notInClaim {
        if (msg.sender != queueRFQ) revert OnlyQueueRFQ();
        if (ownerOf[ticketId] != from) revert NotAuthorized();
        if (to == address(0)) revert ZeroAddress();
        delete getApproved[ticketId];
        // TicketTransferred emitted immediately below
        // forge-lint: disable-next-line(missing-events-access-control)
        ownerOf[ticketId] = to;
        emit TicketTransferred(ticketId, from, to);
    }

    function _mintTicket(address from, address ticketOwner, uint256 shares)
        internal
        returns (uint256 ticketId, address clone)
    {
        if (shares == 0) revert ZeroAmount();
        ticketId = nextTicketId++;
        // R-04: the controller address must not be knowable before the mint's own block. With a predictable
        //       address anyone could open a request for the next clone and, on vaults that allow one live
        //       request per controller, block every mint until that request settles.
        //       This is a salt, not a source of randomness: nothing of value depends on its distribution.
        // forge-lint: disable-next-line(weak-prng)
        clone = _deployClone(
            cloneImpl, keccak256(abi.encode(ticketId, from, blockhash(block.number - 1), block.prevrandao))
        );

        uint256 beforeBal = IERC20Minimal(vault).balanceOf(clone);
        vault.safeTransferFrom(from, clone, shares);
        uint256 received = IERC20Minimal(vault).balanceOf(clone) - beforeBal;
        if (received == 0) revert ZeroAmount();

        uint256 vaultReqId = ERC7540TicketClone(clone).execRequestRedeem(vault, received);

        tickets[ticketId] = TicketMeta({
            clone: clone,
            vaultRequestId: vaultReqId,
            totalShares: received,
            claimedShares: 0,
            createdAt: block.timestamp,
            fullyClaimed: false
        });
        ownerOf[ticketId] = ticketOwner;

        // Protected by EIP-1153 nonReentrant lock
        // forge-lint: disable-next-line(reentrancy-events)
        emit TicketMinted(ticketId, ticketOwner, clone, received);
    }

    /// @dev Standard 45-byte EIP-1167 minimal proxy deployed deterministically via CREATE2.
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

/// @title ERC7540AdapterFactory
/// @notice Deterministic deployer creating isolated per-vault `ERC7540QueueAdapter` instances.
contract ERC7540AdapterFactory {
    address public immutable queueRFQ;
    mapping(address vault => address adapter) public adapterOf;

    event AdapterDeployed(address indexed vault, address indexed adapter);

    error ZeroAddress();
    error AlreadyDeployed();

    constructor(address _queueRFQ) {
        if (_queueRFQ == address(0)) revert ZeroAddress();
        queueRFQ = _queueRFQ;
    }

    function deployAdapter(address vault) external returns (address adapter) {
        if (vault == address(0)) revert ZeroAddress();
        if (adapterOf[vault] != address(0)) revert AlreadyDeployed();
        adapter = address(new ERC7540QueueAdapter{salt: bytes32(uint256(uint160(vault)))}(queueRFQ, vault));
        adapterOf[vault] = adapter;
        // Constructor only queries immutable vault.asset(); no untrusted callback executes
        // forge-lint: disable-next-line(reentrancy-events)
        emit AdapterDeployed(vault, adapter);
    }
}
