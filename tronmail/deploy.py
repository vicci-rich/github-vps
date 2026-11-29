#!/usr/bin/env python3
"""Clean, ordered deployment of the whole stack on the justitia fork/testnet.

Order (each step depends on the previous):
  0  fresh HORSE foundation key -> genesis account, funded (10^12)
  1  genesis: system contracts (JR / Voting / WhiteList / MetaData) at the
     zero-coinbase CREATE nonces 0..3
  2  HORSE asset issued by the foundation (huge supply; TRC10 analogue)
  3  SR proposal: JR pledge + vote -> MainNetOnlineEvent (pledge >= 1000)
  4  MONKEY router (hidden selector 0x1129361d) + mainnet-style trigger into the mock
  5  token wrapper (TAUV analogue) + trigger/event contracts (TNvi/TSAC analogues)
  6  plasma root/child chain (Validate -> RootChain -> ChildChain)
  7  migration: ONE block = trigger->mock + busy noise + batch pull to both destinations
  8  plasma: deposit F(30) -> exit queue (+2 weeks) -> child credits to both destinations
  9  action KV ingest (bds/eos model) + validation
"""
import json, os, shutil, subprocess, sys, time, base64
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

WS = "/workspaces/github-vps/workspace"
PLASMA = f"{WS}/plasma/contracts"
HERE = os.path.dirname(os.path.abspath(__file__))
HOME = os.path.expanduser("~")
GENESIS = f"{HOME}/.justitia/genesis.json"
NODE_GENESIS = f"{WS}/justitia-1/config/genesis.json"   # the node reads its genesis from its cwd
NODE_BIN = f"{HOME}/.justitia/bin/justitia-node"
STATE, DATA = f"{HOME}/.justitia/state", f"{HOME}/.justitia/data"
# canonical fork foundation (user-supplied): TF2vciEfCzK81qggZ4AUsxUsnx4JyESaLe
FOUNDATION_KEY = "89e721293d89eb5e496f2c0fd2ff5813d2ceec76857d655da0e82644eba7f10f"
# justitia's own genesis account (DSiSc/wallet DefaultTestKey, the account bench.go
# signs from, TRON counterpart TRQSE9QS68tRXoYmC2WwDdW6NycnCZvZHD) - this is the
# GEN account: the mainnet "gen exchange account" (TNvi) analogue that owns the router
GEN_KEY = "45a915e4d060149eb4365960e6a7a45f334393093061116b197e3240065ff2d8"
GEN_ADDR = "a94f5374fce5edbc8e2a8697c15331677e6ebf0b"
TYX5 = "f75a371476c5e6822adf2deef66ca473eecc52d2"   # TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy
TWSBX = "e54b5010a1d1a1493000231e238ea69d895fe055"  # TWsbxowDR7WJamz6a2c6tJS6r9FxK2jBt

def dynamic_bytes_uint_call(selector, code, salt):
    code_hex = code[2:] if code.startswith("0x") else code
    code_bytes = bytes.fromhex(code_hex)
    code_len = format(len(code_bytes), "064x")
    padded_len = (len(code_hex) + 63) // 64 * 64
    code_hex = code_hex.ljust(padded_len, "0")
    return "0x" + selector + format(64, "064x") + format(salt, "064x") + code_len + code_hex

def address_uint_bytes_uint_call(selector, address, amount, data, block_num):
    data_hex = data.hex()
    padded_len = (len(data_hex) + 63) // 64 * 64
    data_hex = data_hex.ljust(padded_len, "0")
    return ("0x" + selector + format(128, "064x") + "0" * 24 + address
            + format(amount, "064x") + format(128, "064x") + format(block_num, "064x")
            + format(len(data), "064x") + data_hex)

def sh(cmd):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True)

def stage_sources():
    """Stage the canonical sources - nothing new is written:
       plasma/contracts        -> ERC20 token, Validate/RootChain/ChildChain
       workspace/tronmail/contracts/HorseMonkey.sol -> GenAsset, BusyRouter (hidden
                                     selector 0x1129361d), MainnetTrigger
       tronmail/contracts/stack.sol -> TokenWrapper (+InnerContract), TriggerEvent
       justitia-1/scripts/contracts -> JR / Voting / WhiteList / MetaData / CrossFundsPool
                                        (pre-deployed in the node genesis)
    """
    os.makedirs("/tmp/build", exist_ok=True)
    for f in os.listdir("/tmp/build"):
        os.remove("/tmp/build/" + f)
    for f in os.listdir(PLASMA):
        if f.endswith(".sol"):
            shutil.copy(f"{PLASMA}/{f}", "/tmp/build/")
    shutil.copy(f"{WS}/tronmail/contracts/HorseMonkey.sol", "/tmp/build/")
    shutil.copy(f"{HERE}/contracts/stack.sol", "/tmp/build/")

