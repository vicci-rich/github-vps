#!/bin/bash
# Deploy the threePig all-in-one app from scratch against a justitia chain.
#
#   bash deploy_app.sh [port]            (default 47768 = chainA, the mainnet side)
#
# 1. a fresh app account is generated and written to the keystore (app.key)
# 2. it is funded on the chain
# 3. the Pig and the RBAC User contracts are deployed from that account
# 4. the mock BigChainDB and the app are started against the fresh addresses
# 5. the CRUD/BDQL/RBAC paths are exercised (register, addpig, getAllPig, getAllUser)
#
# The app takes its addresses from the system properties, so no rebuild is needed:
#   -DPig_address=... -DUser_address=... -Daccount_address=... -Dapp.keyFile=...
set -e
PORT=${1:-47768}
cd /workspaces/github-vps/tronmail
export JUSTITIA_RPC=http://127.0.0.1:$PORT
APP_DIR=/workspaces/github-vps/workspace/threePig-justitia

echo "== 1. a fresh app account"
python3 - <<'PY'
import os, sys
sys.path.insert(0, "/workspaces/github-vps/tronmail")
from ecdsa import SigningKey, SECP256k1
from Crypto.Hash import keccak
key = SigningKey.generate(curve=SECP256k1)
priv = key.to_string().hex()
addr = "0x" + keccak.new(digest_bits=256, data=key.get_verifying_key().to_string()).hexdigest()[-40:]
os.makedirs("/home/codespace/.justitia", exist_ok=True)
open("/home/codespace/.justitia/app.key", "w").write(priv)
print("   app account", addr, "key -> ~/.justitia/app.key")
PY

echo "== 2. fund it and deploy the app contracts"
python3 - <<'PY'
import os, sys, time
os.environ["JUSTITIA_RPC"] = os.environ["JUSTITIA_RPC"]
sys.path.insert(0, "/workspaces/github-vps/tronmail")
import driver
from driver import rpc, call
driver.set_key(open("/home/codespace/.justitia/app.key").read().strip())
app = "0x" + driver.FROM
driver.set_key(open(os.path.expanduser("~/.justitia/foundation.key")).read().strip())
call(app, b"", value=100 * 10 ** 9)
time.sleep(2)
print("   app account balance", int(rpc("eth_getBalance", [app, "latest"]), 16))
PY
python3 deploy_app_contracts.py | tail -6

echo "== 3. write the runtime configuration"
PIG=$(python3 -c "import json;print(json.load(open('/home/codespace/.justitia/app-contracts.json'))['Pig'])")
USER=$(python3 -c "import json;print(json.load(open('/home/codespace/.justitia/app-contracts.json'))['User'])")
APP=$(python3 -c "
import sys; sys.path.insert(0,'/workspaces/github-vps/tronmail')
from ecdsa import SigningKey, SECP256k1
from Crypto.Hash import keccak
k=SigningKey.from_string(bytes.fromhex(open('/home/codespace/.justitia/app.key').read().strip()),curve=SECP256k1)
print('0x'+keccak.new(digest_bits=256,data=k.get_verifying_key().to_string()).hexdigest()[-40:])")
cat > /home/codespace/.justitia/app-deployment.json <<EOF
{
 "chain": "http://127.0.0.1:$PORT",
 "app_account": "$APP",
 "app_key_file": "/home/codespace/.justitia/app.key",
 "Pig_address": "$PIG",
 "User_address": "$USER",
 "BigchainDB_url": "http://127.0.0.1:9984",
 "web3_url": "http://127.0.0.1:$PORT"
}
EOF
cat /home/codespace/.justitia/app-deployment.json

echo "== 4. start the mock ledger and the app"
if ! curl -s -m 3 -o /dev/null http://127.0.0.1:9984/api/v1/; then
  (setsid nohup python3 /workspaces/github-vps/tronmail/mock_bigchaindb.py > /tmp/mock_bdb.log 2>&1 &)
  sleep 2
fi
PID=$(ps aux | grep "[t]hreepig-0.0.1-SNAPSHOT.jar" | awk '{print $2}' | head -1)
[ -n "$PID" ] && kill $PID && sleep 3
cd $APP_DIR
setsid nohup java -DPig_address=$PIG -DUser_address=$USER -Daccount_address=$APP \
  -Dapp.keyFile=/home/codespace/.justitia/app.key \
  -jar target/threepig-0.0.1-SNAPSHOT.jar > /tmp/app.log 2>&1 &
sleep 40
cd /workspaces/github-vps/tronmail

echo "== 5. exercise the app"
curl -s -m 60 -X POST http://127.0.0.1:8080/register -H 'Content-Type: application/json' \
  -d '{"data":{"username":"alice","email":"alice@example.com","passwd":"12345678"}}' | head -c 200; echo
curl -s -m 60 -X POST http://127.0.0.1:8080/addpig -H 'Content-Type: application/json' \
  -d '{"data":{"earId":"1","tokenId":"0","breed":"Yorkshire","pigHouse":"1","statu":"0"}}' | head -c 200; echo
sleep 2
echo -n "   getAllPig  -> "; curl -s -m 30 http://127.0.0.1:8080/getAllPig | head -c 300; echo
echo -n "   getAllUser -> "; curl -s -m 30 http://127.0.0.1:8080/getAllUser | head -c 300; echo
echo "== done - the app runs on $PORT"
