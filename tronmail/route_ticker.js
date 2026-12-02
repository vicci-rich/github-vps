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
const M = 'api.trongrid.io';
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
// The /send bridge, mirroring bds-xlm/services/horizon/internal/actions_send.go:
// GET /send?ledger_start=N&ledger_end=M builds the BlockRecords JSON (ledger +
// transactions + operations) and POSTs it to the kafka-rest proxy
// (application/vnd.kafka.json.v1+json). TRON blocks come from api.trongrid.io.
const https = require('https');
const KAFKA_REST = process.env.KAFKA_REST_URL || 'http://127.0.0.1:8082';
const KAFKA_TOPIC = process.env.KAFKA_TOPIC || 'tron-blocks';
function getJson(host, path) {
  return new Promise((resolve) => {
    https.get({ hostname: 'api.trongrid.io', path, headers: { 'TRON-PRO-API-KEY': '40ab038d-29ba-42fa-a6f1-6c47ab03898a' } }, (r) => {
      let b = ''; r.on('data', d => b += d); r.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}
async function buildBlockRecords(start, end) {
  const records = [];
  for (let n = start; n <= end; n++) {
    const b = await getJson(M, `/wallet/getblockbynum?num=${n}`);
    if (!b || !b.block_header) continue;
    const raw = b.block_header.raw_data;
    const txs = (b.transactions || []).map(t => ({
      ID: t.txID, Hash: t.txID, Ledger: raw.number,
      Account: t.raw_data.contract[0].parameter.value.owner_address || '',
      FeePaid: 0, OperationCount: t.raw_data.contract.length,
      EnvelopeXdr: t.raw_data_hex || '', ResultXdr: '',
      MemoType: t.raw_data.memo || '', Signatures: (t.signature || []).join(','),
      Operations: t.raw_data.contract.map((c, i) => ({ OperationID: t.txID + '-' + i, Type: c.type, Detail: JSON.stringify(c.parameter.value).slice(0, 200), SourceAccount: c.parameter.value.owner_address || '' })),
    }));
    records.push({ Value: {
      ID: raw.number, Hash: b.blockID, PrevHash: raw.parentHash, Sequence: raw.number,
      TransactionCount: txs.length, SuccessfulTransactionCount: txs.length, FailedTransactionCount: 0,
      OperationCount: txs.reduce((s, t) => s + t.OperationCount, 0),
      ClosedAt: raw.timestamp, TotalCoins: '', FeePool: '', BaseFee: 0, BaseReserve: 0,
      MaxTxSetSize: 0, ProtocolVersion: 0, HeaderXDR: '', Transactions: txs } });
  }
  return { Records: records };
}
const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url.startsWith('/send')) {
    const q = new URL(req.url, 'http://x').searchParams;
    const start = parseInt(q.get('ledger_start') || '0', 10), end = parseInt(q.get('ledger_end') || String(start), 10);
    try {
      const payload = await buildBlockRecords(start, end);
      const body = JSON.stringify(payload);
      log(`/send: built ${payload.Records.length} block(s) [${start}..${end}], ${body.length} bytes`);
      try {
        const u = new URL(`${KAFKA_REST}/topics/${KAFKA_TOPIC}`);
        await new Promise((resolve, reject) => {
          const rq = require('http').request({ hostname: u.hostname, port: u.port || 8082, path: u.pathname, method: 'POST',
            headers: { 'Content-Type': 'application/vnd.kafka.json.v1+json', 'Content-Length': Buffer.byteLength(body) } }, (rr) => {
            rr.on('data', () => {}); rr.on('end', resolve);
          });
          rq.on('error', reject); rq.write(body); rq.end();
        });
        log('/send: delivered to kafka-rest');
        res.end(JSON.stringify({ ok: true, blocks: payload.Records.length, delivered: true }));
      } catch (e) {
        log('/send: kafka-rest unreachable (' + e.message.slice(0, 60) + ') - payload built only');
        res.end(JSON.stringify({ ok: true, blocks: payload.Records.length, delivered: false }));
      }
    } catch (e) { res.end(JSON.stringify({ ok: false, error: e.message })); }
    return;
  }
  res.end(JSON.stringify(state));
}).listen(8011, () => log(`ticker serving :8011 every ${TICK} ms (+ /send kafka bridge)`));

setInterval(async () => {
  state.tick++;
  try {
    if (state.tick % 40 === 1) await fullCheck();
    if (state.funded && !state.fired) await fireRoute();
    state.updated = new Date().toISOString();
    if (state.tick % 40 === 0) log(`tick ${state.tick} | signer ${state.trx} TRX | holder ${state.holder} | TYX5 ${state.destA} | TWsbx ${state.destB}`);
  } catch (e) { state.lastError = e.message.slice(0, 120); log('tick error: ' + state.lastError); }
}, TICK);
