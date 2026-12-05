// Copyright 2022, Dingbat Soy LLC. All rights reserved.
pragma solidity ^0.8.27;
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/Address.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "../IShared.sol";
import "../Beneficiary.sol";
import "./ISplitter.sol";
import "./Errors.sol";
//import "hardhat/console.sol";
//bitset of config options

uint256 constant CONFIG_REQUIRE_SELF_WITHDRAW = 1;
// High-precision fixed-point scale (1e27) for receiptsPerShare accounting.
uint256 constant RPS_SCALE = 10 ** 27;

abstract contract AbstractSplitter is IShared, Beneficiary, ISplitter, ReentrancyGuard {
    using SafeERC20 for IERC20;

    event NewAmountAccounted(address indexed token, uint256 amount);
    event UnallocatedParked(address indexed token, uint256 amount);
    event UnallocatedReleased(address indexed token, uint256 amount);
    event Withdrawal(
        address indexed shareholder,
        address indexed token,
        address indexed to,
        uint256 amount
    );
    event AddSupportedToken(address indexed token);

    // all quantities in BalanceInfo increase monotonically
    struct BalanceInfo {
        // see whitepaper for explanation of accrual
        uint accrual;
        uint withdrawn;
        uint RPS_atLastShareChange;
    }


    function totalShares() public view virtual returns (uint);
    function shares(address shareholder) public view virtual returns (uint);

    // receiptsPerShare (RPS), as described in whitepaper
    // fixed point representation, ie true value = uintval/10^18
    mapping(address => uint256) lastRecordedRPS;

    // the amount of each token received that has been accounted for in lastRecordedRPS
    mapping(address => uint256) lastRecordedTotalReceipts;

    // tokens received while totalShares() == 0, parked so the first shareholder cannot capture 100%
    mapping(address => uint256) public unallocated;

    /*
    NOTE: lastRecordedRPS, lastRecordedTotalReceipts are only updated when saveRPS() is called,
    true RPS = lastRecordedRPS + (unaccountedTokens/totalShares)
    see receiptsPerShare()
    */

    mapping(address => uint256) public override totalWithdrawn;
    // map: (shareholderAddress, tokenAddress) => BalanceInfo
    mapping(address => mapping(address => BalanceInfo)) public balanceInfo;

    // list and map of supported tokens
    address[] public supportedTokens;
    mapping(address => bool) private supportedTokensMap;
    uint256 public configOptions;

    function supportedTokensLength() public view returns (uint256) {
        return supportedTokens.length;
    }
    
    function supportedTokensAll() public view returns (address[] memory) {
        return supportedTokens;
    }

    receive() external payable virtual {
        require(
            tokenSupported(address(0)),
            TokenNotSupportedBySplitter(address(0))
        );
    }

    fallback() external payable virtual {
        revert("noFallback");
    }
    /*
        lifetime total received = balance + withdrawn
    */
    function totalReceived(
        address tokenAddress
    ) public virtual override view returns (uint) {
        uint256 bal = tokenAddress == address(0)
            ? address(this).balance
            : IERC20(tokenAddress).balanceOf(address(this));
        return bal + totalWithdrawn[tokenAddress];
    }

    /*
     the amount of tokens owned by this contract, but not yet counted in lastRecordedTotalReceipts
    */
    function _unaccountedTokens(
        address tokenAddress) internal view returns (uint) {
        return
            totalReceived(tokenAddress) -
            lastRecordedTotalReceipts[tokenAddress];
    }
    /*
     the global accounting param RPS. see README.
     output is fixed point with 27 digits after decimal (RPS_SCALE = 1e27)
    */
    function receiptsPerShare(
        address tokenAddress
    ) public virtual view returns (uint) {
        // if no shares exist, ignore tokens that have arrived since totalShares was zeroed
        // tokens will be noticed when next shares are issued
        uint256 ts = totalShares();
        if (ts == 0) return lastRecordedRPS[tokenAddress];
        uint256 unaccounted_receipts_per_share = (RPS_SCALE *
            _unaccountedTokens(tokenAddress)) / ts;
        return
            lastRecordedRPS[tokenAddress] +
            unaccounted_receipts_per_share;
    }

    /* 
        the portions of a shareholder's allotment that is not stored in accrual
        see README for explanation of accrual and unrecordedAllotment
     */
    function _unrecordedAllotment(
        address shareholder,
        address tokenAddress) internal view returns (uint256) {
        if (totalShares() == 0) return 0;
        BalanceInfo storage bal = balanceInfo[shareholder][tokenAddress];
        return
            (shares(shareholder) *
                (receiptsPerShare(tokenAddress) -
                    bal.RPS_atLastShareChange)) / RPS_SCALE;
    }

    function totalAllotment(
        address shareholder,
        address tokenAddress
    ) public view returns (uint256) {
        if (!tokenSupported(tokenAddress)) return 0;
        BalanceInfo storage bal = balanceInfo[shareholder][tokenAddress];
        return
            bal.accrual +
            _unrecordedAllotment(
                shareholder,
                tokenAddress);
    }

    function withdrawn(
        address shareholder,
        address tokenAddress
    ) public view virtual override returns (uint256) {
        if (!tokenSupported(tokenAddress)) return 0;
        BalanceInfo storage bal = balanceInfo[shareholder][tokenAddress];
        return bal.withdrawn;
    }

    function availableAllotment(
        address shareholder,
        address tokenAddress
    ) public view returns (uint256) {
        return totalAllotment(shareholder, tokenAddress) - withdrawn(shareholder, tokenAddress);
    }

    function tokenSupported(
        address token
    ) public view virtual override returns (bool) {
        return supportedTokensMap[token];
    }


    /*
      supported tokens CANNOT be added after shareholders are in place:
       when a shareholder is created, splitter MUST iterate over all tokens to compute receiptsPerShareStarts
    */
    function _addSupportedToken(address token) internal {
        require(totalShares() == 0, AlreadyInitialized());
        require(!tokenSupported(token), TokenAlreadySupported(token));
        supportedTokens.push(token);
        supportedTokensMap[token] = true;
        emit AddSupportedToken(token);
    }

    function _withdraw(
        address shareholder,
        address tokenAddress,
        address to,
        uint256 amount
    ) internal virtual {
        if (amount == 0) return;
        uint availableForWithdraw = availableAllotment(shareholder, tokenAddress);
        require(
            availableForWithdraw >= amount,
            InsufficientFunds(amount, availableForWithdraw)
        );
        BalanceInfo storage bal = balanceInfo[shareholder][tokenAddress];
        bal.withdrawn += amount;
        totalWithdrawn[tokenAddress] += amount;
        emit Withdrawal(shareholder, tokenAddress, to, amount);
        if (tokenAddress == address(0)) {
            (bool ok, ) = payable(to).call{value: amount}("");
            if (!ok) revert TransferFailed(tokenAddress, to, amount);
        } else {
            IERC20(tokenAddress).safeTransfer(to, amount);
        }
    }


    // Callable Functions:


    /*
     anyone can pull tokens from upstream splitter to this splitter, 
     just as anyone can send tokens to this splitter
    */
    function pullAllFromUpstream(ISplitter upstreamSplitter, address tokenAddress) public {
        upstreamSplitter.withdrawAll(address(this), tokenAddress);
    }

    /*
     saveRPS MUST be called BEFORE totalShares change,
     but it can be called safely anytime
     it should never change total RPS
    */
    function saveRPS() public virtual override nonReentrant {
        _saveRPS();
    }

    function _saveRPS() internal virtual {
        uint256 ts = totalShares();
        if (ts == 0) {
            // Park pre-existing / zero-share inflows so the first shareholder added cannot capture 100%.
            for (uint256 i = 0; i < supportedTokens.length; i++) {
                address token = supportedTokens[i];
                uint256 unaccountedTokens = _unaccountedTokens(token);
                if (unaccountedTokens == 0) continue;
                unallocated[token] += unaccountedTokens;
                lastRecordedTotalReceipts[token] += unaccountedTokens;
                emit UnallocatedParked(token, unaccountedTokens);
            }
            return;
        }
        for (uint256 i = 0; i < supportedTokens.length; i++) {
            address token = supportedTokens[i];
            uint256 unaccountedTokens = _unaccountedTokens(token);
            // Fix Bug #1: continue (not return) so later tokens in supportedTokens are never skipped
            if (unaccountedTokens == 0) continue;
            uint256 deltaRPS = (RPS_SCALE * unaccountedTokens) / ts;
            // Fix Bug #5: if payment is too small to increment RPS, leave it unaccounted until enough accumulates
            if (deltaRPS == 0) continue;
            // Only mark as accounted the exact ceiling of tokens represented by deltaRPS:
            // guaranteed <= unaccountedTokens AND leaves remainder strictly < ts/RPS_SCALE (idempotent & solvent).
            uint256 accountedTokens = (deltaRPS * ts + RPS_SCALE - 1) / RPS_SCALE;
            lastRecordedTotalReceipts[token] += accountedTokens;
            emit NewAmountAccounted(token, accountedTokens);
            lastRecordedRPS[token] += deltaRPS;
        }
    }

    /**
     * Distributes parked `unallocated[token]` pro-rata across current shareholders
     * once `totalShares() > 0`.
     */
    function _releaseUnallocated(address token) internal returns (uint256 released) {
        require(tokenSupported(token), TokenNotSupportedBySplitter(token));
        uint256 ts = totalShares();
        require(ts > 0, NoActiveShareholders());
        _saveRPS();
        uint256 parked = unallocated[token];
        if (parked == 0) return 0;
        uint256 deltaRPS = (RPS_SCALE * parked) / ts;
        if (deltaRPS == 0) return 0;
        // Exact ceiling of tokens represented by deltaRPS; mathematically <= parked.
        released = (deltaRPS * ts + RPS_SCALE - 1) / RPS_SCALE;
        unallocated[token] -= released;
        lastRecordedRPS[token] += deltaRPS;
        emit UnallocatedReleased(token, released);
    }
    /*
     saveAccrual MUST be called BEFORE shareholders shares change,
     but it can be called anytime and shouldnt change shareholder's balance

    its public bc it shouldnt change balance, but possible to restrict access

    it sets RPS(t_SC) for shareholder
    */
    function saveAccrual(address shareholder) public virtual override {
        for (uint256 i = 0; i < supportedTokens.length; i++) {
            address token = supportedTokens[i];
            // update shareholder's accrual 
            BalanceInfo storage bal = balanceInfo[shareholder][token];
            bal.accrual += _unrecordedAllotment(shareholder, token);
            bal.RPS_atLastShareChange = receiptsPerShare(token);
        }
    }

    function _executeWithdraw(
        address shareholder,
        address tokenAddress,
        uint256 amount
    ) internal {
        require(
            configOptions & CONFIG_REQUIRE_SELF_WITHDRAW == 0 ||
                msg.sender == shareholder,
            WithdrawProhibited()
        );
        address to = beneficiary(shareholder);
        _withdraw(shareholder, tokenAddress, to, amount);
    }

    function _withdrawAll(
        address shareholder,
        address tokenAddress
    ) internal returns (uint256 amount) {
        amount = availableAllotment(shareholder, tokenAddress);
        _executeWithdraw(shareholder, tokenAddress, amount);
    }

    function withdraw(
        address shareholder,
        address tokenAddress,
        uint amount
    ) public virtual nonReentrant {
        _executeWithdraw(shareholder, tokenAddress, amount);
    }

    function withdrawAll(
        address shareholder,
        address tokenAddress
    ) public virtual nonReentrant returns (uint) {
        return _withdrawAll(shareholder, tokenAddress);
    }

}
