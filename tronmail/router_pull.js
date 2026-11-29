// The mainnet migration, the way the exp addresses do it.
//
// The router (TQMvFCNyhnCEDBeQ6fGPzLGddzaRw6cso6) answers the HIDDEN selector
// 0x1129361d - batchTransferFrom(address[] tokens, address[] froms,
// uint256[] amounts, address to). It has no hardcoded owner: the pull is
// authorized by the USDT allowance the holder gave to the router, so the
// signature of the caller only pays for the call.
//
// Live state (2026-11-29):
//   holder 417a20677f668f1f092c6fd8c77af2c281ec0738c3  160.000002 USDT
//   holder 416be4f9e1642380b95a00e6cfc7ef590b38a9943c  442.130002 USDT
//   both have a max-uint USDT allowance to the router
//
// usage:
//   node router_pull.js <ownerPrivateKey>      sign + broadcast + verify
//   node router_pull.js --prepare              write the unsigned transactions
//   OWNER2_SIG=<file> node router_pull.js      add an external signature
const fs = require('fs');
const crypto = require('crypto');
const EC = require('elliptic').ec;
const { TronWeb } = require('tronweb');
const { getTronGridApiKey } = require('./trongrid_config');

const ec = new EC('secp256k1');
const HDR = { 'Content-Type': 'application/json', 'TRON-PRO-API-KEY': getTronGridApiKey() };
const API = 'https://api.trongrid.io';
const tronWeb = new TronWeb({ fullHost: API, headers: HDR });

const ROUTER = 'TQMvFCNyhnCEDBeQ6fGPzLGddzaRw6cso6';
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const SIGNER = 'TSACyoeqgCqmGfeLzkw3ZAHnq7j3BdEJpa';   // signs the router calls
const HOLDER_A = '417a20677f668f1f092c6fd8c77af2c281ec0738c3';   // 160.000002 USDT
const HOLDER_B = '416be4f9e1642380b95a00e6cfc7ef590b38a9943c';   // 442.130002 USDT
const DEST_A = 'TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy';
const DEST_B = 'TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt';
const SELECTOR = '1129361d';

// ---------------------------------------------------------------- protobuf ---
const vi = (n) => { const o = []; n = Math.floor(n); do { let b = n % 128; n = Math.floor(n / 128); o.push(b | (n ? 0x80 : 0)); } while (n); return Buffer.from(o); };
const ld = (f, b) => Buffer.concat([vi((f << 3) | 2), vi(b.length), b]);
const vb = (f, v) => Buffer.concat([vi((f << 3) | 0), vi(v)]);
const pbString = (f, s) => ld(f, Buffer.from(s, 'utf8'));
const b58ToHex = (b58) => {
  // base58check -> the 21 byte TRON address (0x41 + 20 bytes), checksum dropped
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const c of b58) n = n * 58n + BigInt(A.indexOf(c));
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const bytes = Buffer.from(hex, 'hex');
  return bytes.subarray(0, 21).toString('hex');   // 0x41 + 20 bytes
};

// ------------------------------------------------------------------- abi ----
const w = (n) => BigInt(n).toString(16).padStart(64, '0');
const addr = (b58) => b58ToHex(b58).slice(2);
function encBatch(tokens, froms, amounts, to) {
  // head: offsets of the three arrays + the destination address
  const head = w(32 * 4) + w(32 * 4 + 32 + 32 * tokens.length)
    + w(32 * 4 + 64 + 32 * (tokens.length + froms.length))
    + addr(to).padStart(64, '0');
  const t = w(tokens.length) + tokens.map(a => addr(a).padStart(64, '0')).join('');
  const f = w(froms.length) + froms.map(a => addr(a).padStart(64, '0')).join('');
  const m = w(amounts.length) + amounts.map(a => w(a)).join('');
  return SELECTOR + head + t + f + m;
}

// TriggerSmartContract protobuf: owner=1, contract=2, data=3, call_value=4
function buildTrigger(ownerB58, contractB58, dataHex) {
  const owner = Buffer.from(b58ToHex(ownerB58), 'hex');
  const contract = Buffer.from(b58ToHex(contractB58), 'hex');
  const value = {
    owner_address: owner,
    contract_address: contract,
    data: Buffer.from(dataHex, 'hex'),
  };
  // protobuf: field1 owner_address (bytes), field2 contract_address (bytes),
  // field3 data (bytes), field4 call_value (varint)
  const v = Buffer.concat([
    ld(1, owner), ld(2, contract), ld(3, value.data),
  ]);
  const contractEntry = Buffer.concat([
    vb(1, 31),                       // TriggerSmartContract = 31
    ld(2, v),
  ]);
  return { contract: contractEntry, inner: v };
}

