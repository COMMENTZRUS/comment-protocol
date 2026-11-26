// Copyright 2022, Dingbat Soy LLC. All rights reserved.
pragma solidity ^0.8.27;

import "./AbstractSplitter.sol";
import "./InitializableSplitter.sol";
import "./Errors.sol";
import "./AutoPullSplitter.sol";

// shares controlled by an ERC20

contract ERC20SharesSplitter is AutoPullSplitter, InitializableSplitter {
    address public sharesToken;
    address public initializer;

    constructor() {
        initializer = msg.sender;
    }

    // can add tokens until sharesToken is set
    function init(address sharesToken_, address[] calldata tokens, address upstreamSplitter_, uint256 configOptions_) public {
        require(sharesToken == address(0), AlreadyInitialized());
        // factory clones will have initializer = 0
        require(initializer == address(0) || msg.sender == initializer, NotInitializer());
        sharesToken = sharesToken_;
        // Fix Bug #2: check upstreamSplitter_ parameter, not the uninitialized state variable
        if (upstreamSplitter_ != address(0)) _setUpstreamSplitter(ISplitter(upstreamSplitter_));
        configOptions = configOptions_;
        for (uint i = 0; i < tokens.length; i++) {
            _addSupportedToken(tokens[i]);
        }
    }

    function shares(address shareholder) public view override returns (uint) {
        return IERC20(sharesToken).balanceOf(shareholder);
    }

    function totalShares() public view override returns (uint) {
        return IERC20(sharesToken).totalSupply();
    }

    function recoverFrozenTokens(
        address token,
        address recipient,
        uint amount
    ) public {
        require(msg.sender == initializer, NotOwner());
        require(!tokenSupported(token), SupportedTokenNotAvailableForRecover(token));
        if (token == address(0)) {
            payable(recipient).transfer(amount);
        } else {
            require(
                IERC20(token).transfer(recipient, amount),
                TransferFailed(token, recipient, amount)
            );
        }
    }
}
