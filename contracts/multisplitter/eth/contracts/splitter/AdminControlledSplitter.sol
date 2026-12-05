// Copyright 2022-2025, Dingbat Soy LLC. All rights reserved.
pragma solidity ^0.8.27;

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

    //address initializer;
    address public owner;
    mapping(address => uint256) _shares;
    uint256 _totalShares;
    uint256 public activeShareholders;

    constructor(address owner_) {
        _setOwner(owner_);
    }

    function _setOwner(address owner_) internal {
        require(owner == address(0), AlreadyInitialized());
        owner = owner_;
        emit NewOwner(owner_);
    }

    // can add tokens until sharesToken is set
    function init(address newOwnerIfUnset, address[] calldata tokens, address upstreamSplitter_, uint256 configOptions_) public override {
        require(supportedTokens.length == 0, AlreadyInitialized());
        // factory clones will have initializer = 0 and owner = 0
        require(owner == address(0) || owner == msg.sender, NotInitializer());
        if (owner == address(0)) {
            _setOwner(newOwnerIfUnset);
        }
        // Fix Bug #2: check upstreamSplitter_ parameter, not the uninitialized state variable
        if (upstreamSplitter_ != address(0)) _setUpstreamSplitter(ISplitter(upstreamSplitter_));
        configOptions = configOptions_;
        for (uint i = 0; i < tokens.length; i++) {
            _addSupportedToken(tokens[i]);
        }
    }

    function setSharesMulti(HolderAndShares[] calldata hs) public onlyOwner() nonReentrant {
        _setSharesMulti(hs);
    }

    function _setSharesMulti(HolderAndShares[] calldata hs) internal {
        if (hs.length == 0) return;
        _saveRPS();
        for (uint256 i = 0; i < hs.length; i++) {
            saveAccrual(hs[i].shareholder);
        }
        for (uint256 i = 0; i < hs.length; i++) {
            _applyShareChange(hs[i].shareholder, hs[i].shares);
        }
    }



    function _encodeHolderAndSharesArray(
        HolderAndShares[] calldata updates
    ) internal pure returns (bytes32) {
        bytes32[] memory slots = new bytes32[](updates.length);
        for (uint i = 0; i < updates.length; i++) {
            slots[i] = keccak256(
                abi.encode(
                    _HOLDERANDSHARES_TYPEHASH,
                    updates[i].shareholder,
                    updates[i].shares                    
                )
            );
        }
        // no length
        return keccak256(abi.encodePacked(slots));
    }

    function setSharesMultiMeta(HolderAndShares[] calldata hsm,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) public nonReentrant {
        require(block.timestamp < deadline, "expired");
        // Fix Bug #4: encode (updates, nonce, deadline) matching _SETSHARES_TYPEHASH field order
        bytes32 structHash = keccak256(
            abi.encode(
                _SETSHARES_TYPEHASH,
                _encodeHolderAndSharesArray(hsm),
                _useNonce(owner),
                deadline
            )
        );
        bytes32 hash = _hashTypedDataV4(structHash);
        require(owner == ECDSA.recover(hash, v, r, s), InvalidSignature());
        _setSharesMulti(hsm);
    }


    function setShares(address shareholder, uint newShares) public onlyOwner() nonReentrant {
        _setShares(shareholder, newShares);
    }

    function _setShares(address shareholder, uint newShares) internal {
        _saveRPS();
        saveAccrual(shareholder);
        _applyShareChange(shareholder, newShares);
    }

    function _applyShareChange(address shareholder, uint256 newShares) internal {
        uint256 oldShares = _shares[shareholder];
        if (newShares == oldShares) return;
        if (oldShares == 0 && newShares > 0) {
            activeShareholders += 1;
        } else if (oldShares > 0 && newShares == 0) {
            activeShareholders -= 1;
        }
        // unsigned
        if (newShares > oldShares) {
            _totalShares += newShares - oldShares;
        } else {
            _totalShares -= oldShares - newShares;
        }
        emit SetShares(shareholder, oldShares, newShares);
        _shares[shareholder] = newShares;
    }

    function releaseUnallocated(
        address tokenAddress
    ) external onlyOwner nonReentrant returns (uint256) {
        return _releaseUnallocated(tokenAddress);
    }

    function releaseUnallocatedAll() external onlyOwner nonReentrant {
        for (uint256 i = 0; i < supportedTokens.length; i++) {
            if (unallocated[supportedTokens[i]] > 0) {
                _releaseUnallocated(supportedTokens[i]);
            }
        }
    }

    function increaseShares(address shareholder, uint amount) public onlyOwner() {
        setShares(shareholder, shares(shareholder) + amount);
    }

    function decreaseShares(address shareholder, uint amount) public onlyOwner() {
        setShares(shareholder, shares(shareholder) - amount);
    }

    function totalShares() public virtual override view returns (uint) {
        return _totalShares;
    }

    function shares(address shareholder) public virtual override view returns (uint) {
        return _shares[shareholder];
    }

    /*
    Set upstream splitter for auto-pull. See warnings in AutoPullSplitter
    */

    function setUpstreamSplitter(ISplitter newUpstream) public onlyOwner() {
        _setUpstreamSplitter(newUpstream);
    }
    
    function recoverFrozenTokens(
        address token,
        address recipient,
        uint amount
    ) public nonReentrant {
        require(msg.sender == owner, NotOwner());
        require(!tokenSupported(token), SupportedTokenNotAvailableForRecover(token));
        if (token == address(0)) {
            (bool ok, ) = payable(recipient).call{value: amount}("");
            if (!ok) revert TransferFailed(token, recipient, amount);
        } else {
            IERC20(token).safeTransfer(recipient, amount);
        }
    }
}
