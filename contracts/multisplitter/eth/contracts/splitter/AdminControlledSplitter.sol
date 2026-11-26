// Copyright 2022-2025, Dingbat Soy LLC. All rights reserved.
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "./AbstractSplitter.sol";
import "./InitializableSplitter.sol";
import "./Errors.sol";
import "./AutoPullSplitter.sol";

/*
a splitter where the shares are controlled by an admin and not transferrable
*/
struct HolderAndShares {
    address shareholder;
    uint shares;
}

contract AdminControlledSplitter is AutoPullSplitter, InitializableSplitter {
    using SafeERC20 for IERC20;

    event NewOwner(address indexed newOwner);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event SetShares(address indexed shareholder, uint oldshares, uint newshares);

    bytes32 constant _SETSHARES_TYPEHASH = keccak256(
        "SetSharesMulti(HolderAndShares[] updates,uint256 nonce,uint256 deadline)HolderAndShares(address shareholder,uint256 shares)"
    );
    bytes32 constant _HOLDERANDSHARES_TYPEHASH = keccak256(
        "HolderAndShares(address shareholder,uint256 shares)"
    );

    modifier onlyOwner() {
        require(msg.sender == owner, NotOwner());
        _;
    }

    bool private _initialized;
    address public owner;
    address public pendingOwner;
    mapping(address => uint256) _shares;
    uint256 _totalShares;
    uint256 public activeShareholders;

    // SC-15: Dedicated nonce namespace for share-update meta-transactions so they never
    // collide with Beneficiary.setBeneficiaryMeta nonces.
    mapping(address => uint256) private _shareMetaNonces;

    /// SC-08: Lock implementation template in constructor so clones start uninitialized
    /// while the template contract itself can never be hijacked via init().
    constructor(address owner_) {
        _initialized = true;
        owner = owner_ == address(0) ? address(0xdead) : owner_;
        emit NewOwner(owner);
    }

    function _setOwner(address owner_) internal {
        require(owner == address(0), AlreadyInitialized());
        require(owner_ != address(0), InvalidAddress());
        owner = owner_;
        emit NewOwner(owner_);
    }

    /// SC-08: Explicit `_initialized` guard, non-zero owner check, and non-empty tokens requirement.
    function init(
        address newOwnerIfUnset,
        address[] calldata tokens,
        address upstreamSplitter_,
        uint256 configOptions_
    ) public override nonReentrant {
        require(!_initialized, AlreadyInitialized());
        require(tokens.length > 0, NoSupportedTokens());
        require(owner == address(0) || owner == msg.sender, NotInitializer());
        if (owner == address(0)) {
            _setOwner(newOwnerIfUnset);
        }
        _initialized = true;
        configOptions = configOptions_;
        for (uint256 i = 0; i < tokens.length; i++) {
            _addSupportedToken(tokens[i]);
        }
        if (upstreamSplitter_ != address(0)) {
            _setUpstreamSplitter(ISplitter(upstreamSplitter_));
        }
    }

    /// SC-13: Two-step ownership transfer (no renounceOwnership).
    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), InvalidAddress());
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        require(msg.sender == pendingOwner && pendingOwner != address(0), NotPendingOwner());
        owner = pendingOwner;
        pendingOwner = address(0);
        emit NewOwner(owner);
    }

    function shareMetaNonce(address account) public view returns (uint256) {
        return _shareMetaNonces[account];
    }

    function setSharesMulti(HolderAndShares[] calldata hs) public onlyOwner nonReentrant {
        _setSharesMulti(hs);
    }

    /// SC-03 & SC-06: Snapshot RPS once, snapshot accrual for every entry in the batch,
    /// reject duplicate/zero shareholders, and apply all share & activeShareholders updates atomically.
    function _setSharesMulti(HolderAndShares[] calldata hs) internal {
        uint256 len = hs.length;
        if (len == 0) return;

        for (uint256 i = 0; i < len; i++) {
            address holder = hs[i].shareholder;
            require(holder != address(0), InvalidAddress());
            for (uint256 j = i + 1; j < len; j++) {
                require(holder != hs[j].shareholder, DuplicateShareholder(holder));
            }
        }

        // Step 1: Pull upstream & record RPS once before any share changes.
        _saveRPS();

        // Step 2: Snapshot every affected shareholder's accrual BEFORE mutating any shares/totalShares.
        ISplitter saved = upstreamSplitter;
        if (address(saved) != address(0)) {
            upstreamSplitter = ISplitter(address(0));
            for (uint256 i = 0; i < len; i++) {
                _saveAccrualLocal(hs[i].shareholder);
            }
            upstreamSplitter = saved;
        } else {
            for (uint256 i = 0; i < len; i++) {
                _saveAccrualLocal(hs[i].shareholder);
            }
        }

        // Step 3: Apply all share mutations atomically.
        for (uint256 i = 0; i < len; i++) {
            _applyShareMutation(hs[i].shareholder, hs[i].shares);
        }
    }

    function _encodeHolderAndSharesArray(
        HolderAndShares[] calldata updates
    ) internal pure returns (bytes32) {
        bytes32[] memory slots = new bytes32[](updates.length);
        for (uint256 i = 0; i < updates.length; i++) {
            slots[i] = keccak256(
                abi.encode(
                    _HOLDERANDSHARES_TYPEHASH,
                    updates[i].shareholder,
                    updates[i].shares
                )
            );
        }
        return keccak256(abi.encodePacked(slots));
    }

    function setSharesMultiMeta(
        HolderAndShares[] calldata hsm,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) public nonReentrant {
        require(block.timestamp < deadline, "expired");
        uint256 nonce = _shareMetaNonces[owner]++;
        bytes32 structHash = keccak256(
            abi.encode(
                _SETSHARES_TYPEHASH,
                _encodeHolderAndSharesArray(hsm),
                nonce,
                deadline
            )
        );
        bytes32 hash = _hashTypedDataV4(structHash);
        require(owner == ECDSA.recover(hash, v, r, s), InvalidSignature());
        _setSharesMulti(hsm);
    }

    function setShares(address shareholder, uint newShares) public onlyOwner nonReentrant {
        _setShares(shareholder, newShares);
    }

    function _setShares(address shareholder, uint newShares) internal {
        require(shareholder != address(0), InvalidAddress());
        _saveRPS();
        ISplitter saved = upstreamSplitter;
        if (address(saved) != address(0)) {
            upstreamSplitter = ISplitter(address(0));
            _saveAccrualLocal(shareholder);
            upstreamSplitter = saved;
        } else {
            _saveAccrualLocal(shareholder);
        }
        _applyShareMutation(shareholder, newShares);
    }

    function _applyShareMutation(address shareholder, uint256 newShares) internal {
        uint256 oldShares = _shares[shareholder];
        if (newShares == oldShares) return;
        if (oldShares == 0 && newShares > 0) {
            activeShareholders += 1;
        } else if (oldShares > 0 && newShares == 0) {
            activeShareholders -= 1;
        }
        if (newShares > oldShares) {
            _totalShares += newShares - oldShares;
        } else {
            _totalShares -= oldShares - newShares;
        }
        _shares[shareholder] = newShares;
        emit SetShares(shareholder, oldShares, newShares);
    }

    function increaseShares(address shareholder, uint amount) public onlyOwner nonReentrant {
        _setShares(shareholder, shares(shareholder) + amount);
    }

    function decreaseShares(address shareholder, uint amount) public onlyOwner nonReentrant {
        _setShares(shareholder, shares(shareholder) - amount);
    }

    function totalShares() public virtual override view returns (uint) {
        return _totalShares;
    }

    function shares(address shareholder) public virtual override view returns (uint) {
        return _shares[shareholder];
    }

    /*
    Set upstream splitter for auto-pull. See warnings in AutoPullSplitter.
    */
    function setUpstreamSplitter(ISplitter newUpstream) public onlyOwner nonReentrant {
        _setUpstreamSplitter(newUpstream);
    }

    /*
    SC-02: Emergency disconnect of a malfunctioning upstream without calling it.
    */
    function forceDisconnectUpstream() external onlyOwner nonReentrant {
        _forceDisconnectUpstream();
    }

    function recoverFrozenTokens(
        address token,
        address recipient,
        uint amount
    ) public onlyOwner nonReentrant {
        require(recipient != address(0), InvalidAddress());
        require(!tokenSupported(token), SupportedTokenNotAvailableForRecover(token));
        if (token == address(0)) {
            (bool ok, ) = payable(recipient).call{value: amount}("");
            require(ok, TransferFailed(token, recipient, amount));
        } else {
            IERC20(token).safeTransfer(recipient, amount);
        }
    }
}
