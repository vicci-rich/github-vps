// The simplest money path to the two destination wallets: a plain TRC20 USDT
// transfer from an account that is 1-of-1 (no multisig, no router).
//
//   TSACyoeqgCqmGfeLzkw3ZAHnq7j3BdEJpa  holds 9 502.661230 USDT (1-of-1)
//   TNviBTAmdtQC95oGA4YcWjmnVM19FLPQ4F  holds 1 300 136.947593 USDT (1-of-1)
//
// usage:
//   node direct_transfer.js --prepare                 write the unsigned txs
//   node direct_transfer.js <privateKey>              sign + broadcast + verify
//   OWNER_SIG=<file with the 65 byte signature> node direct_transfer.js
//
// The prepared transactions are in /tmp/tron-msig/direct_*.json (raw_data +
// raw_data_hex + txID) so they can also be signed in an offline wallet and the
// signature pasted back here.
const fs = require('fs');
const crypto = require('crypto');
const EC = require('elliptic').ec;
const { TronWeb } = require('tronweb');
const { getTronGridApiKey } = require('./trongrid_config');

const ec = new EC('secp256k1');
const HDR = { 'Content-Type': 'application/json', 'TRON-PRO-API-KEY': getTronGridApiKey() };
const API = 'https://api.trongrid.io';
const tronWeb = new TronWeb({ fullHost: API, headers: HDR });

const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const FROM = process.env.FROM_ADDR || 'TSACyoeqgCqmGfeLzkw3ZAHnq7j3BdEJpa';
const LEGS = [
  { to: 'TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy', amount: 701408733, label: 'USDT -> TYX5 (F44 = 701.408733)' },
  { to: 'TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt', amount: 102334155, label: 'USDT -> TWSBX (F40 = 102.334155)' },
];

const vi = (n) => { const o = []; n = Math.floor(n); do { let b = n % 128; n = Math.floor(n / 128); o.push(b | (n ? 0x80 : 0)); } while (n); return Buffer.from(o); };
const ld = (f, b) => Buffer.concat([vi((f << 3) | 2), vi(b.length), b]);
const vb = (f, v) => Buffer.concat([vi((f << 3) | 0), vi(v)]);
const pbString = (f, s) => ld(f, Buffer.from(s, 'utf8'));
function b58ToHex(b58) {
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const c of b58) n = n * 58n + BigInt(A.indexOf(c));
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  return Buffer.from(hex, 'hex').subarray(0, 21).toString('hex');
}
const w = (n) => BigInt(n).toString(16).padStart(64, '0');

function signRaw(rawHex, privHex) {
  const priv = Buffer.from(privHex.replace(/^0x/, ''), 'hex');
  const digest = crypto.createHash('sha256').update(Buffer.from(rawHex, 'hex')).digest();
  const sig = ec.sign(digest, ec.keyFromPrivate(priv));
  const half = ec.n.shrn(1);
  let s = sig.s, recovery = sig.recoveryParam & 1;
  if (s.cmp(half) > 0) { s = ec.n.sub(s); recovery = recovery ^ 1; }
  return Buffer.concat([sig.r.toArrayLike(Buffer, 'be', 32), s.toArrayLike(Buffer, 'be', 32), Buffer.from([recovery])]).toString('hex');
}

async function usdtBalance(base58) {
  // the real balance (balanceOf), not the last transfer amount
  const data = '70a08231' + '0'.repeat(24) + tronWeb.address.toHex(base58).slice(2);
  const r = await (await fetch(API + '/wallet/triggerconstantcontract', {
    method: 'POST', headers: HDR,
    body: JSON.stringify({ owner_address: tronWeb.address.toHex(base58), contract_address: tronWeb.address.toHex(USDT), data }),
  })).json();
  const cr = r.constant_result || [];
  return cr.length && cr[0] !== '0x' ? Number(BigInt('0x' + cr[0])) : 0;
}
async function balances(from) {
  const out = {};
  for (const a of [from, ...LEGS.map(l => l.to)]) out[a] = await usdtBalance(a);
  return out;
}

