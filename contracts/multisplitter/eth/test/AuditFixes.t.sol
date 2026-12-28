// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {FtdpAdminSplitter} from "@ftdp/eth-splitter/contracts/FtdpAdminSplitter.sol";
import {FtdpBaseSplitter} from "@ftdp/eth-splitter/contracts/FtdpBaseSplitter.sol";
import "../contracts/PrizePoolVault.sol";
import "../contracts/PrizePoolFactory.sol";
import "../contracts/RiscZeroTallyVerifier.sol";

contract MockVerifierRouterForVault is IRiscZeroVerifier {
    function verify(bytes calldata, bytes32, bytes32) external pure override {}
}

interface Vm {
    function warp(uint256 newTimestamp) external;
    function prank(address msgSender) external;
    function deal(address account, uint256 newBalance) external;
}

contract MockUSDC is ERC20 {
    constructor() ERC20("USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev USDT-style non-standard ERC20 that does NOT return a bool on transfer().
contract NonStandardERC20 {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "bal");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }
}

/// @dev Smart-wallet mock whose receive() performs SSTORE (>2,300 gas stipend).
contract SmartWalletReceiver {
    uint256 public receivedCount;
    uint256 public lastValue;

    receive() external payable {
        receivedCount += 1;
        lastValue = msg.value;
    }
}

/// @dev Malicious receiver that tries to re-enter splitter functions during ETH withdraw.
contract ReentrantAttacker {
    FtdpAdminSplitter public immutable target;
    uint8 public attackMode;
    bool public attempted;
    bool public reentrantRevertedWithGuard;

    constructor(FtdpAdminSplitter target_) {
        target = target_;
    }

    function setAttackMode(uint8 mode_) external {
        attackMode = mode_;
        attempted = false;
        reentrantRevertedWithGuard = false;
    }

    function triggerWithdraw(uint256 amount) external {
        target.withdraw(address(this), address(0), amount);
    }

    function triggerWithdrawAll() external {
        target.withdrawAll(address(this), address(0));
    }

    function triggerWithdrawAllIgnoreUpstream() external {
        target.withdrawAllIgnoreUpstream(address(this), address(0));
    }

    receive() external payable {
        if (attempted) return;
        attempted = true;

        bytes memory callData;
        if (attackMode == 0) {
            callData = abi.encodeWithSelector(
                FtdpBaseSplitter.withdraw.selector,
                address(this),
                address(0),
                1 wei
            );
        } else if (attackMode == 1) {
            callData = abi.encodeWithSelector(
                FtdpBaseSplitter.withdrawAll.selector,
                address(this),
                address(0)
            );
        } else if (attackMode == 2) {
            callData = abi.encodeWithSelector(
                FtdpBaseSplitter.withdrawAllIgnoreUpstream.selector,
                address(this),
                address(0)
            );
        } else {
            callData = abi.encodeWithSelector(FtdpBaseSplitter.saveRPS.selector);
        }

        (bool ok, bytes memory ret) = address(target).call(callData);
        if (attackMode <= 2) {
            require(!ok, "reentrant withdraw call unexpectedly succeeded");
            if (
                ret.length >= 4 &&
                bytes4(ret) == ReentrancyGuard.ReentrancyGuardReentrantCall.selector
            ) {
                reentrantRevertedWithGuard = true;
            }
        } else {
            // saveRPS() is read-only accounting checkpointing; even if invoked mid-callback,
            // funds already moved out and accounting remains solvent.
            reentrantRevertedWithGuard = true;
        }
    }
}

