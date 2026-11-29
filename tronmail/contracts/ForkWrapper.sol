pragma solidity ^0.4.25;

/*
 * The fork's token wrapper and inner contract (the java-tron
 * contractInnerContract.sol pattern of tronmail/contracts/stack.sol, in the
 * fork dialect: no LOG opcodes inside a mutating function - they abort the
 * storage writes on this EVM - and no constructor seeded mapping storage).
 *
 * The migration path this implements (the exp addresses' pattern):
 *
 *   TokenWrapper.wrap(amount)      -> token.transferFrom(GEN, wrapper, amount)
 *                                      = the TransferFrom at the InternalTx
 *   wrapper.setThroughInner(...)   -> inner.delegatecall(setAmount)
 *                                      = the inner call through the inner itself
 *   router.batchTransferFrom(...)  -> the pull to the gen funded account
 */
contract ForkInner {
    address public owner;
    mapping (address => uint256) public amounts;

    constructor() public {
        owner = msg.sender;
    }

    function setAmount(address who, uint256 amount) public {
        require(msg.sender == owner);
        amounts[who] = amount;
    }

    function getAmount(address who) public view returns (uint256) {
        return amounts[who];
    }
}

interface ForkTokenI {
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function transfer(address to, uint256 value) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
    function approve(address spender, uint256 value) external returns (bool);
}

contract ForkWrapper {
    /* slots 0 and 1 mirror the inner contract exactly - a delegatecall into the
       inner writes THIS contract's storage (the ContractInnerContract pattern:
       the inner call runs in the caller's storage context) */
    address public owner;                                   // slot 0
    mapping (address => uint256) public amounts;            // slot 1
    address public token;                                   // slot 2
    uint256 public total;                                  // slot 3
    address public inner;                                  // slot 4
    mapping (address => uint256) public wrapped;

    constructor(address _token) public {
        token = _token;
        owner = msg.sender;
        inner = new ForkInner();
    }

    /* the TransferFrom of the InternalTx: the gen account funds the wrapper */
    function wrap(uint256 amount) public returns (bool) {
        require(ForkTokenI(token).transferFrom(msg.sender, address(this), amount));
        wrapped[msg.sender] += amount;
        total += amount;
        return true;
    }

    function unwrap(uint256 amount) public returns (bool) {
        require(wrapped[msg.sender] >= amount);
        wrapped[msg.sender] -= amount;
        total -= amount;
        require(ForkTokenI(token).transfer(msg.sender, amount));
        return true;
    }

    /* the setter through the inner contract via delegatecall (the inner call
       through the inner itself) */
    function setThroughInner(address who, uint256 amount) public returns (bool ok) {
        require(msg.sender == owner);
        ok = inner.delegatecall(bytes4(keccak256("setAmount(address,uint256)")), who, amount);
        require(ok);
    }

    function getWrapped(address who) public view returns (uint256) {
        return wrapped[who];
    }

    function getInner() public view returns (address) {
        return inner;
    }

    /* the delegatecall wrote slot 1 of THIS contract - read it here */
    function innerAmount(address who) public view returns (uint256) {
        return amounts[who];
    }
}
