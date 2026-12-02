// The autonomous mainnet route, run by the git-action workflow:
//   mode=pull      - the 160.000002 USDT batch from the approving holder,
//                    split F(44)/F(40) between the two destinations, each tx
//                    bound to the live mainnet head (TaPoS), then verified.
//   mode=multisig  - the 2-of-2 split (needs OWNER2_KEY as well as OUR_KEY).
// Secrets: MAINNET_KEY (pull signer) | OWNER2_KEY (+ OUR_KEY for multisig),
//          TRONGRID_API_KEY optional (falls back to the repo key).
const fs = require('fs');
const path = require('path');
const { TronWeb } = require('tronweb');
const { txJsonToPb, txPbToTxID, txPbToRawDataHex } = require(path.join(__dirname, 'node_modules/tronweb/lib/commonjs/utils/transaction.js'));

const API = process.env.TRONGRID_API_KEY || '40ab038d-29ba-42fa-a6f1-6c47ab03898a';
const MODE = process.env.MODE || 'pull';
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const ROUTER = 'TQMvFCNyhnCEDBeQ6fGPzLGddzaRw6cso6';
const HOLD = '417a20677f668f1f092c6fd8c77af2c281ec0738c3';
const DEST_A = 'TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy';
const DEST_B = 'TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt';
const F44 = 701408733n, F40 = 102334155n, TOT = F44 + F40;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pad = (h) => h.replace(/^0x/, '').padStart(64, '0');
const out = (m) => { console.log(m); if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, m + '\n'); };

async function main() {
  if (MODE === 'multisig') {
    out('multisig mode: delegate to cosign.js with OWNER2_KEY');
    require('child_process').execSync('node ' + path.join(__dirname, 'cosign.js') + ' ' + process.env.OWNER2_KEY, { stdio: 'inherit', env: process.env });
    return;
  }
  const key = process.env.MAINNET_KEY;
  if (!key) throw new Error('MAINNET_KEY secret is not set');
  const tw = new TronWeb({ fullHost: 'https://api.trongrid.io', privateKey: key, headers: { 'TRON-PRO-API-KEY': API } });
  const signer = tw.defaultAddress.base58;
  out(`signer ${signer}`);
  const acc = await tw.fullNode.request('wallet/getaccount', { address: tw.address.toHex(signer), visible: false }, 'post');
  out(`signer TRX ${(acc.balance || 0) / 1e6}`);
  if ((acc.balance || 0) < 30000000) throw new Error('signer needs >= 30 TRX for the pull energy');
  const bal = async (a) => {
    const d = await tw.fullNode.request('wallet/triggerconstantcontract', {
      owner_address: tw.address.toHex(signer), contract_address: tw.address.toHex(USDT),
      function_selector: 'balanceOf(address)', parameter: '0' * 24 + tw.address.toHex(a).slice(2), visible: false }, 'post');
    return BigInt('0x' + d.constant_result[0]);
  };
  const held = await bal(HOLD);
  out(`holder batch ${held}`);
  if (held === 0n) { out('holder is empty - nothing to pull'); return; }
  const amountA = (held * F44) / TOT, amountB = held - amountA;
  for (const [amt, dest] of [[amountA, DEST_A], [amountB, DEST_B]]) {
    const data = '1129361d' + pad('80') + pad('c0') + pad('100') + pad(tw.address.toHex(dest).slice(2))
      + pad('1') + pad(tw.address.toHex(USDT).slice(2)) + pad('1') + pad(tw.address.toHex(HOLD).slice(2))
      + pad('1') + pad(amt.toString(16));
    const tx = await tw.transactionBuilder.triggerSmartContract(ROUTER, 'counter()', { feeLimit: 1000000000, callValue: 0 }, [], tw.defaultAddress.base58);
    tx.transaction.raw_data.contract[0].parameter.value.data = data;
    const pb = txJsonToPb(tx.transaction);
    tx.transaction.txID = txPbToTxID(pb).replace(/^0x/, '');
    tx.transaction.raw_data_hex = txPbToRawDataHex(pb).replace(/^0x/, '');
    const r = await tw.trx.sendRawTransaction(await tw.trx.sign(tx.transaction));
    out(`pull ${amt} -> ${dest}: ${JSON.stringify(r).slice(0, 160)}`);
    await sleep(8000);
  }
  for (const [name, dest] of [['TYX5', DEST_A], ['TWsbx', DEST_B]]) {
    out(`VERIFIED ${name} ${dest} = ${(await bal(dest)) / 1000000n}.${String((await bal(dest)) % 1000000n).padStart(6, '0')} USDT`);
  }
}
main().catch(e => { console.error('FAILED:', e.message || e); process.exit(1); });
