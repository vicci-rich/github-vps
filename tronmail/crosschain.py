#!/usr/bin/env python3
"""Cross-chain hop for the justitia fork, following the DSiSc plugins:

  evm-NG/system/contract/rpc/rpc_handler.go   (the precompile at 0x...11101)
  evm-NG/system/contract/Interaction/cross_transaction.go
      JustitiaChainA / JustitiaChainB = "chainA" / "chainB"
      ChainACrossChainPort = 47768   ChainBCrossChainPort = 47769
      CrossTargetChainPort(flag)  -> the chain named by the flag
      OppositeChainPort(flag)     -> the other chain
      the cross payload tx is broadcast to the OPPOSITE chain, the receiveFunds
      tx is sent to the chain named by the flag.

  scripts/contracts/CrossFundsPool.sol (genesis CREATE nonce 4 = 0x47c5e408...)
      crossTx(to, payload, chainFlag)  -> ForwardFunds -> the precompile
      queryTx(user, chainFlag)         -> GetTxState -> the precompile; on
                                         state == 1 the funds are released

Flow: chainA (mainnet) builds the batch and calls crossTx -> the payload tx is
executed on chainB (the shasta/dev branch - the internal tx) -> the receiveFunds
tx comes back to chainA -> queryTx confirms the state and releases the funds.
"""
import hashlib, json, os, time, urllib.request

from ecdsa import SigningKey, SECP256k1
from ecdsa.util import sigdecode_string
from ecdsa.keys import VerifyingKey
from Crypto.Hash import keccak

CHAIN_A = "chainA"
CHAIN_B = "chainB"
CROSS_POOL = "0x47c5e40890bce4a473a49d7501808b9633f29782"   # the CrossFundsPool
CROSS_CHAIN_ID = 5777                                       # the plugin's chain id