(async () => {
  const prepare = process.argv.includes('--prepare');
  const key = process.argv.slice(2).find(a => !a.startsWith('--'));

  const b = await balances(FROM);
  console.log('balances now (USDT):');
  for (const [k, v] of Object.entries(b)) console.log('  ', k, v / 1e6);

  const block = await (await fetch(API + '/wallet/getnowblock', { headers: HDR })).json();
  const num = BigInt(block.block_header.raw_data.number);
  const blockId = Buffer.from(block.blockID, 'hex');
  const refBlockBytes = Buffer.from(num.toString(16).padStart(16, '0').slice(12), 'hex');
  const refBlockHash = blockId.subarray(8, 16);

  const prepared = [];
  for (const leg of LEGS) {
    const data = 'a9059cbb' + w(0) // the TRC20 transfer selector
      + w(0).slice(0, 24) + b58ToHex(leg.to).slice(2) + w(leg.amount);
    const value = {
      owner_address: b58ToHex(FROM), contract_address: b58ToHex(USDT), data, call_value: 0,
    };
    const inner = Buffer.concat([
      pbString(1, value.owner_address), pbString(2, value.contract_address), pbString(3, value.data),
    ]);
    const contract = Buffer.concat([vb(1, 31), ld(2, inner)]);
    const now = Date.now();
    const raw = Buffer.concat([
      ld(1, refBlockBytes), ld(4, refBlockHash), vb(8, now + 60000000), ld(11, contract), vb(14, now),
    ]);
    const raw_data = {
      contract: [{ parameter: { type_url: 'type.googleapis.com/protocol.TriggerSmartContract', value }, type: 'TriggerSmartContract' }],
      ref_block_bytes: refBlockBytes.toString('hex'),
      ref_block_hash: refBlockHash.toString('hex'),
      expiration: now + 60000000, timestamp: now,
    };
    prepared.push({ label: leg.label, raw_data, raw_data_hex: raw.toString('hex'), to: leg.to, amount: leg.amount });
  }

  fs.mkdirSync('/tmp/tron-msig', { recursive: true });
  const tag = FROM.startsWith('TNvi') ? 'tnvi' : 'tsac';
  prepared.forEach((p, i) => {
    const f = `/tmp/tron-msig/direct_${tag}_${i}.json`;
    fs.writeFileSync(f, JSON.stringify(p, null, 1));
    console.log('prepared', f, '|', p.label);
  });

  if (prepare) {
    console.log('\nsign raw_data_hex with the key of', FROM, 'and run:');
    console.log('  OWNER_SIG=<file with the 65 byte signature> node direct_transfer.js');
    return;
  }
  if (!key && !process.env.OWNER_SIG) {
    console.error('usage: node direct_transfer.js <privateKey> | --prepare');
    process.exit(1);
  }
  for (const p of prepared) {
    let sig;
    if (process.env.OWNER_SIG) {
      sig = fs.readFileSync(process.env.OWNER_SIG, 'utf8').trim().replace(/^0x/, '');
    } else {
      sig = signRaw(p.raw_data_hex, key);
    }
    const r = await (await fetch(API + '/wallet/broadcasttransaction', {
      method: 'POST', headers: HDR,
      body: JSON.stringify({ raw_data: p.raw_data, raw_data_hex: p.raw_data_hex, signature: [sig] }),
    })).json();
    console.log(p.label, '->', r.result ? 'ACCEPTED txid=' + r.txid : (r.code + ' :: ' + (r.message || '').slice(0, 160)));
  }
  await new Promise(res => setTimeout(res, 8000));
  const after = await balances(FROM);
  console.log('\nbalances after (USDT):');
  for (const [k, v] of Object.entries(after)) console.log('  ', k, v / 1e6);
})();
