// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/proxy/Clones.sol";
import "./splitter/AdminControlledSplitter.sol";
import "./splitter/Errors.sol";
import "./PrizePoolVault.sol";

/**
 * @title PrizePoolFactory
 * @notice Deploys a deterministic (PrizePoolVault, AdminControlledSplitter) pair for any
 *         Comment Protocol domain or discussion topic, tracked in Ethereum USDC.
 */
contract PrizePoolFactory is Ownable2Step {
    uint16 public constant MAX_DAILY_BPS = 2_000;

    address public immutable usdc;
    address public immutable splitterTemplate;
    uint16 public defaultDailyBps = 100; // 1% per day

    struct PoolDeployment {
        address vault;
        address splitter;
        bool exists;
    }

    mapping(bytes32 => PoolDeployment) public pools;

    event PoolCreated(
        bytes32 indexed topicHash,
        string topicKey,
        address indexed vault,
        address indexed splitter,
        uint16 dailyBps
    );
    event DefaultDailyBpsUpdated(uint16 oldBps, uint16 newBps);

    error PoolAlreadyExists(bytes32 topicHash);
    error InvalidBps();
    error EmptyTopicKey();

    constructor(
        address initialOwner,
        address usdcToken,
        address splitterTemplate_
    ) Ownable(initialOwner) {
        if (
            initialOwner == address(0) ||
            usdcToken == address(0) ||
            splitterTemplate_ == address(0)
        ) {
            revert InvalidAddress();
        }
        usdc = usdcToken;
        splitterTemplate = splitterTemplate_;
    }

    /// SC-13: Disable renounceOwnership to prevent permanent factory lockup.
    function renounceOwnership() public override onlyOwner {
        revert OwnershipRenouncementDisabled();
    }

    /// SC-15: Owner-only setter for `defaultDailyBps` (bounded 1..=2000 bps).
    function setDefaultDailyBps(uint16 newBps) external onlyOwner {
        if (newBps == 0 || newBps > MAX_DAILY_BPS) revert InvalidBps();
        uint16 oldBps = defaultDailyBps;
        defaultDailyBps = newBps;
        emit DefaultDailyBpsUpdated(oldBps, newBps);
    }

    function computeTopicHash(string memory topicKey) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(topicKey));
    }

    function getPool(
        string memory topicKey
    ) external view returns (address vault, address splitter, bool exists) {
        PoolDeployment memory p = pools[computeTopicHash(topicKey)];
        return (p.vault, p.splitter, p.exists);
    }

    function createPool(
        string memory topicKey,
        address operator
    ) external onlyOwner returns (address vault, address splitter) {
        if (bytes(topicKey).length == 0) revert EmptyTopicKey();
        if (operator == address(0)) revert InvalidAddress();

        bytes32 topicHash = computeTopicHash(topicKey);
        if (pools[topicHash].exists) revert PoolAlreadyExists(topicHash);

        splitter = Clones.cloneDeterministic(splitterTemplate, topicHash);
        PrizePoolVault deployedVault = new PrizePoolVault(
            operator,
            usdc,
            payable(splitter),
            topicKey,
            defaultDailyBps
        );
        vault = address(deployedVault);

        address[] memory tokens = new address[](1);
        tokens[0] = usdc;
        // Vault owns the splitter so syncSharesAndDrip can atomically update shares & drip 1% USDC.
        // SC-15: Enable CONFIG_REQUIRE_SELF_WITHDRAW to prevent setBeneficiary front-running.
        InitializableSplitter(splitter).init(
            vault,
            tokens,
            address(0),
            CONFIG_REQUIRE_SELF_WITHDRAW
        );

        pools[topicHash] = PoolDeployment({ vault: vault, splitter: splitter, exists: true });
        emit PoolCreated(topicHash, topicKey, vault, splitter, defaultDailyBps);
    }
}
