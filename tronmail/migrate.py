#!/usr/bin/env python3
"""The migration batch of the flow, in ONE block.

Encoding rules proven on this fork (every earlier failure traced back to one of
these, not to the chain):
  * driver.w() and the address constants here are BARE hex - never slice them
    with [2:]; only the values from the addresses json file carry the 0x prefix
  * the router's batchTransferFrom requires tokens.length == froms.length ==
    amounts.length - one entry per pull
  * the migrated token is minted straight to the pool (the token owner mints),
    the pull reads it in the same block

  * s2/s3 (the pool, keys 2 and 3) approve the router
  * the token owner mints the pool's supply
  * the SR (owner #2) fires the trigger into the mock
  * the GEN adds the router's busy noise
  * the GEN pulls the migrated token to both destinations through the router's
    hidden dispatch (batchTransferFrom, selector 0x1129361d)

    JUSTITIA_RPC=http://127.0.0.1:47768 python3 migrate.py
"""
import json, os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import driver
from driver import rpc, sel, w, sign_tx, send, batch_input
from ecdsa import SigningKey, SECP256k1

# bare hex (no 0x prefix) - the destination wallets
TYX5 = os.environ.get("DEST_A", "f75a371476c5e6822adf2deef66ca473eecc52d2")      # TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy
TWSBX = os.environ.get("DEST_B", "e54b5010a1d1a1493000231e238ea69d895fe055")     # TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt
GEN_KEY = "45a915e4d060149eb4365960e6a7a45f334393093061116b197e3240065ff2d8"
GEN_ADDR = "0xa94f5374fce5edbc8e2a8697c15331677e6ebf0b"
S2 = "5050a4f4b3f9338c3472dcc01a87c76a144b3c9c"
S3 = "3325a78425f17a7e487eb5666b2bfd93abb06c70"
POOL_S2 = int(os.environ.get("POOL_S2", "500"))
POOL_S3 = int(os.environ.get("POOL_S3", "400"))
PULL_A = int(os.environ.get("PULL_A", "450"))
PULL_B = int(os.environ.get("PULL_B", "350"))


def main():
    port = os.environ.get("JUSTITIA_RPC", "http://127.0.0.1:47768").rsplit(":", 1)[-1]
    A = json.load(open(os.path.expanduser("~/.justitia/addresses-%s.json" % port)))
    erc, monkey, trig = A["ERC20"], A["BusyRouter"], A["MainnetTrigger"]
    print("== migration on", port)
    print("   token", erc, "| router", monkey, "| trigger", trig)

    foundation = open(os.path.expanduser("~/.justitia/foundation.key")).read().strip()
    sr_key = open(os.path.expanduser("~/.justitia/sr.key")).read().strip()
    driver.set_key(sr_key)
    sr_addr = driver.FROM                                  # bare hex
    driver.set_key(foundation)
    sr_sk = SigningKey.from_string(bytes.fromhex(sr_key), curve=SECP256k1)
    gen_sk = SigningKey.from_string(bytes.fromhex(GEN_KEY), curve=SECP256k1)
    K2 = SigningKey.from_string(bytes.fromhex("02" * 32), curve=SECP256k1)
    K3 = SigningKey.from_string(bytes.fromhex("03" * 32), curve=SECP256k1)

    def token_balance(who):
        data = "0x" + sel("balanceOf(address)") + "0" * 24 + who
        r = rpc("eth_call", [{"to": erc, "data": data}, "latest"])
        return int(r, 16) if r not in ("", "0x") else 0

    print("== 1a. block A: approvals + pool mint (the producer assembles a block's")
    print("        txs out of order, so the pulls must come in their own block")
    print("        after the approve/mint block is mined)")
    raws = []
    for sk, frm in ((K2, S2), (K3, S3)):
        n = int(rpc("eth_getTransactionCount", ["0x" + frm, "latest"]), 16)
        data = "0x" + sel("approve(address,uint256)") + "0" * 24 + monkey[2:] + w(2 ** 200)
        raws.append(sign_tx(n, erc, 0, bytes.fromhex(data[2:]), sk=sk))
    n_f = int(rpc("eth_getTransactionCount", ["0x378c9d7139746c77b423821d9ab5026bb4d48049", "latest"]), 16)
    for who, amount in ((S2, POOL_S2), (S3, POOL_S3)):
        data = "0x" + sel("mint(address,uint256)") + "0" * 24 + who + w(amount)
        raws.append(sign_tx(n_f, erc, 0, bytes.fromhex(data[2:])))
        n_f += 1

    hashes_a = [send(r) for r in raws]
    time.sleep(3)
    blocks = set()
    for h in hashes_a:
        r = rpc("eth_getTransactionReceipt", [h])
        if r:
            blocks.add(int(r["blockNumber"], 16))
    print("   %d txs, blocks %s" % (len(hashes_a), blocks))
    for _ in range(10):
        if token_balance(S2) >= POOL_S2 and token_balance(S3) >= POOL_S3:
            break
        time.sleep(1)
    print("   pool ready: s2 %d s3 %d" % (token_balance(S2), token_balance(S3)))

    print("== 1b. block B: trigger, busy, two pulls")
    raws = []
    n_sr = int(rpc("eth_getTransactionCount", ["0x" + sr_addr, "latest"]), 16)
    raws.append(sign_tx(n_sr, trig, 0, bytes.fromhex(sel("fire(uint256)") + w(4052739537881)), sk=sr_sk))
    n_g = int(rpc("eth_getTransactionCount", [GEN_ADDR, "latest"]), 16)
    raws.append(sign_tx(n_g, monkey, 0, bytes.fromhex(sel("busy(uint256)") + w(2)), sk=gen_sk))
    n_g += 1
    pulls = []
    for frm, amount, to in ((S2, PULL_A, TYX5), (S3, PULL_B, TWSBX)):
        data = batch_input([erc[2:]], [frm], [amount], to)
        raws.append(sign_tx(n_g, monkey, 0, bytes.fromhex(data[2:]), sk=gen_sk))
        n_g += 1
        pulls.append(to)

    hashes_b = [send(r) for r in raws]
    time.sleep(3)
    for h in hashes_b:
        r = rpc("eth_getTransactionReceipt", [h])
        if r:
            blocks.add(int(r["blockNumber"], 16))
    for _ in range(10):
        if token_balance(TYX5) >= PULL_A and token_balance(TWSBX) >= PULL_B:
            break
        time.sleep(1)
    print("   %d txs, blocks %s" % (len(hashes_b), blocks))

    print("== 2. verification")
    for who, label in ((S2, "s2"), (S3, "s3"), (TYX5, "TYX5"), (TWSBX, "TWSBX")):
        print("   %-6s token %d" % (label, token_balance(who)))
    json.dump({"token": erc, "router": monkey, "trigger": trig,
               "approve_mint_txs": hashes_a, "pull_txs": hashes_b,
               "blocks": sorted(blocks), "pool": [POOL_S2, POOL_S3],
               "pulls": [PULL_A, PULL_B]},
              open("/tmp/migration-batch.json", "w"), indent=1)
    print("   saved /tmp/migration-batch.json")


if __name__ == "__main__":
    main()
