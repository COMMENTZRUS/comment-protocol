// Copyright 2025, Dingbat Soy LLC. All rights reserved.
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "./AbstractSplitter.sol";
import "./Errors.sol";
import "./ISplitter.sol";

/*
A splitter that automatically pulls from an upstream splitter.
The allotment of this splitter from the upstream is reflected in view calls
to `totalReceived` and pulled into local balance before any state-changing
accounting (`saveRPS`, `saveAccrual`) or payout (`withdraw`, `withdrawAll`).

If upstreamSplitter == address(0), this extension does nothing.

SC-02 hardening:
- Pulls from upstream in `_withdraw`, `_withdrawAll`, `_saveRPS`, and `_saveAccrual`
  and settles accounting strictly against actual local balances once pulled.
- Wraps upstream view/disconnect calls in try/catch and provides `_forceDisconnectUpstream()`
  so a malfunctioning upstream can never permanently brick the splitter.
- Protects `withdrawAllIgnoreUpstream` with `nonReentrant`.
*/
abstract contract AutoPullSplitter is AbstractSplitter {
    ISplitter public upstreamSplitter;
    event NewUpstreamSplitter(address indexed upstreamSplitter);

    function totalReceived(
        address tokenAddress
    ) public virtual override view returns (uint) {
        uint256 localTotal = super.totalReceived(tokenAddress);
        if (address(upstreamSplitter) == address(0)) return localTotal;
        try upstreamSplitter.availableAllotment(address(this), tokenAddress) returns (
            uint256 upstreamAvailable
        ) {
            return upstreamAvailable + localTotal;
        } catch {
            return localTotal;
        }
    }

    function _pullFromUpstream(address tokenAddress) internal {
        if (address(upstreamSplitter) != address(0)) {
            if (upstreamSplitter.availableAllotment(address(this), tokenAddress) > 0) {
                upstreamSplitter.withdrawAll(address(this), tokenAddress);
            }
        }
    }

    function _pullAllFromUpstream() internal {
        if (address(upstreamSplitter) != address(0)) {
            for (uint256 i = 0; i < supportedTokens.length; i++) {
                address token = supportedTokens[i];
                if (upstreamSplitter.availableAllotment(address(this), token) > 0) {
                    upstreamSplitter.withdrawAll(address(this), token);
                }
            }
        }
    }

    function _saveRPS() internal virtual override {
        ISplitter saved = upstreamSplitter;
        if (address(saved) != address(0)) {
            _pullAllFromUpstream();
            // Account strictly over actual locally held funds after pulling.
            upstreamSplitter = ISplitter(address(0));
            super._saveRPS();
            upstreamSplitter = saved;
        } else {
            super._saveRPS();
        }
    }

    function _saveAccrual(address shareholder) internal virtual override {
        // SC-02: Pull upstream and update lastRecordedRPS locally before snapshotting
        // RPS_atLastShareChange, preventing withdrawAllIgnoreUpstream underflow DoS.
        _saveRPS();
        ISplitter saved = upstreamSplitter;
        if (address(saved) != address(0)) {
            upstreamSplitter = ISplitter(address(0));
            super._saveAccrual(shareholder);
            upstreamSplitter = saved;
        } else {
            super._saveAccrual(shareholder);
        }
    }

    function _withdraw(
        address shareholder,
        address tokenAddress,
        address to,
        uint256 amount
    ) internal virtual override {
        if (amount == 0) return;
        ISplitter saved = upstreamSplitter;
        if (address(saved) != address(0)) {
            _pullFromUpstream(tokenAddress);
            // Enforce solvency strictly against actual local balance after pull.
            upstreamSplitter = ISplitter(address(0));
            super._withdraw(shareholder, tokenAddress, to, amount);
            upstreamSplitter = saved;
        } else {
            super._withdraw(shareholder, tokenAddress, to, amount);
        }
    }

    function _withdrawAll(
        address shareholder,
        address tokenAddress
    ) internal virtual override returns (uint256) {
        ISplitter saved = upstreamSplitter;
        if (address(saved) != address(0)) {
            _pullFromUpstream(tokenAddress);
            upstreamSplitter = ISplitter(address(0));
            uint256 amount = super._withdrawAll(shareholder, tokenAddress);
            upstreamSplitter = saved;
            return amount;
        }
        return super._withdrawAll(shareholder, tokenAddress);
    }

    function _setUpstreamSplitter(ISplitter newUpstream) internal {
        require(address(newUpstream) != address(this), InvalidUpstreamSplitter());
        ISplitter oldUpstream = upstreamSplitter;
        if (address(oldUpstream) != address(0)) {
            for (uint256 i = 0; i < supportedTokens.length; i++) {
                try oldUpstream.withdrawAll(address(this), supportedTokens[i]) {} catch {}
            }
        }
        upstreamSplitter = ISplitter(address(0));
        super._saveRPS();
        upstreamSplitter = newUpstream;
        emit NewUpstreamSplitter(address(newUpstream));
    }

    /*
     Emergency disconnect: detaches a broken/reverting upstream without calling it.
    */
    function _forceDisconnectUpstream() internal {
        upstreamSplitter = ISplitter(address(0));
        super._saveRPS();
        emit NewUpstreamSplitter(address(0));
    }

    /*
     Safeguard in case the upstream malfunctions:
     shareholders can withdraw local balances as if upstream wasn't attached.
    */
    function withdrawAllIgnoreUpstream(
        address shareholder,
        address tokenAddress
    ) public nonReentrant returns (uint256) {
        ISplitter saved = upstreamSplitter;
        upstreamSplitter = ISplitter(address(0));
        uint256 amount = super._withdrawAll(shareholder, tokenAddress);
        upstreamSplitter = saved;
        return amount;
    }
}