def compile_stage1():
    import solcx
    files = ["/tmp/build/" + f for f in os.listdir("/tmp/build") if f.endswith(".sol") and f != "RootChain.sol"]
    out = solcx.compile_files(files, output_values=["bin"], optimize=False, solc_version="v0.4.25")
    bins = {}
    for k, v in out.items():
        n = k.split(":")[-1]
        if n in ("ERC20", "TokenWrapper", "InnerContract", "TriggerEvent",
                 "GenAsset", "BusyRouter", "MainnetTrigger", "Validate", "ChildChain"):
            b = v["bin"]
            if n == "BusyRouter":
                # the router's migration path is hidden behind the mainnet router's
                # selector 0x1129361d (patched in the bin, no VM escape)
                assert b.count("63fff840d6") == 1, "hidden dispatch entry not found"
                b = b.replace("63fff840d6", "631129361d")
            bins[n] = b
    return bins

def compile_rootchain(validate_addr):
    import solcx
    base = PLASMA + "/"
    sources = {base + f: {"content": open(base + f).read()} for f in os.listdir(base) if f.endswith(".sol")}
    std = {"language": "Solidity", "sources": sources,
           "settings": {"optimizer": {"enabled": False},
                        "libraries": {base + "Validate.sol": {"Validate": validate_addr}},
                        "outputSelection": {"*": {"*": ["evm.bytecode.object"]}}}}
    out = solcx.compile_standard(std, solc_version="v0.4.25")
    return out["contracts"][base + "RootChain.sol"]["RootChain"]["evm"]["bytecode"]["object"]

def compile_fibonacci():
    import solcx
    src = f"{HERE}/contracts/FibonacciPlasma.sol"
    solcx.install_solc("0.5.17")
    out = solcx.compile_files([src], output_values=["bin"], optimize=False, solc_version="v0.5.17")
    return {
        "FibonacciFactory": out[src + ":FibonacciFactory"]["bin"],
        "FibonacciPlasma": out[src + ":FibonacciPlasma"]["bin"],
    }

def fresh_foundation():
    """The canonical fork foundation - the user-supplied key (TF2vciEfCzK81qggZ4AUsxUsnx4JyESaLe)."""
    from ecdsa import SigningKey, SECP256k1
    from Crypto.Hash import keccak
    sk = SigningKey.from_string(bytes.fromhex(FOUNDATION_KEY), curve=SECP256k1)
    body = keccak.new(digest_bits=256, data=sk.get_verifying_key().to_string()).hexdigest()[-40:]
    return sk.to_string().hex(), body


def fresh_key():
    """A brand new key pair - used for the witness (owner #2) so it stays untraceable."""
    from ecdsa import SigningKey, SECP256k1
    from Crypto.Hash import keccak
    sk = SigningKey.generate(curve=SECP256k1)
    body = keccak.new(digest_bits=256, data=sk.get_verifying_key().to_string()).hexdigest()[-40:]
    return sk.to_string().hex(), body

def write_genesis(foundation_body, sr_body=None):
    g = json.load(open(NODE_GENESIS))
    g.setdefault("Block", {}).setdefault("Header", {})["chainId"] = 5777
    # drop previously written owner accounts, keep the 5 system contracts
    g["GenesisAccounts"] = [a for a in g["GenesisAccounts"]
                             if not (a.get("contract") is None and a.get("code") is None
                                     and a.get("balance") in (10**12, 10**9, 10**8))]
    # HORSE - the hidden treasury (owner #0): funds everything, proposes the witness
    g["GenesisAccounts"].append({"addr": "0x" + foundation_body, "balance": 10**12})
    # GEN - justitia's own genesis account, the mainnet "gen exchange account" (TNvi)
    # analogue: it owns the MONKEY router and the trigger, and co-signs the pull
    g["GenesisAccounts"].append({"addr": "0x" + GEN_ADDR, "balance": 10**9})
    if sr_body:
        # SR - the witness (owner #2), elected through the Voting contract
        g["GenesisAccounts"].append({"addr": "0x" + sr_body, "balance": 10**8})
    # the two JR holders that elect the witness (owner #3 / #4) - they need
    # balance for the gas of their voting / approve txs
    for voter in ("5050a4f4b3f9338c3472dcc01a87c76a144b3c9c",
                  "3325a78425f17a7e487eb5666b2bfd93abb06c70"):
        g["GenesisAccounts"].append({"addr": "0x" + voter, "balance": 10**8})
    for path in (GENESIS, NODE_GENESIS):
        json.dump(g, open(path, "w"), indent=1)

