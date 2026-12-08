// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {QueueRFQ} from "../src/QueueRFQ.sol";
import {LidoWithdrawalAdapter, ILidoWithdrawalQueue} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {EtherFiWithdrawalAdapter, IEtherFiWithdrawRequestNFT} from "../src/adapters/EtherFiWithdrawalAdapter.sol";
import {AaveV3MakerVault, IAaveV3Pool} from "../src/maker/AaveV3MakerVault.sol";

interface VmTestnet {
    function envAddress(string calldata name) external view returns (address);
    function envOr(string calldata name, uint256 defaultValue) external view returns (uint256);
    function envOr(string calldata name, address defaultValue) external view returns (address);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/// @notice Minimal permissionless faucet ERC-20 for Sepolia/Hoodi integration tests ONLY.
/// @dev Never deploy to Ethereum mainnet.
contract TestnetToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply;

    mapping(address account => uint256 amount) public balanceOf;
    mapping(address owner => mapping(address spender => uint256 amount)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory tokenName, string memory tokenSymbol) {
        name = tokenName;
        symbol = tokenSymbol;
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        return _move(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            require(allowed >= amount, "ALLOWANCE");
            allowance[from][msg.sender] = allowed - amount;
        }
        return _move(from, to, amount);
    }

    function _move(address from, address to, uint256 amount) internal returns (bool) {
        require(balanceOf[from] >= amount, "BALANCE");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }

    // 1:1 stETH/eETH test stubs for LidoWithdrawalAdapter & EtherFiWithdrawalAdapter.
    function getPooledEthByShares(uint256 sharesAmount) external pure returns (uint256) {
        return sharesAmount;
    }

    function getSharesByPooledEth(uint256 ethAmount) external pure returns (uint256) {
        return ethAmount;
    }

    function stEthPerToken() external pure returns (uint256) {
        return 1e18;
    }

    function paused() external pure returns (bool) {
        return false;
    }

    function pausedUntil() external pure returns (uint256) {
        return 0;
    }
}

