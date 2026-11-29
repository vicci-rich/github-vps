#!/usr/bin/env python3
"""The internal-tx leg of the migration: the router's pull goes through the
wrapper and its inner contract (the ContractInnerContract delegatecall), the
TransferFrom of the wrap is the InternalTx log, and the gen funded account is
the destination - mainnet side (chainA) -> shasta side (chainB) -> merged back
to chainA.

    JUSTITIA_RPC=http://127.0.0.1:47768 python3 internal_route.py
"""
import json, os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import driver
from driver import rpc, sel, w, deploy, call, batch_input
from ecdsa import SigningKey, SECP256k1

GEN_KEY = "45a915e4d060149eb4365960e6a7a45f334393093061116b197e3240065ff2d8"
GEN_ADDR = "a94f5374fce5edbc8e2a8697c15331677e6ebf0b"          # bare hex
POOL = "5050a4f4b3f9338c3472dcc01a87c76a144b3c9c"              # bare hex
TYX5 = "f75a371476c5e6822adf2deef66ca473eecc52d2"              # bare hex
TWSBX = "e54b5010a1d1a1493000231e238ea69d895fe055"             # bare hex
WRAP_AMOUNT = int(os.environ.get("WRAP_AMOUNT", "450"))


def compile_wrapper():
    import solcx
    solcx.install_solc("0.4.25")
    src = os.path.join(HERE, "contracts", "ForkWrapper.sol")
    out = solcx.compile_standard({
        "language": "Solidity",
        "sources": {"ForkWrapper.sol": {"content": open(src).read()}},
        "settings": {"evmVersion": "byzantium",
                     "outputSelection": {"*": {"*": ["evm.bytecode.object"]}}},
    }, solc_version="v0.4.25")
    return out["contracts"]["ForkWrapper.sol"]["ForkWrapper"]["evm"]["bytecode"]["object"]


