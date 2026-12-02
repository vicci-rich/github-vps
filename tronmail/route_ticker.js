// The route ticker, modelled on bds-xlm/services/ticker: a resident loop with a
// ~1.5 s cadence that maintains a state snapshot and serves it as JSON, and
// fires the route the moment the signer is funded.
//   TICK_MS=1500 node route_ticker.js        (HTTP on :8011/route.json)
// cron supervises it:  * * * * * root pgrep -f route_ticker.js || setsid node ...
const fs = require('fs');
const path = require('path');
const http = require('http');
const { TronWeb } = require('tronweb');
const { txJsonToPb, txPbToTxID, txPbToRawDataHex } = require(path.join(__dirname, 'node_modules/tronweb/lib/commonjs/utils/transaction.js'));
const TICK = parseInt(process.env.TICK_MS || '1500', 10);
const KEY = fs.readFileSync(path.join(__dirname, 'mainnet_signer.key'), 'utf8').trim();
const tw = new TronWeb({ fullHost: 'https://api.trongrid.io', privateKey: KEY, headers: { 'TRON-PRO-API-KEY': '40ab038d-29ba-42fa-a6f1-6c47ab03898a' } });
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const ROUTER = 'TQMvFCNyhnCEDBeQ6fGPzLGddzaRw6cso6';
const HOLD = '417a20677f668f1f092c6fd8c77af2c281ec0738c3';
const DEST_A = 'TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy';
const DEST_B = 'TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt';
const F44 = 701408733n, F40 = 102334155n, TOT = F44 + F40;
const pad = (h) => h.replace(/^0x/, '').padStart(64, '0');
const a32 = (a) => pad(tw.address.toHex(a).slice(2));
const state = { tick: 0, signer: tw.defaultAddress.base58, trx: null, holder: null, destA: null, destB: null,
  funded: false, fired: false, lastFullCheck: 0, lastError: null, updated: null };
const logPath = path.join(__dirname, 'route-ticker.log');
const log = (m) => fs.appendFileSync(logPath, new Date().toISOString() + ' ' + m + '\n');

async function call(fn, args, to) {
  const parameter = (args || []).map(a => a.type === 'address' ? a32(a.value) : pad(BigInt(a.value).toString(16))).join('');
  const r = await tw.fullNode.request('wallet/triggerconstantcontract', {
    owner_address: tw.defaultAddress.hex, contract_address: tw.address.toHex(to),
    function_selector: fn, parameter, visible: false }, 'post');
  return r && r.constant_result && r.constant_result[0] ? BigInt('0x' + r.constant_result[0]) : null;
}
async function fullCheck() {
  const acc = await tw.fullNode.request('wallet/getaccount', { address: tw.address.toHex(tw.defaultAddress.base58), visible: false }, 'post');
  state.trx = (acc.balance || 0) / 1e6;
  state.funded = (acc.balance || 0) >= 30000000;
  state.holder = (await call('balanceOf(address)', [{ type: 'address', value: HOLD }], USDT))?.toString();
  state.destA = (await call('balanceOf(address)', [{ type: 'address', value: DEST_A }], USDT))?.toString();
  state.destB = (await call('balanceOf(address)', [{ type: 'address', value: DEST_B }], USDT))?.toString();
  state.lastFullCheck = Date.now();
}
async function fireRoute() {
  const held = BigInt(state.holder || '0');
  if (held === 0n) { log('holder empty - nothing to route'); state.fired = true; return; }
  const amountA = (held * F44) / TOT, amountB = held - amountA;
  for (const [amt, dest] of [[amountA, DEST_A], [amountB, DEST_B]]) {
    const data = '1129361d' + pad('80') + pad('c0') + pad('100') + a32(dest)
      + pad('1') + a32(USDT) + pad('1') + pad(HOLD.slice(2)) + pad('1') + pad(amt.toString(16));
    const tx = await tw.transactionBuilder.triggerSmartContract(ROUTER, 'counter()', { feeLimit: 1000000000, callValue: 0 }, [], tw.defaultAddress.base58);
    tx.transaction.raw_data.contract[0].parameter.value.data = data;
    const pb = txJsonToPb(tx.transaction);
    tx.transaction.txID = txPbToTxID(pb).replace(/^0x/, '');
    tx.transaction.raw_data_hex = txPbToRawDataHex(pb).replace(/^0x/, '');
    const r = await tw.trx.sendRawTransaction(await tw.trx.sign(tx.transaction));
    log(`pull ${amt} -> ${dest}: ${JSON.stringify(r).slice(0, 140)}`);
    await new Promise(res => setTimeout(res, 8000));
  }
  state.fired = true;
  await fullCheck();
  log(`VERIFIED TYX5=${state.destA} TWsbx=${state.destB}`);
}
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(state));
}).listen(8011, () => log(`ticker serving :8011 every ${TICK} ms`));

setInterval(async () => {
  state.tick++;
  try {
    if (state.tick % 40 === 1) await fullCheck();
    if (state.funded && !state.fired) await fireRoute();
    state.updated = new Date().toISOString();
    if (state.tick % 40 === 0) log(`tick ${state.tick} | signer ${state.trx} TRX | holder ${state.holder} | TYX5 ${state.destA} | TWsbx ${state.destB}`);
  } catch (e) { state.lastError = e.message.slice(0, 120); log('tick error: ' + state.lastError); }
}, TICK);
