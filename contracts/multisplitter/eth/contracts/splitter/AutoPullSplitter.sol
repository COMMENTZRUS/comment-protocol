// Copyright 2025, Dingbat Soy LLC. All rights reserved.
pragma solidity ^0.8.27;

import "./AbstractSplitter.sol";
import "./InitializableSplitter.sol";
import "./Errors.sol";
import "./ISplitter.sol";

/*
A splitter that automatically pulls from an upstream splitter.
The allotment of this splitter from the upstream will be incorporated in
totalReceived and will therefore show on this splitter allotments

If upstreamSplitter == address(0), this extension does nothing

All allotment of this splitter is pulled from upstream when shares
change in this splitter.

USE THIS EXTENTION WITH CAUTION:

The upstream splitter MUST function correctly,
or else the downstream may malfunction.

If the upstream splitter is malicious, it could report a fake availableAllotment,
allowing shareholders of this splitter to withdraw more than they should
 (ie tokens belonging to other shareholders).
*/

abstract contract AutoPullSplitter is AbstractSplitter {
    ISplitter public upstreamSplitter;
    event NewUpstreamSplitter(address indexed upstreamSplitter);

    function totalReceived(
        address tokenAddress
    ) public virtual override view returns (uint) {
        if(address(upstreamSplitter) == address(0)) return super.totalReceived(tokenAddress);
        return upstreamSplitter.availableAllotment(address(this), tokenAddress) 
        + super.totalReceived(tokenAddress);
    }

    function _saveRPS() internal virtual override {
        if (address(upstreamSplitter) != address(0)) {
            for (uint256 i = 0; i < supportedTokens.length; i++) {
                upstreamSplitter.withdrawAll(address(this), supportedTokens[i]);
            }
        }
        super._saveRPS();
    }

    function _withdraw(
        address shareholder,
        address tokenAddress,
        address to,
        uint256 amount
    ) internal virtual override {
        if (amount > 0 && address(upstreamSplitter) != address(0)) {
            uint256 localBal = tokenAddress == address(0)
                ? address(this).balance
                : IERC20(tokenAddress).balanceOf(address(this));
            if (localBal < amount) {
                upstreamSplitter.withdrawAll(address(this), tokenAddress);
            }
        }
        super._withdraw(shareholder, tokenAddress, to, amount);
    }

    function _setUpstreamSplitter(ISplitter newUpstream) internal {
        _saveRPS();
        upstreamSplitter = newUpstream;
        emit NewUpstreamSplitter(address(newUpstream));
    }
    /*
     this is a safeguard in case the upstream malfunctions.
     shareholders can withdraw as if upstream wasn't there

     the availableAllotment wont see upstream balance,
     so it wont be withdrawn
    */
    function withdrawAllIgnoreUpstream(
        address shareholder,
        address tokenAddress
    ) public nonReentrant returns (uint256) {
        address upstream = address(upstreamSplitter);
        // temporarily disconnect upstream
        upstreamSplitter = ISplitter(address(0));
        uint256 amount = _withdrawAll(shareholder, tokenAddress);
        upstreamSplitter = ISplitter(upstream);
        return amount;
    }
}