/// @notice Minimal Lido-compatible withdrawal queue NFT for Sepolia/Hoodi dry-runs ONLY.
contract TestnetLidoQueue is ILidoWithdrawalQueue {
    TestnetToken public immutable stETH;
    TestnetToken public immutable wstETH;

    uint256 public lastRequestId;
    uint256 public lastFinalizedId;
    uint256 public unfinalizedStETH;
    bool public isBunkerModeActive;
    bool public isPaused;

    mapping(uint256 requestId => WithdrawalRequestStatus status) internal _reqs;
    mapping(uint256 requestId => address approved) public getApproved;
    mapping(address owner => mapping(address operator => bool allowed)) public isApprovedForAll;

    constructor(address stEthAddr, address wstEthAddr) {
        stETH = TestnetToken(stEthAddr);
        wstETH = TestnetToken(wstEthAddr);
    }

    function getLastRequestId() external view returns (uint256) {
        return lastRequestId;
    }

    function getLastFinalizedRequestId() external view returns (uint256) {
        return lastFinalizedId;
    }

    function getLastCheckpointIndex() external pure returns (uint256) {
        return 1;
    }

    function requestWithdrawals(uint256[] calldata amounts, address owner)
        external
        returns (uint256[] memory requestIds)
    {
        return _request(stETH, amounts, owner);
    }

    function requestWithdrawalsWstETH(uint256[] calldata amounts, address owner)
        external
        returns (uint256[] memory requestIds)
    {
        return _request(wstETH, amounts, owner);
    }

    function _request(TestnetToken token, uint256[] calldata amounts, address owner)
        internal
        returns (uint256[] memory requestIds)
    {
        require(!isPaused, "PAUSED");
        uint256 len = amounts.length;
        requestIds = new uint256[](len);
        for (uint256 i = 0; i < len; ++i) {
            uint256 amt = amounts[i];
            require(token.transferFrom(msg.sender, address(this), amt), "TRANSFER_FAIL");
            uint256 id = ++lastRequestId;
            // forge-lint: disable-next-line(block-timestamp)
            _reqs[id] = WithdrawalRequestStatus(amt, amt, owner, block.timestamp, false, false);
            unfinalizedStETH += amt;
            requestIds[i] = id;
        }
    }

    function finalizeUpTo(uint256 targetId) external {
        require(targetId <= lastRequestId && targetId > lastFinalizedId, "BAD_TARGET");
        for (uint256 id = lastFinalizedId + 1; id <= targetId; ++id) {
            _reqs[id].isFinalized = true;
            unfinalizedStETH -= _reqs[id].amountOfStETH;
        }
        lastFinalizedId = targetId;
    }

    function getWithdrawalStatus(uint256[] calldata requestIds)
        external
        view
        returns (WithdrawalRequestStatus[] memory statuses)
    {
        statuses = new WithdrawalRequestStatus[](requestIds.length);
        for (uint256 i = 0; i < requestIds.length; ++i) {
            statuses[i] = _reqs[requestIds[i]];
        }
    }

    function findCheckpointHints(uint256[] calldata requestIds, uint256, uint256)
        external
        pure
        returns (uint256[] memory hintIds)
    {
        hintIds = new uint256[](requestIds.length);
        for (uint256 i = 0; i < requestIds.length; ++i) {
            hintIds[i] = 1;
        }
    }

    function getClaimableEther(uint256[] calldata requestIds, uint256[] calldata)
        external
        view
        returns (uint256[] memory claimableEthValues)
    {
        claimableEthValues = new uint256[](requestIds.length);
        for (uint256 i = 0; i < requestIds.length; ++i) {
            WithdrawalRequestStatus memory s = _reqs[requestIds[i]];
            claimableEthValues[i] = (s.isFinalized && !s.isClaimed) ? s.amountOfStETH : 0;
        }
    }

    function ownerOf(uint256 requestId) external view returns (address) {
        address o = _reqs[requestId].owner;
        require(o != address(0), "UNKNOWN_ID");
        return o;
    }

    function approve(address to, uint256 requestId) external {
        require(_reqs[requestId].owner == msg.sender, "NOT_OWNER");
        getApproved[requestId] = to;
    }

    function setApprovalForAll(address operator, bool approved) external {
        isApprovedForAll[msg.sender][operator] = approved;
    }

    function transferFrom(address from, address to, uint256 requestId) external {
        WithdrawalRequestStatus storage s = _reqs[requestId];
        require(s.owner == from && to != address(0), "BAD_TRANSFER");
        require(
            msg.sender == from || getApproved[requestId] == msg.sender || isApprovedForAll[from][msg.sender],
            "NOT_APPROVED"
        );
        getApproved[requestId] = address(0);
        s.owner = to;
    }
}

/// @notice Minimal ether.fi LiquidityPool stub for Sepolia/Hoodi dry-runs ONLY.
contract TestnetEtherFiPool {
    address public immutable eETH;

    constructor(address eEthAddr) {
        eETH = eEthAddr;
    }

    function amountForShare(uint256 share) external pure returns (uint256) {
        return share;
    }

    function paused() external pure returns (bool) {
        return false;
    }

    function pausedUntil() external pure returns (uint256) {
        return 0;
    }
}

