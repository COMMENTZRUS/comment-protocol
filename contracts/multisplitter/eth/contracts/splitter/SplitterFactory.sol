// Copyright 2024, Dingbat Soy LLC. All rights reserved.
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import "./InitializableShare.sol";
import "./InitializableSplitter.sol";
import "./ERC20SharesSplitter.sol";
import "./Errors.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/proxy/Clones.sol";

contract SplitterFactory is Ownable2Step {
    event NewSplitter(address indexed splitter, address indexed sharesToken);
    event AdminSplitterCreated(
        address indexed splitter,
        address indexed template,
        address indexed admin,
        address creator
    );
    event ERC20SplitterCreated(
        address indexed splitter,
        address indexed sharesToken,
        address splitterTemplate,
        address sharesTemplate,
        address indexed creator
    );
    event TrackedTokens(address[] tokens);
    event SplitterTemplateUpdated(address indexed template, bool approved);
    event SharesTemplateUpdated(address indexed template, bool approved);

    address[] public trackedTokens;
    mapping(address => bool) public approvedSplitterTemplates;
    mapping(address => bool) public approvedSharesTemplates;

    constructor(address[] memory trackedTokens_) Ownable(msg.sender) {
        setTrackedTokens(trackedTokens_);
    }

    /// SC-13: Disable renounceOwnership to prevent permanent factory lockup.
    function renounceOwnership() public override onlyOwner {
        revert OwnershipRenouncementDisabled();
    }

    /// SC-12: Reject empty arrays and duplicate addresses in `trackedTokens`.
    function setTrackedTokens(address[] memory trackedTokens_) public onlyOwner {
        uint256 len = trackedTokens_.length;
        require(len > 0, NoSupportedTokens());
        for (uint256 i = 0; i < len; i++) {
            for (uint256 j = i + 1; j < len; j++) {
                require(trackedTokens_[i] != trackedTokens_[j], DuplicateToken(trackedTokens_[i]));
            }
        }
        trackedTokens = trackedTokens_;
        emit TrackedTokens(trackedTokens_);
    }

    /// SC-12: Manage allowlisted splitter templates to prevent event spoofing with untrusted code.
    function setApprovedSplitterTemplate(address template, bool approved) external onlyOwner {
        require(template != address(0), InvalidAddress());
        approvedSplitterTemplates[template] = approved;
        emit SplitterTemplateUpdated(template, approved);
    }

    /// SC-12: Manage allowlisted shares token templates.
    function setApprovedSharesTemplate(address template, bool approved) external onlyOwner {
        require(template != address(0), InvalidAddress());
        approvedSharesTemplates[template] = approved;
        emit SharesTemplateUpdated(template, approved);
    }

    function predictAddress(
        address implementation,
        address msgSender,
        string memory salt
    ) external view returns (address predicted) {
        bytes32 newSalt = keccak256(abi.encodePacked(msgSender, salt));
        return Clones.predictDeterministicAddress(implementation, newSalt, address(this));
    }

    function makeNewAdminControlledSplitter(
        string memory salt,
        address splitterTemplate,
        address admin
    ) public returns (address splitter) {
        require(approvedSplitterTemplates[splitterTemplate], TemplateNotApproved(splitterTemplate));
        require(admin != address(0), InvalidAddress());
        bytes32 newSalt = keccak256(abi.encodePacked(msg.sender, salt));
        splitter = Clones.cloneDeterministic(splitterTemplate, newSalt);
        InitializableSplitter(splitter).init(admin, trackedTokens, address(0), 0);
        emit NewSplitter(splitter, admin);
        emit AdminSplitterCreated(splitter, splitterTemplate, admin, msg.sender);
    }

    function makeNewERC20SharesSplitterAndShares(
        string memory salt,
        address splitterTemplate,
        address sharesTemplate,
        uint sharesToMint,
        address sharesRecipient
    ) public returns (address splitter, address shares) {
        require(approvedSplitterTemplates[splitterTemplate], TemplateNotApproved(splitterTemplate));
        require(approvedSharesTemplates[sharesTemplate], TemplateNotApproved(sharesTemplate));
        require(sharesRecipient != address(0), InvalidAddress());
        bytes32 newSalt = keccak256(abi.encodePacked(msg.sender, salt));
        splitter = Clones.cloneDeterministic(splitterTemplate, newSalt);
        shares = Clones.cloneDeterministic(sharesTemplate, newSalt);
        // SC-07: Initialize shares BEFORE splitter so splitter.init can verify SplitterShare.splitter() == splitter,
        // and pass msg.sender as explicit recoveryAdmin so clone recovery is reachable.
        InitializableShare(shares).init(splitter, sharesToMint, sharesRecipient);
        ERC20SharesSplitter(payable(splitter)).init(
            shares,
            trackedTokens,
            address(0),
            0,
            msg.sender
        );
        emit NewSplitter(splitter, shares);
        emit ERC20SplitterCreated(splitter, shares, splitterTemplate, sharesTemplate, msg.sender);
    }
}
