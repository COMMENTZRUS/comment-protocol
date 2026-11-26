// Copyright 2022, Dingbat Soy LLC. All rights reserved.
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "./SplitterShare.sol";
import "./InitializableShare.sol";
import "./Errors.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

contract MintableSplitterShare is SplitterShare, InitializableShare, ERC20Permit {
    bool private _initialized;
    address public initializer;

    /// Lock implementation template in constructor so clones start uninitialized
    /// while the template itself cannot be hijacked.
    constructor() ERC20("CTS", "SHR") ERC20Permit("CTS") {
        _initialized = true;
        initializer = msg.sender;
        splitter = ISplitter(address(0xdead));
    }

    // clones won't see names in template state
    function name() public view virtual override returns (string memory) {
        return "CTS";
    }

    function symbol() public view virtual override returns (string memory) {
        return "SHR";
    }

    function _update(address from, address to, uint amount) internal virtual override {
        _notifySplitterBeforeSharesChange(from, to);
        super._update(from, to, amount);
    }

    function init(address splitter_, uint mintAmount, address sendTo) public virtual override {
        require(!_initialized, AlreadyInitialized());
        require(splitter_ != address(0) && sendTo != address(0), InvalidAddress());
        // creator == 0 happens when created from factory clone
        require(initializer == address(0) || msg.sender == initializer, NotInitializer());
        _initialized = true;
        splitter = ISplitter(splitter_);
        _mint(sendTo, mintAmount);
    }
}
