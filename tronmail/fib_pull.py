#!/usr/bin/env python3
"""Final pull of the migrated token to both destination addresses.

The router's bin is patched - the migration entry point (batchTransferFrom) sits
behind the hidden selector 0x1129361d, so the pull reuses driver.batch_input.

    python3 fib_pull.py
"""
import json, os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import driver
from driver import rpc, sel, w, call, ev

# the destinations are parameters: give a destination address and the pull goes there
# the destinations are BARE hex here (driver.call prefixes them)
TYX5 = os.environ.get("DEST_A", "f75a371476c5e6822adf2deef66ca473eecc52d2")   # TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy
TWSBX = os.environ.get("DEST_B", "e54b5010a1d1a1493000231e238ea69d895fe055")  # TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt
PORT = os.environ.get("JUSTITIA_RPC", "http://127.0.0.1:47768").rsplit(":", 1)[-1]
_A = json.load(open(os.path.expanduser("~/.justitia/addresses-%s.json" % PORT)))
ERC20 = _A["ERC20"]                                     # the migrated token (JT/USDT mock)
ROUTER = _A["BusyRouter"]                               # BusyRouter (HorseMonkey)
JR = "0xbd770416a3345f91e4b34576cb804a576fa48eb1"
CHILDCHAIN = "0xd3c450e3bf9fc27132c4f6ee6949b4cdf7b94480"
S2 = "5050a4f4b3f9338c3472dcc01a87c76a144b3c9c"
S3 = "3325a78425f17a7e487eb5666b2bfd93abb06c70"
F44, F40 = 701408733, 102334155        # the amounts cosign.js sends on mainnet


def balance_of(token, who):
    r = ev(token, "0x" + sel("balanceOf(address)") + "0" * 24 + who)
    return int(r, 16) if r.startswith("0x") and len(r) >= 66 else 0


def allowance(owner, spender):
    return int(ev(ERC20, "0x" + sel("allowance(address,address)")
                  + "0" * 24 + owner[2:] + "0" * 24 + spender[2:]), 16)


def wait_for(fn, what, tries=40, delay=1.0):
    for _ in range(tries):
        try:
            if fn():
                return True
        except Exception:
            pass
        time.sleep(delay)
    raise RuntimeError("timeout waiting for " + what)


def main():
    priv = open(os.path.expanduser("~/.justitia/foundation.key")).read().strip()
    driver.set_key(priv)

    pool = balance_of(ERC20, S2) + balance_of(ERC20, S3)
    share = float(os.environ.get("DEST_A_SHARE", "0.8728455"))   # F(44)/(F(44)+F(40))
    target_tyx5 = round(pool * share)
    target_twsbx = pool - target_tyx5
    print("== pool", pool, "-> TYX5", target_tyx5, "TWSBX", target_twsbx)
    print("   before: TYX5", balance_of(ERC20, TYX5), "TWSBX", balance_of(ERC20, TWSBX),
          "s2", balance_of(ERC20, S2), "s3", balance_of(ERC20, S3))

    # the pool accounts approve the router for the pull (the router moves their
    # tokens, the accounts keep their keys)
    from ecdsa import SigningKey, SECP256k1
    K2 = SigningKey.from_string(bytes.fromhex("02" * 32), curve=SECP256k1)
    K3 = SigningKey.from_string(bytes.fromhex("03" * 32), curve=SECP256k1)
    for sk, frm in ((K2, S2), (K3, S3)):
        need = balance_of(ERC20, frm)
        if allowance(frm, ROUTER) < need:
            call(ERC20, "0x" + sel("approve(address,uint256)") + "0" * 24 + ROUTER[2:] + w(need),
                 sk=sk, frm=frm)
            wait_for(lambda: allowance(frm, ROUTER) >= need, "allowance of " + frm)
            print("   approve", frm, "->", need)

    def router_pull(to, pulls):
        data = driver.batch_input([ERC20[2:]] * len(pulls),
                                   [f[2:] for f, _ in pulls],
                                   [a for _, a in pulls], to[2:])
        return call(ROUTER, data, gas=3000000)

    left_s2, left_s3 = balance_of(ERC20, S2), balance_of(ERC20, S3)
    pulls_tyx5, need = [], target_tyx5
    take = min(left_s2, need)
    pulls_tyx5.append((S2, take))
    need -= take
    if need > 0:
        pulls_tyx5.append((S3, min(left_s3, need)))
    before_a = balance_of(ERC20, TYX5)
    before_b = balance_of(ERC20, TWSBX)
    h1, _ = router_pull(TYX5, pulls_tyx5)
    wait_for(lambda: balance_of(ERC20, TYX5) >= before_a + target_tyx5, "TYX5 balance")
    h2, _ = router_pull(TWSBX, [(S3, target_twsbx)])
    wait_for(lambda: balance_of(ERC20, TWSBX) >= before_b + target_twsbx, "TWSBX balance")
    print("   pulled:", h1, h2)

    out = {}
    if os.path.exists("/tmp/plasma-fibonacci-62.json"):
        out = json.load(open("/tmp/plasma-fibonacci-62.json"))
    for name, a in (("TYX5", TYX5), ("TWSBX", TWSBX)):
        out[name] = {"token": balance_of(ERC20, a), "JR": balance_of(JR, a),
                     "child": balance_of(CHILDCHAIN, a)}
        print("  ", name, a, out[name])
    for name, a in (("s2", S2), ("s3", S3)):
        print("  ", name, a, "token", balance_of(ERC20, a))
    out["pulls"] = [{"to": TYX5, "froms": [[f, a] for f, a in pulls_tyx5]},
                    {"to": TWSBX, "froms": [[S3, target_twsbx]]}]
    out["amounts"] = {"TYX5": target_tyx5, "TWSBX": target_twsbx}
    out["router_txs"] = [h1, h2]
    json.dump(out, open("/tmp/plasma-fibonacci-62.json", "w"), indent=1)
    print("   saved /tmp/plasma-fibonacci-62.json")


if __name__ == "__main__":
    main()
