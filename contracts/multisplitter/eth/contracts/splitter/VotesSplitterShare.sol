// Copyright 2025, Dingbat Soy LLC. All rights reserved.
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Votes.sol";
import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import "./ISplitter.sol";
import "./SplitterShare.sol";
import "./Errors.sol";

/*
An ERC20 splitter share that implements the Votes interface
from OpenZeppelin. It is compatible both as a splitter share,
and votes source for OpenZeppelin Governor.
*/
contract VotesSplitterShare is ERC20Votes, SplitterShare {
    constructor(
        string memory name,
        string memory symbol,
        ISplitter splitter_
    ) ERC20(name, symbol) EIP712(name, "1") {
        require(address(splitter_) != address(0), InvalidAddress());
        splitter = splitter_;
    }

    function _update(address from, address to, uint amount) internal virtual override {
        _notifySplitterBeforeSharesChange(from, to);
        super._update(from, to, amount);
    }
}
