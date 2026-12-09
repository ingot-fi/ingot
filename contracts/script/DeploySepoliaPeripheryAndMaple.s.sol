// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {MapleSyrupAdapter} from "../src/adapters/MapleSyrupAdapter.sol";
import {AaveV3MakerVault, IAaveV3Pool} from "../src/maker/AaveV3MakerVault.sol";
import {MultiBidRouter} from "../src/periphery/MultiBidRouter.sol";

interface VmSepoliaAddon {
    function envOr(string calldata name, address defaultValue) external view returns (address);
    function envOr(string calldata name, uint256 defaultValue) external view returns (uint256);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/// @notice Minimal permissionless 6-decimal faucet ERC-20 (`tUSDC`) for Sepolia dry-runs ONLY.
contract TestnetStable6 {
    string public name;
    string public symbol;
    uint8 public constant decimals = 6;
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
}

contract TestnetMapleGlobals {
    bool public protocolPaused;
    mapping(bytes4 sig => bool paused) public isFunctionPaused;
}

contract TestnetMaplePoolManager {
    address public immutable globals;
    address public withdrawalManager;
    bool public active = true;

    constructor(address globalsAddr) {
        globals = globalsAddr;
    }

    function setWithdrawalManager(address wm) external {
        require(withdrawalManager == address(0) && wm != address(0), "ALREADY_SET");
        withdrawalManager = wm;
    }
}

contract TestnetMapleWithdrawalManager {
    address public immutable pool;
    address public immutable globals;

    uint128 public nextRequestId = 1;
    uint128 public lastRequestId;

    mapping(address owner => uint256 reqId) public requestIds;
    mapping(uint256 reqId => address owner) internal _reqOwners;
    mapping(uint256 reqId => uint256 shares) internal _reqShares;
    mapping(address owner => uint256 shares) public manualSharesAvailable;
    mapping(address owner => bool isManual) public isManualWithdrawal;

    constructor(address poolAddr, address globalsAddr) {
        pool = poolAddr;
        globals = globalsAddr;
    }

    function queue() external view returns (uint128, uint128) {
        return (nextRequestId, lastRequestId);
    }

    function requests(uint256 reqId) external view returns (address owner_, uint256 shares_) {
        return (_reqOwners[reqId], _reqShares[reqId]);
    }

    function enqueue(address owner, uint256 shares) external returns (uint256 reqId) {
        require(msg.sender == pool, "ONLY_POOL");
        require(requestIds[owner] == 0, "ACTIVE_REQ");
        reqId = ++lastRequestId;
        requestIds[owner] = reqId;
        _reqOwners[reqId] = owner;
        _reqShares[reqId] = shares;
    }

    /// @notice Permissionless testnet keeper pushing tUSDC to the next queued clone.
    function processRedemptions(uint256 maxCount) external {
        uint256 count = 0;
        while (nextRequestId <= lastRequestId && count < maxCount) {
            uint256 id = nextRequestId++;
            address owner = _reqOwners[id];
            uint256 shares = _reqShares[id];
            if (owner != address(0) && shares != 0) {
                delete _reqOwners[id];
                delete _reqShares[id];
                delete requestIds[owner];
                TestnetMapleSyrupPool(pool).pushPayout(owner, shares);
            }
            ++count;
        }
    }
}

/// @notice Minimal Maple V2 `syrupUSDC`-compatible faucet pool (`1.20 tUSDC / share`) for Sepolia ONLY.
contract TestnetMapleSyrupPool {
    string public constant name = "Ingot Test syrupUSDC";
    string public constant symbol = "tsyrupUSDC";
    uint8 public constant decimals = 6;

    address public immutable asset;
    address public immutable manager;
    uint256 public totalSupply;
    uint256 public unrealizedLosses;
    /// @dev Exchange rate scaled by 1e18 (default 1.20 tUSDC per share).
    uint256 public rateWad = 1.2e18;

    mapping(address account => uint256 amount) public balanceOf;
    mapping(address owner => mapping(address spender => uint256 amount)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(address assetAddr, address managerAddr) {
        asset = assetAddr;
        manager = managerAddr;
    }

    /// @notice Permissionless faucet minting `shares` to `to` and backing `tUSDC` inside the pool.
    function mintShares(address to, uint256 shares) external {
        totalSupply += shares;
        balanceOf[to] += shares;
        TestnetStable6(asset).mint(address(this), convertToAssets(shares));
        emit Transfer(address(0), to, shares);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return (shares * rateWad) / 1e18;
    }

    function convertToExitAssets(uint256 shares) external view returns (uint256) {
        return convertToAssets(shares);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "BALANCE");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            require(allowed >= amount, "ALLOWANCE");
            allowance[from][msg.sender] = allowed - amount;
        }
        require(balanceOf[from] >= amount, "BALANCE");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }

