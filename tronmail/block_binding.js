// Does the tx bind to its block, and do the blocks bind to each other?
//   1. txID == sha256(raw_data_hex)          (the tx's identity is its own bytes)
//   2. TaPoS: ref_block_bytes/ref_block_hash of the tx point at the real block
//      (the tx is bound to the block it was built against)
//   3. parentHash[n] == blockID[n-1]'s hash  (the block chain itself binds)
// run over chainA, chainB and the recorded mainnet/shasta key txs.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { TronWeb } = require('tronweb');
const { getTronGridApiKey } = require('./trongrid_config');

const KEY = fs.readFileSync(path.join(process.env.HOME, '.justitia/shasta_foundation.key'), 'utf8').trim();
let pass = 0, fail = 0;
const log = (n, ok, d) => { console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${n}${d ? ' - ' + d : ''}`); ok ? pass++ : fail++; };
const sha = (hex) => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

async function checkChain(name, host, keyTxids) {
  const tw = new TronWeb({ fullHost: host, privateKey: KEY, headers: { 'TRON-PRO-API-KEY': getTronGridApiKey() } });
  console.log(`== ${name} (${host})`);
  const head = (await tw.fullNode.request('wallet/getnowblock', {}, 'post')).block_header.raw_data.number;
  // walk back to blocks that actually carry transactions
  const withTxs = [];
  for (let bn = head; bn > head - 3000 && withTxs.length < 7; bn--) {
    const b = await tw.fullNode.request('wallet/getblockbynum', { num: bn }, 'post');
    if (b.transactions && b.transactions.length) withTxs.push(bn);
  }
  withTxs.reverse();
  let txOk = 0, txAll = 0, refOk = 0, refAll = 0, chainOk = 0, chainAll = 0;
  let prevBlockId = null;
  for (const bn of withTxs) {
    const b = await tw.fullNode.request('wallet/getblockbynum', { num: bn }, 'post');
    const raws = b.transactions || [];
    // 1. tx identity binds to its bytes + appears in this block
    for (const t of raws) {
      txAll++;
      if (t.raw_data_hex && sha(t.raw_data_hex) === t.txID) txOk++;
    }
    // 2. TaPoS: the tx's ref points at a real block
    for (const t of raws) {
      const rb = (t.raw_data || {}).ref_block_bytes, rh = (t.raw_data || {}).ref_block_hash;
      if (!rb || !rh) continue;
      refAll++;
      const target = parseInt(rb, 16);
      // find the referenced block: its number's low 16 bits match ref_block_bytes
      let found = null;
      for (let n = bn - 200; n <= bn; n++) {
        if ((n & 0xffff) === target) { found = n; break; }
      }
      if (found !== null) {
        const tb = await tw.fullNode.request('wallet/getblockbynum', { num: found }, 'post');
        if (tb.blockID && tb.blockID.slice(16, 32) === rh) refOk++;
      }
    }
    // 3. block chain binding
    if (bn > 0) {
      chainAll++;
      const pv = await tw.fullNode.request('wallet/getblockbynum', { num: bn - 1 }, 'post');
      if (b.block_header.raw_data.parentHash === pv.blockID) chainOk++;
    }
    prevBlockId = b.blockID;
  }
  log('txID == sha256(raw_data) for every tx in 7 blocks with txs', txOk === txAll && txAll > 0, `${txOk}/${txAll}`);
  log('TaPoS ref points at the real block', refOk === refAll && refAll > 0, `${refOk}/${refAll}`);
  log('parentHash binds each block to the previous', chainOk === chainAll && chainAll > 0, `${chainOk}/${chainAll}`);
  // the recorded key txs: fetch and bind
  for (const [label, txid, expectInBlock] of keyTxids) {
    try {
      const info = await tw.fullNode.request('wallet/gettransactioninfobyid', { value: txid }, 'post');
      const tx = await tw.fullNode.request('wallet/gettransactionbyid', { value: txid }, 'post');
      const ok = info && info.blockNumber !== undefined && tx && tx.raw_data_hex && sha(tx.raw_data_hex) === txid;
      log(`${label} ${txid.slice(0, 12)}… binds to block ${info ? info.blockNumber : '?'}`, !!ok);
    } catch (e) { log(`${label} ${txid.slice(0, 12)}…`, false, e.message); }
  }
  console.log();
}

(async () => {
  // the recorded key transactions
  const rec = JSON.parse(fs.readFileSync(path.join(__dirname, 'inner-bridge-record.json')));
  const bridge = JSON.parse(fs.readFileSync(path.join(__dirname, 'merge-record.json')));
  const pig = JSON.parse(fs.readFileSync(path.join(__dirname, 'pig-record.json')));
  await checkChain('chainA (mainnet analog)', 'http://127.0.0.1:8090', [['pig createPig', pig.txid]]);
  await checkChain('chainB (shasta analog)', 'http://127.0.0.1:9090', []);
  console.log('== shasta relay tx');
  {
    const tw = new TronWeb({ fullHost: 'https://api.shasta.trongrid.io', privateKey: KEY, headers: { 'TRON-PRO-API-KEY': getTronGridApiKey() } });
    const txid = bridge.shasta.txid;
    const info = await tw.fullNode.request('wallet/gettransactioninfobyid', { value: txid }, 'post');
    log(`relay ${txid.slice(0, 12)}… binds to shasta block ${info.blockNumber}`, info.blockNumber !== undefined);
  }
  console.log(`\n== TX & BLOCK ${fail === 0 ? 'BIND' : 'BROKEN'} (${pass} passed, ${fail} failed)`);
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FAILED:', e.message || e); process.exit(1); });
