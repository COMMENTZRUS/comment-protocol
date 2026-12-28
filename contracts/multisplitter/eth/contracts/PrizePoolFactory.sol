// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/proxy/Clones.sol";
import {FtdpAdminSplitter} from "@ftdp/eth-splitter/contracts/FtdpAdminSplitter.sol";
import "./PrizePoolVault.sol";

/**
 * @title PrizePoolFactory
 * @notice Deploys a deterministic (PrizePoolVault, FtdpAdminSplitter) pair for any
 *         Comment Protocol domain or discussion topic, tracked in Ethereum USDC.
 */
contract PrizePoolFactory is Ownable2Step {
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
        string topicType,
        string topicKey,
        address indexed vault,
        address indexed splitter,
        uint16 dailyBps
    );

    error ZeroAddress();
    error InvalidContractAddress(address target);
    error SplitterTemplateNotLocked();
    error EmptyTopicType();
    error EmptyTopicKey();
    error PoolAlreadyExists(bytes32 topicHash);
    error OwnershipRenounceDisabled();

    constructor(
        address initialOwner,
        address usdcToken,
        address splitterTemplate_
    ) Ownable(initialOwner) {
        if (usdcToken == address(0) || splitterTemplate_ == address(0)) revert ZeroAddress();
        if (usdcToken.code.length == 0) revert InvalidContractAddress(usdcToken);
        if (splitterTemplate_.code.length == 0) revert InvalidContractAddress(splitterTemplate_);
        if (!FtdpAdminSplitter(payable(splitterTemplate_)).initialized()) {
            revert SplitterTemplateNotLocked();
        }
        usdc = usdcToken;
        splitterTemplate = splitterTemplate_;
    }

    function renounceOwnership() public pure override {
        revert OwnershipRenounceDisabled();
    }

    /// @notice Computes the canonical SHA-256 prize pool topic hash matching RISC Zero guest & Solana:
    ///         `sha256("comment-protocol:pool:v1:" + topicType + ":" + topicKey)`.
    function computeTopicHash(string memory topicType, string memory topicKey)
        public
        pure
        returns (bytes32)
    {
        return sha256(abi.encodePacked("comment-protocol:pool:v1:", topicType, ":", topicKey));
    }

    function getPool(string memory topicType, string memory topicKey)
        external
        view
        returns (address vault, address splitter, bool exists)
    {
        PoolDeployment memory p = pools[computeTopicHash(topicType, topicKey)];
        return (p.vault, p.splitter, p.exists);
    }

    function createPool(string memory topicType, string memory topicKey, address operator)
        external
        onlyOwner
        returns (address vault, address splitter)
    {
        if (bytes(topicType).length == 0) revert EmptyTopicType();
        if (bytes(topicKey).length == 0) revert EmptyTopicKey();
        if (operator == address(0)) revert ZeroAddress();
        bytes32 topicHash = computeTopicHash(topicType, topicKey);
        if (pools[topicHash].exists) revert PoolAlreadyExists(topicHash);

        splitter = Clones.cloneDeterministic(splitterTemplate, topicHash);
        PrizePoolVault deployedVault = new PrizePoolVault(
            operator,
            usdc,
            payable(splitter),
            topicType,
            topicKey,
            defaultDailyBps
        );
        vault = address(deployedVault);

        address[] memory tokens = new address[](1);
        tokens[0] = usdc;
        // Vault owns the splitter so syncSharesAndDrip / settleProvenEpoch can atomically update shares & drip USDC
        FtdpAdminSplitter(payable(splitter)).init(vault, tokens, address(0), 0);

        pools[topicHash] = PoolDeployment({ vault: vault, splitter: splitter, exists: true });
        emit PoolCreated(topicHash, topicType, topicKey, vault, splitter, defaultDailyBps);
    }
}
