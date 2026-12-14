// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "../contracts/RiscZeroTallyVerifier.sol";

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
    MockRiscZeroRouter internal router;
    RiscZeroTallyVerifier internal verifier;
    bytes32 internal constant IMAGE_ID = keccak256("comment-protocol-risc0-guest-v1");

    function setUp() public {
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

    function testVerifyAndRecordDualChainJournal() public {
        bytes32 poolHash = keccak256("domain:example.com");
        bytes32 voteRoot = keccak256("daily-vote-root-2026-12-14");
        bytes32 solPk = bytes32(uint256(0x123456));
        address evmWinner = address(0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD);

        bytes memory journal = _encodeJournal(20261214, poolHash, voteRoot, solPk, evmWinner, 42, 3);
        bytes memory seal = hex"deadbeef";

        (bytes32 outPool, uint32 outEpoch, bytes32 outRoot, uint8 outCount) =
            verifier.verifyAndRecordTally(seal, journal);

        require(outPool == poolHash, "pool mismatch");
        require(outEpoch == 20261214, "epoch mismatch");
        require(outRoot == voteRoot, "root mismatch");
        require(outCount == 1, "winner count mismatch");
        require(verifier.lastProvenEpoch(poolHash) == 20261214, "lastProvenEpoch mismatch");

        RiscZeroTallyVerifier.EvmWinner[] memory winners = verifier.getProvenWinners(poolHash, 20261214);
        require(winners.length == 1, "stored winners len");
        require(winners[0].solanaPubkey == solPk, "sol pk mismatch");
        require(winners[0].evmAddress == evmWinner, "evm addr mismatch");
        require(winners[0].score == 42, "score mismatch");
        require(winners[0].commentCount == 3, "count mismatch");

        // Replaying the same epoch must revert
        (bool replayOk, ) = address(verifier).call(
            abi.encodeWithSelector(RiscZeroTallyVerifier.verifyAndRecordTally.selector, seal, journal)
        );
        require(!replayOk, "duplicate epoch must revert");
    }

    function testRejectedProofReverts() public {
        router.setReject(true);
        bytes memory journal = _encodeJournal(
            20261215,
            keccak256("domain:example.com"),
            keccak256("root"),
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
}
