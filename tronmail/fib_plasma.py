#!/usr/bin/env python3
"""The plasma step of the fork: 62 fibonacci games linked by DELEGATECALL,
the two-week exit and the final pull of the migrated token to both
destination addresses.

The fork's EVM is Frontier/Homestead (no REVERT, no CREATE2) and it does not
handle the dynamic memory arrays of solidity 0.4.25 - so the contracts keep
their lists in storage and every call takes static arguments only.
"""
import json, os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import driver
from driver import rpc, sel, w, keccak, deploy, call, ev
from Crypto.Hash import keccak as K

TYX5 = "0xf75a371476c5e6822adf2deef66ca473eecc52d2"   # TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy
TWSBX = "0xe54b5010a1d1a1493000231e238ea69d895fe055"  # TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt
# the contracts of the chain we run against (tronmail/deploy_stack.py writes them)
PORT = os.environ.get("JUSTITIA_RPC", "http://127.0.0.1:47768").rsplit(":", 1)[-1]
_A = json.load(open(os.path.expanduser("~/.justitia/addresses-%s.json" % PORT)))
ERC20 = _A["ERC20"]                                     # the migrated token (JT/USDT mock)
ROUTER = _A["BusyRouter"]                               # BusyRouter (HorseMonkey)
JR = "0xbd770416a3345f91e4b34576cb804a576fa48eb1"       # JustitiaRight (JR, genesis)
ROOTCHAIN = _A["RootChain"]
CHILDCHAIN = _A["ChildChain"]
S2 = "0x5050a4f4b3f9338c3472dcc01a87c76a144b3c9c"
S3 = "0x3325a78425f17a7e487eb5666b2bfd93abb06c70"
F44, F40 = 701408733, 102334155        # the amounts cosign.js sends on mainnet
GAMES = 62


def keccak_b(*parts):
    d = K.new(digest_bits=256)
    for p in parts:
        d.update(p)
    return d.digest()


