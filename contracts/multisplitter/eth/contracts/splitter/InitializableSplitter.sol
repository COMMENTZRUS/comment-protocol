// Copyright 2024, Dingbat Soy LLC. All rights reserved.  

pragma solidity ^0.8.27;

interface InitializableSplitter {
        function init(address owner_, address[] memory tokens, address upstreamSplitter_, uint256 configOptions_) external;
}