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

echo "== the one block migration"
python3 migrate.py | tail -12

echo "== the plasma game (62 games, the delegate calls, the exit)"
python3 fib_plasma.py | tail -12

echo "== the final pull to both destinations"
python3 fib_pull.py | tail -8

echo "== done"
