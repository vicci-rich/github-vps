#!/bin/bash
# Rebuild the shasta/dev side of the fork (chainB) from scratch:
#   fresh state -> funded roles -> the role stack -> the migration batch.
# Everything runs in one go, because background processes in the codespace die.
set -e
cd /workspaces/github-vps/workspace/justitia-1

echo "== stop the old chainB"
pkill -f "justitia-node" 2>/dev/null || true
sleep 2
pkill -f "justitia-node --log_level=1" 2>/dev/null || true
sleep 1

echo "== fresh chainB state"
rm -rf /home/codespace/.justitia/chainB2
mkdir -p /home/codespace/.justitia/chainB2/state /home/codespace/.justitia/chainB2/data

echo "== start chainA (mainnet side)"
setsid nohup /home/codespace/.justitia/bin/justitia-node --log_level=1 > /tmp/justitia.out 2>&1 &
sleep 12

echo "== start chainB (shasta/dev side)"
setsid env \
 JUSTITIA_GENERAL_APIGATEWAY="tcp://0.0.0.0:47769" \
 JUSTITIA_GENERAL_REPOSITORY_PLUGIN=memorydb JUSTITIA_GENERAL_REPOSITORY_STATEPATH=/home/codespace/.justitia/chainB2/state \
 JUSTITIA_GENERAL_REPOSITORY_DATAPATH=/home/codespace/.justitia/chainB2/data \
 JUSTITIA_GENERAL_P2P_BLOCKSYNCER_LISTENADDRESS=tcp://0.0.0.0:46670 \
 JUSTITIA_GENERAL_P2P_BLOCK_LISTENADDRESS=tcp://0.0.0.0:46671 \
 JUSTITIA_GENERAL_P2P_TX_LISTENADDRESS=tcp://0.0.0.0:46672 \
 JUSTITIA_MONITOR_PROMETHEUS_PORT=47781 \
 JUSTITIA_MONITOR_EXPVAR_PORT=6061 \
 JUSTITIA_MONITOR_PPROF_PORT=6667 \
 nohup /home/codespace/.justitia/bin/justitia-node --log_level=1 > /tmp/justitia-b.out 2>&1 &
sleep 14

cd /workspaces/github-vps/tronmail

echo "== fund the roles on both chains"
for PORT in 47768 47769; do
JUSTITIA_RPC=http://127.0.0.1:$PORT python3 - <<'PY'
import os, sys, time
os.environ["JUSTITIA_RPC"] = os.environ["JUSTITIA_RPC"]
sys.path.insert(0, "/workspaces/github-vps/tronmail")
import driver
from driver import rpc, call
driver.set_key(open(os.path.expanduser("~/.justitia/foundation.key")).read().strip())
for who, label in (("0xa94f5374fce5edbc8e2a8697c15331677e6ebf0b", "GEN"),
                   ("0xd99c896afd39cc17f0d1d18f3f96d4f429718928", "app"),
                   ("0xbf3ccc4e6339e9892387e4fe90b9c56583658e81", "SR")):
    if int(rpc("eth_getBalance", [who, "latest"]), 16) < 10 ** 10:
        call(who, b"", value=100 * 10 ** 9)
        time.sleep(1)
    print("   %s %s" % (label, int(rpc("eth_getBalance", [who, "latest"]), 16)))
PY
done

echo "== deploy the role stack on the shasta side"
JUSTITIA_RPC=http://127.0.0.1:47769 python3 deploy_stack.py | tail -12

echo "== the migration batch on the shasta side"
JUSTITIA_RPC=http://127.0.0.1:47769 python3 migrate.py | tail -14

echo "== done"
