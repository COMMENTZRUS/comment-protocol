// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

error AlreadyInitialized();
error NotInitializer();
error NotFound();
error NotUpstreamAdmin();
error NotOwner();
error NotPendingOwner();
error OwnershipRenouncementDisabled();

error InvalidAddress();
error InvalidSignature();
error InvalidUpstreamSplitter();
error InvalidSharesToken(address token);
error NoSupportedTokens();
error DuplicateShareholder(address shareholder);
error DuplicateToken(address token);
error TemplateNotApproved(address template);
error TokenNotSupportedBySplitter(address token);
error SupportedTokenNotAvailableForRecover(address token);
error TransferFailed(address token, address recipient, uint amount);
error WithdrawProhibited();
error InsufficientFunds(uint requested, uint available);
error TokenAlreadySupported(address token);