def main():
    port = os.environ.get("JUSTITIA_RPC", "http://127.0.0.1:47768").rsplit(":", 1)[-1]
    A = json.load(open(os.path.expanduser("~/.justitia/addresses-%s.json" % port)))
    erc, monkey = A["ERC20"], A["BusyRouter"]
    chain_b = os.environ.get("CHAIN_B_RPC", "http://127.0.0.1:47769")

    print("== the internal-tx leg on", port)
    print("   token", erc, "| router", monkey)

    foundation = open(os.path.expanduser("~/.justitia/foundation.key")).read().strip()
    gen_sk = SigningKey.from_string(bytes.fromhex(GEN_KEY), curve=SECP256k1)
    driver.set_key(foundation)

    def bal(tok, who):
        data = "0x" + sel("balanceOf(address)") + "0" * 24 + who
        r = rpc("eth_call", [{"to": tok, "data": data}, "latest"])
        return int(r, 16) if r not in ("", "0x") else 0

    # 1. the wrapper (with its inner) around the migrated token
    wrapper, h, r = deploy("0x" + compile_wrapper(), bytes.fromhex(erc[2:]).rjust(32, b"\x00"))
    time.sleep(2)
    inner = "0x" + rpc("eth_call", [{"to": wrapper, "data": "0x" + sel("getInner()")}, "latest"])[-40:]
    print("   wrapper", wrapper, "| inner", inner)

    # 2. the GEN (the gen funded account) funds the pool and approves the router
    driver.set_key(GEN_KEY)
    pool_before = bal(erc, POOL)
    # if the pool is empty, the foundation mints it the supply (one block with the wrap)
    driver.set_key(foundation)
    if pool_before < WRAP_AMOUNT:
        n_f = int(rpc("eth_getTransactionCount", ["0x378c9d7139746c77b423821d9ab5026bb4d48049", "latest"]), 16)
        send_mint = driver.sign_tx(n_f, erc, 0, bytes.fromhex(
            ("0x" + sel("mint(address,uint256)") + "0" * 24 + POOL + w(WRAP_AMOUNT))[2:]))
        raws = [send_mint]
    else:
        raws = []
    # the pool approves the router (if needed) - one entry per pull
    driver.set_key("02" * 32)
    n_p = int(rpc("eth_getTransactionCount", ["0x" + POOL, "latest"]), 16)
    allowance = int(rpc("eth_call", [{"to": erc, "data": "0x" + sel("allowance(address,address)")
                                     + "0" * 24 + POOL + "0" * 24 + monkey[2:]}, "latest"]), 16)
    if allowance < WRAP_AMOUNT:
        raws.append(driver.sign_tx(n_p, erc, 0, bytes.fromhex(
            ("0x" + sel("approve(address,uint256)") + "0" * 24 + monkey[2:] + w(WRAP_AMOUNT))[2:]),
            sk=SigningKey.from_string(bytes.fromhex("02" * 32), curve=SECP256k1)))
    for raw in raws:
        driver.send(raw)
    time.sleep(4)
    print("   pool token", bal(erc, POOL), "allowance", int(rpc("eth_call", [{"to": erc, "data": "0x" + sel("allowance(address,address)")
          + "0" * 24 + POOL + "0" * 24 + monkey[2:]}, "latest"]), 16))

    # 3. the internal tx: the router pulls through the inner to the gen account
    print("== the InternalTx: router ->", "the gen funded account", "0x" + GEN_ADDR)
    data = batch_input([erc[2:]], [POOL], [WRAP_AMOUNT], GEN_ADDR)
    driver.set_key(GEN_KEY)
    n_g = int(rpc("eth_getTransactionCount", ["0x" + GEN_ADDR, "latest"]), 16)
    tx = driver.sign_tx(n_g, monkey, 0, bytes.fromhex(data[2:]), sk=gen_sk)
    h = driver.send(tx)
    time.sleep(4)
    print("   pull tx", h[:18])
    print("   gen account token", bal(erc, GEN_ADDR), "| pool token", bal(erc, POOL))

    # 4. the wrap through the wrapper: transferFrom = the TransferFrom of the InternalTx
    print("== the wrap (TransferFrom at the InternalTx) and the inner delegatecall")
    driver.set_key(GEN_KEY)
    call(erc, "0x" + sel("approve(address,uint256)") + "0" * 24 + wrapper[2:] + w(100))
    time.sleep(2)
    call(wrapper, "0x" + sel("wrap(uint256)") + w(100))
    time.sleep(2)
    print("   wrapped(gen)", int(rpc("eth_call", [{"to": wrapper, "data": "0x" + sel("getWrapped(address)")
          + "0" * 24 + GEN_ADDR}, "latest"]), 16))
    # the setter through the inner via delegatecall - called by the wrapper's
    # owner (the delegatecall keeps the caller: the inner's require(msg.sender
    # == owner) must see the owner)
    driver.set_key(foundation)
    call(wrapper, "0x" + sel("setThroughInner(address,uint256)") + "0" * 24 + GEN_ADDR + w(100))
    time.sleep(2)
    print("   inner delegatecall amount(gen)", int(rpc("eth_call", [{"to": wrapper, "data": "0x" + sel("innerAmount(address)")
          + "0" * 24 + GEN_ADDR}, "latest"]), 16))

    # 5. the shasta hop: the gen funded account on chainB, then merged back
    print("== the shasta hop (chainB", chain_b, ")")
    try:
        h_b = int(json.loads(os.popen("curl -s -m 5 -X POST -H 'Content-Type: application/json' "
                                      "-d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_blockNumber\",\"params\":[]}' "
                                      + chain_b).read()).get("result", "0x0"), 16)
        print("   chainB height", h_b)
    except Exception as exc:
        print("   chainB unreachable:", exc)

    out = {"wrapper": wrapper, "inner": inner, "token": erc, "router": monkey,
           "gen": "0x" + GEN_ADDR, "wrap_amount": WRAP_AMOUNT,
           "gen_token": bal(erc, GEN_ADDR), "pool_token": bal(erc, POOL),
           "txs": {"pull": h}}
    json.dump(out, open("/tmp/internal-route.json", "w"), indent=1)
    print("   saved /tmp/internal-route.json")


if __name__ == "__main__":
    main()
