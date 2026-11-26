// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./splitter/AdminControlledSplitter.sol";
import "./splitter/Errors.sol";

/**
 * @title PrizePoolVault
 * @notice Holds USDC prize pool reserves for a single Comment Protocol domain or topic
 *         and drips `dailyDistributionBps` (default 100 bps = 1% / day) into its paired
 *         AdminControlledSplitter, which splits funds in O(1) across the Top 30 commenters.
 */
contract PrizePoolVault is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint16 public constant MAX_DAILY_BPS = 2_000;
    uint256 public constant MAX_TOP_SLOTS = 30;
    uint256 public constant MIN_DRIP_INTERVAL = 23 hours;

    IERC20 public immutable usdc;
    AdminControlledSplitter public immutable splitter;
    string public topicKey;
    uint16 public dailyDistributionBps;
    uint64 public lastDripAt;
    uint256 public totalDonated;
    uint256 public totalDistributed;

    event Deposited(address indexed donor, uint256 amount, uint256 newReserveBalance);
    event DailyDrip(uint256 amount, uint256 remainingReserve, uint64 timestamp);
    event DailyBpsUpdated(uint16 oldBps, uint16 newBps);
    event SharesUpdated(uint256 updatedEntries, uint256 activeShareholders, uint256 totalShares);
    event TokenRescued(address indexed token, address indexed recipient, uint256 amount);

    error ZeroAmount();
    error InvalidBps();
    error TooSoonToDrip(uint64 nextAllowedAt);
    error NoActiveShareholders();
    error CannotRescueUsdc();

    constructor(
        address initialOwner,
        address usdcToken,
        address payable splitterAddress,
        string memory topicKey_,
        uint16 dailyBps_
    ) Ownable(initialOwner) {
        if (initialOwner == address(0) || usdcToken == address(0) || splitterAddress == address(0)) {
            revert InvalidAddress();
        }
        if (dailyBps_ == 0 || dailyBps_ > MAX_DAILY_BPS) revert InvalidBps();
        usdc = IERC20(usdcToken);
        splitter = AdminControlledSplitter(splitterAddress);
        topicKey = topicKey_;
        dailyDistributionBps = dailyBps_;
    }

    /// SC-13: Prevent accidental permanent lockup of the reserve vault via renounceOwnership.
    function renounceOwnership() public override onlyOwner {
        revert OwnershipRenouncementDisabled();
    }

    /**
     * @notice Donate USDC into this domain/topic's prize pool reserve.
     *         Anyone can also transfer USDC directly to this vault address.
     */
    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 balBefore = usdc.balanceOf(address(this));
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        uint256 balAfter = usdc.balanceOf(address(this));
        uint256 received = balAfter > balBefore ? balAfter - balBefore : 0;
        totalDonated += received;
        emit Deposited(msg.sender, received, balAfter);
    }

    /**
     * @notice Returns the exact USDC amount (in 6-decimal base units) scheduled for the next daily drip
     *         for a given `activeSlots` count.
     *         SC-16: Multiplies before dividing to eliminate truncation precision loss.
     */
    function nextDripAmount(uint256 activeSlots) public view returns (uint256) {
        if (activeSlots == 0) return 0;
        uint256 bal = usdc.balanceOf(address(this));
        uint256 fullDaily = (bal * dailyDistributionBps) / BPS_DENOMINATOR;
        if (activeSlots >= MAX_TOP_SLOTS) return fullDaily;
        return (fullDaily * activeSlots) / MAX_TOP_SLOTS;
    }

    /**
     * @notice Returns the next daily drip amount based on the splitter's current active shareholders.
     */
    function currentNextDripAmount() external view returns (uint256) {
        if (splitter.totalShares() == 0) return 0;
        return nextDripAmount(splitter.activeShareholders());
    }

    /**
     * @notice Atomically updates Top 30 commenter shares on the paired AdminControlledSplitter
     *         and drips up to `dailyDistributionBps` (1%) of the USDC reserve into the splitter.
     *         SC-06: Reads actual `splitter.activeShareholders()` and requires `totalShares() > 0`.
     *         Only advances `lastDripAt` when `drip > 0`.
     */
    function syncSharesAndDrip(
        HolderAndShares[] calldata topCommenters
    ) external onlyOwner nonReentrant {
        if (lastDripAt != 0 && block.timestamp < uint256(lastDripAt) + MIN_DRIP_INTERVAL) {
            revert TooSoonToDrip(uint64(uint256(lastDripAt) + MIN_DRIP_INTERVAL));
        }

        if (topCommenters.length > 0) {
            splitter.setSharesMulti(topCommenters);
        }

        _executeDrip();
    }

    /**
     * @notice Trigger the daily drip without modifying shares, reading actual active shareholders
     *         from the paired splitter.
     */
    function dripDaily() external onlyOwner nonReentrant {
        if (lastDripAt != 0 && block.timestamp < uint256(lastDripAt) + MIN_DRIP_INTERVAL) {
            revert TooSoonToDrip(uint64(uint256(lastDripAt) + MIN_DRIP_INTERVAL));
        }
        _executeDrip();
    }

    /**
     * @notice Backwards-compatible overload; ignores untrusted caller-supplied `activeSlots`
     *         and reads actual `splitter.activeShareholders()` (SC-06).
     */
    function dripDaily(uint256 /* activeSlots */) external onlyOwner nonReentrant {
        if (lastDripAt != 0 && block.timestamp < uint256(lastDripAt) + MIN_DRIP_INTERVAL) {
            revert TooSoonToDrip(uint64(uint256(lastDripAt) + MIN_DRIP_INTERVAL));
        }
        _executeDrip();
    }

    function _executeDrip() internal {
        uint256 activeSlots = splitter.activeShareholders();
        if (splitter.totalShares() == 0 || activeSlots == 0) {
            revert NoActiveShareholders();
        }

        uint256 drip = nextDripAmount(activeSlots);
        if (drip == 0) {
            // SC-06: Do NOT advance `lastDripAt` when 0 USDC is distributed.
            return;
        }

        lastDripAt = uint64(block.timestamp);
        usdc.safeTransfer(address(splitter), drip);
        totalDistributed += drip;
        splitter.saveRPS();

        emit DailyDrip(drip, usdc.balanceOf(address(this)), lastDripAt);
    }

    /**
     * @notice SC-08: Emergency share update pass-through outside the 23h drip cooldown
     *         (does not drip or touch `lastDripAt`).
     */
    function updateShares(HolderAndShares[] calldata updates) external onlyOwner nonReentrant {
        splitter.setSharesMulti(updates);
        emit SharesUpdated(updates.length, splitter.activeShareholders(), splitter.totalShares());
    }

    /**
     * @notice SC-08 / SC-05: Rescue non-USDC ERC-20 tokens or ETH accidentally sent to this vault.
     */
    function rescueToken(
        address token,
        address recipient,
        uint256 amount
    ) external onlyOwner nonReentrant {
        if (token == address(usdc)) revert CannotRescueUsdc();
        if (recipient == address(0)) revert InvalidAddress();
        if (amount == 0) revert ZeroAmount();
        if (token == address(0)) {
            (bool ok, ) = payable(recipient).call{value: amount}("");
            if (!ok) revert TransferFailed(token, recipient, amount);
        } else {
            IERC20(token).safeTransfer(recipient, amount);
        }
        emit TokenRescued(token, recipient, amount);
    }

    /**
     * @notice SC-08: Forward frozen non-USDC token recovery on the vault-owned splitter.
     */
    function recoverSplitterFrozenTokens(
        address token,
        address recipient,
        uint256 amount
    ) external onlyOwner nonReentrant {
        if (token == address(usdc)) revert CannotRescueUsdc();
        if (recipient == address(0)) revert InvalidAddress();
        if (amount == 0) revert ZeroAmount();
        splitter.recoverFrozenTokens(token, recipient, amount);
    }

    function setDailyDistributionBps(uint16 newBps) external onlyOwner {
        if (newBps == 0 || newBps > MAX_DAILY_BPS) revert InvalidBps();
        uint16 old = dailyDistributionBps;
        dailyDistributionBps = newBps;
        emit DailyBpsUpdated(old, newBps);
    }
}
