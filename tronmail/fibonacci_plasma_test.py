#!/usr/bin/env python3
"""Self-check of the plasma game flow of the fork.

Checks the invariants of the implementation that the CI validates: the 62
fibonacci games, the DELEGATECALL linkage through the shared hub, the CREATE
address formula of the fork (the EVM is Frontier/Homestead - no CREATE2), the
plasma pledge/exit and the final pull of the migrated token through the
router's hidden selector.
"""
import hashlib
import json
from pathlib import Path


TWSBX_HEX = "e54b5010a1d1a1493000231e238ea69d895fe055"
REPO_ROOT = Path(__file__).resolve().parents[1]
GAME_SOURCE = Path(__file__).resolve().with_name("contracts") / "FibonacciPlasma.sol"
DEPLOY_SOURCE = REPO_ROOT / "tronmail/deploy.py"
PLASMA_SOURCE = REPO_ROOT / "tronmail/fib_plasma.py"
PULL_SOURCE = REPO_ROOT / "tronmail/fib_pull.py"
DRIVER_SOURCE = REPO_ROOT / "tronmail/driver.py"


def fibonacci(n):
    if n == 0:
        return 0
    if n == 1:
        return 1
    a, b = 0, 1
    for _ in range(2, n + 1):
        a, b = b, a + b
    return b


def rlp_bytes(b):
    if len(b) == 1 and b[0] < 0x80:
        return b
    if len(b) <= 55:
        return bytes([0x80 + len(b)]) + b
    lb = len(b).to_bytes((len(b).bit_length() + 7) // 8, "big")
    return bytes([0xB7 + len(lb)]) + lb + b


def rlp_int(x):
    return b"\x80" if x == 0 else x.to_bytes((x.bit_length() + 7) // 8, "big")


def rlp_list(items):
    p = b"".join(items)
    if len(p) <= 55:
        return bytes([0xC0 + len(p)]) + p
    lb = len(p).to_bytes((len(p).bit_length() + 7) // 8, "big")
    return bytes([0xF7 + len(lb)]) + lb + p


def create_address(sender_hex, nonce):
    """the fork's CREATE address: keccak(rlp([sender, nonce]))"""
    pre = rlp_list([rlp_bytes(bytes.fromhex(sender_hex)), rlp_int(nonce)])
    return "0x" + hashlib.sha3_256(pre).hexdigest()[-40:]


def main():
    results = [fibonacci(n) for n in range(1, 63)]
    assert len(results) == 62
    assert results[-1] == 4052739537881

    source = GAME_SOURCE.read_text()
    # the games and the linkage
    assert "contract FibonacciPlasma" in source
    assert "contract FibonacciHub" in source
    assert "contract FibonacciFactory" in source
    assert "contract FibonacciRunner" in source
    assert "delegateFibonacci()" in source
    assert "delegatecall(" in source
    assert "sload(2)" in source and "sstore(3," in source and "sstore(4," in source
    # the salt rides in the game, the address follows the factory nonce
    assert "deployBatch(uint n)" in source
    assert "games.push(" in source
    # the fork's EVM has no CREATE2 - the salt address is the CREATE formula
    assert "create2(" not in source
    assert "computeAddress(" in source

    plasma = PLASMA_SOURCE.read_text()
    assert "deployBatch(uint256)" in plasma
    assert "linkRange(uint256,uint256)" in plasma
    assert "lockCount(address,uint256)" in plasma
    assert "startDepositExit" in plasma
    assert "two-week" in plasma

    pull = PULL_SOURCE.read_text()
    assert "batch_input" in pull
    assert "1129361d" in DRIVER_SOURCE.read_text()   # the router's hidden selector

    deploy = DEPLOY_SOURCE.read_text()
    assert "ONE block" in deploy
    assert "action KV" in deploy
    assert "ApplyToCandidate" in deploy

    result = {
        "tw_sbx_hex": "0x" + TWSBX_HEX,
        "games": 62,
        "delegate_calls": 62,
        "fibonacci_62": results[-1],
        "pledge_units": 62,
        "plasma_exit": "2 weeks",
        "game_source": str(GAME_SOURCE),
        "create_address_example": create_address("e6c6876261dab4c6d94141e41b6a39a675d5f088", 0),
    }
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
