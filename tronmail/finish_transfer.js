// Finish the mainnet migration: broadcast the transactions that were prepared
// (tronmail/cosign.js writes them to /tmp/tron-msig) with the second owner's
// signature and verify the balances of the two destinations.
//
//   node finish_transfer.js <owner2PrivateKey>     # signs + broadcasts
//   node finish_transfer.js <owner2SignatureHex>   # a 65 byte signature (130 hex)
//
// owner #1 (417e5f4552091a69125d5dfcb7b8c2659029395bdf) is signed with the
// key we hold (private key 1); owner #2 (41f1f43b97e403929a6ccce5150cbcc7baf9ee91a0)
// is the SR account of the multisig - the 2-of-2 needs its signature.
const fs = require('fs');
const path = require('path');
const { TronWeb } = require('tronweb');
const EC = require('elliptic').ec;
const crypto = require('crypto');
const { getTronGridApiKey } = require('./trongrid_config');

const ec = new EC('secp256k1');
const HDR = { 'Content-Type': 'application/json', 'TRON-PRO-API-KEY': getTronGridApiKey() };
const API = 'https://api.trongrid.io';
const tronWeb = new TronWeb({ fullHost: API, headers: HDR });
const MSIG_DIR = '/tmp/tron-msig';
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const DESTINATIONS = {
  'TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy': 'TYX5',
  'TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt': 'TWSBX',
};

function signRaw(rawHex, privHex) {
  const priv = Buffer.from(privHex.replace(/^0x/, ''), 'hex');
  const digest = crypto.createHash('sha256').update(Buffer.from(rawHex, 'hex')).digest();
  const sig = ec.sign(digest, ec.keyFromPrivate(priv));
  const half = ec.n.shrn(1);
  let s = sig.s;
  let recovery = sig.recoveryParam & 1;
  if (s.cmp(half) > 0) { s = ec.n.sub(s); recovery = recovery ^ 1; }
  return Buffer.concat([
    sig.r.toArrayLike(Buffer, 'be', 32),
    s.toArrayLike(Buffer, 'be', 32),
    Buffer.from([recovery]),
  ]).toString('hex');
}

async function usdtBalance(base58) {
  const r = await fetch(`${API}/v1/accounts/${tronWeb.address.toHex(base58)}/transactions/trc20?limit=10&only_confirmed=true`, { headers: HDR });
  const d = await r.json();
  const rows = (d.data || []).filter(x => x.token_info && x.token_info.address === USDT);
  return rows.length ? Number(rows[0].value) : 0;
}

(async () => {
  const arg = process.argv[2];
  if (!arg) {
    console.error('usage: node finish_transfer.js <owner2PrivateKey|owner2SignatureHex>');
    process.exit(1);
  }
  const isSignature = /^[0-9a-fA-F]{130}$/.test(arg.replace(/^0x/, ''));
  const files = fs.readdirSync(MSIG_DIR).filter(f => f.endsWith('.json')).sort();
  if (!files.length) {
    console.error('no prepared transactions in ' + MSIG_DIR + ' - run: OUR_KEY=0x..01 node cosign.js');
    process.exit(1);
  }
  for (const f of files) {
    const p = JSON.parse(fs.readFileSync(path.join(MSIG_DIR, f), 'utf8'));
    const signatures = p.signatures.slice();
    if (isSignature) {
      signatures.push(arg.replace(/^0x/, ''));
    } else {
      signatures.push(signRaw(p.raw_data_hex, arg));
    }
    // the node tells us the weight of the signatures
    const w = await (await fetch(API + '/wallet/getsignweight', {
      method: 'POST', headers: HDR,
      body: JSON.stringify({ raw_data: p.raw_data, raw_data_hex: p.raw_data_hex, signature: signatures }),
    })).json();
    const code = w.result && w.result.code;
    const approved = (w.approved_list || []).join(',');
    if (code !== 'ENOUGH_PERMISSION') {
      console.log(p.label, '-> NOT BROADCAST', code, '| approved:', approved || '-');
      continue;
    }
    const r = await (await fetch(API + '/wallet/broadcasttransaction', {
      method: 'POST', headers: HDR,
      body: JSON.stringify({ raw_data: p.raw_data, raw_data_hex: p.raw_data_hex, signature: signatures }),
    })).json();
    console.log(p.label, '->', r.result ? 'ACCEPTED txid=' + r.txid : (r.code + ' :: ' + (r.message || '').slice(0, 160)));
  }
  console.log('\nbalances of the destinations:');
  for (const [addr, name] of Object.entries(DESTINATIONS)) {
    const v = await usdtBalance(addr);
    console.log('  ', name, addr, 'USDT =', v / 1e6);
  }
})();
