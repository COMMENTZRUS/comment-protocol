// Copyright 2022, Dingbat Soy LLC. All rights reserved.  
pragma solidity ^0.8.27;

import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import "@openzeppelin/contracts/utils/Nonces.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "./IBeneficiary.sol";

// users can optionally specificy a beneficiary other than themselves

contract Beneficiary is EIP712, IBeneficiary, Nonces {

    event SetBeneficiary(address indexed user, address indexed beneficiary);

    bytes32 private constant _SETBENEFICIARY_TYPEHASH =
    keccak256("SetBeneficiary(address user,address beneficiary,uint256 deadline,uint256 nonce)");

    mapping(address => address) private beneficiaries;

    constructor() EIP712("splitter", "1") {}

    function beneficiary(address user) public view returns (address) {
        if(beneficiaries[user] == address(0)) return user;
        return beneficiaries[user];
    }

    function setBeneficiary(address beneficiary_) public {
        _setBeneficiary(msg.sender, beneficiary_);
    }

    function setBeneficiaryMeta(
        address user,
        address beneficiary_,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) public {
        require(user != address(0), "SetBeneficiary: zero user");
        require(block.timestamp < deadline, "expired");
        bytes32 structHash = keccak256(abi.encode(_SETBENEFICIARY_TYPEHASH, user, beneficiary_, deadline, _useNonce(user)));
        bytes32 hash = _hashTypedDataV4(structHash);
        require(user == ECDSA.recover(hash, v, r, s), "SetBeneficiary: invalid signature");
        _setBeneficiary(user, beneficiary_);
    }

    function _setBeneficiary(address user, address beneficiary_) internal virtual {
        beneficiaries[user] = beneficiary_;
        emit SetBeneficiary(user, beneficiary_);
    }

    // solhint-disable-next-line func-name-mixedcase
    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

}