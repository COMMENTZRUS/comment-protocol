// Copyright 2022, Dingbat Soy LLC. All rights reserved.  
pragma solidity ^0.8.27;

interface IBeneficiary {
    // return the beneficiary for user. default is user if none set
    function beneficiary(address user) external view returns (address);
    function setBeneficiary(address beneficiary_) external;
    function setBeneficiaryMeta(address user, address beneficiary_, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external;
}