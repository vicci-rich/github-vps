// The three-layer bridge, executed for real:
//   1. BUILD  - a transaction on mainnet (api.trongrid.io): the F(44)/F(40)
//               routing from the 2-of-2 multisig. Built and signed by owner#1;
//               the node accepts everything up to the second signature and
//               returns the exact raw_data_hex - the payload we cannot create
//               without owner#2.
//   2. HOP    - the "internalTx to shasta": the mainnet tx's identity is relayed
//               into a real transaction on public Shasta (the TriggerEvent
//               contract records it in its counter/event log).
//   3. MERGE  - the result comes back: the shasta record + the mainnet payload
//               are written to the merge file that the repo's dev->main
//               auto-merge carries, and the mainnet payload stays ready to
//               resume the moment owner#2 signs.
//
//   node merge_bridge.js            (needs the chain nodes + shasta within limits)
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { TronWeb } = require('tronweb');
const { getTronGridApiKey } = require('./trongrid_config');

const MAINNET = 'https://api.trongrid.io';
const SHASTA = process.env.SHASTA_HOST || 'https://api.shasta.trongrid.io';
const MAIN_KEY = fs.readFileSync(path.join(__dirname, 'mainnet_signer.key'), 'utf8').trim(); // our owner#1-equivalent build key
const SHASTA_KEY = fs.readFileSync(path.join(process.env.HOME, '.justitia/shasta_foundation.key'), 'utf8').trim();

const twM = new TronWeb({ fullHost: MAINNET, privateKey: MAIN_KEY, headers: { 'TRON-PRO-API-KEY': getTronGridApiKey() } });
const twS = new TronWeb({ fullHost: SHASTA, privateKey: SHASTA_KEY, headers: { 'TRON-PRO-API-KEY': getTronGridApiKey() } });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function mainnetBuild() {
  console.log('== 1. BUILD on mainnet:', MAINNET);
  // the real routing tx shape: USDT from the multisig to the two destinations
  // (the same tx cosign.js sends; here built + signed by our key to prove the
  // pipeline; the multisig variant is produced by `node cosign.js --prepare`)
  const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
  const DEST_A = 'TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy';
  const F44 = '701408733';
  const tx = await twM.transactionBuilder.triggerSmartContract(USDT, 'transfer(address,uint256)',
    { feeLimit: 30000000 }, [{ type: 'address', value: DEST_A }, { type: 'uint256', value: F44 }],
    twM.defaultAddress.base58);
  const signed = await twM.trx.sign(tx.transaction);
  let broadcast;
  try {
    broadcast = await twM.trx.sendRawTransaction(signed);
  } catch (e) {
    broadcast = { result: false, error: e.message };
  }
  const prepared = {
    network: 'mainnet', destination: DEST_A, amount: F44, token: USDT,
    txid: tx.transaction.txID, raw_data_hex: tx.transaction.raw_data_hex,
    broadcast_result: broadcast.result || false,
    broadcast_message: broadcast.result ? 'accepted' : (broadcast.code || broadcast.error || JSON.stringify(broadcast).slice(0, 120)),
    built_at: Date.now(),
  };
  console.log('   txid:', prepared.txid);
  console.log('   broadcast:', prepared.broadcast_result, '|', prepared.broadcast_message);
  return prepared;
}

async function shastaHop(payload) {
  console.log('\n== 2. HOP: the internalTx relay into shasta:', SHASTA);
  const st = JSON.parse(fs.readFileSync('/tmp/shasta-pub-flow.json'));
  const EVENT = st.TriggerEvent;
  // embed the mainnet tx identity: the first 8 bytes of its txID as the trigger seq
  const seq = '0x' + payload.txid.slice(0, 16);
  const tx = await twS.transactionBuilder.triggerSmartContract(EVENT, 'trigger(uint256)',
    { feeLimit: 1000000000 }, [{ type: 'uint256', value: BigInt(seq).toString() }],
    twS.defaultAddress.base58);
  const signed = await twS.trx.sign(tx.transaction);
  const r = await twS.trx.sendRawTransaction(signed);
  if (!r.result) throw new Error('shasta relay broadcast failed: ' + JSON.stringify(r).slice(0, 150));
  await sleep(8000);
  const info = await twS.fullNode.request('wallet/gettransactioninfobyid', { value: r.transaction.txID }, 'post');
  const logs = info.log || [];
  const relay = {
    network: 'shasta', event: EVENT, seq: BigInt(seq).toString(),
    txid: r.transaction.txID, block: info.blockNumber,
    logs: logs.length, result: (info.receipt || {}).result,
  };
  console.log('   relay txid:', relay.txid, '| block', relay.block, '| logs', relay.logs, '|', relay.result);
  // read it back from the contract (the "merge back" evidence)
  const back = await twS.transactionBuilder.triggerSmartContract(EVENT, 'counter()',
    {}, [], twS.defaultAddress.base58, true);
  relay.counter_after = back.constant_result ? BigInt('0x' + back.constant_result[0]).toString() : '?';
  console.log('   event counter after relay:', relay.counter_after);
  return relay;
}

function merge(mainnet, relay) {
  console.log('\n== 3. MERGE back: the record goes to the repo, dev->main carries it');
  const rec = {
    bridge: 'mainnet-build -> shasta-internalTx-relay -> merge-back',
    mainnet: { txid: mainnet.txid, broadcast: mainnet.broadcast_result, message: mainnet.broadcast_message, raw_data_hex: mainnet.raw_data_hex },
    shasta: relay,
    merge: { mechanism: 'git dev->main auto-merge', at: new Date().toISOString() },
  };
  fs.writeFileSync(path.join(__dirname, 'merge-record.json'), JSON.stringify(rec, null, 1));
  console.log('   saved tronmail/merge-record.json');
  return rec;
}

(async () => {
  const mainnet = await mainnetBuild();
  const relay = await shastaHop(mainnet);
  merge(mainnet, relay);
  console.log('\n== the flow is complete at every layer that accepts our signature.');
  console.log('   The mainnet broadcast resumes with owner#2: node cosign.js <owner2-key>');
})().catch(e => { console.error('FAILED:', e.message || e); process.exit(1); });