/// @notice Minimal ether.fi WithdrawRequestNFT stub for Sepolia/Hoodi dry-runs ONLY.
contract TestnetEtherFiQueue is IEtherFiWithdrawRequestNFT {
    address public immutable liquidityPool;
    uint32 public nextRequestId = 1;
    uint32 public lastFinalizedRequestId;

    mapping(uint256 requestId => WithdrawRequest req) internal _reqs;
    mapping(uint256 requestId => address owner) internal _owners;
    mapping(uint256 requestId => bool done) internal _finalized;
    mapping(uint256 requestId => address approved) public getApproved;
    mapping(address owner => mapping(address operator => bool allowed)) public isApprovedForAll;

    constructor(address poolAddr) {
        liquidityPool = poolAddr;
    }

    function mintRequest(address owner, uint96 amountWei) external returns (uint256 requestId) {
        requestId = nextRequestId++;
        _reqs[requestId] = WithdrawRequest(amountWei, amountWei, true, 0);
        _owners[requestId] = owner;
    }

    function finalizeUpTo(uint32 targetId) external {
        require(targetId < nextRequestId && targetId > lastFinalizedRequestId, "BAD_TARGET");
        for (uint256 id = uint256(lastFinalizedRequestId) + 1; id <= targetId; ++id) {
            _finalized[id] = true;
        }
        lastFinalizedRequestId = targetId;
    }

    function getRequest(uint256 requestId) external view returns (WithdrawRequest memory) {
        return _reqs[requestId];
    }

    function getClaimableAmount(uint256 requestId) external view returns (uint256) {
        return _finalized[requestId] ? uint256(_reqs[requestId].amountOfEEth) : 0;
    }

    function isFinalized(uint256 requestId) external view returns (bool) {
        return _finalized[requestId];
    }

    function ownerOf(uint256 requestId) external view returns (address) {
        address o = _owners[requestId];
        require(o != address(0), "UNKNOWN_ID");
        return o;
    }

    function approve(address to, uint256 requestId) external {
        require(_owners[requestId] == msg.sender, "NOT_OWNER");
        getApproved[requestId] = to;
    }

    function setApprovalForAll(address operator, bool approved) external {
        isApprovedForAll[msg.sender][operator] = approved;
    }

    function transferFrom(address from, address to, uint256 requestId) external {
        require(_owners[requestId] == from && to != address(0), "BAD_TRANSFER");
        require(
            msg.sender == from || getApproved[requestId] == msg.sender || isApprovedForAll[from][msg.sender],
            "NOT_APPROVED"
        );
        getApproved[requestId] = address(0);
        _owners[requestId] = to;
    }

    function paused() external pure returns (bool) {
        return false;
    }

    function pausedUntil() external pure returns (uint256) {
        return 0;
    }
}

/// @notice Minimal Aave v3 style receipt token minted and burned 1:1 by `TestnetAavePool`.
/// @dev Non-transferable faucet receipt token for Sepolia/Hoodi integration tests ONLY.
contract TestnetAToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    address public immutable POOL;
    address public immutable UNDERLYING_ASSET_ADDRESS;
    uint256 public totalSupply;

    mapping(address account => uint256 amount) public balanceOf;

    event Transfer(address indexed from, address indexed to, uint256 value);

    constructor(address poolAddr, address underlyingAddr, string memory tokenName, string memory tokenSymbol) {
        require(poolAddr != address(0) && underlyingAddr != address(0), "ZERO_ADDR");
        POOL = poolAddr;
        UNDERLYING_ASSET_ADDRESS = underlyingAddr;
        name = tokenName;
        symbol = tokenSymbol;
    }

    function mint(address to, uint256 amount) external {
        require(msg.sender == POOL, "ONLY_POOL");
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function burn(address from, uint256 amount) external {
        require(msg.sender == POOL, "ONLY_POOL");
        require(balanceOf[from] >= amount, "ATOKEN_BAL");
        balanceOf[from] -= amount;
        totalSupply -= amount;
        emit Transfer(from, address(0), amount);
    }
}

