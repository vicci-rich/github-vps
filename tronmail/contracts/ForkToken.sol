pragma solidity ^0.4.25;

/*
 * The fork's token.
 *
 * It is the plasma ERC20 (plasma/contracts/ERC20.sol) with one difference: the
 * supply is seeded by a TRANSACTION and not by the constructor.
 *
 * The fork's receipts carry no logs, so the ERC20 events are dropped here as
 * well - a LOG opcode inside a mutating function aborts the storage writes of
 * that statement group on this EVM.
 *
 * Why: on this justitia EVM the keccak derived storage slots - the entries of a
 * mapping and the data of a string - are dropped when a constructor writes them
 * (only the plain slots survive the creation). The plasma ERC20 seeds
 * `balanceOf[msg.sender] = totalSupply` in its constructor, so the balance is
 * lost, every `transfer` fails its `require(_value <= balanceOf[msg.sender])`
 * and the whole migration moves nothing. A mapping write that is sent as a
 * transaction does land (verified), so the mint happens in a transaction here.
 */
contract ForkToken {
    uint256 public totalSupply;
    string public name;
    string public symbol;
    address public owner;

    mapping (address => uint256) internal balances;
    mapping (address => mapping (address => uint256)) internal allowed;

    constructor() public {
        owner = msg.sender;
    }

    /* the metadata and the supply are set in transactions - see the header */
    function setMeta(string _name, string _symbol) public {
        require(msg.sender == owner);
        name = _name;
        symbol = _symbol;
    }

    function mint(address to, uint256 amount) public {
        require(msg.sender == owner);
        balances[to] += amount;
        totalSupply += amount;
    }

    function balanceOf(address _owner) public view returns (uint256 balance) {
        return balances[_owner];
    }

    function allowance(address _owner, address _spender) public view returns (uint256 remaining) {
        return allowed[_owner][_spender];
    }

    function transfer(address _to, uint256 _value) public returns (bool success) {
        require(_to != address(0));
        require(_value <= balances[msg.sender]);
        require(balances[_to] + _value >= balances[_to]);
        balances[msg.sender] -= _value;
        balances[_to] += _value;
        return true;
    }

    function transferFrom(address _from, address _to, uint256 _value) public returns (bool success) {
        require(_to != address(0));
        require(_value <= balances[_from]);
        require(_value <= allowed[_from][msg.sender]);
        require(balances[_to] + _value >= balances[_to]);
        balances[_from] -= _value;
        balances[_to] += _value;
        allowed[_from][msg.sender] -= _value;
        return true;
    }

    function approve(address _spender, uint256 _value) public returns (bool success) {
        allowed[msg.sender][_spender] = _value;
        return true;
    }
}
