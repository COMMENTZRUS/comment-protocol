// Copyright 2022, Dingbat Soy LLC. All rights reserved.
pragma solidity ^0.8.27;
import "./SplitterShare.sol";
import "./InitializableShare.sol";
import "./Errors.sol";
//import "hardhat/console.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

contract MintableSplitterShare is SplitterShare, InitializableShare, ERC20Permit {
    address initializer;
    
    constructor() ERC20("CTS", "SHR") ERC20Permit("CTS") {
        initializer = msg.sender;
    }

    // clones wont see names in template state    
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


    function init(address splitter_, uint mintAmount, address sendTo)  virtual override public {
        require(address(splitter) == address(0), AlreadyInitialized());
        // creator == 0 happens when created from factory
        require(initializer == address(0) || msg.sender == initializer, NotInitializer());
        splitter = ISplitter(splitter_);
        _mint(sendTo, mintAmount);
    }
}