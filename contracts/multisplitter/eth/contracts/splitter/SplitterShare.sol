// Copyright 2022, Dingbat Soy LLC. All rights reserved.
pragma solidity ^0.8.27;
import "./ISplitter.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

abstract contract SplitterShare is IERC20 { 
    ISplitter public splitter;

    // do this before shares change 
    function _notifySplitterBeforeSharesChange(
        address from,
        address to
    ) internal {
        // only need to call saveRPS if totalShares changes
        if(from == address(0) || to == address(0)) splitter.saveRPS();
        splitter.saveAccrual(from);
        splitter.saveAccrual(to);
    }

}
