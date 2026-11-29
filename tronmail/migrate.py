#!/usr/bin/env python3
"""The migration batch of the flow, in ONE block.

  * the SR (owner #2 of the multisig, the witness) fires the trigger into the mock
  * the GEN account adds the router's busy noise
  * the GEN account pulls the migrated token to both destinations through the
    router's hidden dispatch (batchTransferFrom, selector 0x1129361d)

    JUSTITIA_RPC=http://127.0.0.1:47769 python3 migrate.py
"""
import json, os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import driver
from driver import rpc, call, sel, w, sign_tx, send, batch_input
from ecdsa import SigningKey, SECP256k1

TYX5 = "0xf75a371476c5e6822adf2deef66ca473eecc52d2"
TWSBX = "0xe54b5010a1d1a1493000231e238ea69d895fe055"
GEN_KEY = "45a915e4d060149eb4365960e6a7a45f334393093061116b197e3240065ff2d8"
GEN_ADDR = "0xa94f5374fce5edbc8e2a8697c15331677e6ebf0b"


def main():
    port = os.environ.get("JUSTITIA_RPC", "http://127.0.0.1:47768").rsplit(":", 1)[-1]
    A = json.load(open(os.path.expanduser("~/.justitia/addresses-%s.json" % port)))
    erc, monkey, trig = A["ERC20"], A["BusyRouter"], A["MainnetTrigger"]
    print("== migration on", port)
    print("   token", erc, "| router", monkey, "| trigger", trig)

    foundation = open(os.path.expanduser("~/.justitia/foundation.key")).read().strip()
    sr_key = open(os.path.expanduser("~/.justitia/sr.key")).read().strip()
    sr_addr = driver.set_key(sr_key) and driver.FROM
    driver.set_key(foundation)
    sr_sk = SigningKey.from_string(bytes.fromhex(sr_key), curve=SECP256k1)
    gen_sk = SigningKey.from_string(bytes.fromhex(GEN_KEY), curve=SECP256k1)

    # the two pool accounts (the famous test keys 2 and 3)
    K2 = SigningKey.from_string(bytes.fromhex("02" * 32), curve=SECP256k1)
    K3 = SigningKey.from_string(bytes.fromhex("03" * 32), curve=SECP256k1)
    s2 = driver.set_key("02" * 32) and driver.FROM      # bare hex (driver.call prefixes it)
    s3 = driver.set_key("03" * 32) and driver.FROM
    driver.set_key(foundation)

    def token_balance(who):
        data = "0x" + sel("balanceOf(address)") + "0" * 24 + who[2:]
        return int(rpc("eth_call", [{"to": erc, "data": data}, "latest"]), 16)

    def wait_token(who, want, tries=30):
        for _ in range(tries):
            v = token_balance(who)
            if v >= want:
                return v
            time.sleep(1)
        return token_balance(who)

    print("== 1. the pool accounts approve the router and receive the token")
    for sk, frm in ((K2, s2), (K3, s3)):
        call(erc, "0x" + sel("approve(address,uint256)") + "0" * 24 + monkey[2:] + w(2 ** 200)[2:], sk=sk, frm=frm)
    for who, amount in ((s2, 500), (s3, 400)):
        before = token_balance(who)
        call(erc, "0x" + sel("transfer(address,uint256)") + "0" * 24 + who[2:] + w(amount)[2:])
        print("   %s token %d -> %d" % (who[:10], before, wait_token(who, before + amount)))
    for who, label in ((s2, "s2"), (s3, "s3")):
        print("   %s token balance %d" % (label, token_balance(who)))

    print("== 2. the batch - ONE block (trigger -> mock, busy noise, 2 pulls)")
    sr_nonce = int(rpc("eth_getTransactionCount", ["0x" + sr_addr, "latest"]), 16)
    raws = [sign_tx(sr_nonce, trig, 0, bytes.fromhex(sel("fire(uint256)") + w(4052739537881)[2:]), sk=sr_sk)]
    nonce = int(rpc("eth_getTransactionCount", [GEN_ADDR, "latest"]), 16)
    raws.append(sign_tx(nonce, monkey, 0, bytes.fromhex(sel("busy(uint256)") + w(2)[2:]), sk=gen_sk))
    nonce += 1
    for to, amts in ((TYX5, [100, 50]), (TWSBX, [150, 100])):
        data = batch_input([erc[2:], erc[2:]], [s2[2:], s3[2:]], amts, to[2:])
        raws.append(sign_tx(nonce, monkey, 0, bytes.fromhex(data[2:]), sk=gen_sk))
        nonce += 1
    hashes = [send(r) for r in raws]
    time.sleep(6)
    blocks = set()
    for h in hashes:
        r = rpc("eth_getTransactionReceipt", [h])
        if r:
            blocks.add(int(r["blockNumber"], 16))
            print("   tx %s block %s" % (h[:14], int(r["blockNumber"], 16)))
    print("   one block:", len(blocks) == 1, blocks)
    for who, label in ((TYX5, "TYX5"), (TWSBX, "TWSBX")):
        print("   %s migrated token %d" % (label, wait_token(who, 1)))


if __name__ == "__main__":
    main()
