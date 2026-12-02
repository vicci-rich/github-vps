#!/bin/bash
# The whole fork flow on one chain, in one pass:
#   node -> funded roles -> the role stack -> the one block migration ->
#   the 62 game plasma chain -> the final pull to both destinations.
#
#   bash run_fork.sh [port]        (default 47768 = chainA, the mainnet side)
#
# The fork's state does not survive a killed node, so the flow is always run
# from a fresh chain - this script is the reproducible version.
set -e
PORT=${1:-47768}
cd /workspaces/github-vps/tronmail
export JUSTITIA_RPC=http://127.0.0.1:$PORT

if [ "$PORT" = "47769" ]; then
  STATE=/home/codespace/.justitia/chainB2/state
  DATA=/home/codespace/.justitia/chainB2/data
  P2P="46670 46671 46672"
else
  STATE=/home/codespace/.justitia/state
  DATA=/home/codespace/.justitia/data
  P2P="46660 46661 46662"
fi

echo "== stop the nodes"
pkill -f justitia-node 2>/dev/null || true
sleep 3

echo "== fresh state for port $PORT"
rm -rf "$STATE" "$DATA"
mkdir -p "$STATE" "$DATA"

echo "== start the node"
if [ "$PORT" = "47769" ]; then
  setsid env JUSTITIA_GENERAL_APIGATEWAY="tcp://0.0.0.0:47769" \
    JUSTITIA_GENERAL_REPOSITORY_PLUGIN=memorydb JUSTITIA_GENERAL_REPOSITORY_STATEPATH=$STATE JUSTITIA_GENERAL_REPOSITORY_DATAPATH=$DATA \
    JUSTITIA_GENERAL_P2P_BLOCKSYNCER_LISTENADDRESS=tcp://0.0.0.0:46670 \
    JUSTITIA_GENERAL_P2P_BLOCK_LISTENADDRESS=tcp://0.0.0.0:46671 \
    JUSTITIA_GENERAL_P2P_TX_LISTENADDRESS=tcp://0.0.0.0:46672 \
    JUSTITIA_MONITOR_PROMETHEUS_PORT=47781 JUSTITIA_MONITOR_EXPVAR_PORT=6061 JUSTITIA_MONITOR_PPROF_PORT=6667 \
    nohup /home/codespace/.justitia/bin/justitia-node --log_level=1 > /tmp/justitia-b.out 2>&1 &
else
  cd /workspaces/github-vps/workspace/justitia-1
  setsid env JUSTITIA_GENERAL_REPOSITORY_PLUGIN=memorydb JUSTITIA_LOGGING_FILE_ENABLED=true \
  JUSTITIA_LOGGING_FILE_PATH=/home/codespace/.justitia/logs/justitia-chainA.log \
  JUSTITIA_LOGGING_FILE_LEVEL=1 JUSTITIA_LOGGING_FILE_FORMAT=json JUSTITIA_LOGGING_FILE_CALLER=true \
  nohup /home/codespace/.justitia/bin/justitia-node --log_level=1 > /tmp/justitia.out 2>&1 &
  cd /workspaces/github-vps/tronmail
fi
sleep 16

echo "== fund the roles"
python3 - <<'PY'
import os, sys, time
os.environ["JUSTITIA_RPC"] = os.environ["JUSTITIA_RPC"]
sys.path.insert(0, "/workspaces/github-vps/tronmail")
import driver
from driver import rpc, call
driver.set_key(open(os.path.expanduser("~/.justitia/foundation.key")).read().strip())
for who, label in (("0xa94f5374fce5edbc8e2a8697c15331677e6ebf0b", "GEN"),
                   ("0xd99c896afd39cc17f0d1d18f3f96d4f429718928", "app"),
                   ("0xbf3ccc4e6339e9892387e4fe90b9c56583658e81", "SR")):
    call(who, b"", value=100 * 10 ** 9)
    time.sleep(1)
    print("   %s %d" % (label, int(rpc("eth_getBalance", [who, "latest"]), 16)))
PY

echo "== deploy the role stack"
python3 deploy_stack.py | tail -12

echo "== governance (JR resources + SR application + vote)"
python3 - <<'PY'
import sys
sys.path.insert(0, "/workspaces/github-vps/tronmail")
import driver
from driver import call, rpc, sel, w, set_key
import ecdsa
set_key(open("/home/codespace/.justitia/foundation.key").read().strip())
JR="0xbd770416a3345f91e4b34576cb804a576fa48eb1"
VOT="0x5a443704dd4b594b382c22a083e2bd3090a6fef3"
SR="bf3ccc4e6339e9892387e4fe90b9c56583658e81"
GEN="a94f5374fce5edbc8e2a8697c15331677e6ebf0b"
gen_sk=ecdsa.SigningKey.from_string(bytes.fromhex("45a915e4d060149eb4365960e6a7a45f334393093061116b197e3240065ff2d8"),curve=ecdsa.SECP256k1)
def evv(to,data):
    r=rpc("eth_call",[{"to":to,"data":data},"latest"])
    r=(r.get("result") if isinstance(r,dict) else "0x") or "0x"
    return int(r,16) if r.startswith("0x") and len(r)>=66 else 0
bal=lambda a: evv(JR,"0x"+sel("balanceOf(address)")+"0"*24+a)
pledge=lambda: evv(VOT,"0x"+sel("totalPledge()"))
call(JR,"0x"+sel("issueJR(address,uint256)")+"0"*24+GEN+w(2000))
call(JR,"0x"+sel("issueJR(address,uint256)")+"0"*24+SR+w(2000))
call(VOT,"0x"+sel("ApplyToCandidate(address,uint256,string,string)")+"0"*24+SR+w(500)
     +w(0x80)+w(0xc0)+w(0x80)+w(0x60)+w(0x60+0x40)+w(5)+"73727761"+w(0x60+0x48)+w(6)+"6d6f6e6b6579"+w(0))
call(VOT,"0x"+sel("Votting(address,uint256)")+"0"*24+SR+w(300), sk=gen_sk, frm=GEN)
print("   governance: GEN JR %d, SR JR %d, totalPledge %d" % (bal(GEN), bal(SR), pledge()))
PY

echo "== the one block migration"
python3 migrate.py | tail -12

echo "== the plasma game (62 games, the delegate calls, the exit)"
python3 fib_plasma.py | tail -12

echo "== the final pull to both destinations"
python3 fib_pull.py | tail -8

echo "== done"
