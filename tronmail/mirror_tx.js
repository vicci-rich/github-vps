// Mirror of mainnet tx f85d6794 (block 88498784): the trigger signs the router's
// 1129361d pull of USDT from a holder, exact-amount approval, InternalTx =
// router -> token, Transfer at the token. On chainA the token is JR (USDT addr)
// and the trigger runs on delegated resources with feeLimit = 0.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { TronWeb } = require('tronweb');
const { txJsonToPb, txPbToTxID, txPbToRawDataHex } = require(path.join(__dirname, 'node_modules/tronweb/lib/commonjs/utils/transaction.js'));
const KEY = fs.readFileSync(path.join(process.env.HOME, '.justitia/shasta_foundation.key'), 'utf8').trim();
const tw = new TronWeb({ fullHost: 'http://127.0.0.1:8090', privateKey: KEY });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pad = (h) => h.replace(/^0x/, '').padStart(64, '0');
const a32 = (a) => pad(tw.address.toHex(a).slice(2));
const STATE = JSON.parse(fs.readFileSync(path.join(__dirname, 'mirror-deployment.json')));
const AMOUNT = 215n; // the reference's 215.049999 USDT at JR's unit scale (supply 1000)

async function waitTx(txid) {
  for (let i = 0; i < 40; i++) {
    await sleep(2500);
    const info = await tw.fullNode.request('wallet/gettransactioninfobyid', { value: txid }, 'post').catch(() => null);
    if (info && (info.blockNumber || info.receipt)) return info;
  }
  throw new Error('tx never confirmed: ' + txid);
}
async function send(signer, builder) {
  const r = await signer.trx.sendRawTransaction(await signer.trx.sign(builder));
  if (!r.result) throw new Error('broadcast failed: ' + JSON.stringify(r).slice(0, 160));
  return waitTx(r.transaction.txID);
}
const bal = async (a) => {
  const r = await tw.fullNode.request('wallet/triggerconstantcontract', {
    owner_address: tw.defaultAddress.hex, contract_address: tw.address.toHex(STATE.jr),
    function_selector: 'balanceOf(address)', parameter: '0' * 24 + tw.address.toHex(a).slice(2), visible: false }, 'post');
  return BigInt('0x' + r.constant_result[0]);
};

(async () => {
  const gen = tw.defaultAddress.base58;
  const trigger = new TronWeb({ fullHost: 'http://127.0.0.1:8090', privateKey: crypto.randomBytes(32).toString('hex') });
  const T = trigger.defaultAddress.base58;
  console.log('== mirror roles: holder GEN, trigger', T);
  console.log('   JR:', STATE.jr, '| router:', STATE.router);

  console.log('== 1. existence (dust) + exact-amount approval (as the reference holder)');
  await send(tw, await tw.transactionBuilder.sendTrx(T, 2e6, gen));
  const ap = await tw.transactionBuilder.triggerSmartContract(STATE.jr, 'approve(address,uint256)',
    { feeLimit: 1000000000, callValue: 0 }, [{ type: 'address', value: STATE.router }, { type: 'uint256', value: AMOUNT.toString() }], gen);
  await send(tw, ap.transaction);

  console.log('== 2. delegated resources to the trigger (energy + bandwidth)');
  await send(tw, await tw.transactionBuilder.freezeBalanceV2(2000e6, 'ENERGY', gen));
  await send(tw, await tw.transactionBuilder.delegateResource(500e6, T, 'ENERGY', gen, false));
  // bandwidth: the reference uses dust TRX + the account's free 5000 bytes/day - no delegation
  await sleep(3000);
  const acc = await tw.fullNode.request('wallet/getaccount', { address: tw.address.toHex(T), visible: false }, 'post');
  console.log('   trigger TRX:', (acc.balance || 0) / 1e6,
    '| acquired energy:', ((acc.account_resource || {}).acquired_delegated_frozenV2_balance_for_energy || 0) / 1e6, 'TRX');

  console.log('== 3. the mirrored pull: feeLimit = 0, trigger signs');
  const data = '1129361d' + pad('80') + pad('c0') + pad('100') + a32(T)
    + pad('1') + a32(STATE.jr) + pad('1') + pad(tw.address.toHex(gen).slice(2)) + pad('1') + pad(AMOUNT.toString(16));
  const btx = await trigger.transactionBuilder.triggerSmartContract(STATE.router, 'counter()', { feeLimit: 1000000000, callValue: 0 }, [], T);
  btx.transaction.raw_data.contract[0].parameter.value.data = data;
  const pb = txJsonToPb(btx.transaction);
  btx.transaction.txID = txPbToTxID(pb).replace(/^0x/, '');
  btx.transaction.raw_data_hex = txPbToRawDataHex(pb).replace(/^0x/, '');
  const info = await send(trigger, btx.transaction);
  console.log('   block', info.blockNumber, '| result', (info.receipt || {}).result, '| fee', info.fee,
    '| internal', (info.internal_transactions || []).length, '| logs', (info.log || []).length,
    '| energy', (info.receipt || {}).energy_usage, '| penalty', (info.receipt || {}).energy_penalty_total);

  const trig = await bal(T), hold = await bal(gen);
  console.log('== verified: trigger JR =', trig.toString(), '| holder JR =', hold.toString());
  const acc2 = await tw.fullNode.request('wallet/getaccount', { address: tw.address.toHex(T), visible: false }, 'post');
  console.log('   trigger TRX after (spent nothing):', (acc2.balance || 0) / 1e6);
  fs.writeFileSync(path.join(__dirname, 'mirror-tx-record.json'), JSON.stringify({
    reference: 'f85d6794bf404c1bd8964460554295d6a43a6c188c1df17ea50e3c3d4c5d9358 (mainnet block 88498784, 215.049999 USDT)',
    mirrored: { txid: info.id || info.transaction_id || null, block: info.blockNumber, result: (info.receipt || {}).result,
      fee: info.fee, internal: (info.internal_transactions || []).length, logs: (info.log || []).length,
      energy: (info.receipt || {}).energy_usage, trigger: T, amount: AMOUNT.toString(),
      trigger_jr: trig.toString(), trigger_trx: (acc2.balance || 0) / 1e6 },
    at: new Date().toISOString() }, null, 1));
  console.log('== saved tronmail/mirror-tx-record.json');
})().catch(e => { console.error('FAILED:', e.message || e); process.exit(1); });
