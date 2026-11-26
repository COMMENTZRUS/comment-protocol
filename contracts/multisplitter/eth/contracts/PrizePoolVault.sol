// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "./splitter/AdminControlledSplitter.sol";

/**
 * @title PrizePoolVault
 * @notice Holds USDC prize pool reserves for a single Comment Protocol domain or topic
 *         and drips `dailyDistributionBps` (default 100 bps = 1% / day) into its paired
 *         AdminControlledSplitter, which splits funds in O(1) across the Top 30 commenters.
 */
contract PrizePoolVault is Ownable {
    using SafeERC20 for IERC20;

    uint256 public constant BPS_DENOMINATOR = 10_000;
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

    error ZeroAmount();
    error InvalidBps();
    error TooSoonToDrip(uint64 nextAllowedAt);

    constructor(
        address initialOwner,
        address usdcToken,
        address payable splitterAddress,
        string memory topicKey_,
        uint16 dailyBps_
    ) Ownable(initialOwner) {
        if (dailyBps_ == 0 || dailyBps_ > 2_000) revert InvalidBps();
        usdc = IERC20(usdcToken);
        splitter = AdminControlledSplitter(splitterAddress);
        topicKey = topicKey_;
        dailyDistributionBps = dailyBps_;
    }

    /**
     * @notice Donate USDC into this domain/topic's prize pool reserve.
     *         Anyone can also transfer USDC directly to this vault address.
     */
    function deposit(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        totalDonated += amount;
        emit Deposited(msg.sender, amount, usdc.balanceOf(address(this)));
    }

    /**
     * @notice Returns the exact USDC amount (in 6-decimal base units) scheduled for the next daily drip.
     *         If activeSlots < 30, scales to (activeSlots * floor(1% / 30)) so each commenter receives
     *         exactly 1/30th of 1% and unused slots remain in the reserve vault.
     */
    function nextDripAmount(uint256 activeSlots) public view returns (uint256) {
        if (activeSlots == 0) return 0;
        uint256 bal = usdc.balanceOf(address(this));
        uint256 fullDaily = (bal * dailyDistributionBps) / BPS_DENOMINATOR;
        if (activeSlots >= MAX_TOP_SLOTS) return fullDaily;
        return (fullDaily / MAX_TOP_SLOTS) * activeSlots;
    }

    /**
     * @notice Atomically updates Top 30 commenter shares on the paired AdminControlledSplitter
     *         and drips up to `dailyDistributionBps` (1%) of the USDC reserve into the splitter
     *         (1/30th of 1% per active commenter when fewer than 30 commenters exist).
     */
    function syncSharesAndDrip(HolderAndShares[] calldata topCommenters) external onlyOwner {
        if (lastDripAt != 0 && block.timestamp < uint256(lastDripAt) + MIN_DRIP_INTERVAL) {
            revert TooSoonToDrip(uint64(uint256(lastDripAt) + MIN_DRIP_INTERVAL));
        }

        uint256 activeSlots = 0;
        if (topCommenters.length > 0) {
            splitter.setSharesMulti(topCommenters);
            for (uint256 i = 0; i < topCommenters.length; i++) {
                if (topCommenters[i].shares > 0) activeSlots++;
            }
        }

        uint256 drip = nextDripAmount(activeSlots);
        lastDripAt = uint64(block.timestamp);

        if (drip > 0) {
            usdc.safeTransfer(address(splitter), drip);
            totalDistributed += drip;
        }

        emit DailyDrip(drip, usdc.balanceOf(address(this)), lastDripAt);
    }

    /**
     * @notice Trigger the daily drip without modifying shares (supplying active commenter count <= 30).
     */
    function dripDaily(uint256 activeSlots) external onlyOwner {
        if (lastDripAt != 0 && block.timestamp < uint256(lastDripAt) + MIN_DRIP_INTERVAL) {
            revert TooSoonToDrip(uint64(uint256(lastDripAt) + MIN_DRIP_INTERVAL));
        }
        uint256 drip = nextDripAmount(activeSlots);
        lastDripAt = uint64(block.timestamp);
        if (drip > 0) {
            usdc.safeTransfer(address(splitter), drip);
            totalDistributed += drip;
        }
        emit DailyDrip(drip, usdc.balanceOf(address(this)), lastDripAt);
    }

    function setDailyDistributionBps(uint16 newBps) external onlyOwner {
        if (newBps == 0 || newBps > 2_000) revert InvalidBps();
        uint16 old = dailyDistributionBps;
        dailyDistributionBps = newBps;
        emit DailyBpsUpdated(old, newBps);
    }
}
