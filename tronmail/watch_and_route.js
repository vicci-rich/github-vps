// Watches api.trongrid.io for the only missing input (a funded signer) and
// fires the prepared pull the moment it exists: the 160.000002 USDT batch,
// split F(44)/F(40) between the two destination addresses, each tx bound to
// the mainnet blocks (TaPoS refs from the live head), then verified.
const fs = require('fs');
const path = require('path');
const { TronWeb } = require('tronweb');
const { txJsonToPb, txPbToTxID, txPbToRawDataHex } = require(path.join(__dirname, 'node_modules/tronweb/lib/commonjs/utils/transaction.js'));
const KEY = fs.readFileSync(path.join(__dirname, 'mainnet_signer.key'), 'utf8').trim();
const tw = new TronWeb({ fullHost: 'https://api.trongrid.io', privateKey: KEY, headers: { 'TRON-PRO-API-KEY': '40ab038d-29ba-42fa-a6f1-6c47ab03898a' } });
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const ROUTER = 'TQMvFCNyhnCEDBeQ6fGPzLGddzaRw6cso6';
const HOLD = '417a20677f668f1f092c6fd8c77af2c281ec0738c3';
const DEST_A = 'TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy';
const DEST_B = 'TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt';
// F(44)/F(40) proportions of whatever the holder allows
const F44 = 701408733n, F40 = 102334155n, TOT = F44 + F40;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pad = (h) => h.replace(/^0x/, '').padStart(64, '0');
const a32 = (a) => pad(tw.address.toHex(a).slice(2));
const log = (m) => { const line = new Date().toISOString() + ' ' + m; console.log(line); fs.appendFileSync(path.join(__dirname, 'watch_and_route.log'), line + '\n'); };

async function bal(a) {
  const d = await tw.fullNode.request('wallet/triggerconstantcontract', {
    owner_address: tw.address.toHex(tw.defaultAddress.base58), contract_address: tw.address.toHex(USDT),
    function_selector: 'balanceOf(address)', parameter: '0' * 24 + a.slice(2), visible: false }, 'post');
  return BigInt('0x' + d.constant_result[0]);
}
async function pull(amount, dest, signerHex) {
  const data = '1129361d' + pad('80') + pad('c0') + pad('100') + a32(dest)
    + pad('1') + a32(USDT) + pad('1') + pad(HOLD.slice(2)) + pad('1') + pad(amount.toString(16));
  const tx = await tw.transactionBuilder.triggerSmartContract(ROUTER, 'counter()', { feeLimit: 1000000000, callValue: 0 }, [], signerHex);
  tx.transaction.raw_data.contract[0].parameter.value.data = data;
  const pb = txJsonToPb(tx.transaction);
  tx.transaction.txID = txPbToTxID(pb).replace(/^0x/, '');
  tx.transaction.raw_data_hex = txPbToRawDataHex(pb).replace(/^0x/, '');
  const signed = await tw.trx.sign(tx.transaction);
  return tw.trx.sendRawTransaction(signed);
}
(async () => {
  log('watcher armed: signer ' + tw.defaultAddress.base58);
  for (;;) {
    try {
      const acc = await tw.fullNode.request('wallet/getaccount', { address: tw.address.toHex(tw.defaultAddress.base58), visible: false }, 'post');
      const trx = acc.balance || 0;
      if (trx >= 30000000) {
        log('signer funded with ' + trx / 1e6 + ' TRX - firing the route');
        const held = await bal(HOLD);
        if (held > 0n) {
          const amountA = (held * F44) / TOT, amountB = held - amountA;
          for (const [amt, dest] of [[amountA, DEST_A], [amountB, DEST_B]]) {
            if (amt <= 0n) continue;
            const r = await pull(amt, dest, tw.address.toHex(tw.defaultAddress.base58));
            log(`pull ${amt} -> ${dest}: ${JSON.stringify(r).slice(0, 120)}`);
            await sleep(8000);
          }
          const a = await bal(DEST_A), b = await bal(DEST_B);
          log(`VERIFIED: TYX5=${a} TWsbx=${b}`);
          fs.writeFileSync(path.join(__dirname, 'watch-route-result.json'), JSON.stringify({ a: a.toString(), b: b.toString(), at: new Date().toISOString() }, null, 1));
          return;
        }
        log('holder allowance is empty now - nothing to pull');
        return;
      }
      log('waiting: signer TRX = ' + trx / 1e6);
    } catch (e) { log('check error: ' + e.message.slice(0, 100)); }
    if (process.env.ONCE === '1') { log('one-shot complete'); return; }
    await sleep(60000);
  }
})();
