#!/usr/bin/env python3
"""Deploy the all-in-one app's contracts (threePig-justitia) onto the justitia fork.

The Java bindings (Pig.java / User.java) carry the deployment bytecode in web3j's
solc-metadata form: {"linkReferences": {}, "object": "<creation bytecode>", ...}.
We deploy exactly those bytes so the app's bindings match the on-chain code.
"""
import json, os, re, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import driver
from driver import deploy, rpc

APP = "/workspaces/github-vps/workspace/threePig-justitia/src/main/java/com/zrsy/threepig"


def java_unescape(text):
    out = []
    i = 0
    while i < len(text):
        ch = text[i]
        if ch == "\\" and i + 1 < len(text):
            nxt = text[i + 1]
            mapping = {"n": "\n", "r": "\r", "t": "\t", '"': '"', "\\": "\\", "/": "/", "b": "\b", "f": "\f"}
            if nxt in mapping:
                out.append(mapping[nxt])
                i += 2
                continue
            if nxt == "u" and i + 5 < len(text):
                out.append(chr(int(text[i + 2:i + 6], 16)))
                i += 6
                continue
            if nxt.isdigit():
                out.append(chr(int(text[i + 1:i + 4], 8)))
                i += 4
                continue
        out.append(ch)
        i += 1
    return "".join(out)


def binding_bin(path):
    src = open(path).read()
    parts = dict(re.findall(r'private static String ([abc])\s*=\s*"((?:[^"\\]|\\.)*)"', src))
    blob = "".join(java_unescape(parts.get(k, "")) for k in "abc")
    start = blob.find("{")
    end = blob.rfind("}")
    meta = json.loads(blob[start:end + 1])
    return meta["object"], sorted(meta.keys())


def main():
    priv = open(os.path.expanduser("~/.justitia/foundation.key")).read().strip()
    driver.set_key(priv)
    print("deployer 0x" + driver.FROM)
    out = {}
    for label, rel in (("Pig", "Contract/PIG/Pig.java"), ("User", "Contract/RBAC/User.java")):
        code, keys = binding_bin(os.path.join(APP, rel))
        print("%s: creation bytecode %d bytes (solc metadata keys: %s)" % (label, len(code) // 2, keys))
        address, tx, receipt = deploy("0x" + code, b"")
        out[label] = address
        print("   %s -> %s  status %s block %s" % (label, address, receipt.get("status"),
                                                 int(receipt.get("blockNumber", "0x0"), 16)))
    print(json.dumps(out, indent=1))
    json.dump(out, open(os.path.expanduser("~/.justitia/app-contracts.json"), "w"), indent=1)


if __name__ == "__main__":
    main()
