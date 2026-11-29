#!/usr/bin/env python3
"""Mint a web3j keystore entry for a key we control and put it where the app expects it.

The app's keystore (threePig-justitia/keystore) holds 22 scrypt-encrypted accounts
whose passphrase is unknown, so we create one for a fresh key with the app's own
password convention ("12345678") and point ContractUtil at it.
"""
import hashlib, json, os, sys, uuid
from Crypto.Cipher import AES
from Crypto.Hash import keccak

PASSWORD = "12345678"
N, R, P, DKLEN = 262144, 8, 1, 32
KEYSTORE = "/workspaces/github-vps/workspace/threePig-justitia/keystore"


def address_of(private_key_hex):
    from ecdsa import SigningKey, SECP256k1
    sk = SigningKey.from_string(bytes.fromhex(private_key_hex), curve=SECP256k1)
    return keccak.new(digest_bits=256, data=sk.get_verifying_key().to_string()).hexdigest()[-40:]


def write_keystore(private_key_hex, address, directory=KEYSTORE, name=None):
    salt = os.urandom(16)
    iv = os.urandom(16)
    dk = hashlib.scrypt(PASSWORD.encode(), salt=salt, n=N, r=R, p=P, dklen=DKLEN, maxmem=1 << 30)
    cipher = AES.new(dk, AES.MODE_CTR, nonce=b"", initial_value=iv)
    ciphertext = cipher.encrypt(bytes.fromhex(private_key_hex))
    mac = keccak.new(digest_bits=256, data=dk + ciphertext).digest()
    doc = {
        "address": address,
        "crypto": {
            "cipher": "aes-128-ctr",
            "ciphertext": ciphertext.hex(),
            "cipherparams": {"iv": iv.hex()},
            "kdf": "scrypt",
            "kdfparams": {"dklen": DKLEN, "n": N, "p": P, "r": R, "salt": salt.hex()},
            "mac": mac.hex(),
        },
        "id": str(uuid.uuid4()),
        "version": 3,
    }
    target = os.path.join(directory, "0x" + address)
    os.makedirs(target, exist_ok=True)
    file_name = name or ("UTC--2019-03-26T08-59-55.561386305Z--0x" + address)
    path = os.path.join(target, file_name)
    json.dump(doc, open(path, "w"), indent=2)
    return path


if __name__ == "__main__":
    key = sys.argv[1] if len(sys.argv) > 1 else os.urandom(32).hex()
    addr = address_of(key)
    path = write_keystore(key, addr)
    print("address 0x" + addr)
    print("key     " + key)
    print("path    " + path)
    json.dump({"address": "0x" + addr, "privateKey": key, "keystore": path},
              open(os.path.expanduser("~/.justitia/app-keystore.json"), "w"), indent=1)
