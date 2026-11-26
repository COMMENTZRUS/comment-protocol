// Copyright 2022, Dingbat Soy LLC. All rights reserved.
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "./AbstractSplitter.sol";
import "./InitializableSplitter.sol";
import "./Errors.sol";
import "./AutoPullSplitter.sol";
import "./SplitterShare.sol";

// shares controlled by a SplitterShare ERC20
contract ERC20SharesSplitter is AutoPullSplitter, InitializableSplitter {
    using SafeERC20 for IERC20;

    event RecoveryAdminUpdated(address indexed newAdmin);
    event RecoveryAdminTransferStarted(address indexed previousAdmin, address indexed newAdmin);

    bool private _initialized;
    address public sharesToken;
    address public recoveryAdmin;
    address public pendingRecoveryAdmin;

    /// SC-07: Lock the implementation template in its constructor.
    constructor() {
        _initialized = true;
        recoveryAdmin = address(0xdead);
    }

    /// Backwards-compatible alias for `recoveryAdmin`.
    function initializer() external view returns (address) {
        return recoveryAdmin;
    }

    function init(
        address sharesToken_,
        address[] calldata tokens,
        address upstreamSplitter_,
        uint256 configOptions_
    ) public override nonReentrant {
        _init(sharesToken_, tokens, upstreamSplitter_, configOptions_, msg.sender);
    }

    /// SC-07: Overload allowing factories (e.g. SplitterFactory) to pass an explicit non-zero recoveryAdmin.
    function init(
        address sharesToken_,
        address[] calldata tokens,
        address upstreamSplitter_,
        uint256 configOptions_,
        address recoveryAdmin_
    ) public nonReentrant {
        _init(sharesToken_, tokens, upstreamSplitter_, configOptions_, recoveryAdmin_);
    }

    function _init(
        address sharesToken_,
        address[] calldata tokens,
        address upstreamSplitter_,
        uint256 configOptions_,
        address recoveryAdmin_
    ) internal {
        require(!_initialized, AlreadyInitialized());
        require(sharesToken_ != address(0) && recoveryAdmin_ != address(0), InvalidAddress());
        require(tokens.length > 0, NoSupportedTokens());

        // SC-07: Verify sharesToken_ implements SplitterShare hook bound to this splitter.
        try SplitterShare(sharesToken_).splitter() returns (ISplitter boundSplitter) {
            require(boundSplitter == ISplitter(address(this)), InvalidSharesToken(sharesToken_));
        } catch {
            revert InvalidSharesToken(sharesToken_);
        }

        // Add supported tokens BEFORE binding sharesToken so pre-minted tokens succeed
        // (totalShares() returns 0 while sharesToken == address(0)).
        for (uint256 i = 0; i < tokens.length; i++) {
            _addSupportedToken(tokens[i]);
        }

        _initialized = true;
        recoveryAdmin = recoveryAdmin_;
        sharesToken = sharesToken_;
        configOptions = configOptions_;
        emit RecoveryAdminUpdated(recoveryAdmin_);

        if (upstreamSplitter_ != address(0)) {
            _setUpstreamSplitter(ISplitter(upstreamSplitter_));
        }
    }

    function shares(address shareholder) public view override returns (uint) {
        if (sharesToken == address(0)) return 0;
        return IERC20(sharesToken).balanceOf(shareholder);
    }

    function totalShares() public view override returns (uint) {
        if (sharesToken == address(0)) return 0;
        return IERC20(sharesToken).totalSupply();
    }

    /// SC-13: Two-step recoveryAdmin transfer.
    function transferRecoveryAdmin(address newAdmin) external {
        require(msg.sender == recoveryAdmin, NotOwner());
        require(newAdmin != address(0), InvalidAddress());
        pendingRecoveryAdmin = newAdmin;
        emit RecoveryAdminTransferStarted(recoveryAdmin, newAdmin);
    }

    function acceptRecoveryAdmin() external {
        require(
            msg.sender == pendingRecoveryAdmin && pendingRecoveryAdmin != address(0),
            NotPendingOwner()
        );
        recoveryAdmin = pendingRecoveryAdmin;
        pendingRecoveryAdmin = address(0);
        emit RecoveryAdminUpdated(recoveryAdmin);
    }

    /// SC-02: Emergency disconnect of a malfunctioning upstream without calling it.
    function forceDisconnectUpstream() external nonReentrant {
        require(msg.sender == recoveryAdmin, NotOwner());
        _forceDisconnectUpstream();
    }

    function recoverFrozenTokens(
        address token,
        address recipient,
        uint amount
    ) public nonReentrant {
        require(msg.sender == recoveryAdmin, NotOwner());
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
