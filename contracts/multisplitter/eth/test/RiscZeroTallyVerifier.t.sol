// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "../contracts/RiscZeroTallyVerifier.sol";

interface Vm {
    function warp(uint256 newTimestamp) external;
    function prank(address msgSender) external;
}

contract MockRiscZeroRouter is IRiscZeroVerifier {
    bool public shouldReject;

    function setReject(bool reject_) external {
        shouldReject = reject_;
    }

    function verify(
        bytes calldata seal,
        bytes32 imageId,
        bytes32 journalDigest
    ) external view override {
        require(!shouldReject, "mock verifier rejected");
        require(seal.length >= 4 && imageId != bytes32(0) && journalDigest != bytes32(0), "bad inputs");
    }
}

contract RiscZeroTallyVerifierTest {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    MockRiscZeroRouter internal router;
    RiscZeroTallyVerifier internal verifier;
    bytes32 internal constant IMAGE_ID = keccak256("comment-protocol-risc0-guest-v1");

    function setUp() public {
        // 2026-12-14T12:00:00Z = 1797249600 (completed past day = 20261213)
        vm.warp(1_797_249_600);
        router = new MockRiscZeroRouter();
        verifier = new RiscZeroTallyVerifier(address(this), address(router), IMAGE_ID);
    }

    function _encodeJournal(
        uint32 epoch,
        bytes32 poolHash,
        bytes32 voteRoot,
        bytes32 solPk0,
        address evmAddr0,
        uint64 score0,
        uint32 count0
    ) internal pure returns (bytes memory) {
        bytes memory buf = new bytes(1989);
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
        for (uint256 i = 0; i < 32; i++) {
            buf[off + i] = solPk0[i];
        }
        bytes20 addrBytes = bytes20(evmAddr0);
        for (uint256 i = 0; i < 20; i++) {
            buf[off + 32 + i] = addrBytes[i];
        }
        for (uint256 i = 0; i < 8; i++) {
            buf[off + 52 + i] = bytes1(uint8(score0 >> (56 - i * 8)));
        }
        for (uint256 i = 0; i < 4; i++) {
            buf[off + 60 + i] = bytes1(uint8(count0 >> (24 - i * 8)));
        }
        return buf;
    }

    function _encodeJournalTwoWinners(
        uint32 epoch,
        bytes32 poolHash,
        bytes32 voteRoot,
        bytes32 solPk0,
        address evmAddr0,
        uint64 score0,
        bytes32 solPk1,
        address evmAddr1,
        uint64 score1
    ) internal pure returns (bytes memory) {
        bytes memory buf = _encodeJournal(epoch, poolHash, voteRoot, solPk0, evmAddr0, score0, 3);
        buf[68] = bytes1(uint8(2));
        uint256 off = 69 + 64;
        for (uint256 i = 0; i < 32; i++) {
            buf[off + i] = solPk1[i];
        }
        bytes20 addrBytes = bytes20(evmAddr1);
        for (uint256 i = 0; i < 20; i++) {
            buf[off + 32 + i] = addrBytes[i];
        }
        for (uint256 i = 0; i < 8; i++) {
            buf[off + 52 + i] = bytes1(uint8(score1 >> (56 - i * 8)));
        }
        buf[off + 63] = bytes1(uint8(2));
        return buf;
    }

    function testVerifyAndRecordDualChainJournal() public {
        bytes32 poolHash = keccak256("domain:example.com");
        bytes32 voteRoot = keccak256("daily-vote-root-2026-12-13");
        bytes32 solPk = bytes32(uint256(0x123456));
        address evmWinner = address(0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD);
        bytes memory journal = _encodeJournal(20261213, poolHash, voteRoot, solPk, evmWinner, 42, 3);
        bytes memory seal = hex"deadbeef";

        // H-4: DA vote root must be anchored before settlement
        {
            (bool unanchoredOk, bytes memory unanchoredRet) = address(verifier).call(
                abi.encodeWithSelector(RiscZeroTallyVerifier.verifyAndRecordTally.selector, seal, journal)
            );
            require(!unanchoredOk, "unanchored voteRoot must revert");
            require(
                unanchoredRet.length >= 4 &&
                    bytes4(unanchoredRet) == RiscZeroTallyVerifier.VoteRootMismatch.selector,
                "expected VoteRootMismatch"
            );
        }

        // Unauthorized account cannot anchor vote root
        {
            vm.prank(address(0xBAD));
            (bool badCommitOk, ) = address(verifier).call(
                abi.encodeWithSelector(
                    RiscZeroTallyVerifier.recordDailyVoteRoot.selector,
                    poolHash,
                    20261213,
                    voteRoot
                )
            );
            require(!badCommitOk, "non-committer must revert");
        }

        // Authorized committer anchors completed day root (2026-12-13)
        verifier.recordDailyVoteRoot(poolHash, 20261213, voteRoot);

        // Duplicate root anchoring must revert
        {
            (bool dupRootOk, ) = address(verifier).call(
                abi.encodeWithSelector(
                    RiscZeroTallyVerifier.recordDailyVoteRoot.selector,
                    poolHash,
                    20261213,
                    keccak256("other")
                )
            );
            require(!dupRootOk, "duplicate vote root must revert");
        }

        // Forged journal with mismatched voteRoot must revert
        {
            bytes memory forgedJournal = _encodeJournal(
                20261213,
                poolHash,
                keccak256("cherry-picked-root"),
                solPk,
                evmWinner,
                42,
                3
            );
            (bool forgedOk, ) = address(verifier).call(
                abi.encodeWithSelector(RiscZeroTallyVerifier.verifyAndRecordTally.selector, seal, forgedJournal)
            );
            require(!forgedOk, "mismatched voteRoot must revert");
        }

        // Honest proof succeeds
        {
            (bytes32 outPool, uint32 outEpoch, bytes32 outRoot, uint8 outCount) =
                verifier.verifyAndRecordTally(seal, journal);
            require(outPool == poolHash, "pool mismatch");
            require(outEpoch == 20261213, "epoch mismatch");
            require(outRoot == voteRoot, "root mismatch");
            require(outCount == 1, "winner count mismatch");
        }

        require(verifier.lastProvenEpoch(poolHash) == 20261213, "lastProvenEpoch mismatch");

        RiscZeroTallyVerifier.EvmWinner[] memory winners = verifier.getProvenWinners(poolHash, 20261213);
        require(winners.length == 1, "stored winners len");
        require(winners[0].evmAddress == evmWinner, "evm addr mismatch");
        require(winners[0].score == 42, "score mismatch");
        require(winners[0].commentCount == 3, "count mismatch");

        // Replaying the same epoch must revert
        (bool replayOk, ) = address(verifier).call(
            abi.encodeWithSelector(RiscZeroTallyVerifier.verifyAndRecordTally.selector, seal, journal)
        );
        require(!replayOk, "duplicate epoch must revert");
    }

    function testH4RejectsSameDayAndFutureEpochAndFiltersZeroEvmWinners() public {
        bytes32 poolHash = keccak256("domain:example.com");
        bytes32 voteRoot = keccak256("root");

        // H-4: Same-day epoch (2026-12-14 while UTC day is 2026-12-14) MUST revert
        (bool sameDayRootOk, ) = address(verifier).call(
            abi.encodeWithSelector(
                RiscZeroTallyVerifier.recordDailyVoteRoot.selector,
                poolHash,
                20261214,
                voteRoot
            )
        );
        require(!sameDayRootOk, "same-day vote root must revert");

        bytes memory sameDayJournal = _encodeJournal(
            20261214,
            poolHash,
            voteRoot,
            bytes32(uint256(1)),
            address(0x1111),
            10,
            1
        );
        (bool sameDayOk, ) = address(verifier).call(
            abi.encodeWithSelector(RiscZeroTallyVerifier.verifyAndRecordTally.selector, hex"deadbeef", sameDayJournal)
        );
        require(!sameDayOk, "same-day tally must revert");

        // Future epoch 2099-12-31 must revert
        bytes memory futureJournal = _encodeJournal(
            20991231,
            poolHash,
            voteRoot,
            bytes32(uint256(1)),
            address(0x1111),
            10,
            1
        );
        (bool futureOk, ) = address(verifier).call(
            abi.encodeWithSelector(RiscZeroTallyVerifier.verifyAndRecordTally.selector, hex"deadbeef", futureJournal)
        );
        require(!futureOk, "future epoch must revert");

        // Non-zero byte in unused trailing slot must revert
        verifier.recordDailyVoteRoot(poolHash, 20261213, voteRoot);
        bytes memory dirtyJournal = _encodeJournal(
            20261213,
            poolHash,
            voteRoot,
            bytes32(uint256(1)),
            address(0x1111),
            10,
            1
        );
        dirtyJournal[1988] = bytes1(uint8(1));
        (bool dirtyOk, ) = address(verifier).call(
            abi.encodeWithSelector(RiscZeroTallyVerifier.verifyAndRecordTally.selector, hex"deadbeef", dirtyJournal)
        );
        require(!dirtyOk, "dirty trailing byte must revert");

        // Mixed Solana-only (evmAddress == 0) + EVM winner: getProvenEvmWinners returns ONLY non-zero EVM winners
        bytes memory mixedJournal = _encodeJournalTwoWinners(
            20261213,
            poolHash,
            voteRoot,
            bytes32(uint256(1)),
            address(0),
            99,
            bytes32(uint256(2)),
            address(0x2222),
            55
        );
        verifier.verifyAndRecordTally(hex"deadbeef", mixedJournal);
        require(verifier.getProvenWinners(poolHash, 20261213).length == 2, "all winners has 2");
        RiscZeroTallyVerifier.EvmWinner[] memory evmOnly = verifier.getProvenEvmWinners(poolHash, 20261213);
        require(evmOnly.length == 1, "evmOnly filtered out address(0)");
        require(evmOnly[0].evmAddress == address(0x2222), "kept valid evm winner");
        require(evmOnly[0].score == 55, "kept valid score");
    }

    function testImageIdTimelock() public {
        bytes32 nextId = keccak256("comment-protocol-risc0-guest-v2");
        verifier.proposeImageId(nextId);

        // Executing before 48h must revert
        (bool earlyOk, ) = address(verifier).call(
            abi.encodeWithSelector(RiscZeroTallyVerifier.executeImageId.selector)
        );
        require(!earlyOk, "early execute must revert");

        // Executing after 48h succeeds
        vm.warp(block.timestamp + 48 hours);
        verifier.executeImageId();
        require(verifier.imageId() == nextId, "imageId should update after timelock");
    }

    function testRejectedProofReverts() public {
        bytes32 poolHash = keccak256("domain:example.com");
        bytes32 voteRoot = keccak256("root");
        verifier.recordDailyVoteRoot(poolHash, 20261213, voteRoot);
        router.setReject(true);
        bytes memory journal = _encodeJournal(
            20261213,
            poolHash,
            voteRoot,
            bytes32(uint256(1)),
            address(0x1111),
            10,
            1
        );
        (bool ok, ) = address(verifier).call(
            abi.encodeWithSelector(RiscZeroTallyVerifier.verifyAndRecordTally.selector, hex"deadbeef", journal)
        );
        require(!ok, "rejected proof must revert");
    }

    function testM6CorrectDailyVoteRootPreProofAndRejectPostProofAndEoaRouter() public {
        // Low #8: EOA router rejected in constructor
        bool eoaRouterReverted = false;
        try new RiscZeroTallyVerifier(address(this), address(0x1234), IMAGE_ID) {
            eoaRouterReverted = false;
        } catch {
            eoaRouterReverted = true;
        }
        require(eoaRouterReverted, "EOA riscZeroVerifier must revert");

        bytes32 poolHash = keccak256("domain:correct.test");
        bytes32 wrongRoot = keccak256("wrong-root");
        bytes32 rightRoot = keccak256("right-root");

        // Committer accidentally records wrong root
        verifier.recordDailyVoteRoot(poolHash, 20261213, wrongRoot);

        // Owner can correct before proof is verified
        verifier.correctDailyVoteRoot(poolHash, 20261213, rightRoot);
        require(verifier.recordedVoteRoots(poolHash, 20261213) == rightRoot, "root corrected");

        // Proof against corrected root succeeds
        bytes memory journal = _encodeJournal(
            20261213,
            poolHash,
            rightRoot,
            bytes32(uint256(1)),
            address(0x1111),
            10,
            1
        );
        verifier.verifyAndRecordTally(hex"deadbeef", journal);

        // Once proven, correctDailyVoteRoot MUST revert with EpochAlreadyProven
        (bool postCorrectOk, bytes memory postRet) = address(verifier).call(
            abi.encodeWithSelector(
                RiscZeroTallyVerifier.correctDailyVoteRoot.selector,
                poolHash,
                20261213,
                keccak256("tampered")
            )
        );
        require(!postCorrectOk, "post-proof correction must revert");
        require(
            postRet.length >= 4 && bytes4(postRet) == RiscZeroTallyVerifier.EpochAlreadyProven.selector,
            "expected EpochAlreadyProven"
        );
    }

    function testHV428_Enforces0800UtcEpochCutoffAcrossRecordCorrectAndVerify() public {
        bytes32 poolHash = sha256(abi.encodePacked("comment-protocol:pool:v1:domain:example.com"));
        bytes32 voteRoot = keccak256("root-20261213");
        bytes memory journal = _encodeJournal(
            20261213,
            poolHash,
            voteRoot,
            bytes32(uint256(1)),
            address(0x1111),
            10,
            1
        );

        // Epoch 2026-12-13 closes at 2026-12-14T08:00:00Z = 1_797_235_200
        uint256 closeTs = verifier.epochCloseTimestamp(20261213);
        require(closeTs == 1_797_235_200, "exact 08:00 UTC close timestamp");

        // At 00:00:01 UTC (8 hours early) and 07:59:59 UTC (1 second early), ALL 3 entrypoints MUST revert
        uint256[2] memory earlyTimes = [closeTs - 8 hours + 1, closeTs - 1];
        for (uint256 i = 0; i < 2; i++) {
            vm.warp(earlyTimes[i]);

            (bool recOk, bytes memory recRet) = address(verifier).call(
                abi.encodeWithSelector(
                    RiscZeroTallyVerifier.recordDailyVoteRoot.selector,
                    poolHash,
                    20261213,
                    voteRoot
                )
            );
            require(
                !recOk && bytes4(recRet) == RiscZeroTallyVerifier.FutureEpochNotAllowed.selector,
                "recordDailyVoteRoot must reject before 08:00 UTC"
            );

            (bool corOk, bytes memory corRet) = address(verifier).call(
                abi.encodeWithSelector(
                    RiscZeroTallyVerifier.correctDailyVoteRoot.selector,
                    poolHash,
                    20261213,
                    voteRoot
                )
            );
            require(
                !corOk && bytes4(corRet) == RiscZeroTallyVerifier.FutureEpochNotAllowed.selector,
                "correctDailyVoteRoot must reject before 08:00 UTC"
            );

            (bool verOk, bytes memory verRet) = address(verifier).call(
                abi.encodeWithSelector(
                    RiscZeroTallyVerifier.verifyAndRecordTally.selector,
                    hex"deadbeef",
                    journal
                )
            );
            require(
                !verOk && bytes4(verRet) == RiscZeroTallyVerifier.FutureEpochNotAllowed.selector,
                "verifyAndRecordTally must reject before 08:00 UTC"
            );
        }

        // At exact 2026-12-14T08:00:00Z, record + verify succeed!
        vm.warp(closeTs);
        verifier.recordDailyVoteRoot(poolHash, 20261213, voteRoot);
        verifier.verifyAndRecordTally(hex"deadbeef", journal);
        require(verifier.lastProvenEpoch(poolHash) == 20261213, "proven at 08:00 UTC");
    }

    function testMV428_OutOfOrderProvingWithin30DayCatchupWindowAndExpiryGuard() public {
        // Warp to 2026-12-16T12:00:00Z -> 20261213 and 20261214 both closed
        vm.warp(1_797_422_400);
        bytes32 poolHash = sha256(abi.encodePacked("comment-protocol:pool:v1:domain:catchup.test"));
        bytes32 root13 = keccak256("root-13");
        bytes32 root14 = keccak256("root-14");

        verifier.recordDailyVoteRoot(poolHash, 20261213, root13);
        verifier.recordDailyVoteRoot(poolHash, 20261214, root14);

        // Prove Day 2 (20261214) FIRST
        verifier.verifyAndRecordTally(
            hex"deadbeef",
            _encodeJournal(20261214, poolHash, root14, bytes32(uint256(2)), address(0x2222), 20, 2)
        );
        require(verifier.lastProvenEpoch(poolHash) == 20261214, "high water mark is 20261214");

        // Out-of-order proof for Day 1 (20261213) STILL SUCCEEDS (no forfeiture!)
        verifier.verifyAndRecordTally(
            hex"deadbeef",
            _encodeJournal(20261213, poolHash, root13, bytes32(uint256(1)), address(0x1111), 10, 1)
        );
        require(verifier.lastProvenEpoch(poolHash) == 20261214, "high water mark stays 20261214");

        // Replaying Day 1 MUST revert with EpochAlreadyProven
        {
            (bool replayOk, bytes memory replayRet) = address(verifier).call(
                abi.encodeWithSelector(
                    RiscZeroTallyVerifier.verifyAndRecordTally.selector,
                    hex"deadbeef",
                    _encodeJournal(20261213, poolHash, root13, bytes32(uint256(1)), address(0x1111), 10, 1)
                )
            );
            require(
                !replayOk && bytes4(replayRet) == RiscZeroTallyVerifier.EpochAlreadyProven.selector,
                "duplicate proof must revert with EpochAlreadyProven"
            );
        }

        // Warp past 30-day catch-up deadline for 20261212: record, correct, and verify MUST revert EpochExpired
        vm.warp(verifier.epochCloseTimestamp(20261212) + 30 days + 1);
        bytes32 root12 = keccak256("root-12");

        {
            (bool expRecOk, bytes memory expRecRet) = address(verifier).call(
                abi.encodeWithSelector(
                    RiscZeroTallyVerifier.recordDailyVoteRoot.selector,
                    poolHash,
                    20261212,
                    root12
                )
            );
            require(
                !expRecOk && bytes4(expRecRet) == RiscZeroTallyVerifier.EpochExpired.selector,
                "expired recordDailyVoteRoot must revert EpochExpired"
            );
        }

        {
            (bool expCorOk, bytes memory expCorRet) = address(verifier).call(
                abi.encodeWithSelector(
                    RiscZeroTallyVerifier.correctDailyVoteRoot.selector,
                    poolHash,
                    20261212,
                    root12
                )
            );
            require(
                !expCorOk && bytes4(expCorRet) == RiscZeroTallyVerifier.EpochExpired.selector,
                "expired correctDailyVoteRoot must revert EpochExpired"
            );
        }

        {
            (bool expVerOk, bytes memory expVerRet) = address(verifier).call(
                abi.encodeWithSelector(
                    RiscZeroTallyVerifier.verifyAndRecordTally.selector,
                    hex"deadbeef",
                    _encodeJournal(20261212, poolHash, root12, bytes32(uint256(3)), address(0x3333), 5, 1)
                )
            );
            require(
                !expVerOk && bytes4(expVerRet) == RiscZeroTallyVerifier.EpochExpired.selector,
                "expired verifyAndRecordTally must revert EpochExpired"
            );
        }
    }
}
