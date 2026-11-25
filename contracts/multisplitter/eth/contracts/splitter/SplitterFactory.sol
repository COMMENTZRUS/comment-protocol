// Copyright 2024, Dingbat Soy LLC. All rights reserved.
pragma solidity ^0.8.27;
import "./InitializableShare.sol";
import "./InitializableSplitter.sol";
import '@openzeppelin/contracts/access/Ownable.sol';

import "@openzeppelin/contracts/proxy/Clones.sol";

//import "hardhat/console.sol";

contract SplitterFactory is Ownable {
    
    event NewSplitter(address indexed splitter, address indexed sharesToken);
    event TrackedTokens(address[] tokens);
    address[] public trackedTokens;

    constructor(address[] memory trackedTokens_) Ownable(msg.sender) {
        setTrackedTokens(trackedTokens_);
    }

    function setTrackedTokens(address[] memory trackedTokens_) public onlyOwner() { 
        trackedTokens = trackedTokens_;
        emit TrackedTokens(trackedTokens_);
    }

    function predictAddress(
        address implementation,
        address msgSender,
        string memory salt
    ) external view returns (address predicted) {
        bytes32 newSalt = keccak256(abi.encodePacked(msgSender, salt));
        return Clones.predictDeterministicAddress(implementation, newSalt, address(this));
    }

    function makeNewAdminControlledSplitter(string memory salt, address splitterTemplate, address admin) public {
        bytes32 newSalt = keccak256(abi.encodePacked(msg.sender, salt));
        address splitter = address(Clones.cloneDeterministic(splitterTemplate, newSalt));
        InitializableSplitter(splitter).init(admin, trackedTokens, address(0), 0);
        emit NewSplitter(splitter, admin);
    }

    function makeNewERC20SharesSplitterAndShares(string memory salt, address splitterTemplate, address sharesTemplate, uint sharesToMint, address sharesRecipient) public {
        bytes32 newSalt = keccak256(abi.encodePacked(msg.sender, salt));
        address splitter = address(Clones.cloneDeterministic(splitterTemplate, newSalt));
        address shares = address(Clones.cloneDeterministic(sharesTemplate, newSalt));
        InitializableSplitter(splitter).init(shares, trackedTokens, address(0), 0);
        InitializableShare(shares).init(splitter, sharesToMint, sharesRecipient);
        emit NewSplitter(splitter, shares);
    }

}