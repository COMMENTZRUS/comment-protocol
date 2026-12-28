// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Standard RISC Zero Groth16 router verifier interface (Ethereum Mainnet / Sepolia).
interface IRiscZeroVerifier {
    function verify(
        bytes calldata seal,
        bytes32 imageId,
        bytes32 journalDigest
    ) external view;
}

/// @title RiscZeroTallyVerifier
/// @notice Gas-optimized, timelocked dual-chain Ethereum verifier for Comment Protocol's
///         daily Top-30 RISC Zero proof (`contracts/zk-tally/src/journal.rs`).
///         Verifies the exact same 1,989-byte canonical binary journal and Groth16 seal
///         used on Solana, allowing one daily Bonsai/Boundless proof to settle both chains.
contract RiscZeroTallyVerifier {
    uint256 public constant MAX_TOP_N = 30;
    uint256 public constant JOURNAL_HEADER_LEN = 69; // 4 (epoch) + 32 (poolHash) + 32 (voteRoot) + 1 (count)
    uint256 public constant WINNER_SLOT_LEN = 64; // 32 (solPubkey) + 20 (evmAddr) + 8 (score) + 4 (commentCount)
    uint256 public constant JOURNAL_TOTAL_LEN = JOURNAL_HEADER_LEN + MAX_TOP_N * WINNER_SLOT_LEN; // 1,989 bytes
    uint64 public constant IMAGE_ID_TIMELOCK = 48 hours;
    /// @notice Daily prize pool epoch cutoff: 08:00 UTC (Midnight PST), matching zk-tally guest & config.ts.
    uint256 public constant EPOCH_CUTOFF_OFFSET = 8 hours;
    /// @notice Bounded catch-up window permitting out-of-order proving/settlement without forfeiting delayed days.
    uint256 public constant MAX_CATCHUP_DAYS = 30;

    address public owner;
    address public pendingOwner;
    address public daCommitter;
    IRiscZeroVerifier public immutable riscZeroVerifier;
    bytes32 public imageId;

    bytes32 public pendingImageId;
    uint64 public imageIdExecutableAt;

    /// @dev Packed into 3 storage slots (2x bytes32 + 1 packed metadata slot).
    struct ProvenEpoch {
        bytes32 dailyVoteRoot;
        bytes32 journalDigest;
        uint32 epochYyyymmdd;
        uint8 winnerCount;
        uint64 verifiedAt;
    }

    /// @dev Packed into a single 32-byte storage slot (20 + 8 + 4 = 32 bytes),
    ///      saving ~663,000 gas per 30-winner daily settlement vs storing Solana pubkeys on EVM.
    struct EvmWinner {
        address evmAddress;
        uint64 score;
        uint32 commentCount;
    }

    mapping(bytes32 => uint32) public lastProvenEpoch;
    mapping(bytes32 => mapping(uint32 => bytes32)) public recordedVoteRoots;
    mapping(bytes32 => mapping(uint32 => ProvenEpoch)) public provenEpochs;
    mapping(bytes32 => mapping(uint32 => EvmWinner[])) private _provenWinners;

    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferCancelled(address indexed cancelledPendingOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event DaCommitterUpdated(address indexed oldCommitter, address indexed newCommitter);
    event DailyVoteRootRecorded(
        bytes32 indexed poolTopicHash,
        uint32 indexed epochYyyymmdd,
        bytes32 dailyVoteRoot
    );
    event DailyVoteRootCorrected(
        bytes32 indexed poolTopicHash,
        uint32 indexed epochYyyymmdd,
        bytes32 oldDailyVoteRoot,
        bytes32 newDailyVoteRoot
    );
    event ImageIdProposed(bytes32 indexed proposedImageId, uint64 executableAt);
    event ImageIdProposalCancelled(bytes32 indexed cancelledImageId);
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
    error NotAuthorizedCommitter();
    error InvalidAddress();
    error InvalidContractAddress();
    error InvalidPoolTopicHash();
    error InvalidVoteRoot();
    error VoteRootAlreadyRecorded(bytes32 poolTopicHash, uint32 epochYyyymmdd);
    error EpochAlreadyProven(bytes32 poolTopicHash, uint32 epochYyyymmdd);
    error VoteRootMismatch(bytes32 expectedRoot, bytes32 actualRoot);
    error InvalidJournalLength(uint256 actual, uint256 expected);
    error InvalidWinnerCount(uint8 count);
    error InvalidEpochDate(uint32 epochYyyymmdd);
    error FutureEpochNotAllowed(uint32 epochYyyymmdd, uint256 currentTimestamp);
    error EpochExpired(bytes32 poolTopicHash, uint32 epochYyyymmdd, uint256 deadline);
    error StaleOrDuplicateEpoch(bytes32 poolTopicHash, uint32 epochYyyymmdd, uint32 lastEpoch);
    error NonZeroTrailingJournalBytes();
    error InvalidWinnerSlot(uint256 index);
    error DuplicateWinner(uint256 index);
    error InvalidImageId();
    error NoPendingImageId();
    error TimelockNotElapsed(uint64 executableAt);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyCommitterOrOwner() {
        if (msg.sender != daCommitter && msg.sender != owner) revert NotAuthorizedCommitter();
        _;
    }

    constructor(
        address initialOwner,
        address riscZeroVerifier_,
        bytes32 initialImageId_
    ) {
        if (initialOwner == address(0) || riscZeroVerifier_ == address(0)) revert InvalidAddress();
        if (riscZeroVerifier_.code.length == 0) revert InvalidContractAddress();
        if (initialImageId_ == bytes32(0)) revert InvalidImageId();
        owner = initialOwner;
        daCommitter = initialOwner;
        riscZeroVerifier = IRiscZeroVerifier(riscZeroVerifier_);
        imageId = initialImageId_;
        emit OwnershipTransferred(address(0), initialOwner);
        emit DaCommitterUpdated(address(0), initialOwner);
    }

    /// @notice Updates the authorized DA committer address allowed to anchor daily vote roots.
    function setDaCommitter(address newCommitter) external onlyOwner {
        if (newCommitter == address(0)) revert InvalidAddress();
        address prev = daCommitter;
        daCommitter = newCommitter;
        emit DaCommitterUpdated(prev, newCommitter);
    }

    /// @notice Returns the exact UTC close timestamp for `epochYyyymmdd`:
    ///         `(epochUnixDay + 1) * 1 days + 8 hours` (08:00 UTC / Midnight PST on day D+1).
    function epochCloseTimestamp(uint32 epochYyyymmdd) public pure returns (uint256) {
        uint256 epochUnixDay = _validateAndEpochToUnixDay(epochYyyymmdd);
        return (epochUnixDay + 1) * 1 days + EPOCH_CUTOFF_OFFSET;
    }

    function _validateEpochWindow(bytes32 poolTopicHash, uint32 epochYyyymmdd) internal view {
        uint256 epochCloseTs = epochCloseTimestamp(epochYyyymmdd);
        if (block.timestamp < epochCloseTs) {
            revert FutureEpochNotAllowed(epochYyyymmdd, block.timestamp);
        }
        uint256 deadline = epochCloseTs + MAX_CATCHUP_DAYS * 1 days;
        if (block.timestamp > deadline) {
            revert EpochExpired(poolTopicHash, epochYyyymmdd, deadline);
        }
    }

    /// @notice Anchors the canonical Arweave/Solana `dailyVoteRoot` for a completed PST/08:00-UTC epoch.
    ///         Prevents premature finalization before 08:00 UTC and bounds catch-up to `MAX_CATCHUP_DAYS`.
    function recordDailyVoteRoot(
        bytes32 poolTopicHash,
        uint32 epochYyyymmdd,
        bytes32 dailyVoteRoot
    ) external onlyCommitterOrOwner {
        if (poolTopicHash == bytes32(0)) revert InvalidPoolTopicHash();
        if (dailyVoteRoot == bytes32(0)) revert InvalidVoteRoot();
        _validateEpochWindow(poolTopicHash, epochYyyymmdd);
        if (provenEpochs[poolTopicHash][epochYyyymmdd].verifiedAt != 0) {
            revert EpochAlreadyProven(poolTopicHash, epochYyyymmdd);
        }
        if (recordedVoteRoots[poolTopicHash][epochYyyymmdd] != bytes32(0)) {
            revert VoteRootAlreadyRecorded(poolTopicHash, epochYyyymmdd);
        }
        recordedVoteRoots[poolTopicHash][epochYyyymmdd] = dailyVoteRoot;
        emit DailyVoteRootRecorded(poolTopicHash, epochYyyymmdd, dailyVoteRoot);
    }

    /// @notice Allows the owner to correct a mis-anchored `dailyVoteRoot` strictly BEFORE a proof
    ///         has been verified for that epoch and while within the 30-day catch-up window.
    function correctDailyVoteRoot(
        bytes32 poolTopicHash,
        uint32 epochYyyymmdd,
        bytes32 newDailyVoteRoot
    ) external onlyOwner {
        if (poolTopicHash == bytes32(0)) revert InvalidPoolTopicHash();
        if (newDailyVoteRoot == bytes32(0)) revert InvalidVoteRoot();
        if (provenEpochs[poolTopicHash][epochYyyymmdd].verifiedAt != 0) {
            revert EpochAlreadyProven(poolTopicHash, epochYyyymmdd);
        }
        _validateEpochWindow(poolTopicHash, epochYyyymmdd);
        bytes32 oldRoot = recordedVoteRoots[poolTopicHash][epochYyyymmdd];
        recordedVoteRoots[poolTopicHash][epochYyyymmdd] = newDailyVoteRoot;
        emit DailyVoteRootCorrected(poolTopicHash, epochYyyymmdd, oldRoot, newDailyVoteRoot);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert InvalidAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function cancelOwnershipTransfer() external onlyOwner {
        address cancelled = pendingOwner;
        pendingOwner = address(0);
        emit OwnershipTransferCancelled(cancelled);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        address prev = owner;
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnershipTransferred(prev, owner);
    }

    /// @notice Proposes a new RISC Zero guest ELF `imageId` subject to a 48-hour timelock.
    function proposeImageId(bytes32 newImageId) external onlyOwner {
        if (newImageId == bytes32(0)) revert InvalidImageId();
        pendingImageId = newImageId;
        imageIdExecutableAt = uint64(block.timestamp) + IMAGE_ID_TIMELOCK;
        emit ImageIdProposed(newImageId, imageIdExecutableAt);
    }

    function cancelPendingImageId() external onlyOwner {
        bytes32 cancelled = pendingImageId;
        if (cancelled == bytes32(0)) revert NoPendingImageId();
        pendingImageId = bytes32(0);
        imageIdExecutableAt = 0;
        emit ImageIdProposalCancelled(cancelled);
    }

    function executeImageId() external onlyOwner {
        bytes32 next = pendingImageId;
        if (next == bytes32(0)) revert NoPendingImageId();
        if (block.timestamp < imageIdExecutableAt) {
            revert TimelockNotElapsed(imageIdExecutableAt);
        }
        bytes32 prev = imageId;
        imageId = next;
        pendingImageId = bytes32(0);
        imageIdExecutableAt = 0;
        emit ImageIdUpdated(prev, next);
    }

    /// @dev Converts Gregorian YYYY-MM-DD (year >= 2024) to days since 1970-01-01 (Howard Hinnant algorithm).
    function _validateAndEpochToUnixDay(uint32 epochYyyymmdd) internal pure returns (uint256) {
        uint256 year = epochYyyymmdd / 10_000;
        uint256 month = (epochYyyymmdd / 100) % 100;
        uint256 day = epochYyyymmdd % 100;
        if (year < 2024 || year > 2100 || month < 1 || month > 12 || day == 0) {
            revert InvalidEpochDate(epochYyyymmdd);
        }
        bool isLeap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
        uint256 maxDay = month == 2
            ? (isLeap ? 29 : 28)
            : (month == 4 || month == 6 || month == 9 || month == 11 ? 30 : 31);
        if (day > maxDay) {
            revert InvalidEpochDate(epochYyyymmdd);
        }
        uint256 y = month <= 2 ? year - 1 : year;
        uint256 era = y / 400;
        uint256 yoe = y - era * 400;
        uint256 mp = month > 2 ? month - 3 : month + 9;
        uint256 doy = (153 * mp + 2) / 5 + day - 1;
        uint256 doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        return era * 146_097 + doe - 719_468;
    }

    function _validateJournalWinners(bytes calldata journal, uint8 winnerCount) internal pure {
        uint256 trailingStart = JOURNAL_HEADER_LEN + uint256(winnerCount) * WINNER_SLOT_LEN;
        for (uint256 p = trailingStart; p < JOURNAL_TOTAL_LEN; p++) {
            if (journal[p] != 0) revert NonZeroTrailingJournalBytes();
        }

        bytes32[30] memory seenSol;
        address[30] memory seenEvm;
        for (uint256 i = 0; i < winnerCount; i++) {
            uint256 off = JOURNAL_HEADER_LEN + i * WINNER_SLOT_LEN;
            bytes32 solPk = bytes32(journal[off : off + 32]);
            address evmAddr = address(bytes20(journal[off + 32 : off + 52]));
            uint64 sc = uint64(bytes8(journal[off + 52 : off + 60]));
            uint32 cnt = uint32(bytes4(journal[off + 60 : off + 64]));
            if (solPk == bytes32(0) || sc == 0 || cnt == 0) {
                revert InvalidWinnerSlot(i);
            }
            for (uint256 j = 0; j < i; j++) {
                if (seenSol[j] == solPk) revert DuplicateWinner(i);
                if (evmAddr != address(0) && seenEvm[j] == evmAddr) revert DuplicateWinner(i);
            }
            seenSol[i] = solPk;
            seenEvm[i] = evmAddr;
        }
    }

    function _storeProvenWinners(
        bytes32 poolTopicHash,
        uint32 epochYyyymmdd,
        bytes calldata journal,
        uint8 winnerCount
    ) internal {
        EvmWinner[] storage list = _provenWinners[poolTopicHash][epochYyyymmdd];
        for (uint256 i = 0; i < winnerCount; i++) {
            uint256 off = JOURNAL_HEADER_LEN + i * WINNER_SLOT_LEN;
            address evmAddr = address(bytes20(journal[off + 32 : off + 52]));
            uint64 sc = uint64(bytes8(journal[off + 52 : off + 60]));
            uint32 cnt = uint32(bytes4(journal[off + 60 : off + 64]));
            list.push(EvmWinner({ evmAddress: evmAddr, score: sc, commentCount: cnt }));
        }
    }

    /// @notice Permissionlessly verifies a daily RISC Zero Groth16 proof and records the
    ///         proven Top-30 winners for `poolTopicHash` on Ethereum.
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

        // Perform all cheap bounds, calendar, and replay checks BEFORE expensive Groth16 verify()
        epochYyyymmdd = uint32(bytes4(journal[0:4]));
        poolTopicHash = bytes32(journal[4:36]);
        dailyVoteRoot = bytes32(journal[36:68]);
        winnerCount = uint8(journal[68]);

        if (poolTopicHash == bytes32(0)) {
            revert InvalidPoolTopicHash();
        }
        if (winnerCount > MAX_TOP_N) {
            revert InvalidWinnerCount(winnerCount);
        }

        _validateEpochWindow(poolTopicHash, epochYyyymmdd);

        bytes32 expectedVoteRoot = recordedVoteRoots[poolTopicHash][epochYyyymmdd];
        if (expectedVoteRoot == bytes32(0) || dailyVoteRoot != expectedVoteRoot) {
            revert VoteRootMismatch(expectedVoteRoot, dailyVoteRoot);
        }

        // M-V4-28: Deduplicate per-epoch rather than enforcing a scalar monotonic watermark so
        // permissionless out-of-order proofs within the 30-day catch-up window never forfeit prior days.
        if (provenEpochs[poolTopicHash][epochYyyymmdd].verifiedAt != 0) {
            revert EpochAlreadyProven(poolTopicHash, epochYyyymmdd);
        }

        _validateJournalWinners(journal, winnerCount);

        bytes32 digest = sha256(journal);
        riscZeroVerifier.verify(seal, imageId, digest);

        if (epochYyyymmdd > lastProvenEpoch[poolTopicHash]) {
            lastProvenEpoch[poolTopicHash] = epochYyyymmdd;
        }
        provenEpochs[poolTopicHash][epochYyyymmdd] = ProvenEpoch({
            dailyVoteRoot: dailyVoteRoot,
            journalDigest: digest,
            epochYyyymmdd: epochYyyymmdd,
            winnerCount: winnerCount,
            verifiedAt: uint64(block.timestamp)
        });

        _storeProvenWinners(poolTopicHash, epochYyyymmdd, journal, winnerCount);

        emit DailyTallyProven(
            poolTopicHash,
            epochYyyymmdd,
            dailyVoteRoot,
            digest,
            winnerCount
        );
    }

    function getProvenWinners(
        bytes32 poolTopicHash,
        uint32 epochYyyymmdd
    ) external view returns (EvmWinner[] memory) {
        return _provenWinners[poolTopicHash][epochYyyymmdd];
    }

    /// @notice Returns only proven winners with a non-zero EVM payout address (filters out Solana-only slots).
    function getProvenEvmWinners(
        bytes32 poolTopicHash,
        uint32 epochYyyymmdd
    ) external view returns (EvmWinner[] memory filtered) {
        EvmWinner[] storage all = _provenWinners[poolTopicHash][epochYyyymmdd];
        uint256 len = all.length;
        uint256 evmCount = 0;
        for (uint256 i = 0; i < len; i++) {
            if (all[i].evmAddress != address(0)) {
                evmCount++;
            }
        }
        filtered = new EvmWinner[](evmCount);
        uint256 idx = 0;
        for (uint256 i = 0; i < len; i++) {
            if (all[i].evmAddress != address(0)) {
                filtered[idx++] = all[i];
            }
        }
    }
}