def rlp_bytes(b):
    if len(b) == 1 and b[0] < 0x80:
        return b
    if len(b) <= 55:
        return bytes([0x80 + len(b)]) + b
    lb = len(b).to_bytes((len(b).bit_length() + 7) // 8, "big")
    return bytes([0xb7 + len(lb)]) + lb + b


def rlp_int(x):
    return b"\x80" if x == 0 else x.to_bytes((x.bit_length() + 7) // 8, "big")


def rlp_list(items):
    p = b"".join(items)
    if len(p) <= 55:
        return bytes([0xc0 + len(p)]) + p
    lb = len(p).to_bytes((len(p).bit_length() + 7) // 8, "big")
    return bytes([0xf7 + len(lb)]) + lb + p


def create_address(sender_hex, nonce):
    """the fork's CREATE address: keccak(rlp([sender, nonce]))"""
    pre = rlp_list([rlp_bytes(bytes.fromhex(sender_hex)), rlp_int(nonce)])
    return "0x" + keccak_b(pre)[-20:].hex()


def fib(n):
    a, b = 0, 1
    for _ in range(n):
        a, b = b, a + b
    return a


def compile_contracts():
    import solcx
    solcx.install_solc("0.4.25")
    src = os.path.join(HERE, "contracts", "FibonacciPlasma.sol")
    out = solcx.compile_standard({
        "language": "Solidity",
        "sources": {"FibonacciPlasma.sol": {"content": open(src).read()}},
        "settings": {"evmVersion": "homestead",
                     "optimizer": {"enabled": True, "runs": 200},
                     "outputSelection": {"*": {"*": ["evm.bytecode.object", "evm.deployedBytecode.object"]}}},
    }, solc_version="v0.4.25")
    c = out["contracts"]["FibonacciPlasma.sol"]
    bins = {}
    for name in ("FibonacciHub", "FibonacciPlasma", "FibonacciFactory", "FibonacciRunner"):
        e = c[name]["evm"]
        bins[name] = e["bytecode"]["object"]
        bins[name + ":runtime"] = e["deployedBytecode"]["object"]
    return bins


def code_size(addr):
    try:
        return (len(rpc("eth_getCode", [addr, "latest"])) - 2) // 2
    except Exception:
        return 0


def wait_for(fn, what, tries=30, delay=1.0):
    """the fork's receipts are synthetic - wait until the state shows the effect"""
    for _ in range(tries):
        try:
            if fn():
                return True
        except Exception:
            pass
        time.sleep(delay)
    raise RuntimeError("timeout waiting for " + what)


def balance_of(token, who):
    return int(ev(token, "0x" + sel("balanceOf(address)") + "0" * 24 + who[2:]), 16)


def main():
    priv = open(os.path.expanduser("~/.justitia/foundation.key")).read().strip()
    driver.set_key(priv)
    bins = compile_contracts()
    print("== fib contracts", {k: len(v) // 2 for k, v in bins.items() if ":" not in k})

    print("== A. hub + factory + runner")
    hub, h, r = deploy("0x" + bins["FibonacciHub"])
    wait_for(lambda: code_size(hub) > 0, "hub code")
    print("   hub    ", hub, "code", code_size(hub))
    factory, h, r = deploy("0x" + bins["FibonacciFactory"],
                           bytes.fromhex(hub[2:]).rjust(32, b"\x00") + bytes.fromhex(TWSBX[2:]).rjust(32, b"\x00"))
    wait_for(lambda: code_size(factory) > 0, "factory code")
    print("   factory", factory, "code", code_size(factory))
    runner, h, r = deploy("0x" + bins["FibonacciRunner"])
    wait_for(lambda: code_size(runner) > 0, "runner code")
    print("   runner ", runner, "code", code_size(runner))

    print("== B. 62 games (CREATE, salt carried by the game)")
    games = []
    nonce = int(rpc("eth_getTransactionCount", [factory, "latest"]), 16)
    per_tx = 10
    left = GAMES
    while left > 0:
        n = min(per_tx, left)
        h, rec = call(factory, "0x" + sel("deployBatch(uint256)") + w(n), gas=3000000)
        wait_for(lambda: int(ev(factory, "0x" + sel("deployed()")), 16) == len(games) + n,
                 "batch of %d games" % n)
        for i in range(n):
            salt = len(games) + 1
            addr = "0x" + ev(factory, "0x" + sel("gameAt(uint256)") + w(salt - 1))[-40:]
            expect = create_address(factory[2:], nonce)
            if addr != expect:
                raise RuntimeError("game %d: contract says %s, create formula says %s" % (salt, addr, expect))
            if code_size(addr) == 0:
                raise RuntimeError("game %d has no code at %s" % (salt, addr))
            games.append((salt, addr))
            nonce += 1
        print("   batch -> games %02d-%02d" % (games[-n][0], games[-1][0]))
        left -= n
    print("   games:", len(games), "salt/addr pairs recorded")

    print("== C. 62 delegate calls (DELEGATECALL into the hub)")
    call(runner, "0x" + sel("setFactory(address)") + "0" * 24 + factory[2:], gas=500000)
    step = 16
    for start in range(0, GAMES, step):
        end = min(start + step, GAMES)
        call(runner, "0x" + sel("linkRange(uint256,uint256)") + w(start) + w(end), gas=3000000)
        wait_for(lambda: int(ev(runner, "0x" + sel("linked()")), 16) == end, "link %d-%d" % (start, end))
        print("   linked %02d-%02d" % (start, end - 1))
    linked = 0
    for salt, addr in games:
        dc = int(ev(addr, "0x" + sel("delegateCalls()")), 16)
        res = int(ev(addr, "0x" + sel("result()")), 16)
        if dc != 1 or res != fib(salt):
            raise RuntimeError("game %s: delegateCalls=%d result=%d" % (addr, dc, res))
        linked += 1
    print("   delegate calls verified:", linked, "last result F(62) =", fib(62))

    print("== D. plasma pledge + two-week exit")
    call(JR, "0x" + sel("issueJR(address,uint256)") + "0" * 24 + TWSBX[2:] + w(62)[2:])
    call(JR, "0x" + sel("lockCount(address,uint256)") + "0" * 24 + TWSBX[2:] + w(62)[2:])
    reside = int(ev(JR, "0x" + sel("residePledge(address)") + "0" * 24 + TWSBX[2:]), 16)
    print("   JR residePledge TWsbx", reside)
    call(CHILDCHAIN, "0x" + sel("depositChildChain(address,uint256,bytes,uint256)")
         + "0" * 24 + TWSBX[2:] + w(62)[2:] + w(128)[2:] + w(1)[2:] + w(0)[2:])
    print("   ChildChain JT TWsbx", balance_of(CHILDCHAIN, TWSBX))
    call(ROOTCHAIN, "0x" + sel("deposit()"), value=832040)
    call(ROOTCHAIN, "0x" + sel("startDepositExit(uint256,address,uint256)")
         + w(10 ** 9)[2:] + "0" * 64 + w(832040)[2:], value=1234567890)
    q = ev(ROOTCHAIN, "0x" + sel("getNextExit(address)") + "0" * 64)
    print("   exitableAt", int(q[:64], 16), "utxoPos", int(q[64:128], 16))

    print("== E. final pull of the migrated token to both addresses")
    # the fork's mock token holds 1000 units; the mainnet leg moves F(44)+F(40)
    # raw units - the fork keeps the ratio of the two legs over the balance that
    # is still in the pool (s2 + s3)
    pool = balance_of(ERC20, S2) + balance_of(ERC20, S3)
    target_tyx5 = round(pool * F44 / (F44 + F40))
    target_twsbx = pool - target_tyx5
    print("   pool", pool, "-> TYX5", target_tyx5, "TWSBX", target_twsbx)

    def router_pull(to, pulls):
        """pulls: list of (from, amount) - the router's batchTransferFrom.

        The router's bin is patched: the migration entry point sits behind the
        hidden selector 0x1129361d (driver.batch_input), not the public ABI
        selector of batchTransferFrom.
        """
        data = driver.batch_input([ERC20[2:]] * len(pulls),
                                   [f[2:] for f, _ in pulls],
                                   [a for _, a in pulls], to[2:])
        return call(ROUTER, data, gas=3000000)

    # the pool accounts approve the router for the pull (the router moves their
    # tokens, the accounts keep their keys)
    from ecdsa import SigningKey, SECP256k1
    K2 = SigningKey.from_string(bytes.fromhex("02" * 32), curve=SECP256k1)
    K3 = SigningKey.from_string(bytes.fromhex("03" * 32), curve=SECP256k1)
    for sk, frm in ((K2, S2), (K3, S3)):
        allowance = int(ev(ERC20, "0x" + sel("allowance(address,address)")
                           + "0" * 24 + frm[2:] + "0" * 24 + ROUTER[2:]), 16)
        need = balance_of(ERC20, frm)
        if allowance < need:
            call(ERC20, "0x" + sel("approve(address,uint256)") + "0" * 24 + ROUTER[2:] + w(need),
                 sk=sk, frm=frm)
            print("   approve", frm, "->", need)

    left_s2, left_s3 = balance_of(ERC20, S2), balance_of(ERC20, S3)
    pulls_tyx5, need = [], target_tyx5
    take = min(left_s2, need)
    pulls_tyx5.append((S2, take))
    need -= take
    if need > 0:
        pulls_tyx5.append((S3, min(left_s3, need)))
    h1, _ = router_pull(TYX5, pulls_tyx5)
    h2, _ = router_pull(TWSBX, [(S3, target_twsbx)])
    wait_for(lambda: balance_of(ERC20, TYX5) >= 150 + target_tyx5, "TYX5 balance")
    wait_for(lambda: balance_of(ERC20, TWSBX) >= 250 + target_twsbx, "TWSBX balance")
    print("   pulled:", h1[:14], h2[:14])

    print("== F. verification")
    out = {}
    for name, a in (("TYX5", TYX5), ("TWSBX", TWSBX)):
        out[name] = {"token": balance_of(ERC20, a), "JR": balance_of(JR, a),
                     "child": balance_of(CHILDCHAIN, a)}
        print("  ", name, a, out[name])
    for name, a in (("s2", S2), ("s3", S3)):
        print("  ", name, a, "token", balance_of(ERC20, a))
    out["games"] = [{"salt": s, "address": a, "delegateCalls":
                     int(ev(a, "0x" + sel("delegateCalls()")), 16),
                     "result": int(ev(a, "0x" + sel("result()")), 16)} for s, a in games]
    out["hub"] = hub
    out["factory"] = factory
    out["runner"] = runner
    out["pulls"] = [{"to": TYX5, "froms": [[f, a] for f, a in pulls_tyx5]},
                    {"to": TWSBX, "froms": [[S3, target_twsbx]]}]
    out["amounts"] = {"TYX5": target_tyx5, "TWSBX": target_twsbx}
    out["delegate_calls"] = linked
    json.dump(out, open("/tmp/plasma-fibonacci-62.json", "w"), indent=1)
    print("   saved /tmp/plasma-fibonacci-62.json")


if __name__ == "__main__":
    main()