/// @notice Minimal Aave v3 pool stub backed by `TestnetToken` WETH for Sepolia/Hoodi dry-runs ONLY.
contract TestnetAavePool is IAaveV3Pool {
    uint128 internal constant RAY = 1e27;
    uint128 internal constant DEMO_LIQUIDITY_RATE_RAY = 15_600_000_000_000_000_000_000_000;

    /// @dev Matches Aave v3 `DataTypes.ReserveData` 15-word static ABI layout.
    struct ReserveData {
        uint256 configuration;
        uint128 liquidityIndex;
        uint128 currentLiquidityRate;
        uint128 variableBorrowIndex;
        uint128 currentVariableBorrowRate;
        uint128 currentStableBorrowRate;
        uint40 lastUpdateTimestamp;
        uint16 id;
        address aTokenAddress;
        address stableDebtTokenAddress;
        address variableDebtTokenAddress;
        address interestRateStrategyAddress;
        uint128 accruedToTreasury;
        uint128 unbacked;
        uint128 isolationModeTotalDebt;
    }

    address public immutable weth;
    TestnetAToken public immutable aWeth;

    mapping(address asset => mapping(address account => uint256 amount)) public supplied;

    constructor(address wethAddr) {
        require(wethAddr != address(0), "ZERO_WETH");
        weth = wethAddr;
        aWeth = new TestnetAToken(address(this), wethAddr, "Ingot Test aWETH", "atWETH");
    }

    function supply(address asset, uint256 amount, address onBehalfOf, uint16) external {
        require(amount > 0, "ZERO_AMOUNT");
        require(onBehalfOf != address(0), "ZERO_USER");
        require(TestnetToken(asset).transferFrom(msg.sender, address(this), amount), "TRANSFER_FAIL");
        supplied[asset][onBehalfOf] += amount;
        if (asset == weth) {
            aWeth.mint(onBehalfOf, amount);
        }
    }

    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        require(to != address(0), "ZERO_TO");
        uint256 bal = supplied[asset][msg.sender];
        uint256 toWithdraw = amount == type(uint256).max ? bal : amount;
        require(bal >= toWithdraw, "AAVE_BAL");
        supplied[asset][msg.sender] = bal - toWithdraw;
        if (asset == weth) {
            aWeth.burn(msg.sender, toWithdraw);
        }
        require(TestnetToken(asset).transfer(to, toWithdraw), "TRANSFER_FAIL");
        return toWithdraw;
    }

    function getReserveData(address asset) external view returns (ReserveData memory data) {
        if (asset == weth) {
            data.liquidityIndex = RAY;
            data.currentLiquidityRate = DEMO_LIQUIDITY_RATE_RAY;
            data.variableBorrowIndex = RAY;
            data.aTokenAddress = address(aWeth);
        }
    }
}

