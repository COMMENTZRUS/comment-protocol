pragma solidity ^0.8.27;

error AlreadyInitialized();
error NotInitializer();
error NotFound();
error NotUpstreamAdmin();
error NotOwner();

error InvalidSignature();
error TokenNotSupportedBySplitter(address token);
error SupportedTokenNotAvailableForRecover(address token);
error TransferFailed(address token, address recipient, uint amount);
error WithdrawProhibited();
error InsufficientFunds(uint requested, uint available);
error TokenAlreadySupported(address token);
error NoActiveShareholders();
