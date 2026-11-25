// Copyright 2022, Dingbat Soy LLC. All rights reserved.  
pragma solidity ^0.8.27;

interface IShared {
        function shares(address shareholder) external view returns (uint);
        function totalShares() external view returns (uint);
}