def restart_node():
    import signal
    out = subprocess.run(["ps", "-eo", "pid=,args="], capture_output=True, text=True)
    for line in out.stdout.splitlines():
        fields = line.strip().split(None, 1)
        if len(fields) == 2 and "justitia-node" in fields[1] and "ps -eo" not in fields[1] \
                and "/bin/bash" not in fields[1] and "python3" not in fields[1]:
            os.kill(int(fields[0]), signal.SIGTERM)
    time.sleep(2)
    for d in (STATE, DATA):
        shutil.rmtree(d, ignore_errors=True)
        os.makedirs(d, exist_ok=True)
    subprocess.Popen(f"cd {WS}/justitia-1 && setsid nohup {NODE_BIN} --log_level=1 > /tmp/justitia.out 2>&1 &", shell=True)
    import urllib.request
    for _ in range(60):
        try:
            urllib.request.urlopen("http://127.0.0.1:47768", timeout=2)
            time.sleep(1.5)
            return True
        except Exception:
            time.sleep(0.5)
    return False

def setup_fibonacci_plasma():
    import driver
    from driver import deploy, call, rpc, ev, sel, w, keccak, SigningKey, SECP256k1

    priv_file = "/tmp/foundation.key"
    if not os.path.exists(priv_file):
        raise RuntimeError("missing /tmp/foundation.key; run the staged deployment first")
    priv = open(priv_file).read().strip()
    os.environ["FOUNDATION_KEY"] = priv
    driver.set_key(priv)

    foundation = driver.FROM
    jr = "0xbd770416a3345f91e4b34576cb804a576fa48eb1"
    addresses = json.load(open("/tmp/addresses.json"))
    rc = addresses["RootChain"]
    cc = addresses["ChildChain"]

    bins = compile_fibonacci()
    factory, factory_hash, factory_receipt = deploy(bins["FibonacciFactory"])
    print("== 10. Fibonacci CREATE2 plasma game")
    print("   factory", factory, "status", factory_receipt["status"], "block", int(factory_receipt["blockNumber"], 16))

    game_bin = bins["FibonacciPlasma"]
    game_addresses = []
    for salt in range(1, 63):
        initcode = bytes.fromhex(game_bin[2:] if game_bin.startswith("0x") else game_bin)
        data = dynamic_bytes_uint_call(sel("deploy(bytes,uint256)"), "0x" + initcode.hex(), salt)
        computed = ev(factory, dynamic_bytes_uint_call(sel("computeAddress(bytes,uint256)"), "0x" + initcode.hex(), salt))
        game = "0x" + computed[-40:]
        tx, receipt = call(factory, data)
        if not receipt or receipt["status"] != "0x1":
            raise RuntimeError("CREATE2 deployment failed salt=%d tx=%s" % (salt, tx))
        try:
            code = rpc("eth_getCode", [game, "latest"])
        except (KeyError, RuntimeError):
            code = "0x"
        if not code or code == "0x":
            raise RuntimeError("CREATE2 address has no runtime code salt=%d address=%s" % (salt, game))
        game_addresses.append(game)
        print("   [%02d] CREATE2 -> %s status 0x1" % (salt, game))

    print("== 11. pledge + TWsbx child credit")
    call(jr, "0x" + sel("issueJR(address,uint256)") + "0" * 24 + TWSBX + w(62))
    call(jr, "0x" + sel("lockCount(address,uint256)") + "0" * 24 + TWSBX + w(62))
    reside = int(ev(jr, "0x" + sel("residePledge(address)") + "0" * 24 + TWSBX), 16)
    print("   JR residePledge TWsbx", reside)

    child_data = address_uint_bytes_uint_call(
        sel("depositChildChain(address,uint256,bytes,uint256)"),
        TWSBX, 62, b"plasma-fib-62", 62)
    call(cc, child_data)
    child_balance = int(ev(cc, "0x" + sel("balanceOf(address)") + "0" * 24 + TWSBX), 16)
    print("   ChildChain JT TWsbx", child_balance)

    print("== 12. 62 delegated Fibonacci calls")
    for salt, game in enumerate(game_addresses, 1):
        initialize_data = ("0x" + sel("initialize(address,uint256,uint256)")
                           + "0" * 24 + TWSBX + w(salt) + w(salt))
        tx, receipt = call(game, initialize_data)
        if not receipt or receipt["status"] != "0x1":
            raise RuntimeError("Fibonacci initialize failed salt=%d tx=%s" % (salt, tx))
        tx, receipt = call(game, "0x" + sel("delegateFibonacci()"))
        if not receipt or receipt["status"] != "0x1":
            raise RuntimeError("Fibonacci delegate failed salt=%d tx=%s" % (salt, tx))
    print("   delegate calls", len(game_addresses))

    print("== 13. two-week Plasma deposit exit")
    call(rc, "0x" + sel("deposit()"), value=62)
    call(rc, "0x" + sel("startDepositExit(uint256,address,uint256)")
         + w(10**9) + "0" * 64 + w(62), value=1234567890)
    q = ev(rc, "0x" + sel("getNextExit(address)") + "0" * 64)
    exitable_at = int(q[:64], 16)
    utxo_pos = int(q[64:128], 16)
    print("   exitableAt", exitable_at, "utxoPos", utxo_pos)

    route = ev(game_addresses[-1], "0x" + sel("route()"))
    delegate_calls = int(ev(game_addresses[-1], "0x" + sel("delegateCalls()")), 16)
    result = int(ev(game_addresses[-1], "0x" + sel("result()")), 16)
    print("   TWsbx route", "0x" + route[-40:])
    print("   Fibonacci 62 result", result, "delegateCalls", delegate_calls)

    json.dump({
        "factory": factory,
        "tw sbx": "0x" + TWSBX,
        "game_addresses": game_addresses,
        "jr_reside_pledge": reside,
        "child_balance": child_balance,
        "delegate_call_count": len(game_addresses),
        "exitable_at": exitable_at,
        "utxo_pos": utxo_pos,
        "foundation": "0x" + foundation,
    }, open("/tmp/plasma-fibonacci-62.json", "w"), indent=1)

