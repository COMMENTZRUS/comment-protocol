// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Standard RISC Zero Groth16 router verifier interface (Ethereum Mainnet / Sepolia).
/// @dev Deployed canonical RISC Zero Verifier Router addresses:
///      https://dev.risczero.com/api/blockchain-integration/contracts/verifier
interface IRiscZeroVerifier {
    /// @notice Verifies that `seal` is a valid RISC Zero receipt for `imageId` and `journalDigest`.
    ///         Reverts if verification fails.
    function verify(
        bytes calldata seal,
        bytes32 imageId,
        bytes32 journalDigest
    ) external view;
}

/// @title RiscZeroTallyVerifier
/// @notice Dual-chain Ethereum verifier for Comment Protocol's daily Top-30 RISC Zero proof.
///         Verifies the exact same 1,989-byte canonical binary journal (`contracts/zk-tally/src/journal.rs`)
///         and RISC Zero Groth16 `seal` used on Solana, allowing one daily Bonsai/Boundless proof
///         to settle BOTH Ethereum and Solana prize-pool Multi-Splitters permissionlessly.
contract RiscZeroTallyVerifier {
    uint256 public constant MAX_TOP_N = 30;
    uint256 public constant JOURNAL_HEADER_LEN = 69; // 4 (epoch) + 32 (poolHash) + 32 (voteRoot) + 1 (count)
    uint256 public constant WINNER_SLOT_LEN = 64; // 32 (solPubkey) + 20 (evmAddr) + 8 (score) + 4 (commentCount)
    uint256 public constant JOURNAL_TOTAL_LEN = JOURNAL_HEADER_LEN + MAX_TOP_N * WINNER_SLOT_LEN; // 1,989 bytes

    address public owner;
    address public pendingOwner;
    IRiscZeroVerifier public immutable riscZeroVerifier;
    bytes32 public imageId;

    struct ProvenEpoch {
        uint32 epochYyyymmdd;
        bytes32 dailyVoteRoot;
        bytes32 journalDigest;
        uint8 winnerCount;
        uint64 verifiedAt;
    }

    struct EvmWinner {
        bytes32 solanaPubkey;
        address evmAddress;
        uint64 score;
        uint32 commentCount;
    }

    /// @notice Last monotonically proven epoch (YYYYMMDD) per `poolTopicHash`.
    mapping(bytes32 => uint32) public lastProvenEpoch;

    /// @notice Proven epoch metadata per `(poolTopicHash, epochYyyymmdd)`.
    mapping(bytes32 => mapping(uint32 => ProvenEpoch)) public provenEpochs;

    /// @notice Proven Top-30 winners per `(poolTopicHash, epochYyyymmdd)`.
    mapping(bytes32 => mapping(uint32 => EvmWinner[])) private _provenWinners;

    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event ImageIdUpdated(bytes32 indexed oldImageId, bytes32 indexed newImageId);
    event DailyTallyProven(
        bytes32 indexed poolTopicHash,
        uint32 indexed epochYyyymmdd,
        bytes32 dailyVoteRoot,
        bytes32 journalDigest,
        uint8 winnerCount
    );

    error NotOwner();
    error NotPendingOwner();
    error InvalidAddress();
    error InvalidJournalLength(uint256 actual, uint256 expected);
    error InvalidWinnerCount(uint8 count);
    error StaleOrDuplicateEpoch(bytes32 poolTopicHash, uint32 epochYyyymmdd, uint32 lastEpoch);
    error InvalidImageId();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        address initialOwner,
        address riscZeroVerifier_,
        bytes32 initialImageId_
    ) {
        if (initialOwner == address(0) || riscZeroVerifier_ == address(0)) revert InvalidAddress();
        if (initialImageId_ == bytes32(0)) revert InvalidImageId();
        owner = initialOwner;
        riscZeroVerifier = IRiscZeroVerifier(riscZeroVerifier_);
        imageId = initialImageId_;
        emit OwnershipTransferred(address(0), initialOwner);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert InvalidAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        address prev = owner;
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnershipTransferred(prev, owner);
    }

    /// @notice Updates the pinned RISC Zero guest ELF `imageId` when the tally guest upgrades.
    function setImageId(bytes32 newImageId) external onlyOwner {
        if (newImageId == bytes32(0)) revert InvalidImageId();
        bytes32 prev = imageId;
        imageId = newImageId;
        emit ImageIdUpdated(prev, newImageId);
    }

    /// @notice Permissionlessly verifies a daily RISC Zero Groth16 proof and records the
    ///         proven Top-30 winners for `poolTopicHash` on Ethereum.
    /// @dev Phase 2 hook: `@ftdp/eth-splitter` v2 reads `getProvenWinners(poolTopicHash, epoch)`
    ///      to sync Top-30 EVM share slots trustlessly.
    function verifyAndRecordTally(
        bytes calldata seal,
        bytes calldata journal
    )
        external
        returns (
            bytes32 poolTopicHash,
            uint32 epochYyyymmdd,
            bytes32 dailyVoteRoot,
            uint8 winnerCount
        )
    {
        if (journal.length != JOURNAL_TOTAL_LEN) {
            revert InvalidJournalLength(journal.length, JOURNAL_TOTAL_LEN);
        }

        bytes32 digest = sha256(journal);
        riscZeroVerifier.verify(seal, imageId, digest);

        epochYyyymmdd = uint32(bytes4(journal[0:4]));
        poolTopicHash = bytes32(journal[4:36]);
        dailyVoteRoot = bytes32(journal[36:68]);
        winnerCount = uint8(journal[68]);

        if (winnerCount > MAX_TOP_N) {
            revert InvalidWinnerCount(winnerCount);
        }

        uint32 prevEpoch = lastProvenEpoch[poolTopicHash];
        if (epochYyyymmdd <= prevEpoch) {
            revert StaleOrDuplicateEpoch(poolTopicHash, epochYyyymmdd, prevEpoch);
        }

        lastProvenEpoch[poolTopicHash] = epochYyyymmdd;
        provenEpochs[poolTopicHash][epochYyyymmdd] = ProvenEpoch({
            epochYyyymmdd: epochYyyymmdd,
            dailyVoteRoot: dailyVoteRoot,
            journalDigest: digest,
            winnerCount: winnerCount,
            verifiedAt: uint64(block.timestamp)
        });

        EvmWinner[] storage list = _provenWinners[poolTopicHash][epochYyyymmdd];
        for (uint256 i = 0; i < winnerCount; i++) {
            uint256 off = JOURNAL_HEADER_LEN + i * WINNER_SLOT_LEN;
            bytes32 solPubkey = bytes32(journal[off : off + 32]);
            address evmAddr = address(bytes20(journal[off + 32 : off + 52]));
            uint64 score = uint64(bytes8(journal[off + 52 : off + 60]));
            uint32 commentCount = uint32(bytes4(journal[off + 60 : off + 64]));
            list.push(
                EvmWinner({
                    solanaPubkey: solPubkey,
                    evmAddress: evmAddr,
                    score: score,
                    commentCount: commentCount
                })
            );
        }

        emit DailyTallyProven(
            poolTopicHash,
            epochYyyymmdd,
            dailyVoteRoot,
            digest,
            winnerCount
        );
    }

    /// @notice Returns the proven Top-30 winners for `(poolTopicHash, epochYyyymmdd)`.
    function getProvenWinners(
        bytes32 poolTopicHash,
        uint32 epochYyyymmdd
    ) external view returns (EvmWinner[] memory) {
        return _provenWinners[poolTopicHash][epochYyyymmdd];
    }
}
