// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import {FtdpAdminSplitter} from "@ftdp/eth-splitter/contracts/FtdpAdminSplitter.sol";
import {RiscZeroTallyVerifier} from "./RiscZeroTallyVerifier.sol";

/**
 * @title PrizePoolVault
 * @notice Holds USDC prize pool reserves for a single Comment Protocol domain or topic
 *         and drips `dailyDistributionBps` (default 100 bps = 1% / day) into its paired
 *         FtdpAdminSplitter (ftdp/eth-splitter v2), which splits funds in O(1) across
 *         the Top 30 commenters.
 *
 * Security invariants:
 *  - Ownable2Step governance with renounceOwnership disabled (cannot brick reserves).
 *  - 48-hour timelock on any increase to dailyDistributionBps (decreases remain instant).
 *  - Math.mulDiv precision in nextDripAmount with zero overflow risk.
 *  - Irreversible zkEnforced mode requires zero legacy activeShareholders before activation,
 *    disables manual syncShares/dripDaily, and settles permissionlessly from RiscZeroTallyVerifier.
 *  - ReentrancyGuard on all state-mutating token transfer paths.
 */
contract PrizePoolVault is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant MAX_TOP_SLOTS = 30;
    uint256 public constant MIN_DRIP_INTERVAL = 23 hours;
    uint64 public constant BPS_INCREASE_TIMELOCK = 48 hours;
    /// @notice Bounded catch-up window matching RiscZeroTallyVerifier.MAX_CATCHUP_DAYS.
    uint256 public constant MAX_CATCHUP_DAYS = 30;

    IERC20 public immutable usdc;
    FtdpAdminSplitter public immutable splitter;
    bytes32 public immutable topicHash;
    string public topicType;
    string public topicKey;
    uint16 public dailyDistributionBps;
    uint64 public lastDripAt;
    uint256 public totalDonated;
    uint256 public totalDistributed;

    uint16 public pendingDailyBps;
    uint64 public pendingBpsExecutableAt;

    RiscZeroTallyVerifier public zkVerifier;
    bool public zkEnforced;
    uint32 public lastSettledZkEpoch;
    mapping(uint32 => bool) public settledZkEpochs;
    address[] private _lastZkWinners;

    event Deposited(address indexed donor, uint256 amount, uint256 newReserveBalance);
    event DailyDrip(uint256 amount, uint256 remainingReserve, uint64 timestamp);
    event UnallocatedSweptToReserve(uint256 amount);
    event DailyBpsProposed(uint16 proposedBps, uint64 executableAt);
    event DailyBpsProposalCancelled(uint16 cancelledBps);
    event DailyBpsUpdated(uint16 oldBps, uint16 newBps);
    event ZkVerifierUpdated(address indexed oldVerifier, address indexed newVerifier);
    event ZkEnforcedEnabled(address indexed verifier);
    event ProvenEpochSettled(uint32 indexed epochYyyymmdd, uint256 evmWinnerCount, uint256 dripAmount);
    event StrayTokenRecovered(address indexed token, address indexed recipient, uint256 amount, bool fromSplitter);

    error ZeroAddress();
    error ZeroAmount();
    error InvalidBps();
    error EmptyTopicType();
    error EmptyTopicKey();
    error BpsIncreaseRequiresTimelock();
    error NoPendingBpsProposal();
    error TimelockNotElapsed(uint64 executableAt);
    error TooSoonToDrip(uint64 nextAllowedAt);
    error OwnershipRenounceDisabled();
    error CannotRecoverPrizeToken();
    error PrizeTokenBalanceDecreased();
    error EthTransferFailed(address to, uint256 amount);
    error ZkVerifierNotConfigured();
    error InvalidVerifierContract();
    error ZkEnforcedModeActive();
    error ActiveLegacyShareholdersRemain(uint256 remaining);
    error TooManyActiveShareholders(uint256 active, uint256 maxAllowed);
    error NotAuthorizedToSettle();
    error EpochNotProven(uint32 epochYyyymmdd);
    error EpochAlreadySettled(uint32 epochYyyymmdd);
    error EpochExpired(uint32 epochYyyymmdd, uint256 deadline);
    error StaleZkEpoch(uint32 epochYyyymmdd, uint32 lastSettled);

    constructor(
        address initialOwner,
        address usdcToken,
        address payable splitterAddress,
        string memory topicType_,
        string memory topicKey_,
        uint16 dailyBps_
    ) Ownable(initialOwner) {
        if (usdcToken == address(0) || splitterAddress == address(0)) revert ZeroAddress();
        if (bytes(topicType_).length == 0) revert EmptyTopicType();
        if (bytes(topicKey_).length == 0) revert EmptyTopicKey();
        if (dailyBps_ == 0 || dailyBps_ > 2_000) revert InvalidBps();
        usdc = IERC20(usdcToken);
        splitter = FtdpAdminSplitter(splitterAddress);
        topicType = topicType_;
        topicKey = topicKey_;
        // C-V4-07: Match RISC Zero guest & Solana canonical SHA-256 pool topic hash
        topicHash = sha256(abi.encodePacked("comment-protocol:pool:v1:", topicType_, ":", topicKey_));
        dailyDistributionBps = dailyBps_;
    }

    function renounceOwnership() public pure override {
        revert OwnershipRenounceDisabled();
    }

    /**
     * @notice Donate USDC into this domain/topic's prize pool reserve.
     *         Measures actual balance delta to stay accurate even with non-standard ERC20s.
     */
    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 balBefore = usdc.balanceOf(address(this));
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        uint256 balAfter = usdc.balanceOf(address(this));
        uint256 received = balAfter > balBefore ? balAfter - balBefore : 0;
        if (received == 0) revert ZeroAmount();
        totalDonated += received;
        emit Deposited(msg.sender, received, balAfter);
    }

    /**
     * @notice Returns the exact USDC amount (in 6-decimal base units) scheduled for the next daily drip.
     *         Uses Math.mulDiv for overflow-free multiply-before-divide precision.
     */
    function nextDripAmount(uint256 activeSlots) public view returns (uint256) {
        if (activeSlots == 0) return 0;
        uint256 bal = usdc.balanceOf(address(this));
        uint256 slots = activeSlots >= MAX_TOP_SLOTS ? MAX_TOP_SLOTS : activeSlots;
        return Math.mulDiv(bal, uint256(dailyDistributionBps) * slots, BPS_DENOMINATOR * MAX_TOP_SLOTS);
    }

    /**
     * @notice Atomically updates Top 30 commenter shares on the paired FtdpAdminSplitter,
     *         sweeps any pre-funded unallocated USDC safely back into the vault reserve,
     *         and drips up to `dailyDistributionBps` of the USDC reserve into the splitter
     *         scaled by the splitter's true `activeShareholders()` count (capped at 30).
     */
    function syncSharesAndDrip(FtdpAdminSplitter.HolderAndShares[] calldata topCommenters)
        external
        onlyOwner
        nonReentrant
    {
        if (zkEnforced) revert ZkEnforcedModeActive();
        if (lastDripAt != 0 && block.timestamp < uint256(lastDripAt) + MIN_DRIP_INTERVAL) {
            revert TooSoonToDrip(uint64(uint256(lastDripAt) + MIN_DRIP_INTERVAL));
        }

        if (topCommenters.length > 0) {
            splitter.setSharesMulti(topCommenters);
        }
        uint256 activeAfter = splitter.activeShareholders();
        if (activeAfter > MAX_TOP_SLOTS) {
            revert TooManyActiveShareholders(activeAfter, MAX_TOP_SLOTS);
        }

        _drip();
    }

    /**
     * @notice Updates commenter shares without dripping (e.g. removing stale/zombie shareholders
     *         without waiting 23 hours). Disabled permanently once `zkEnforced` is active.
     */
    function syncSharesOnly(FtdpAdminSplitter.HolderAndShares[] calldata updates)
        external
        onlyOwner
        nonReentrant
    {
        if (zkEnforced) revert ZkEnforcedModeActive();
        if (updates.length > 0) {
            splitter.setSharesMulti(updates);
        }
        uint256 activeAfter = splitter.activeShareholders();
        if (activeAfter > MAX_TOP_SLOTS) {
            revert TooManyActiveShareholders(activeAfter, MAX_TOP_SLOTS);
        }
    }

    /**
     * @notice Trigger the daily drip without modifying shares, reading the live
     *         `activeShareholders()` count directly from the paired splitter (capped at 30).
     *         Disabled permanently once `zkEnforced` is active so owner cannot stall ZK epochs.
     */
    function dripDaily() external onlyOwner nonReentrant {
        if (zkEnforced) revert ZkEnforcedModeActive();
        if (lastDripAt != 0 && block.timestamp < uint256(lastDripAt) + MIN_DRIP_INTERVAL) {
            revert TooSoonToDrip(uint64(uint256(lastDripAt) + MIN_DRIP_INTERVAL));
        }
        _drip();
    }

    /**
     * @notice Configures the paired RiscZeroTallyVerifier contract.
     *         Verifies the target is a deployed contract matching MAX_TOP_SLOTS so an EOA
     *         can never permanently brick the vault under zkEnforced mode.
     */
    function setZkVerifier(address verifier_) external onlyOwner {
        if (verifier_ == address(0)) revert ZeroAddress();
        if (zkEnforced) revert ZkEnforcedModeActive();
        if (verifier_.code.length == 0) revert InvalidVerifierContract();
        try RiscZeroTallyVerifier(verifier_).MAX_TOP_N() returns (uint256 maxN) {
            if (maxN != MAX_TOP_SLOTS) revert InvalidVerifierContract();
        } catch {
            revert InvalidVerifierContract();
        }
        address prev = address(zkVerifier);
        zkVerifier = RiscZeroTallyVerifier(verifier_);
        emit ZkVerifierUpdated(prev, verifier_);
    }

    /**
     * @notice Irreversibly enables ZK-enforced settlement mode once no untracked legacy
     *         shareholders remain active on the splitter.
     */
    function enableZkEnforced() external onlyOwner nonReentrant {
        _enableZkEnforced();
    }

    /**
     * @notice Atomically clears any pre-ZK legacy shareholders and irreversibly enables
     *         ZK-enforced settlement mode, asserting `splitter.activeShareholders() == 0`.
     */
    function enableZkEnforced(address[] calldata legacyShareholders) external onlyOwner nonReentrant {
        if (zkEnforced) revert ZkEnforcedModeActive();
        uint256 len = legacyShareholders.length;
        if (len > 0) {
            FtdpAdminSplitter.HolderAndShares[] memory clearUpdates =
                new FtdpAdminSplitter.HolderAndShares[](len);
            for (uint256 i = 0; i < len; i++) {
                clearUpdates[i] = FtdpAdminSplitter.HolderAndShares({
                    shareholder: legacyShareholders[i],
                    shares: 0
                });
            }
            splitter.setSharesMulti(clearUpdates);
        }
        delete _lastZkWinners;
        _enableZkEnforced();
    }

    function _enableZkEnforced() internal {
        if (zkEnforced) revert ZkEnforcedModeActive();
        if (address(zkVerifier) == address(0)) revert ZkVerifierNotConfigured();
        uint256 remaining = splitter.activeShareholders();
        if (remaining != 0) revert ActiveLegacyShareholdersRemain(remaining);
        delete _lastZkWinners;
        zkEnforced = true;
        emit ZkEnforcedEnabled(address(zkVerifier));
    }

    /**
     * @notice Settles a RISC Zero proven daily epoch on the paired FtdpAdminSplitter.
     *         Permissionless once `zkEnforced` is active; restricted to `owner` pre-`zkEnforced`.
     *         Computes a clean net share diff (zeroing only departed prior winners and setting
     *         each current EVM winner once) and triggers the daily USDC drip.
     */
    function settleProvenEpoch(uint32 epochYyyymmdd) external nonReentrant returns (uint256 dripAmount) {
        if (!zkEnforced && msg.sender != owner()) revert NotAuthorizedToSettle();
        RiscZeroTallyVerifier verifier = zkVerifier;
        if (address(verifier) == address(0)) revert ZkVerifierNotConfigured();
        // M-V4-28: Deduplicate per-epoch within a bounded 30-day catch-up window instead of
        // using a scalar monotonic watermark that lets out-of-order settlement forfeit earlier days.
        if (settledZkEpochs[epochYyyymmdd]) {
            revert EpochAlreadySettled(epochYyyymmdd);
        }
        uint256 deadline = verifier.epochCloseTimestamp(epochYyyymmdd) + MAX_CATCHUP_DAYS * 1 days;
        if (block.timestamp > deadline) {
            revert EpochExpired(epochYyyymmdd, deadline);
        }
        if (lastDripAt != 0 && block.timestamp < uint256(lastDripAt) + MIN_DRIP_INTERVAL) {
            revert TooSoonToDrip(uint64(uint256(lastDripAt) + MIN_DRIP_INTERVAL));
        }

        (, , , , uint64 verifiedAt) = verifier.provenEpochs(topicHash, epochYyyymmdd);
        if (verifiedAt == 0) revert EpochNotProven(epochYyyymmdd);

        RiscZeroTallyVerifier.EvmWinner[] memory winners =
            verifier.getProvenEvmWinners(topicHash, epochYyyymmdd);

        uint256 prevLen = _lastZkWinners.length;
        uint256 newLen = winners.length;

        // Count departed prior winners so overlapping winners are updated once (clean net diff)
        uint256 clearCount = 0;
        bool[] memory keepPrev = new bool[](prevLen);
        for (uint256 i = 0; i < prevLen; i++) {
            address prevAddr = _lastZkWinners[i];
            for (uint256 j = 0; j < newLen; j++) {
                if (winners[j].evmAddress == prevAddr) {
                    keepPrev[i] = true;
                    break;
                }
            }
            if (!keepPrev[i]) {
                clearCount++;
            }
        }

        uint256 totalUpdates = clearCount + newLen;
        if (totalUpdates > 0) {
            FtdpAdminSplitter.HolderAndShares[] memory updates =
                new FtdpAdminSplitter.HolderAndShares[](totalUpdates);
            uint256 idx = 0;
            for (uint256 i = 0; i < prevLen; i++) {
                if (!keepPrev[i]) {
                    updates[idx++] = FtdpAdminSplitter.HolderAndShares({
                        shareholder: _lastZkWinners[i],
                        shares: 0
                    });
                }
            }
            // L-V4-16: Equal Top-30 split (shares: 1) matching Solana splitter & DB ranking spec
            for (uint256 i = 0; i < newLen; i++) {
                updates[idx++] = FtdpAdminSplitter.HolderAndShares({
                    shareholder: winners[i].evmAddress,
                    shares: 1
                });
            }
            splitter.setSharesMulti(updates);
        }

        delete _lastZkWinners;
        for (uint256 i = 0; i < newLen; i++) {
            _lastZkWinners.push(winners[i].evmAddress);
        }
        settledZkEpochs[epochYyyymmdd] = true;
        if (epochYyyymmdd > lastSettledZkEpoch) {
            lastSettledZkEpoch = epochYyyymmdd;
        }

        dripAmount = _drip();
        emit ProvenEpochSettled(epochYyyymmdd, newLen, dripAmount);
    }

    /**
     * @notice Sweeps any unallocated USDC parked on the paired splitter back into this vault's
     *         main reserve so it drips safely under `dailyDistributionBps * slots / 30`.
     *         Safe even under `zkEnforced` because funds only return to `address(this)`.
     */
    function sweepSplitterUnallocated() external onlyOwner nonReentrant returns (uint256 swept) {
        if (splitter.activeShareholders() == 0) {
            splitter.saveRPS();
        }
        swept = splitter.unallocated(address(usdc));
        if (swept > 0) {
            splitter.sweepUnallocated(address(usdc), address(this), swept);
            emit UnallocatedSweptToReserve(swept);
        }
    }

    function _drip() internal returns (uint256 drip) {
        uint256 activeSlots = splitter.activeShareholders();
        // M-V4-29: Sweep parked unallocated USDC back into the vault reserve instead of
        // calling releaseUnallocated (which would dump 100% of parked USDC to a single winner).
        if (activeSlots == 0) {
            splitter.saveRPS();
        }
        uint256 parked = splitter.unallocated(address(usdc));
        if (parked > 0) {
            splitter.sweepUnallocated(address(usdc), address(this), parked);
            emit UnallocatedSweptToReserve(parked);
        }

        drip = nextDripAmount(activeSlots);
        if (drip > 0) {
            lastDripAt = uint64(block.timestamp);
            usdc.safeTransfer(address(splitter), drip);
            totalDistributed += drip;
            emit DailyDrip(drip, usdc.balanceOf(address(this)), lastDripAt);
        } else {
            emit DailyDrip(0, usdc.balanceOf(address(this)), lastDripAt);
        }
    }

    /**
     * @notice Immediately lowers `dailyDistributionBps` (safe downward adjustment).
     *         Any increase requires the 48-hour timelock via `proposeDailyDistributionBps`.
     */
    function setDailyDistributionBps(uint16 newBps) external onlyOwner {
        if (newBps == 0 || newBps > 2_000) revert InvalidBps();
        if (newBps > dailyDistributionBps) revert BpsIncreaseRequiresTimelock();
        uint16 old = dailyDistributionBps;
        dailyDistributionBps = newBps;
        if (pendingDailyBps != 0) {
            uint16 cancelled = pendingDailyBps;
            pendingDailyBps = 0;
            pendingBpsExecutableAt = 0;
            emit DailyBpsProposalCancelled(cancelled);
        }
        emit DailyBpsUpdated(old, newBps);
    }

    /**
     * @notice Proposes an increase to `dailyDistributionBps`, subject to a 48-hour timelock.
     */
    function proposeDailyDistributionBps(uint16 newBps) external onlyOwner {
        if (newBps <= dailyDistributionBps || newBps > 2_000) revert InvalidBps();
        pendingDailyBps = newBps;
        pendingBpsExecutableAt = uint64(block.timestamp) + BPS_INCREASE_TIMELOCK;
        emit DailyBpsProposed(newBps, pendingBpsExecutableAt);
    }

    function cancelDailyDistributionBps() external onlyOwner {
        uint16 cancelled = pendingDailyBps;
        if (cancelled == 0) revert NoPendingBpsProposal();
        pendingDailyBps = 0;
        pendingBpsExecutableAt = 0;
        emit DailyBpsProposalCancelled(cancelled);
    }

    function executeDailyDistributionBps() external onlyOwner {
        uint16 nextBps = pendingDailyBps;
        if (nextBps == 0) revert NoPendingBpsProposal();
        if (block.timestamp < pendingBpsExecutableAt) {
            revert TimelockNotElapsed(pendingBpsExecutableAt);
        }
        uint16 old = dailyDistributionBps;
        dailyDistributionBps = nextBps;
        pendingDailyBps = 0;
        pendingBpsExecutableAt = 0;
        emit DailyBpsUpdated(old, nextBps);
    }

    /**
     * @notice Recovers non-USDC stray tokens accidentally sent to this vault or its paired splitter.
     *         USDC prize reserves can NEVER be recovered through this function (verified via
     *         explicit address check AND before/after USDC balance invariant).
     */
    function recoverStrayToken(
        address token,
        address recipient,
        uint256 amount,
        bool fromSplitter
    ) external onlyOwner nonReentrant {
        if (recipient == address(0)) revert ZeroAddress();
        if (token == address(usdc)) revert CannotRecoverPrizeToken();
        if (amount == 0) revert ZeroAmount();

        uint256 vaultUsdcBefore = usdc.balanceOf(address(this));
        uint256 splitterUsdcBefore = usdc.balanceOf(address(splitter));

        if (fromSplitter) {
            splitter.recoverNonSplitToken(token, recipient, amount);
        } else if (token == address(0)) {
            (bool ok, ) = payable(recipient).call{value: amount}("");
            if (!ok) revert EthTransferFailed(recipient, amount);
        } else {
            IERC20(token).safeTransfer(recipient, amount);
        }

        if (
            usdc.balanceOf(address(this)) < vaultUsdcBefore ||
            usdc.balanceOf(address(splitter)) < splitterUsdcBefore
        ) {
            revert PrizeTokenBalanceDecreased();
        }
        emit StrayTokenRecovered(token, recipient, amount, fromSplitter);
    }
}