contract AuditFixesTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address constant ALICE = address(0xA11CE);
    address constant BOB = address(0xB0B);

    function _assertEq(uint256 a, uint256 b, string memory err) internal pure {
        require(a == b, err);
    }

    function _makeTokens1(address t0) internal pure returns (address[] memory arr) {
        arr = new address[](1);
        arr[0] = t0;
    }

    // -------------------------------------------------------------------------
    // CP-M1: Pre-existing balance is parked in unallocated[token] and never
    //        captured 100% by the first shareholder added.
    // -------------------------------------------------------------------------

    function test_CPM1_PreFundedSplitter_SetSharesMulti_FairSplit() public {
        MockUSDC usdc = new MockUSDC();
        FtdpAdminSplitter splitter = new FtdpAdminSplitter(false, "CommentProtocolPrizePool");
        splitter.init(address(this), _makeTokens1(address(usdc)), address(0), 0);

        // Pre-fund 100 USDC before any shares exist
        usdc.mint(address(splitter), 100e6);

        FtdpAdminSplitter.HolderAndShares[] memory hs = new FtdpAdminSplitter.HolderAndShares[](2);
        hs[0] = FtdpAdminSplitter.HolderAndShares({shareholder: ALICE, shares: 50});
        hs[1] = FtdpAdminSplitter.HolderAndShares({shareholder: BOB, shares: 50});
        splitter.setSharesMulti(hs);

        // Pre-existing funds are parked, NOT captured by ALICE
        _assertEq(splitter.unallocated(address(usdc)), 100e6, "unallocated parked");
        _assertEq(splitter.availableAllotment(ALICE, address(usdc)), 0, "alice not pre-paid");
        _assertEq(splitter.availableAllotment(BOB, address(usdc)), 0, "bob not pre-paid");

        // Owner releases parked funds pro-rata across active shareholders
        splitter.releaseUnallocated(address(usdc));
        _assertEq(splitter.unallocated(address(usdc)), 0, "unallocated cleared");

        splitter.withdrawAll(ALICE, address(usdc));
        splitter.withdrawAll(BOB, address(usdc));

        _assertEq(usdc.balanceOf(ALICE), 50e6, "alice gets 50 USDC");
        _assertEq(usdc.balanceOf(BOB), 50e6, "bob gets 50 USDC");
    }

    function test_CPM1_PreFundedSplitter_SequentialSetShares_FairSplit() public {
        MockUSDC usdc = new MockUSDC();
        FtdpAdminSplitter splitter = new FtdpAdminSplitter(false, "CommentProtocolPrizePool");
        splitter.init(address(this), _makeTokens1(address(usdc)), address(0), 0);

        usdc.mint(address(splitter), 100e6);

        splitter.setShares(ALICE, 50);
        splitter.setShares(BOB, 50);

        _assertEq(splitter.unallocated(address(usdc)), 100e6, "unallocated stays parked");
        _assertEq(splitter.availableAllotment(ALICE, address(usdc)), 0, "alice zero before release");
        _assertEq(splitter.availableAllotment(BOB, address(usdc)), 0, "bob zero before release");

        splitter.releaseUnallocated(address(usdc));
        splitter.withdrawAll(ALICE, address(usdc));
        splitter.withdrawAll(BOB, address(usdc));

        _assertEq(usdc.balanceOf(ALICE), 50e6, "alice 50 USDC");
        _assertEq(usdc.balanceOf(BOB), 50e6, "bob 50 USDC");
    }

    // -------------------------------------------------------------------------
    // CP-L1: Native ETH uses low-level .call (supports multisigs/smart wallets
    //        doing SSTORE in receive()) and ERC-20 uses SafeERC20.
    // -------------------------------------------------------------------------

    function test_CPL1_NativeEthWithdrawToSmartWalletWithSstore() public {
        FtdpAdminSplitter splitter = new FtdpAdminSplitter(false, "CommentProtocolPrizePool");
        splitter.init(address(this), _makeTokens1(address(0)), address(0), 0);

        SmartWalletReceiver safeWallet = new SmartWalletReceiver();
        splitter.setShares(address(safeWallet), 100);

        vm.deal(address(this), 5 ether);
        (bool sent, ) = payable(address(splitter)).call{value: 2 ether}("");
        require(sent, "fund splitter");

        uint256 paid = splitter.withdrawAll(address(safeWallet), address(0));
        _assertEq(paid, 2 ether, "paid 2 ether");
        _assertEq(address(safeWallet).balance, 2 ether, "smart wallet received 2 ether");
        _assertEq(safeWallet.receivedCount(), 1, "receive() SSTORE executed");
        _assertEq(safeWallet.lastValue(), 2 ether, "lastValue stored");
    }

    function test_CPL1_RecoverFrozenEthAndNonStandardERC20() public {
        MockUSDC usdc = new MockUSDC();
        NonStandardERC20 usdt = new NonStandardERC20();
        SmartWalletReceiver safeWallet = new SmartWalletReceiver();

        FtdpAdminSplitter splitter = new FtdpAdminSplitter(false, "CommentProtocolPrizePool");
        splitter.init(address(this), _makeTokens1(address(usdc)), address(0), 0);

        // Non-standard ERC20 (no bool return) sent to splitter
        usdt.mint(address(splitter), 500e6);
        splitter.recoverNonSplitToken(address(usdt), ALICE, 500e6);
        _assertEq(usdt.balanceOf(ALICE), 500e6, "non-standard ERC20 recovered via SafeERC20");

        // Native ETH forcefully dealt to splitter (unsupported token) recovered to smart wallet
        vm.deal(address(splitter), 1 ether);
        splitter.recoverNonSplitToken(address(0), address(safeWallet), 1 ether);
        _assertEq(address(safeWallet).balance, 1 ether, "frozen ETH recovered to smart wallet");
        _assertEq(safeWallet.receivedCount(), 1, "smart wallet SSTORE succeeded");
    }

    // -------------------------------------------------------------------------
    // CP-L2: ReentrancyGuard blocks re-entering withdraw, withdrawAll,
    //        and withdrawAllIgnoreUpstream during ETH callback.
    // -------------------------------------------------------------------------

    function test_CPL2_ReentrancyBlockedAcrossEntrypoints() public {
        FtdpAdminSplitter splitter = new FtdpAdminSplitter(false, "CommentProtocolPrizePool");
        splitter.init(address(this), _makeTokens1(address(0)), address(0), 0);

        ReentrantAttacker attacker = new ReentrantAttacker(splitter);
        FtdpAdminSplitter.HolderAndShares[] memory hs = new FtdpAdminSplitter.HolderAndShares[](2);
        hs[0] = FtdpAdminSplitter.HolderAndShares({shareholder: address(attacker), shares: 50});
        hs[1] = FtdpAdminSplitter.HolderAndShares({shareholder: BOB, shares: 50});
        splitter.setSharesMulti(hs);

        vm.deal(address(this), 8 ether);
        (bool sent, ) = payable(address(splitter)).call{value: 8 ether}("");
        require(sent, "fund splitter");

        // Mode 0: withdraw -> re-enter withdraw
        attacker.setAttackMode(0);
        attacker.triggerWithdraw(1 ether);
        require(attacker.attempted() && attacker.reentrantRevertedWithGuard(), "mode 0 guarded");

        // Mode 1: withdraw -> re-enter withdrawAll
        attacker.setAttackMode(1);
        attacker.triggerWithdraw(1 ether);
        require(attacker.attempted() && attacker.reentrantRevertedWithGuard(), "mode 1 guarded");

        // Mode 2: withdraw -> re-enter withdrawAllIgnoreUpstream
        attacker.setAttackMode(2);
        attacker.triggerWithdraw(1 ether);
        require(attacker.attempted() && attacker.reentrantRevertedWithGuard(), "mode 2 guarded");

        // Mode 3: withdrawAll -> re-enter saveRPS (remains solvent)
        attacker.setAttackMode(3);
        attacker.triggerWithdrawAll();
        require(attacker.attempted() && attacker.reentrantRevertedWithGuard(), "mode 3 solvent");

        // Attacker received exact 4 ether share; BOB's 4 ether share is untouched
        _assertEq(address(attacker).balance, 4 ether, "attacker exact share");
        _assertEq(splitter.availableAllotment(BOB, address(0)), 4 ether, "bob share safe");
    }

    // -------------------------------------------------------------------------
    // CP-L3: FtdpBaseSplitter._withdrawInternal automatically pulls owed funds from
    //        upstreamSplitter when local balance is insufficient.
    // -------------------------------------------------------------------------

    function test_CPL3_AutoPullSplitter_WithdrawPullsFromUpstream() public {
        MockUSDC usdc = new MockUSDC();

        FtdpAdminSplitter upstream = new FtdpAdminSplitter(false, "CommentProtocolPrizePool");
        upstream.init(address(this), _makeTokens1(address(usdc)), address(0), 0);

        FtdpAdminSplitter downstream = new FtdpAdminSplitter(false, "CommentProtocolPrizePool");
        downstream.init(address(this), _makeTokens1(address(usdc)), address(upstream), 0);

        upstream.setShares(address(downstream), 100);

        FtdpAdminSplitter.HolderAndShares[] memory hs = new FtdpAdminSplitter.HolderAndShares[](2);
        hs[0] = FtdpAdminSplitter.HolderAndShares({shareholder: ALICE, shares: 50});
        hs[1] = FtdpAdminSplitter.HolderAndShares({shareholder: BOB, shares: 50});
        downstream.setSharesMulti(hs);

        // Funds sit strictly in upstream; downstream holds 0 locally
        usdc.mint(address(upstream), 200e6);
        _assertEq(usdc.balanceOf(address(downstream)), 0, "downstream local bal is 0");
        _assertEq(downstream.availableAllotment(ALICE, address(usdc)), 100e6, "alice sees 100");

        // Alice withdraws directly from downstream without manual pull
        uint256 paidAlice = downstream.withdrawAll(ALICE, address(usdc));
        _assertEq(paidAlice, 100e6, "alice paid 100");
        _assertEq(usdc.balanceOf(ALICE), 100e6, "alice received 100 USDC");

        uint256 paidBob = downstream.withdrawAll(BOB, address(usdc));
        _assertEq(paidBob, 100e6, "bob paid 100");
        _assertEq(usdc.balanceOf(BOB), 100e6, "bob received 100 USDC");
    }

    // -------------------------------------------------------------------------
    // CP-L4 + CP-M1 + EIP-1167 Clone: PrizePoolVault uses splitter.activeShareholders()
    //        so partial share diffs / empty updates drip full 30/30, fixes
    //        multiply-before-divide precision, and skips lastDripAt when drip == 0.
    // -------------------------------------------------------------------------

    function test_CPL4_PrizePoolVault_PartialDiffAndEmptySyncDripsFull30Of30() public {
        vm.warp(1_700_000_000);

        MockUSDC usdc = new MockUSDC();
        FtdpAdminSplitter template = new FtdpAdminSplitter(true, "CommentProtocolPrizePool");
        PrizePoolFactory factory = new PrizePoolFactory(
            address(this),
            address(usdc),
            address(template)
        );

        (address vaultAddr, address splitterAddr) = factory.createPool("domain", "coindesk.com", address(this));
        PrizePoolVault vault = PrizePoolVault(vaultAddr);
        FtdpAdminSplitter splitter = FtdpAdminSplitter(payable(splitterAddr));

        // Pre-fund cloned splitter with 30 USDC before shares exist (tests M-V4-29 sweep to reserve)
        usdc.mint(splitterAddr, 30e6);

        // Fund vault with 30,000 USDC (1% full daily = 300 USDC)
        usdc.mint(address(this), 30_000e6);
        usdc.approve(vaultAddr, 30_000e6);
        vault.deposit(30_000e6);

        // Empty sync before any shareholders exist sweeps parked 30 USDC to reserve, drips 0,
        // and does NOT advance lastDripAt (reserve is now 30,030 USDC)
        FtdpAdminSplitter.HolderAndShares[] memory empty = new FtdpAdminSplitter.HolderAndShares[](0);
        vault.syncSharesAndDrip(empty);
        _assertEq(vault.lastDripAt(), 0, "drip==0 must not advance lastDripAt");
        _assertEq(splitter.unallocated(address(usdc)), 0, "pre-funded unallocated swept back to reserve");
        _assertEq(usdc.balanceOf(vaultAddr), 30_030e6, "swept 30 USDC joined vault reserve");

        // Day 1: 30 active commenters (10 shares each)
        {
            FtdpAdminSplitter.HolderAndShares[] memory day1 = new FtdpAdminSplitter.HolderAndShares[](30);
            for (uint256 i = 0; i < 30; i++) {
                day1[i] = FtdpAdminSplitter.HolderAndShares({
                    shareholder: address(uint160(0x1000 + i)),
                    shares: 10
                });
            }
            vault.syncSharesAndDrip(day1);

            _assertEq(splitter.activeShareholders(), 30, "30 active shareholders");
            _assertEq(splitter.unallocated(address(usdc)), 0, "no unallocated remains on splitter");
            // 1% of 30,030 USDC = 300.30 USDC (300_300_000 micro-USDC), 10.01 USDC per commenter
            _assertEq(vault.totalDistributed(), 300_300_000, "day 1 dripped full 300.30 USDC");
            _assertEq(
                splitter.availableAllotment(address(uint160(0x1000)), address(usdc)),
                10_010_000,
                "commenter 0 has 10.01 USDC"
            );
        }

        // Day 2 (+24h): pass ONLY 2 updated commenters (partial diff!)
        uint256 expectedDay2 = (29_729_700_000 * 100) / 10_000;
        {
            vm.warp(block.timestamp + 24 hours);
            FtdpAdminSplitter.HolderAndShares[] memory partialDiff = new FtdpAdminSplitter.HolderAndShares[](2);
            partialDiff[0] = FtdpAdminSplitter.HolderAndShares({shareholder: address(uint160(0x1000)), shares: 15});
            partialDiff[1] = FtdpAdminSplitter.HolderAndShares({shareholder: address(uint160(0x1001)), shares: 5});
            vault.syncSharesAndDrip(partialDiff);

            // Remaining reserve was 29,729.70 USDC -> 1% = 297.297 USDC (full 30/30, NOT 2/30!)
            _assertEq(splitter.activeShareholders(), 30, "still 30 active shareholders");
            _assertEq(vault.totalDistributed(), 300_300_000 + expectedDay2, "day 2 dripped full 30/30");
        }

        // Day 3 (+24h): pass empty array (no rank changes) -> still drips full 30/30!
        {
            vm.warp(block.timestamp + 24 hours);
            uint256 reserveBeforeDay3 = usdc.balanceOf(vaultAddr);
            vault.syncSharesAndDrip(empty);
            uint256 expectedDay3 = (reserveBeforeDay3 * 100) / 10_000;
            _assertEq(
                vault.totalDistributed(),
                300_300_000 + expectedDay2 + expectedDay3,
                "day 3 empty diff dripped full 30/30"
            );
        }

        // Verify cloned splitter withdrawal works cleanly under ReentrancyGuard
        {
            address c0 = address(uint160(0x1000));
            uint256 c0Claimed = splitter.withdrawAll(c0, address(usdc));
            require(c0Claimed > 10_010_000, "commenter 0 claimed accrued rewards from clone");
            _assertEq(usdc.balanceOf(c0), c0Claimed, "commenter 0 USDC balance matches");
        }
    }

    function test_CPL4_MultiplyBeforeDividePrecision() public {
        MockUSDC usdc = new MockUSDC();
        FtdpAdminSplitter splitter = new FtdpAdminSplitter(false, "CommentProtocolPrizePool");
        splitter.init(address(this), _makeTokens1(address(usdc)), address(0), 0);
        PrizePoolVault vault = new PrizePoolVault(
            address(this),
            address(usdc),
            payable(address(splitter)),
            "domain",
            "precision.test",
            100
        );

        // Balance = 2900 base units -> fullDaily = 29.
        // Old (29 / 30) * 15 = 0; fixed (29 * 15) / 30 = 14!
        usdc.mint(address(vault), 2900);
        _assertEq(vault.nextDripAmount(15), 14, "multiply-before-divide preserves precision");
    }

    function test_CPL4_PrizePoolVault_DripDailyReadsLiveActiveShareholders() public {
        vm.warp(1_700_000_000);

        MockUSDC usdc = new MockUSDC();
        FtdpAdminSplitter template = new FtdpAdminSplitter(true, "CommentProtocolPrizePool");
        PrizePoolFactory factory = new PrizePoolFactory(
            address(this),
            address(usdc),
            address(template)
        );

        (address vaultAddr, address splitterAddr) = factory.createPool("domain", "dripdaily.test", address(this));
        PrizePoolVault vault = PrizePoolVault(vaultAddr);
        FtdpAdminSplitter splitter = FtdpAdminSplitter(payable(splitterAddr));

        // Fund vault with 30,000 USDC (1% full daily = 300 USDC)
        usdc.mint(address(this), 30_000e6);
        usdc.approve(vaultAddr, 30_000e6);
        vault.deposit(30_000e6);

        // With 0 active shareholders, dripDaily() reads 0 on-chain -> drips 0 and keeps lastDripAt == 0
        vault.dripDaily();
        _assertEq(vault.totalDistributed(), 0, "0 active shareholders drips 0");
        _assertEq(vault.lastDripAt(), 0, "drip==0 must not advance lastDripAt");

        // Configure 10 active commenters (10/30 of 300 USDC = 100 USDC on day 1)
        FtdpAdminSplitter.HolderAndShares[] memory ten = new FtdpAdminSplitter.HolderAndShares[](10);
        for (uint256 i = 0; i < 10; i++) {
            ten[i] = FtdpAdminSplitter.HolderAndShares({
                shareholder: address(uint160(0x2000 + i)),
                shares: 10
            });
        }
        vault.syncSharesAndDrip(ten);
        _assertEq(splitter.activeShareholders(), 10, "10 active shareholders");
        _assertEq(vault.totalDistributed(), 100e6, "day 1 dripped 10/30 = 100 USDC");

        // Calling dripDaily() too soon (< 23h) must revert with TooSoonToDrip
        vm.warp(block.timestamp + 22 hours);
        (bool earlyOk, bytes memory earlyRet) = address(vault).call(
            abi.encodeWithSelector(PrizePoolVault.dripDaily.selector)
        );
        require(!earlyOk, "early dripDaily must revert");
        require(
            earlyRet.length >= 4 && bytes4(earlyRet) == PrizePoolVault.TooSoonToDrip.selector,
            "reverted with TooSoonToDrip"
        );

        // Day 2 (+24h from day 1): dripDaily() reads 10 active shareholders on-chain (not 30!)
        // Reserve is 29,900 USDC -> fullDaily = 299 USDC -> 10/30 = 99_666_666 micro-USDC
        vm.warp(block.timestamp + 2 hours);
        vault.dripDaily();
        uint256 reserveDay2 = 29_900e6;
        uint256 expectedDay2 = (((reserveDay2 * 100) / 10_000) * 10) / 30;
        _assertEq(
            vault.totalDistributed(),
            100e6 + expectedDay2,
            "day 2 dripDaily scaled by live 10/30 active shareholders"
        );
    }

    function test_CPM1_ReleaseUnallocatedRevertsWhenZeroShares() public {
        MockUSDC usdc = new MockUSDC();
        FtdpAdminSplitter splitter = new FtdpAdminSplitter(false, "CommentProtocolPrizePool");
        splitter.init(address(this), _makeTokens1(address(usdc)), address(0), 0);
        usdc.mint(address(splitter), 100e6);
        splitter.saveRPS();
        _assertEq(splitter.unallocated(address(usdc)), 100e6, "parked");

        (bool ok, bytes memory ret) = address(splitter).call(
            abi.encodeWithSignature("releaseUnallocated(address)", address(usdc))
        );
        require(!ok, "releaseUnallocated with 0 shares must revert");
        require(
            ret.length >= 4 && bytes4(ret) == FtdpBaseSplitter.NoActiveShares.selector,
            "reverted with NoActiveShares"
        );
    }

    // -------------------------------------------------------------------------
    // M-5 & M-6 & Low: Factory template checks, Ownable2Step + disabled
    //                  renounceOwnership, 48h bps timelock, stray token recovery,
    //                  syncSharesOnly, and permissionless ZK-enforced settlement.
    // -------------------------------------------------------------------------

    function test_M6_FactoryRejectsEoaAndUnlockedSplitterTemplate() public {
        MockUSDC usdc = new MockUSDC();
        // EOA template must revert
        bool eoaReverted = false;
        try new PrizePoolFactory(address(this), address(usdc), address(0x1234)) {
            eoaReverted = false;
        } catch {
            eoaReverted = true;
        }
        require(eoaReverted, "EOA splitterTemplate must revert");

        // Unlocked template (lockImplementation = false) must revert
        FtdpAdminSplitter unlocked = new FtdpAdminSplitter(false, "CommentProtocolPrizePool");
        bool unlockedReverted = false;
        try new PrizePoolFactory(address(this), address(usdc), address(unlocked)) {
            unlockedReverted = false;
        } catch {
            unlockedReverted = true;
        }
        require(unlockedReverted, "unlocked splitterTemplate must revert");
    }

    function test_M5_VaultGovernanceTimelockAndOwnable2Step() public {
        vm.warp(1_797_249_600);
        MockUSDC usdc = new MockUSDC();
        FtdpAdminSplitter template = new FtdpAdminSplitter(true, "CommentProtocolPrizePool");
        PrizePoolFactory factory = new PrizePoolFactory(address(this), address(usdc), address(template));
        (address vaultAddr, ) = factory.createPool("domain", "gov.test", address(this));
        PrizePoolVault vault = PrizePoolVault(vaultAddr);

        // renounceOwnership disabled on both Factory and Vault
        (bool renFactoryOk, ) = address(factory).call(abi.encodeWithSignature("renounceOwnership()"));
        require(!renFactoryOk, "factory renounceOwnership disabled");
        (bool renVaultOk, ) = address(vault).call(abi.encodeWithSignature("renounceOwnership()"));
        require(!renVaultOk, "vault renounceOwnership disabled");

        // Instant increase of dailyDistributionBps MUST revert
        (bool instantIncOk, bytes memory incRet) = address(vault).call(
            abi.encodeWithSelector(PrizePoolVault.setDailyDistributionBps.selector, uint16(500))
        );
        require(!instantIncOk, "instant bps increase must revert");
        require(
            incRet.length >= 4 && bytes4(incRet) == PrizePoolVault.BpsIncreaseRequiresTimelock.selector,
            "expected BpsIncreaseRequiresTimelock"
        );

        // 48h timelock works for increases
        vault.proposeDailyDistributionBps(500);
        (bool earlyExecOk, ) = address(vault).call(
            abi.encodeWithSelector(PrizePoolVault.executeDailyDistributionBps.selector)
        );
        require(!earlyExecOk, "early executeDailyDistributionBps must revert");
        vm.warp(block.timestamp + 48 hours);
        vault.executeDailyDistributionBps();
        _assertEq(vault.dailyDistributionBps(), 500, "bps updated after 48h");

        // Decreases are immediate
        vault.setDailyDistributionBps(100);
        _assertEq(vault.dailyDistributionBps(), 100, "bps decreased immediately");

        // Ownable2Step transfer
        vault.transferOwnership(ALICE);
        require(vault.owner() == address(this), "still current owner until accepted");
        vm.prank(ALICE);
        vault.acceptOwnership();
        require(vault.owner() == ALICE, "ownership transferred in 2 steps");
    }

    function test_M5_VaultSyncSharesOnlyAndStrayRecovery() public {
        MockUSDC usdc = new MockUSDC();
        NonStandardERC20 stray = new NonStandardERC20();
        FtdpAdminSplitter template = new FtdpAdminSplitter(true, "CommentProtocolPrizePool");
        PrizePoolFactory factory = new PrizePoolFactory(address(this), address(usdc), address(template));
        (address vaultAddr, address splitterAddr) = factory.createPool("domain", "stray.test", address(this));
        PrizePoolVault vault = PrizePoolVault(vaultAddr);
        FtdpAdminSplitter splitter = FtdpAdminSplitter(payable(splitterAddr));

        // syncSharesOnly updates shares without waiting 23h
        FtdpAdminSplitter.HolderAndShares[] memory one = new FtdpAdminSplitter.HolderAndShares[](1);
        one[0] = FtdpAdminSplitter.HolderAndShares({shareholder: ALICE, shares: 100});
        vault.syncSharesOnly(one);
        _assertEq(splitter.activeShareholders(), 1, "syncSharesOnly updated splitter");

        // Stray non-USDC token recovery from both vault and cloned splitter; USDC blocked
        usdc.mint(vaultAddr, 100e6);
        (bool recoverUsdcOk, ) = address(vault).call(
            abi.encodeWithSelector(PrizePoolVault.recoverStrayToken.selector, address(usdc), ALICE, 1e6, false)
        );
        require(!recoverUsdcOk, "cannot recover prize USDC");

        stray.mint(vaultAddr, 50e6);
        stray.mint(splitterAddr, 75e6);
        vault.recoverStrayToken(address(stray), ALICE, 50e6, false);
        vault.recoverStrayToken(address(stray), BOB, 75e6, true);
        _assertEq(stray.balanceOf(ALICE), 50e6, "recovered stray from vault");
        _assertEq(stray.balanceOf(BOB), 75e6, "recovered stray from splitter");
    }

    function _buildSingleEvmJournal(
        uint32 epoch,
        bytes32 poolHash,
        bytes32 voteRoot,
        bytes32 solPk,
        address evmAddr,
        uint64 score
    ) internal pure returns (bytes memory buf) {
        buf = new bytes(1989);
        buf[0] = bytes1(uint8(epoch >> 24));
        buf[1] = bytes1(uint8(epoch >> 16));
        buf[2] = bytes1(uint8(epoch >> 8));
        buf[3] = bytes1(uint8(epoch));
        for (uint256 i = 0; i < 32; i++) {
            buf[4 + i] = poolHash[i];
            buf[36 + i] = voteRoot[i];
        }
        buf[68] = bytes1(uint8(1));
        uint256 off = 69;
        for (uint256 i = 0; i < 32; i++) buf[off + i] = solPk[i];
        bytes20 ab = bytes20(evmAddr);
        for (uint256 i = 0; i < 20; i++) buf[off + 32 + i] = ab[i];
        for (uint256 i = 0; i < 8; i++) buf[off + 52 + i] = bytes1(uint8(score >> (56 - i * 8)));
        buf[off + 63] = bytes1(uint8(1));
    }

    function _buildTwoEvmJournal(
        uint32 epoch,
        bytes32 poolHash,
        bytes32 voteRoot,
        bytes32 solPk0,
        address evmAddr0,
        uint64 score0,
        bytes32 solPk1,
        address evmAddr1,
        uint64 score1
    ) internal pure returns (bytes memory buf) {
        buf = _buildSingleEvmJournal(epoch, poolHash, voteRoot, solPk0, evmAddr0, score0);
        buf[68] = bytes1(uint8(2));
        uint256 off = 69 + 64;
        for (uint256 i = 0; i < 32; i++) buf[off + i] = solPk1[i];
        bytes20 ab = bytes20(evmAddr1);
        for (uint256 i = 0; i < 20; i++) buf[off + 32 + i] = ab[i];
        for (uint256 i = 0; i < 8; i++) buf[off + 52 + i] = bytes1(uint8(score1 >> (56 - i * 8)));
        buf[off + 63] = bytes1(uint8(1));
    }

    function test_M5_ZkEnforcedPermissionlessSettlementAndPriorWinnerZeroing() public {
        // 2026-12-15T12:00:00Z
        vm.warp(1_797_336_000);
        MockUSDC usdc = new MockUSDC();
        FtdpAdminSplitter template = new FtdpAdminSplitter(true, "CommentProtocolPrizePool");
        PrizePoolFactory factory = new PrizePoolFactory(address(this), address(usdc), address(template));
        (address vaultAddr, address splitterAddr) = factory.createPool("domain", "zk.test", address(this));
        PrizePoolVault vault = PrizePoolVault(vaultAddr);
        FtdpAdminSplitter splitter = FtdpAdminSplitter(payable(splitterAddr));

        MockVerifierRouterForVault router = new MockVerifierRouterForVault();
        RiscZeroTallyVerifier zkVerifier = new RiscZeroTallyVerifier(
            address(this),
            address(router),
            keccak256("guest-v1")
        );

        vault.setZkVerifier(address(zkVerifier));
        vault.enableZkEnforced();

        // Owner-driven syncSharesAndDrip MUST revert once zkEnforced is enabled
        FtdpAdminSplitter.HolderAndShares[] memory empty = new FtdpAdminSplitter.HolderAndShares[](0);
        (bool adminSyncOk, bytes memory syncRet) = address(vault).call(
            abi.encodeWithSelector(PrizePoolVault.syncSharesAndDrip.selector, empty)
        );
        require(!adminSyncOk, "syncSharesAndDrip must revert in zkEnforced mode");
        require(
            syncRet.length >= 4 && bytes4(syncRet) == PrizePoolVault.ZkEnforcedModeActive.selector,
            "expected ZkEnforcedModeActive"
        );

        // Fund vault with 30,000 USDC
        usdc.mint(address(this), 30_000e6);
        usdc.approve(vaultAddr, 30_000e6);
        vault.deposit(30_000e6);

        // Day 1 (2026-12-13): ALICE wins
        bytes32 pHash = vault.topicHash();
        bytes32 root1 = keccak256("root-1");
        zkVerifier.recordDailyVoteRoot(pHash, 20261213, root1);
        zkVerifier.verifyAndRecordTally(
            hex"deadbeef",
            _buildSingleEvmJournal(20261213, pHash, root1, bytes32(uint256(1)), ALICE, 100)
        );

        // Anyone (BOB) can permissionlessly settle proven epoch!
        vm.prank(BOB);
        uint256 drip1 = vault.settleProvenEpoch(20261213);
        _assertEq(splitter.activeShareholders(), 1, "day 1 has 1 winner (ALICE)");
        // L-V4-16: Equal Top-30 split assigns shares = 1 matching Solana & DB
        _assertEq(splitter.shares(ALICE), 1, "alice has 1 equal share");
        _assertEq(drip1, 10e6, "1/30 of 300 USDC = 10 USDC");

        // Day 2 (+24h, 2026-12-14): BOB replaces ALICE; ALICE must be auto-zeroed!
        vm.warp(block.timestamp + 24 hours);
        bytes32 root2 = keccak256("root-2");
        zkVerifier.recordDailyVoteRoot(pHash, 20261214, root2);
        zkVerifier.verifyAndRecordTally(
            hex"deadbeef",
            _buildSingleEvmJournal(20261214, pHash, root2, bytes32(uint256(2)), BOB, 200)
        );

        vm.prank(ALICE);
        vault.settleProvenEpoch(20261214);
        _assertEq(splitter.activeShareholders(), 1, "day 2 has 1 winner (BOB)");
        _assertEq(splitter.shares(ALICE), 0, "alice auto-zeroed");
        _assertEq(splitter.shares(BOB), 1, "bob has 1 equal share");
    }

    function test_PostAudit_H2_M4_M7_ZkTransitionZombieGuardDripDailyBlockAndEoaVerifier() public {
        vm.warp(1_797_336_000);
        MockUSDC usdc = new MockUSDC();
        FtdpAdminSplitter template = new FtdpAdminSplitter(true, "CommentProtocolPrizePool");
        PrizePoolFactory factory = new PrizePoolFactory(address(this), address(usdc), address(template));
        (address vaultAddr, address splitterAddr) = factory.createPool("domain", "h2m4m7.test", address(this));
        PrizePoolVault vault = PrizePoolVault(vaultAddr);
        FtdpAdminSplitter splitter = FtdpAdminSplitter(payable(splitterAddr));

        // M-7: setZkVerifier rejects EOA and non-verifier contracts (like MockUSDC)
        (bool eoaOk, bytes memory eoaRet) = address(vault).call(
            abi.encodeWithSelector(PrizePoolVault.setZkVerifier.selector, address(0x1234))
        );
        require(!eoaOk && bytes4(eoaRet) == PrizePoolVault.InvalidVerifierContract.selector, "EOA verifier rejected");

        (bool wrongContractOk, ) = address(vault).call(
            abi.encodeWithSelector(PrizePoolVault.setZkVerifier.selector, address(usdc))
        );
        require(!wrongContractOk, "non-verifier contract rejected");

        MockVerifierRouterForVault router = new MockVerifierRouterForVault();
        RiscZeroTallyVerifier zkVerifier = new RiscZeroTallyVerifier(
            address(this),
            address(router),
            keccak256("guest-v1")
        );
        vault.setZkVerifier(address(zkVerifier));

        // Low #8: non-owner cannot call settleProvenEpoch pre-zkEnforced
        vm.prank(BOB);
        (bool preSettleOk, bytes memory preSettleRet) = address(vault).call(
            abi.encodeWithSelector(PrizePoolVault.settleProvenEpoch.selector, uint32(20261213))
        );
        require(
            !preSettleOk && bytes4(preSettleRet) == PrizePoolVault.NotAuthorizedToSettle.selector,
            "pre-zkEnforced settle restricted to owner"
        );

        // H-2: Legacy pre-ZK shareholder blocks enableZkEnforced() until cleared
        FtdpAdminSplitter.HolderAndShares[] memory legacy = new FtdpAdminSplitter.HolderAndShares[](1);
        legacy[0] = FtdpAdminSplitter.HolderAndShares({shareholder: ALICE, shares: 50});
        vault.syncSharesOnly(legacy);

        (bool zombieEnforceOk, bytes memory zombieRet) = address(vault).call(
            abi.encodeWithSignature("enableZkEnforced()")
        );
        require(
            !zombieEnforceOk &&
                bytes4(zombieRet) == PrizePoolVault.ActiveLegacyShareholdersRemain.selector,
            "cannot enableZkEnforced while legacy shareholders remain"
        );

        // H-2: enableZkEnforced(address[]) atomically clears legacy shareholders and enables zkEnforced
        address[] memory toClear = new address[](1);
        toClear[0] = ALICE;
        vault.enableZkEnforced(toClear);
        _assertEq(splitter.activeShareholders(), 0, "legacy shareholders cleared");
        require(vault.zkEnforced(), "zkEnforced enabled");

        // M-4: dripDaily() reverts in zkEnforced mode
        (bool dripOk, bytes memory dripRet) = address(vault).call(
            abi.encodeWithSelector(PrizePoolVault.dripDaily.selector)
        );
        require(
            !dripOk && bytes4(dripRet) == PrizePoolVault.ZkEnforcedModeActive.selector,
            "dripDaily disabled in zkEnforced mode"
        );
    }

    // -------------------------------------------------------------------------
    // C-V4-07: Cross-system SHA-256 topicHash parity with contracts/zk-tally
    //          compute_pool_topic_hash("domain", "example.com")
    // -------------------------------------------------------------------------

    function test_CV407_CrossSystemTopicHashParityWithZkTallyGuest() public {
        // Exact SHA-256("comment-protocol:pool:v1:domain:example.com") from Rust zk-tally
        bytes32 expectedRustHash =
            0xf2c8245fa66ff7643d4271d315ecd7b7eacd32bcbbb5be2dcd1b88f07db4dc26;

        MockUSDC usdc = new MockUSDC();
        FtdpAdminSplitter template = new FtdpAdminSplitter(true, "CommentProtocolPrizePool");
        PrizePoolFactory factory = new PrizePoolFactory(address(this), address(usdc), address(template));

        bytes32 factoryHash = factory.computeTopicHash("domain", "example.com");
        require(factoryHash == expectedRustHash, "factory topicHash must match zk-tally SHA-256");

        (address vaultAddr, ) = factory.createPool("domain", "example.com", address(this));
        PrizePoolVault vault = PrizePoolVault(vaultAddr);
        require(vault.topicHash() == expectedRustHash, "vault topicHash must match zk-tally SHA-256");
        require(
            keccak256(bytes(vault.topicType())) == keccak256(bytes("domain")),
            "vault topicType stored"
        );
        require(
            keccak256(bytes(vault.topicKey())) == keccak256(bytes("example.com")),
            "vault topicKey stored"
        );

        (address lookedUpVault, , bool exists) = factory.getPool("domain", "example.com");
        require(exists && lookedUpVault == vaultAddr, "getPool resolves via (topicType, topicKey)");
    }

    // -------------------------------------------------------------------------
    // M-V4-28 + M-V4-29 + L-V4-16: Out-of-order epoch catch-up, equal Top-30
    //   split, unallocated USDC swept back to reserve, and 30-shareholder cap.
    // -------------------------------------------------------------------------

    function test_MV428_MV429_LV416_OutOfOrderSettlementEqualSplitSweepUnallocatedAnd30Cap() public {
        // 2026-12-16T12:00:00Z -> both 2026-12-13 and 2026-12-14 are closed (past 08:00 UTC)
        vm.warp(1_797_422_400);
        MockUSDC usdc = new MockUSDC();
        FtdpAdminSplitter template = new FtdpAdminSplitter(true, "CommentProtocolPrizePool");
        PrizePoolFactory factory = new PrizePoolFactory(address(this), address(usdc), address(template));
        (address vaultAddr, address splitterAddr) = factory.createPool("domain", "example.com", address(this));
        PrizePoolVault vault = PrizePoolVault(vaultAddr);
        FtdpAdminSplitter splitter = FtdpAdminSplitter(payable(splitterAddr));

        // L-V4-16: Pre-zkEnforced syncSharesOnly / syncSharesAndDrip cap active shareholders at 30
        {
            FtdpAdminSplitter.HolderAndShares[] memory thirtyOne = new FtdpAdminSplitter.HolderAndShares[](31);
            for (uint256 i = 0; i < 31; i++) {
                thirtyOne[i] = FtdpAdminSplitter.HolderAndShares({
                    shareholder: address(uint160(0x5000 + i)),
                    shares: 1
                });
            }
            (bool capOnlyOk, bytes memory capOnlyRet) = address(vault).call(
                abi.encodeWithSelector(PrizePoolVault.syncSharesOnly.selector, thirtyOne)
            );
            require(
                !capOnlyOk && bytes4(capOnlyRet) == PrizePoolVault.TooManyActiveShareholders.selector,
                "syncSharesOnly must reject > 30 active shareholders"
            );
            (bool capDripOk, bytes memory capDripRet) = address(vault).call(
                abi.encodeWithSelector(PrizePoolVault.syncSharesAndDrip.selector, thirtyOne)
            );
            require(
                !capDripOk && bytes4(capDripRet) == PrizePoolVault.TooManyActiveShareholders.selector,
                "syncSharesAndDrip must reject > 30 active shareholders"
            );
        }

        // Configure ZK verifier & enforce ZK
        RiscZeroTallyVerifier zkVerifier = new RiscZeroTallyVerifier(
            address(this),
            address(new MockVerifierRouterForVault()),
            keccak256("guest-v1")
        );
        vault.setZkVerifier(address(zkVerifier));
        vault.enableZkEnforced();

        // Fund vault with 30,000 USDC AND accidentally send 600 USDC directly to splitter while 0 shares exist
        usdc.mint(address(this), 30_000e6);
        usdc.approve(vaultAddr, 30_000e6);
        vault.deposit(30_000e6);
        usdc.mint(splitterAddr, 600e6);

        bytes32 pHash = vault.topicHash();
        zkVerifier.recordDailyVoteRoot(pHash, 20261213, keccak256("root-13"));
        zkVerifier.recordDailyVoteRoot(pHash, 20261214, keccak256("root-14"));

        // M-V4-28: Prove Day 2 (20261214) FIRST (out of order!) with 1 single winner (ALICE)
        {
            zkVerifier.verifyAndRecordTally(
                hex"deadbeef",
                _buildSingleEvmJournal(20261214, pHash, keccak256("root-14"), bytes32(uint256(1)), ALICE, 999)
            );
            // Settle Day 2 first: M-V4-29 sweeps 600 USDC back to vault reserve (total reserve = 30,600 USDC),
            // so ALICE only gets 1/30 of 1% of 30,600 = 10.20 USDC (NOT 610 USDC!)
            uint256 drip14 = vault.settleProvenEpoch(20261214);
            _assertEq(splitter.unallocated(address(usdc)), 0, "parked USDC swept back to reserve");
            _assertEq(drip14, 10_200_000, "single winner gets 10.20 USDC (1/30 of 1% of 30,600)");
            _assertEq(splitter.availableAllotment(ALICE, address(usdc)), 10_200_000, "alice did NOT capture 600 USDC");
            require(vault.settledZkEpochs(20261214), "20261214 marked settled");

            // Re-settling 20261214 MUST revert with EpochAlreadySettled
            vm.warp(block.timestamp + 24 hours);
            (bool dupSettleOk, bytes memory dupSettleRet) = address(vault).call(
                abi.encodeWithSelector(PrizePoolVault.settleProvenEpoch.selector, uint32(20261214))
            );
            require(
                !dupSettleOk && bytes4(dupSettleRet) == PrizePoolVault.EpochAlreadySettled.selector,
                "duplicate epoch settlement must revert"
            );
        }

        // M-V4-28: Now prove & settle EARLIER Day 1 (20261213) out-of-order (within 30-day catch-up window)!
        // L-V4-16: ALICE has score 500 and BOB has score 10 -> BOTH receive equal shares = 1!
        {
            zkVerifier.verifyAndRecordTally(
                hex"deadbeef",
                _buildTwoEvmJournal(
                    20261213,
                    pHash,
                    keccak256("root-13"),
                    bytes32(uint256(1)),
                    ALICE,
                    500,
                    bytes32(uint256(2)),
                    BOB,
                    10
                )
            );
            uint256 aliceBefore = splitter.availableAllotment(ALICE, address(usdc));
            uint256 drip13 = vault.settleProvenEpoch(20261213);
            require(drip13 > 0, "delayed Day 1 settled cleanly");
            require(vault.settledZkEpochs(20261213), "20261213 marked settled");
            _assertEq(splitter.shares(ALICE), 1, "alice equal share = 1");
            _assertEq(splitter.shares(BOB), 1, "bob equal share = 1");
            uint256 aliceGain = splitter.availableAllotment(ALICE, address(usdc)) - aliceBefore;
            uint256 bobGain = splitter.availableAllotment(BOB, address(usdc));
            _assertEq(aliceGain, bobGain, "equal Top-30 split regardless of score 500 vs 10");
        }

        // M-V4-28: Settling an epoch expired past MAX_CATCHUP_DAYS (30 days) reverts with EpochExpired
        {
            vm.warp(block.timestamp + 35 days);
            (bool expiredSettleOk, bytes memory expiredRet) = address(vault).call(
                abi.encodeWithSelector(PrizePoolVault.settleProvenEpoch.selector, uint32(20261212))
            );
            require(
                !expiredSettleOk && bytes4(expiredRet) == PrizePoolVault.EpochExpired.selector,
                "expired epoch must revert with EpochExpired"
            );
        }
    }
}