    function requestRedeem(uint256 shares, address owner) external returns (uint256) {
        require(msg.sender == owner && shares != 0, "AUTH_OR_ZERO");
        require(balanceOf[owner] >= shares, "BALANCE");
        balanceOf[owner] -= shares;
        address wm = TestnetMaplePoolManager(manager).withdrawalManager();
        balanceOf[wm] += shares;
        emit Transfer(owner, wm, shares);
        TestnetMapleWithdrawalManager(wm).enqueue(owner, shares);
        return shares;
    }

    function pushPayout(address receiver, uint256 shares) external {
        address wm = TestnetMaplePoolManager(manager).withdrawalManager();
        require(msg.sender == wm, "ONLY_WM");
        balanceOf[wm] -= shares;
        totalSupply -= shares;
        emit Transfer(wm, address(0), shares);
        require(TestnetStable6(asset).transfer(receiver, convertToAssets(shares)), "PAY_FAIL");
    }

    function maxRedeem(address) external pure returns (uint256) {
        return 0;
    }

    function redeem(uint256, address, address) external pure returns (uint256) {
        revert("PUSH_ONLY");
    }
}

contract TestnetUsdcAToken {
    string public constant name = "Ingot Test aUSDC";
    string public constant symbol = "atUSDC";
    uint8 public constant decimals = 6;
    address public immutable POOL;
    address public immutable UNDERLYING_ASSET_ADDRESS;
    uint256 public totalSupply;
    mapping(address account => uint256 amount) public balanceOf;

    event Transfer(address indexed from, address indexed to, uint256 value);

    constructor(address poolAddr, address usdcAddr) {
        POOL = poolAddr;
        UNDERLYING_ASSET_ADDRESS = usdcAddr;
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

/// @notice Minimal Aave v3 `tUSDC` pool stub (`3.12%` demo APR) for Sepolia Maple dry-runs ONLY.
contract TestnetUsdcAavePool is IAaveV3Pool {
    uint128 internal constant RAY = 1e27;
    uint128 internal constant DEMO_USDC_RATE_RAY = 31_200_000_000_000_000_000_000_000;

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

    address public immutable usdc;
    TestnetUsdcAToken public immutable aUsdc;

    constructor(address usdcAddr) {
        usdc = usdcAddr;
        aUsdc = new TestnetUsdcAToken(address(this), usdcAddr);
    }

    function supply(address asset, uint256 amount, address onBehalfOf, uint16) external {
        require(asset == usdc && amount != 0, "BAD_SUPPLY");
        require(TestnetStable6(usdc).transferFrom(msg.sender, address(this), amount), "TF");
        aUsdc.mint(onBehalfOf, amount);
    }

    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        require(asset == usdc, "BAD_ASSET");
        aUsdc.burn(msg.sender, amount);
        require(TestnetStable6(usdc).transfer(to, amount), "T");
        return amount;
    }

    function getReserveData(address asset) external view returns (ReserveData memory d) {
        if (asset == usdc) {
            d.liquidityIndex = RAY;
            d.currentLiquidityRate = DEMO_USDC_RATE_RAY;
            d.variableBorrowIndex = RAY;
            d.aTokenAddress = address(aUsdc);
        }
    }
}

/// @title DeploySepoliaPeripheryAndMaple
/// @notice Additive Sepolia-only (chainId 11155111) broadcast script attaching `MultiBidRouter`
///         and a live mock Maple `tsyrupUSDC` market + `AaveV3MakerVault` to the existing Sepolia
///         `QueueRFQ` (`0x3601FF8Bc0A9F088B6F5268353182E3bE827630A`). Zero mainnet usage.
contract DeploySepoliaPeripheryAndMaple {
    VmSepoliaAddon internal constant VM =
        VmSepoliaAddon(address(uint160(uint256(keccak256("hevm cheat code")))));

    address internal constant DEFAULT_SEPOLIA_RFQ = 0x3601FF8Bc0A9F088B6F5268353182E3bE827630A;
    address internal constant DEFAULT_SEPOLIA_LIDO_ADAPTER = 0x8A4fe64B29cDD1B4BC50868D2F4f1d3CBbeBC280;
    address internal constant DEFAULT_SEPOLIA_OWNER = 0x76D499858F3e7c55888a6fdF3522FA58D5893A12;
    address internal constant DEFAULT_SEPOLIA_SIGNER = 0x070f93788E23b128735bA8411D65c3E2613533F9;

    event Deployed(string label, address addr);

    function run() external {
        require(block.chainid == 11155111, "SEPOLIA_ONLY");

        address rfq = VM.envOr("QUEUE_RFQ_ADDRESS", DEFAULT_SEPOLIA_RFQ);
        address lidoAdapter = VM.envOr("LIDO_ADAPTER_ADDRESS", DEFAULT_SEPOLIA_LIDO_ADAPTER);
        address weEthRouter = VM.envOr("WEETH_ROUTER_ADDRESS", address(0));
        address vaultOwner = VM.envOr("MAKER_VAULT_OWNER", DEFAULT_SEPOLIA_OWNER);
        address makerSigner = VM.envOr("MAKER_SIGNER", DEFAULT_SEPOLIA_SIGNER);
        uint256 seedUsdc = VM.envOr("SEED_USDC_UNITS", uint256(5_000_000e6));

        VM.startBroadcast();

        MultiBidRouter multiRouter = new MultiBidRouter(rfq, lidoAdapter, weEthRouter);
        TestnetStable6 tUsdc = new TestnetStable6("Ingot Test USDC", "tUSDC");
        TestnetMapleGlobals globals = new TestnetMapleGlobals();
        TestnetMaplePoolManager mgr = new TestnetMaplePoolManager(address(globals));
        TestnetMapleSyrupPool pool = new TestnetMapleSyrupPool(address(tUsdc), address(mgr));
        TestnetMapleWithdrawalManager wm =
            new TestnetMapleWithdrawalManager(address(pool), address(globals));
        mgr.setWithdrawalManager(address(wm));

        MapleSyrupAdapter mapleAdapter = new MapleSyrupAdapter(rfq, address(pool));
        TestnetUsdcAavePool usdcAave = new TestnetUsdcAavePool(address(tUsdc));
        AaveV3MakerVault usdcVault = new AaveV3MakerVault(vaultOwner, rfq, address(usdcAave));

        if (seedUsdc > 0 && msg.sender == vaultOwner) {
            tUsdc.mint(vaultOwner, seedUsdc);
            tUsdc.approve(address(usdcVault), seedUsdc);
            usdcVault.depositToAave(address(tUsdc), seedUsdc);
            usdcVault.setAdapterAllowed(address(mapleAdapter), true);
            if (makerSigner != address(0) && makerSigner != vaultOwner) {
                usdcVault.setSigner(makerSigner);
            }
        }

        VM.stopBroadcast();

        emit Deployed("multiBidRouter", address(multiRouter));
        emit Deployed("tUsdc", address(tUsdc));
        emit Deployed("mapleGlobals", address(globals));
        emit Deployed("maplePoolManager", address(mgr));
        emit Deployed("mapleWithdrawalManager", address(wm));
        emit Deployed("mapleSyrupPool", address(pool));
        emit Deployed("mapleAdapter", address(mapleAdapter));
        emit Deployed("usdcAavePool", address(usdcAave));
        emit Deployed("aUsdc", address(usdcAave.aUsdc()));
        emit Deployed("usdcMakerVault", address(usdcVault));
    }
}
