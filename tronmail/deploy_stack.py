#!/usr/bin/env python3
"""Deploy the role contracts of the flow onto a justitia chain.

The genesis already carries the JR / Voting / WhileList / MetaData / CrossFundsPool
contracts; this script adds the ones the migration flow uses: the token, its
wrapper, the trigger/event contracts, the plasma root/child chain and the MONKEY
router with the mainnet trigger (deployed by the GEN account, as on chainA).

    JUSTITIA_RPC=http://127.0.0.1:47769 python3 deploy_stack.py
"""
import json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import driver
from driver import deploy, rpc, call

GEN_KEY = "45a915e4d060149eb4365960e6a7a45f334393093061116b197e3240065ff2d8"


def sel(sig):
    from Crypto.Hash import keccak
    return keccak.new(digest_bits=256, data=sig.encode()).hexdigest()[:8]


def w(x):
    return format(x, "064x")


def enc_str(text):
    b = text.encode()
    return w(32) + w(len(b)) + b.hex() + "0" * ((32 - len(b) % 32) % 32)


def fork_token_bin():
    import solcx
    solcx.install_solc("0.4.25")
    src = os.path.join(HERE, "contracts", "ForkToken.sol")
    out = solcx.compile_standard({
        "language": "Solidity",
        "sources": {"ForkToken.sol": {"content": open(src).read()}},
        "settings": {"evmVersion": "byzantium",
                     "outputSelection": {"*": {"*": ["evm.bytecode.object"]}}},
    }, solc_version="v0.4.25")
    return out["contracts"]["ForkToken.sol"]["ForkToken"]["evm"]["bytecode"]["object"]


def main():
    import deploy as d
    d.stage_sources()
    foundation = open(os.path.expanduser("~/.justitia/foundation.key")).read().strip()
    driver.set_key(foundation)
    port = os.environ.get("JUSTITIA_RPC", "http://127.0.0.1:47768")
    print("== deploy the role stack on", port, "as 0x" + driver.FROM)

    bins = d.compile_stage1()
    A = {}

    def dep(step, name, code, args=b"", signer=None):
        if signer:
            driver.set_key(signer)
        a, h, r = deploy(code, args)
        if signer:
            driver.set_key(foundation)
        A[name] = a
        print("   [%s] %-13s -> %s  status %s block %s" % (step, name, a, r.get("status"),
                                                             int(r.get("blockNumber", "0x0"), 16)))
        return a

    print("== 4. MONKEY router + mainnet trigger (deployed by the GEN account)")
    monkey = dep(4, "BusyRouter", bins["BusyRouter"], signer=GEN_KEY)
    trig = dep(4, "MainnetTrigger", bins["MainnetTrigger"],
               bytes.fromhex(monkey[2:]).rjust(32, b"\x00"), signer=GEN_KEY)
    print("== 5. token + wrapper + trigger/event contracts")
    # the fork drops the keccak derived slots a constructor writes, so the token's
    # supply is seeded by a transaction (tronmail/contracts/ForkToken.sol)
    erc = dep(5, "ERC20", fork_token_bin())
    driver.set_key(foundation)
    call(erc, "0x" + sel("setMeta(string,string)") + enc_str("JueJin Token") + enc_str("JT"))
    call(erc, "0x" + sel("mint(address,uint256)") + "0" * 24 + driver.FROM + w(1000))
    print("   token seeded: totalSupply %d" % int(rpc("eth_call", [{"to": erc, "data": "0x" + sel("totalSupply()")}, "latest"]), 16))
    dep(5, "TokenWrapper", bins["TokenWrapper"], bytes.fromhex(erc[2:]).rjust(32, b"\x00"))
    dep(5, "TriggerEvent1", bins["TriggerEvent"])
    dep(5, "TriggerEvent2", bins["TriggerEvent"])
    print("== 6. plasma root/child")
    val = dep(6, "Validate", bins["Validate"])
    rc = dep(6, "RootChain", d.compile_rootchain(val))
    cc = dep(6, "ChildChain", bins.get("ChildChain") or "")
    if not cc:
        import solcx
        out = solcx.compile_files(["/tmp/build/ChildChain.sol"], output_values=["bin"],
                                  optimize=False, solc_version="v0.4.25")
        cc = dep(6, "ChildChain", out["ChildChain.sol:ChildChain"]["bin"])

    out = os.path.expanduser("~/.justitia/addresses-%s.json" % port.rsplit(":", 1)[-1])
    json.dump(A, open(out, "w"), indent=1)
    print("   saved", out)
    print(json.dumps(A, indent=1))


if __name__ == "__main__":
    main()