/// @title DeployTestnet
/// @notice Deterministic CREATE2 sandbox deployment for Sepolia (11155111) or Hoodi (560048).
/// @dev Strictly forbids Ethereum mainnet (chainId == 1). Deploys unmodified `QueueRFQ`,
///      `LidoWithdrawalAdapter`, `EtherFiWithdrawalAdapter`, and `AaveV3MakerVault` paired with
///      faucet mocks so makers and CoW solvers can test EIP-1271 + JIT `onQueueRFQFill` callback
///      unwinds end to end without waiting for validator exits.
///      Dry-run simulation (spends $0):
///        FEE_RECIPIENT=0x000000000000000000000000000000000000FEE1 \
///        forge script script/DeployTestnet.s.sol:DeployTestnet --rpc-url https://ethereum-sepolia-rpc.publicnode.com
contract DeployTestnet {
    VmTestnet internal constant vm = VmTestnet(address(uint160(uint256(keccak256("hevm cheat code")))));
    bytes32 internal constant SALT = keccak256("Ingot.v1.testnet");

    error MainnetForbidden();
    error InvalidFeeRecipient();
    error InvalidFeeCbp();
    error InvalidVaultOwner();
    error PostDeployCheckFailed(string check);

    struct TestnetAddresses {
        address queueRFQ;
        address lidoAdapter;
        address etherFiAdapter;
        address makerVault;
        address mockWeth;
        address mockStEth;
        address mockWstEth;
        address mockLidoQueue;
        address mockEEth;
        address mockEtherFiPool;
        address mockEtherFiQueue;
        address mockAavePool;
        address mockAWeth;
        bytes32 domainSeparator;
    }

    function run() external returns (TestnetAddresses memory out) {
        if (block.chainid == 1) revert MainnetForbidden();

        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        uint256 feeCbp = vm.envOr("PROTOCOL_FEE_CBP", uint256(200));
        address vaultOwner = vm.envOr("MAKER_VAULT_OWNER", feeRecipient);
        if (feeCbp > 500) revert InvalidFeeCbp();
        if (feeCbp > 0 && feeRecipient == address(0)) revert InvalidFeeRecipient();
        if (vaultOwner == address(0)) revert InvalidVaultOwner();

        vm.startBroadcast();
        out.mockWeth = address(new TestnetToken{salt: SALT}("Ingot Test WETH", "tWETH"));
        out.mockStEth = address(new TestnetToken{salt: SALT}("Ingot Test stETH", "tstETH"));
        out.mockWstEth = address(new TestnetToken{salt: SALT}("Ingot Test wstETH", "twstETH"));
        out.mockEEth = address(new TestnetToken{salt: SALT}("Ingot Test eETH", "teETH"));

        out.mockLidoQueue = address(new TestnetLidoQueue{salt: SALT}(out.mockStEth, out.mockWstEth));
        out.mockEtherFiPool = address(new TestnetEtherFiPool{salt: SALT}(out.mockEEth));
        out.mockEtherFiQueue = address(new TestnetEtherFiQueue{salt: SALT}(out.mockEtherFiPool));

        out.queueRFQ = address(new QueueRFQ{salt: SALT}(feeRecipient, feeCbp));
        out.lidoAdapter = address(
            new LidoWithdrawalAdapter{salt: SALT}(
                out.queueRFQ, out.mockLidoQueue, out.mockWeth, out.mockStEth, out.mockWstEth
            )
        );
        out.etherFiAdapter = address(
            new EtherFiWithdrawalAdapter{salt: SALT}(out.queueRFQ, out.mockEtherFiQueue, out.mockWeth)
        );
        out.mockAavePool = address(new TestnetAavePool{salt: SALT}(out.mockWeth));
        out.makerVault = address(new AaveV3MakerVault{salt: SALT}(vaultOwner, out.queueRFQ, out.mockAavePool));
        vm.stopBroadcast();

        TestnetAavePool aavePool = TestnetAavePool(out.mockAavePool);
        address aWethAddr = aavePool.getReserveData(out.mockWeth).aTokenAddress;
        out.mockAWeth = aWethAddr;
        out.domainSeparator = QueueRFQ(out.queueRFQ).domainSeparator();

        _verifyDeployment(out, feeRecipient, feeCbp, vaultOwner);
    }

    function _verifyDeployment(
        TestnetAddresses memory out,
        address feeRecipient,
        uint256 feeCbp,
        address vaultOwner
    ) internal view {
        QueueRFQ rfq = QueueRFQ(out.queueRFQ);
        TestnetAavePool aavePool = TestnetAavePool(out.mockAavePool);
        AaveV3MakerVault makerVault = AaveV3MakerVault(out.makerVault);

        if (rfq.feeRecipient() != feeRecipient) revert PostDeployCheckFailed("feeRecipient");
        if (rfq.protocolFeeCbp() != feeCbp) revert PostDeployCheckFailed("protocolFeeCbp");
        if (LidoWithdrawalAdapter(out.lidoAdapter).queueRFQ() != out.queueRFQ) {
            revert PostDeployCheckFailed("lido.queueRFQ");
        }
        if (EtherFiWithdrawalAdapter(out.etherFiAdapter).queueRFQ() != out.queueRFQ) {
            revert PostDeployCheckFailed("etherFi.queueRFQ");
        }
        if (out.mockAWeth == address(0) || out.mockAWeth != address(aavePool.aWeth())) {
            revert PostDeployCheckFailed("aavePool.aWeth");
        }
        if (TestnetAToken(out.mockAWeth).UNDERLYING_ASSET_ADDRESS() != out.mockWeth) {
            revert PostDeployCheckFailed("aWeth.underlying");
        }
        if (makerVault.owner() != vaultOwner) revert PostDeployCheckFailed("makerVault.owner");
        if (makerVault.queueRFQ() != out.queueRFQ) revert PostDeployCheckFailed("makerVault.queueRFQ");
        if (address(makerVault.aavePool()) != out.mockAavePool) {
            revert PostDeployCheckFailed("makerVault.aavePool");
        }
    }
}
