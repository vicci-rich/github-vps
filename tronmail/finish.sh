#!/bin/bash
# One command to finish the mainnet route the moment a key exists.
#   OWNER2_KEY=<owner#2 private key>      bash finish.sh   # 1,393.899285 USDT split (multisig pays fees)
#   MAINNET_KEY=<funded signer private key> bash finish.sh   # 160.000002 USDT holder pull
set -e
cd "$(dirname "$0")"
if [ -n "$OWNER2_KEY" ]; then
  echo "== multisig route via owner#2"
  OUR_KEY=${OUR_KEY:-0x0000000000000000000000000000000000000000000000000000000000000001} node cosign.js "$OWNER2_KEY"
  exit 0
fi
if [ -n "$MAINNET_KEY" ]; then
  echo "== holder pull via the funded signer"
  MAINNET_KEY="$MAINNET_KEY" MODE=pull node route_mainnet.js
  exit 0
fi
echo "nothing to do: export OWNER2_KEY or MAINNET_KEY"
exit 1
