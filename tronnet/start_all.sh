#!/bin/bash
# start the three private nodes: chainA SR (witness) + chainA member + chainB witness
J=/home/codespace/.jvm/jdk8u514-b01/bin/java
cd "$(dirname "$0")"
setsid nohup $J -Xmx3g -jar SR/FullNode.jar --witness -c SR/supernode.conf > SR/sr.out 2>&1 &
setsid nohup $J -Xmx768m -jar FullNode/FullNode.jar -c FullNode/fullnode.conf > FullNode/fn.out 2>&1 &
setsid nohup $J -Xmx1200m -jar ChainB/FullNode.jar --witness -c ChainB/chainb.conf > ChainB/chainb.out 2>&1 &
echo "launched (SR 8090 / member 8190 / chainB 9090)"