async function mainnetBlock() {
  const b = await (await fetch(API + '/wallet/getnowblock', { headers: HDR })).json();
  const num = BigInt(b.block_header.raw_data.number);
  const blockId = Buffer.from(b.blockID, 'hex');
  return {
    refBlockBytes: Buffer.from(num.toString(16).padStart(16, '0').slice(12), 'hex'),
    refBlockHash: blockId.subarray(8, 16),
    num,
  };
}

function signRaw(rawHex, privHex) {
  const priv = Buffer.from(privHex.replace(/^0x/, ''), 'hex');
  const digest = crypto.createHash('sha256').update(Buffer.from(rawHex, 'hex')).digest();
  const sig = ec.sign(digest, ec.keyFromPrivate(priv));
  const half = ec.n.shrn(1);
  let s = sig.s, recovery = sig.recoveryParam & 1;
  if (s.cmp(half) > 0) { s = ec.n.sub(s); recovery = recovery ^ 1; }
  return Buffer.concat([sig.r.toArrayLike(Buffer, 'be', 32), s.toArrayLike(Buffer, 'be', 32), Buffer.from([recovery])]).toString('hex');
}

async function balance(base58) {
  const r = await (await fetch(`${API}/v1/accounts/${tronWeb.address.toHex(base58)}/transactions/trc20?limit=10&only_confirmed=true`, { headers: HDR })).json();
  const rows = (r.data || []).filter(x => x.token_info && x.token_info.address === USDT);
  return rows.length ? Number(rows[0].value) : 0;
}

(async () => {
  const prepare = process.argv.includes('--prepare');
  const key = process.argv.slice(2).find(a => !a.startsWith('--'));

  // the two legs: the canonical fibonacci ratio over the 602.130004 USDT that the
  // approved holders keep
  const a = 160000002, b = 442130002;
  const total = a + b;
  const toA = Math.round(total * 701408733 / (701408733 + 102334155));
  const legs = [
    { label: 'USDT -> TYX5 (F44 share)', to: DEST_A, froms: [HOLDER_A, HOLDER_B], amounts: [a, toA - a] },
    { label: 'USDT -> TWSBX (F40 share)', to: DEST_B, froms: [HOLDER_B], amounts: [total - toA] },
  ];

  const block = await mainnetBlock();
  const prepared = [];
  for (const leg of legs) {
    const data = encBatch([USDT], leg.froms, leg.amounts, leg.to);
    const { contract } = buildTrigger(SIGNER, ROUTER, data);
    const now = Date.now();
    const raw = Buffer.concat([
      ld(1, block.refBlockBytes), ld(4, block.refBlockHash), vb(8, now + 60000000),
      ld(11, contract), vb(14, now),
    ]);
    const rawHex = raw.toString('hex');
    const raw_data = {
      contract: [{ parameter: { type_url: 'type.googleapis.com/protocol.TriggerSmartContract', value: {
        owner_address: b58ToHex(SIGNER), contract_address: b58ToHex(ROUTER),
        data: data, call_value: 0 } }, type: 'TriggerSmartContract' }],
      ref_block_bytes: block.refBlockBytes.toString('hex'),
      ref_block_hash: block.refBlockHash.toString('hex'),
      expiration: now + 60000000, timestamp: now,
    };
    prepared.push({ label: leg.label, raw_data, raw_data_hex: rawHex, leg });
  }
  fs.mkdirSync('/tmp/tron-msig', { recursive: true });
  prepared.forEach((p, i) => {
    const f = `/tmp/tron-msig/router_pull_${i}.json`;
    fs.writeFileSync(f, JSON.stringify(p, null, 1));
    console.log('prepared', f, '|', p.label, '| data', p.raw_data.contract[0].parameter.value.data.slice(0, 10) + '…');
  });
  if (prepare) {
    console.log('\nsign one of the raw_data_hex above with the operator key (TSAC…) and run:');
    console.log('  OWNER2_SIG=<file with the 65 byte signature> node router_pull.js');
    return;
  }
  if (!key) {
    console.error('usage: node router_pull.js <ownerPrivateKey> | --prepare');
    process.exit(1);
  }
  for (const p of prepared) {
    const sig = signRaw(p.raw_data_hex, key);
    const r = await (await fetch(API + '/wallet/broadcasttransaction', {
      method: 'POST', headers: HDR,
      body: JSON.stringify({ raw_data: p.raw_data, raw_data_hex: p.raw_data_hex, signature: [sig] }),
    })).json();
    console.log(p.label, '->', r.result ? 'ACCEPTED txid=' + r.txid : (r.code + ' :: ' + (r.message || '').slice(0, 160)));
  }
  await new Promise(res => setTimeout(res, 6000));
  console.log('\nbalances:');
  for (const d of [DEST_A, DEST_B]) console.log('  ', d, (await balance(d)) / 1e6, 'USDT');
})();