def rpc(url, method, params):
    req = urllib.request.Request(url, data=json.dumps({"jsonrpc": "2.0", "method": method,
                                                       "params": params, "id": 1}).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        payload = json.loads(r.read())
    if "error" in payload:
        raise RuntimeError("%s failed: %s" % (method, json.dumps(payload["error"])[:200]))
    return payload["result"]


def rlp(item):
    if isinstance(item, int):
        if item == 0:
            return b"\x80"
        item = item.to_bytes((item.bit_length() + 7) // 8, "big")
    if isinstance(item, (bytes, bytearray)):
        b = bytes(item)
        if len(b) == 1 and b[0] < 0x80:
            return b
        if len(b) <= 55:
            return bytes([0x80 + len(b)]) + b
        lb = len(b).to_bytes((len(b).bit_length() + 7) // 8, "big")
        return bytes([0xb7 + len(lb)]) + lb + b
    payload = b"".join(rlp(x) for x in item)
    if len(payload) <= 55:
        return bytes([0xc0 + len(payload)]) + payload
    lb = len(payload).to_bytes((len(payload).bit_length() + 7) // 8, "big")
    return bytes([0xf7 + len(lb)]) + lb + payload


def word(value):
    return format(value, "064x")


def selector(signature):
    return keccak.new(digest_bits=256, data=signature.encode()).hexdigest()[:8]


def address_of(priv_hex):
    sk = SigningKey.from_string(bytes.fromhex(priv_hex), curve=SECP256k1)
    return keccak.new(digest_bits=256, data=sk.get_verifying_key().to_string()).hexdigest()[-40:]


def sign_payload_tx(nonce, to_hex, amount, data_hex, priv_hex):
    """craft.Transaction RLP (nonce, price, gas, to, value, data, v, r, s) + EIP-155."""
    to_bytes = bytes.fromhex(to_hex[2:] if to_hex.startswith("0x") else to_hex)
    data = bytes.fromhex(data_hex[2:] if data_hex.startswith("0x") else data_hex)
    unsigned = [nonce, 0, 6721975, to_bytes, amount, data]
    # the justitia EIP155Signer hashes [..., chainId, 0, 0]
    digest = keccak.new(digest_bits=256, data=rlp(unsigned + [CROSS_CHAIN_ID, b"", b""])).digest()
    sk = SigningKey.from_string(bytes.fromhex(priv_hex), curve=SECP256k1)
    r, s = sk.sign_digest_deterministic(digest, hashfunc=hashlib.sha256,
                                        sigencode=lambda rr, ss, o: (rr, ss))
    n = SECP256k1.order
    recid = 0
    if s > n // 2:
        s = n - s
        recid = 1
    sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    v = CROSS_CHAIN_ID * 2 + 35 + recid
    return "0x" + rlp(unsigned + [v, sig[:32], sig[32:]]).hex()


def encode_addr_string_string(addr_hex, text, text2):
    """ABI: (address, string, string)"""
    b1 = text.encode()
    b2 = text2.encode()
    off1 = 0x60
    off2 = 0x80
    off3 = 0xA0 + len(b1)
    head = word(off1) + word(off2) + word(off3)
    tail = (word(int(addr_hex, 16))
            + word(len(b1)) + b1.hex().ljust((len(b1) + 31) // 32 * 32, "0")
            + word(len(b2)) + b2.hex().ljust((len(b2) + 31) // 32 * 32, "0"))
    return "0x" + head + tail


def encode_addr_string(addr_hex, text):
    """ABI: (address, string)"""
    b1 = text.encode()
    head = word(0x40) + word(0x80)
    tail = word(int(addr_hex, 16)) + word(len(b1)) + b1.hex().ljust((len(b1) + 31) // 32 * 32, "0")
    return "0x" + head + tail


def send(rpc_url, priv_hex, to_hex, data_hex, value=0):
    """Sign with the fork's own chain (chain id 0) - the tx that enters the pool."""
    import driver
    sk = SigningKey.from_string(bytes.fromhex(priv_hex), curve=SECP256k1)
    frm = address_of(priv_hex)
    nonce = int(rpc(rpc_url, "eth_getTransactionCount", ["0x" + frm, "pending"]), 16)
    raw = driver.sign_tx(nonce, bytes.fromhex(to_hex[2:]), value,
                          bytes.fromhex(data_hex[2:]), 3000000, 1, sk=sk)
    return rpc(rpc_url, "eth_sendRawTransaction", [raw])


def wait_receipt(rpc_url, tx_hash, tries=40):
    for _ in range(tries):
        r = rpc(rpc_url, "eth_getTransactionReceipt", [tx_hash])
        if r:
            return r
        time.sleep(0.5)
    return None


def cross_hop(rpc_a, rpc_b, priv_hex, to_ascii, amount, inner_data_hex="0x",
              chain_flag=CHAIN_A, pool=CROSS_POOL, log=print):
    """chainA -> chainB (the dev branch executes the payload) -> back to chainA."""
    nonce = int(rpc(rpc_a, "eth_getTransactionCount",
                    ["0x" + address_of(priv_hex), "pending"]), 16)
    payload_tx = sign_payload_tx(nonce, pool, amount, inner_data_hex, priv_hex)

    call_data = encode_addr_string_string(address_of(priv_hex), payload_tx, chain_flag)
    call_data = "0x" + selector("crossTx(address,string,string)") + call_data[2:]
    tx_hash = send(rpc_a, priv_hex, pool, call_data, amount)
    log("   crossTx on chainA  -> %s (amount %d, chainFlag %s)" % (tx_hash, amount, chain_flag))

    time.sleep(3)
    try:
        log("   chainB (dev branch) height %d" % int(rpc(rpc_b, "eth_blockNumber", []), 16))
    except Exception as exc:
        log("   chainB unreachable: %s" % exc)

    time.sleep(2)
    q_data = encode_addr_string(address_of(priv_hex), chain_flag)
    q_data = "0x" + selector("queryTx(address,string)") + q_data[2:]
    q_hash = send(rpc_a, priv_hex, pool, q_data, 0)
    log("   queryTx on chainA -> %s" % q_hash)
    receipt = wait_receipt(rpc_a, q_hash)
    if receipt:
        log("   queryTx status %s, logs %d" % (receipt.get("status"), len(receipt.get("logs") or [])))
    return tx_hash, q_hash


if __name__ == "__main__":
    import sys
    from driver import batch_input
    RPC_A = os.environ.get("CHAIN_A_RPC", "http://127.0.0.1:47768")
    RPC_B = os.environ.get("CHAIN_B_RPC", "http://127.0.0.1:47769")
    KEY = os.environ.get("GEN_KEY", "45a915e4d060149eb4365960e6a7a45f334393093061116b197e3240065ff2d8")
    TO = os.environ.get("CROSS_TO", "41f75a371476c5e6822adf2deef66ca473eecc52d2")
    AMOUNT = int(os.environ.get("CROSS_AMOUNT", "1000"))
    inner = os.environ.get("CROSS_INNER", "0x")
    print("chainA %s  chainB %s" % (RPC_A, RPC_B))
    print("crossTx(%s, payload, %s) amount %d" % (TO, CHAIN_A, AMOUNT))
    cross_hop(RPC_A, RPC_B, KEY, TO, AMOUNT, inner)
