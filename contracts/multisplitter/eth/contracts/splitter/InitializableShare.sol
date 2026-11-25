// Copyright 2024, Dingbat Soy LLC. All rights reserved.  

pragma solidity ^0.8.27;

interface InitializableShare {
        function init(address splitter_, uint mintAmount, address sendTo) external;
}