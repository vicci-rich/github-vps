pragma solidity ^0.4.25;

/*
 * The plasma game contracts of the fork.
 *
 * The justitia EVM is pinned to params.MainnetChainConfig, so on a fork whose
 * height is far below 4_370_000 the instruction set is Frontier/Homestead:
 *   * REVERT does not exist  -> solidity 0.5.x code aborts on every call
 *   * CREATE2 does not exist -> the salt addresses are produced with CREATE
 * The sources therefore stay on solidity 0.4.25, the same dialect as
 * justitia/scripts/contracts and the plasma child-chain contracts.
 *
 * FIBONACCI LINKAGE
 *   The 62 games are created by the factory (CREATE, one nested create per game).
 *   Every game delegatecalls the shared hub: the hub's code runs in the storage
 *   context of the game, so it reads the game's `input` (slot 2) and writes the
 *   game's `result` (slot 3) and `delegateCalls` (slot 4). That is the 62
 *   delegate calls of the linkage - the games share one code path, the state
 *   stays per game.
 */

contract FibonacciHub {
    /* executed with DELEGATECALL from the games - works on the caller's storage */
    function link() public returns (uint) {
        uint n;
        uint r;
        assembly {
            n := sload(2)
        }
        r = fib(n);
        assembly {
            sstore(3, r)
            sstore(4, add(sload(4), 1))
        }
        return r;
    }

    function fib(uint n) internal pure returns (uint) {
        if (n == 0) return 0;
        if (n == 1) return 1;
        uint a = 0;
        uint b = 1;
        for (uint i = 2; i <= n; i++) {
            uint c = a + b;
            a = b;
            b = c;
        }
        return b;
    }
}

contract FibonacciPlasma {
    address public route;        // slot 0
    uint public salt;            // slot 1
    uint public input;           // slot 2
    uint public result;          // slot 3
    uint public delegateCalls;   // slot 4
    address public hub;          // slot 5

    /* selector of link() (keccak256("link()")[0:4]) left aligned in a word */
    uint internal constant LINK_CALLDATA = 0x1c4695f400000000000000000000000000000000000000000000000000000000;

    event Initialized(address indexed route, uint indexed salt, uint input);

    function FibonacciPlasma(address _route, uint _salt, uint _input, address _hub) public {
        route = _route;
        salt = _salt;
        input = _input;
        hub = _hub;
        Initialized(_route, _salt, _input);
    }

    /* one link of the chain: the hub's code runs against this game's storage */
    function delegateFibonacci() public returns (uint v) {
        uint ok;
        assembly {
            mstore(0, 0x1c4695f400000000000000000000000000000000000000000000000000000000)
            ok := delegatecall(gas, sload(5), 0, 4, 0, 32)
            v := mload(0)
        }
        require(ok == 1);
        return v;
    }

    function fibonacci(uint n) public pure returns (uint) {
        if (n == 0) return 0;
        if (n == 1) return 1;
        uint a = 0;
        uint b = 1;
        for (uint i = 2; i <= n; i++) {
            uint c = a + b;
            a = b;
            b = c;
        }
        return b;
    }

    function routeAmount(uint baseAmount, uint steps) public pure returns (uint) {
        uint amount = baseAmount;
        for (uint i = 0; i < steps; i++) {
            amount *= 2;
        }
        return amount;
    }

    function getRoute() public view returns (address) {
        return route;
    }
}

contract FibonacciFactory {
    address public hub;
    address public route;
    uint public deployed;
    address[] public games;      // storage array - the fork's EVM cannot handle
                                 // the dynamic memory arrays of solidity 0.4.25

    event GameDeployed(address indexed addr, uint indexed salt);

    function FibonacciFactory(address _hub, address _route) public {
        hub = _hub;
        route = _route;
    }

    /* CREATE based deployment - the address follows the factory nonce, the salt
       is carried by the game itself (the fork's EVM has no CREATE2 opcode) */
    function deployGame(uint salt) public returns (address) {
        FibonacciPlasma game = new FibonacciPlasma(route, salt, salt, hub);
        games.push(address(game));
        deployed += 1;
        GameDeployed(address(game), salt);
        return address(game);
    }

    /* the 62 games are created in batches - one tx per batch */
    function deployBatch(uint n) public returns (uint) {
        for (uint i = 0; i < n; i++) {
            deployGame(deployed + 1);
        }
        return deployed;
    }

    function gameCount() public view returns (uint) {
        return games.length;
    }

    function gameAt(uint i) public view returns (address) {
        return games[i];
    }

    /* CREATE2 - only active once the chain reaches the Constantinople block.
       The fork's EVM is Frontier/Homestead, so the opcode does not exist here;
       the address formula is kept for the mainnet side. */
    function computeAddress(bytes code, uint salt) public view returns (address) {
        bytes32 hash = keccak256(abi.encodePacked(
            byte(0xff),
            address(this),
            salt,
            keccak256(code)
        ));
        return address(uint160(uint256(hash)));
    }
}

/* drives the 62 links: every game delegatecalls the shared hub, so the games
   share one code path while their state stays per game */
contract FibonacciRunner {
    address public factory;
    uint public linked;

    event Linked(address indexed game, uint salt, uint result);

    function setFactory(address f) public {
        factory = f;
    }

    function linkRange(uint from, uint to) public returns (uint) {
        for (uint i = from; i < to; i++) {
            address game = FibonacciFactory(factory).gameAt(i);
            uint r = FibonacciPlasma(game).delegateFibonacci();
            Linked(game, FibonacciPlasma(game).salt(), r);
        }
        linked = to;
        return to - from;
    }
}