def main():
    import driver
    from driver import (deploy, call, rpc, ev, sel, w, sign_tx, send, batch_input,
                         keccak, SigningKey, SECP256k1)
    print("== 0. HORSE treasury + GEN account (justitia genesis) + fresh SR witness")
    priv, body = fresh_foundation()
    sr_priv, sr_body = fresh_key()
    # keep the keys outside /tmp (tmp gets wiped): ~/.justitia/
    os.makedirs(os.path.expanduser("~/.justitia"), exist_ok=True)
    open(os.path.expanduser("~/.justitia/foundation.key"), "w").write(priv)
    open(os.path.expanduser("~/.justitia/sr.key"), "w").write(sr_priv)
    open(os.path.expanduser("~/.justitia/gen.key"), "w").write(GEN_KEY)
    os.environ["FOUNDATION_KEY"] = priv
    driver.set_key(priv)
    sr_sk = SigningKey.from_string(bytes.fromhex(sr_priv), curve=SECP256k1)
    gen_sk = SigningKey.from_string(bytes.fromhex(GEN_KEY), curve=SECP256k1)
    print("   HORSE 0x" + body)
    print("   GEN   0x" + GEN_ADDR, "(justitia genesis - mainnet gen exchange account)")
    print("   SR    0x" + sr_body)

    print("== 1. genesis + restart")
    write_genesis(body, sr_body)
    stage_sources(); bins = compile_stage1()
    print("   node up:", restart_node(), "height", rpc("eth_blockNumber", []),
          "foundation", int(rpc("eth_getBalance", ["0x" + body, "latest"]), 16),
          "sr", int(rpc("eth_getBalance", ["0x" + sr_body, "latest"]), 16))

    A = {}
    def dep(step, name, code, args=b"", signer=None):
        if signer:
            driver.set_key(signer)          # deploy from another owner
        a, h, r = deploy(code, args)
        if signer:
            driver.set_key(priv)
        A[name] = a
        print(f"   [{step}] {name:13s} -> {a} status {r['status']} block {int(r['blockNumber'],16)}")
        return a

    jr, vot = "0xbd770416a3345f91e4b34576cb804a576fa48eb1", "0x5a443704dd4b594b382c22a083e2bd3090a6fef3"
    K2 = SigningKey.from_string(bytes.fromhex("02" * 32), curve=SECP256k1)
    K3 = SigningKey.from_string(bytes.fromhex("03" * 32), curve=SECP256k1)
    s2 = keccak.new(digest_bits=256, data=K2.get_verifying_key().to_string()).hexdigest()[-40:]
    s3 = keccak.new(digest_bits=256, data=K3.get_verifying_key().to_string()).hexdigest()[-40:]

    print("== 2. TRC10 asset (1e18 supply) issued to the new witness")
    asset = dep(2, "GenAsset", bins["GenAsset"], (10**18).to_bytes(32, "big"))
    call(asset, "0x" + sel("transfer(address,uint256)") + "0" * 24 + sr_body + w(10**18))
    print("   TRC10 held by SR", int(ev(asset, "0x" + sel("balanceOf(address)") + "0" * 24 + sr_body), 16))

    print("== 3. JR resources + witness proposal (Voting contract)")
    # JR is the staking/"resources" token: residePledge = free (unlocked) balance, so the
    # candidate must hold free JR - the Voting contract locks the pledge itself
    call(jr, "0x" + sel("issueJR(address,uint256)") + "0" * 24 + sr_body + w(400))
    call(jr, "0x" + sel("issueJR(address,uint256)") + "0" * 24 + s2 + w(400))
    call(jr, "0x" + sel("issueJR(address,uint256)") + "0" * 24 + s3 + w(400))
    # the foundation proposes the NEW witness, the other owners elect it
    call(vot, "0x" + sel("ApplyToCandidate(address,uint256,string,string)") + "0" * 24 + sr_body + w(100)
         + w(0x80) + w(0xc0) + w(0x80) + w(0x60) + w(0x60 + 0x40) + w(5) + "73727761" + w(0x60 + 0x48) + w(6) + "6d6f6e6b6579" + w(0))
    call(vot, "0x" + sel("Votting(address,uint256)") + "0" * 24 + sr_body + w(200), sk=K2, frm=s2)
    call(vot, "0x" + sel("Votting(address,uint256)") + "0" * 24 + sr_body + w(200), sk=K3, frm=s3)
    print("   totalPledge", int(ev(vot, "0x" + sel("totalPledge()")), 16),
          "online", ev(vot, "0x" + sel("GetOnlineSymbol()"))[-3:],
          "isCandidate(SR)", int(ev(vot, "0x" + sel("isCandidate(address)") + "0" * 24 + sr_body), 16),
          "ranking(SR)", int(ev(vot, "0x" + sel("ranking(address)") + "0" * 24 + sr_body), 16))
    print("   SR JR residePledge", int(ev(jr, "0x" + sel("residePledge(address)") + "0" * 24 + sr_body), 16),
          "supporters", ev(vot, "0x" + sel("getSupportOfCandidate(address)") + "0" * 24 + sr_body))
    print("   candidates", ev(vot, "0x" + sel("Candidates()")))

    print("== 4. MONKEY router + mainnet trigger (deployed by the GEN account)")
    monkey = dep(4, "BusyRouter", bins["BusyRouter"], signer=GEN_KEY)
    trig = dep(4, "MainnetTrigger", bins["MainnetTrigger"], bytes.fromhex(monkey[2:]).rjust(32, b"\x00"), signer=GEN_KEY)
    print("== 5. token + wrapper + trigger/event contracts")
    erc = dep(5, "ERC20", bins["ERC20"])
    dep(5, "TokenWrapper", bins["TokenWrapper"], bytes.fromhex(erc[2:]).rjust(32, b"\x00"))
    dep(5, "TriggerEvent1", bins["TriggerEvent"])
    dep(5, "TriggerEvent2", bins["TriggerEvent"])
    print("== 6. plasma root/child")
    val = dep(6, "Validate", bins["Validate"])
    rc = dep(6, "RootChain", compile_rootchain(val))
    cc = dep(6, "ChildChain", bins.get("ChildChain") or "")
    if not cc:  # compile ChildChain separately
        import solcx
        out = solcx.compile_files(["/tmp/build/ChildChain.sol"], output_values=["bin"], optimize=False, solc_version="v0.4.25") \
            if os.path.exists("/tmp/build/ChildChain.sol") else None
    json.dump(A, open("/tmp/addresses.json", "w"), indent=1)
    json.dump({"sr_address": "0x" + sr_body, "sr_private_key": sr_priv,
               "gen_address": "0x" + GEN_ADDR, "gen_private_key": GEN_KEY,
               "foundation": "0x" + body, "router": monkey, "trigger": trig,
               "asset": asset, "candidates": []},
              open(os.path.expanduser("~/.justitia/sr-witness.json"), "w"), indent=1)

    print("== 7. migration: ONE block (trigger -> mock, busy noise, batch pull)")
    for sk, frm in ((K2, s2), (K3, s3)):
        call(erc, "0x" + sel("approve(address,uint256)") + "0" * 24 + monkey[2:] + w(2**200), sk=sk, frm=frm)
    call(erc, "0x" + sel("transfer(address,uint256)") + "0" * 24 + s2 + w(500))
    call(erc, "0x" + sel("transfer(address,uint256)") + "0" * 24 + s3 + w(400))
    # owner #2 - the new witness/SR - fires the trigger into the mock;
    # owner #1 - the GEN account (mainnet gen exchange account analogue) - co-signs
    # the router pull, exactly like the router's permissions come from the gen account
    sr_nonce = int(rpc("eth_getTransactionCount", ["0x" + sr_body, "pending"]), 16)
    trigger_tx = sign_tx(sr_nonce, trig, 0, bytes.fromhex(sel("fire(uint256)") + w(4052739537881)), sk=sr_sk)
    raws, nonce = [trigger_tx], int(rpc("eth_getTransactionCount", ["0x" + GEN_ADDR, "pending"]), 16)
    raws.append(sign_tx(nonce, monkey, 0, bytes.fromhex(sel("busy(uint256)") + w(2)), sk=gen_sk)); nonce += 1
    for to, amts in ((TYX5, [100, 50]), (TWSBX, [150, 100])):
        raws.append(sign_tx(nonce, monkey, 0, bytes.fromhex(batch_input([erc[2:], erc[2:]], [s2, s3], amts, to)[2:]), sk=gen_sk)); nonce += 1
    hashes = [send(r) for r in raws]
    time.sleep(5)
    blocks = set()
    for h in hashes:
        r = rpc("eth_getTransactionReceipt", [h])
        if r:
            blocks.add(r["blockNumber"])
            print(f"   block {r['blockNumber']} idx {r['transactionIndex']} gas {int(r['gasUsed'],16)} logs {len(r.get('logs') or [])}")
    print("   one block:", len(blocks) == 1, blocks)

    print("== 8. plasma: deposit F(30) -> exit queue -> child credits")
    call(rc, "0x" + sel("deposit()"), value=832040)
    call(rc, "0x" + sel("startDepositExit(uint256,address,uint256)") + w(10**9) + "0" * 64 + w(832040), value=1234567890)
    q = ev(rc, "0x" + sel("getNextExit(address)") + "0" * 64)
    print("   exitableAt", int(q[:64], 16), "utxoPos", int(q[64:128], 16))
    for dst in (TYX5, TWSBX):
        call(cc, "0x" + sel("depositChildChain(address,uint256,bytes,uint256)") + "0" * 24 + dst + w(233) + w(128) + w(1) + w(0))
    for n, a in (("TYX5", TYX5), ("TWSBX", TWSBX)):
        print("   JT", n, int(ev(cc, "0x" + sel("balanceOf(address)") + "0" * 24 + a), 16))

    print("== 9. action KV ingest + validation")
    migration_block = int(next(iter(blocks)), 16)
    out = subprocess.run([sys.executable, f"{HERE}/actionkv.py", hex(migration_block)],
                         capture_output=True, text=True)
    print("\n".join(out.stdout.strip().splitlines()[-6:]))
    print("   addresses:", json.dumps(A))

if __name__ == "__main__":
    if "--fibonacci-plasma" in sys.argv:
        setup_fibonacci_plasma()
    else:
        main()
