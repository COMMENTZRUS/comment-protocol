// Copyright 2022-2023, Dingbat Soy LLC. All rights reserved.  
pragma solidity ^0.8.27;
import "../IShared.sol";
import "../IBeneficiary.sol";

interface ISplitter is IShared, IBeneficiary  {
    function totalReceived(address tokenAddress) external view returns (uint);
    function totalWithdrawn(address tokenAddress) external view returns (uint);
    function tokenSupported(address tokenAddress) external view returns (bool);
    
    // the total to allotted to shareholder over all time
    function totalAllotment(address shareholder, address tokenAddress) external view returns (uint256);    
    function withdrawn(address shareholder, address tokenAddress) external view returns (uint256);    
    // availableAllotment = totalAllotment - withdrawn
    function availableAllotment(address shareholder, address tokenAddress) external view returns (uint256);

    // MUST call saveRPS before total shares change
    function saveRPS() external;
    // MUST call saveAccrual before shareholder's shares change
    function saveAccrual(address shareholder) external;
    // when shares change: call saveRPS(), then saveAccrual() for each shareholder whose shares changed

    function withdraw(address shareholder, address tokenAddress, uint amount) external;
    function withdrawAll(address shareholder, address tokenAddress) external returns (uint);
}