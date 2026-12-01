#!/bin/bash
# The corrected startup order (the justitia node-type order):
#   1. consensus node (chainA SR, witness)     :8090
#   2. full node      (chainA member)          :8190
#   3. consensus node (chainB branch, witness) :9090
# The light/trigger role is in the flow scripts (block pull -> router exec).
J=/home/codespace/.jvm/jdk8u514-b01/bin/java
cd "$(dirname "$0")"
(cd SR && setsid nohup $J -Xmx3g -jar FullNode.jar --witness -c supernode.conf > sr.out 2>&1 &)
sleep 25
(cd FullNode && setsid nohup $J -Xmx768m -jar FullNode.jar -c fullnode.conf > fn.out 2>&1 &)
sleep 20
(cd ChainB && setsid nohup $J -Xmx1200m -jar FullNode.jar --witness -c chainb.conf > chainb.out 2>&1 &)
echo "started in order: consensus :8090 -> full :8190 -> branch consensus :9090"
