// TRON action trigger - the script bds/splitter/tron/action_workflow.go runs.
//
// Contract (bds/splitter/tron/action_workflow.go):
//   node <trigger_script> <network>
//   env: TRON_ACTION_ENDPOINT, TRON_OWNER_KEY (= $TRON_FUNDING_PRIVATE_KEY),
//        TRON_RESOURCE_SOURCE, TRON_MIGRATION_DESTINATION, TRON_MIGRATION_AMOUNT,
//        TRON_USDT_ADDRESS, TRON_ACTION_INPUT (= the confirmed-block payload)
//   the payload (bds/splitter/eos/schema.json shape):
//     { block_number, block_hash, confirmed, funding_address, router_address,
//       usdt_address, destination_address, network, fee_limit:0, amount,
//       trx: { USDT: { key:"USDT",
//                     value: { contract, amount, from, to, token_id:31 } } } }
//   the script must print "state": "broadcast" (or "built_unsigned" when it
//   could not sign) - the splitter checks for exactly those.
//
// The action itself is the router's hidden call (selector 0x1129361d =
// batchTransferFrom(address[],address[],uint256[],address)): the router pulls
// the token from the funding account that approved it and pays the
// destination; the internal tx it emits carries the trx object (the USDT
// address log with the token id).
//
// Signing follows bds-tron's multisign loop (stest/tron/wallet/common/client/
// utils/PublicMethedForMutiSign): sign every owner key, ask the node for the
// sign weight after each signature and stop on ENOUGH_PERMISSION.
//
// TRON wire format (java-tron): the digest is SHA256(raw_data bytes), the
// signature is r||s||recoveryId(0|1) (ECDSASignature.toByteArray writes v-27),
// and the TaPoS fields are ref_block_bytes = block number bytes [6:8],
// ref_block_hash = block id bytes [8:16].
const crypto = require('crypto');
const EC = require('elliptic').ec;
const { TronWeb } = require('tronweb');
const { getTronGridApiKey } = require('./trongrid_config');

const ec = new EC('secp256k1');
const MAINNET = 'https://api.trongrid.io';
const SHASTA = 'https://api.shasta.trongrid.io';
const ROUTER = 'TQMvFCNyhnCEDBeQ6fGPzLGddzaRw6cso6';
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const TSAC = 'TSACyoeqgCqmGfeLzkw3ZAHnq7j3BdEJpa';
const TRONGRID_API_KEY = getTronGridApiKey();
const HIDDEN_SELECTOR = '1129361d';   // batchTransferFrom(address[],address[],uint256[],address)

function word(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

function addressWord(address) {
  const hex = TronWeb.address.toHex(address).replace(/^41/, '');
  return word('0x' + hex);
}

function encodeBatch(tokens, froms, amounts, destination) {
  const tokenOffsets = '80';
  const tokenCount = word(tokens.length);
  const tokenWords = tokens.map(addressWord).join('');
  const fromOffsets = 'c0';
  const fromCount = word(froms.length);
  const fromWords = froms.map(addressWord).join('');
  const amountCount = word(amounts.length);
  const amountWords = amounts.map(word).join('');
  return HIDDEN_SELECTOR
    + word('0x80')
    + word('0xc0')
    + word('0x100')
    + addressWord(destination)
    + tokenCount + tokenWords
    + fromCount + fromWords
    + amountCount + amountWords;
}

// SHA256 over the raw_data bytes, low-S, header byte = recovery id (0|1)
function signRaw(rawHex, privateKey) {
  const priv = Buffer.from(privateKey.replace(/^0x/, ''), 'hex');
  const digest = crypto.createHash('sha256').update(Buffer.from(rawHex, 'hex')).digest();
  const key = ec.keyFromPrivate(priv);
  const sig = ec.sign(digest, key, { canonical: true });
  let recovery = sig.recoveryParam & 1;
  const half = ec.n.shrn(1);
  let s = sig.s;
  if (s.cmp(half) > 0) { s = ec.n.sub(s); recovery = recovery ^ 1; }
  return Buffer.concat([
    sig.r.toArrayLike(Buffer, 'be', 32),
    s.toArrayLike(Buffer, 'be', 32),
    Buffer.from([recovery]),
  ]).toString('hex');
}

function readActionInput() {
  const raw = process.env.TRON_ACTION_INPUT;
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error('TRON_ACTION_INPUT is not valid JSON: ' + error.message);
  }
}

// The action workflow adds the USDT object into the transaction object that is PUT
// (bds/splitter/eos/schema.json): trx is a oneOf of a string or an object, and the
// object carries the USDT entry
//   {"key":"USDT","value":{"contract":..,"amount":..,"from":..,"to":..,"token_id":31}}
function addUsdtObject(payload, usdt) {
  const object = payload && typeof payload.trx === 'object' && payload.trx !== null ? payload.trx : {};
  const entry = {
    key: 'USDT',
    value: {
      contract: usdt.contract,
      amount: usdt.amount,
      from: usdt.from,
      to: usdt.to,
      token_id: usdt.token_id,
    },
  };
  object.USDT = entry;
  payload.trx = object;
  return entry;
}

async function main() {
  const network = process.argv[2] === 'shasta' ? 'shasta' : 'mainnet';
  const fullHost = network === 'shasta' ? SHASTA : MAINNET;
  const payload = readActionInput();

  // the payload is the source of truth; the individual env vars are the fallback
  const source = (payload && payload.funding_address) || process.env.TRON_RESOURCE_SOURCE || TSAC;
  const destination = (payload && payload.destination_address)
    || process.env.TRON_MIGRATION_DESTINATION;
  const router = (payload && payload.router_address) || ROUTER;
  const usdt = (payload && payload.usdt_address) || process.env.TRON_USDT_ADDRESS || USDT;
  const amountRaw = (payload && payload.amount) || process.env.TRON_MIGRATION_AMOUNT || '0x1380acf';
  const trx = (payload && payload.trx) || null;
  if (!destination) {
    throw new Error('TRON_MIGRATION_DESTINATION is required');
  }
  const amount = BigInt(amountRaw);

  const tronWeb = new TronWeb({ fullHost });
  // add the USDT object into the transaction object that is PUT (the trx oneOf)
  const object = payload || {};
  const usdtEntry = addUsdtObject(object, {
    contract: usdt,
    amount: amount.toString(),
    from: source,
    to: destination,
    token_id: 31,                     // TriggerSmartContract - the TRC20 call type
  });
  const parameter = encodeBatch([usdt], [source], [amount], destination);
  const ownerAddress = TronWeb.address.toHex(source);
  const contractAddress = TronWeb.address.toHex(router);
  const builtResponse = await fetch(fullHost + '/wallet/triggersmartcontract', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'TRON-PRO-API-KEY': TRONGRID_API_KEY,
    },
    body: JSON.stringify({
      owner_address: ownerAddress,
      contract_address: contractAddress,
      data: parameter,
      call_value: 0,
      fee_limit: 0,
      visible: false,
    }),
  });
  const built = await builtResponse.json();
  if (!built.transaction) {
    throw new Error('router build failed: ' + JSON.stringify(built));
  }

  const tx = built.transaction;
  const result = {
    network,
    router,
    usdt,
    source,
    destination,
    amount: amount.toString(),
    trx: object.trx,          // the PUT object with the USDT entry added
    usdt_object: usdtEntry,
    raw_data_hex: tx.raw_data_hex,
  };

  const ownerKey = process.env.TRON_OWNER_KEY;
  if (!ownerKey) {
    const output = { state: 'built_unsigned', ...result };
    if (process.env.TRON_RESULT_OUTPUT) {
      require('fs').writeFileSync(process.env.TRON_RESULT_OUTPUT, JSON.stringify(output, null, 2) + '\n');
    }
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  // bds-tron multisign loop: sign, then ask the node whether the weight is enough
  const keys = [ownerKey, process.env.TRON_PARTNER_KEY].filter(Boolean);
  let weight = null;
  for (const key of keys) {
    const signatures = signaturesOf(tx, keys.slice(0, keys.indexOf(key) + 1));
    const w = await fetch(fullHost + '/wallet/getsignweight', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'TRON-PRO-API-KEY': TRONGRID_API_KEY,
      },
      body: JSON.stringify({ raw_data: tx.raw_data, raw_data_hex: tx.raw_data_hex, signature: signatures }),
    });
    weight = await w.json();
    if (weight.result && weight.result.code === 'ENOUGH_PERMISSION') break;
  }
  const signatures = signaturesOf(tx, keys);
  const approved = (weight && weight.approved_list) || [];
  const stillNeeded = ((weight && weight.permission && weight.permission.keys) || [])
    .map(k => k.address).filter(a => !approved.includes(a));

  if (!weight || !weight.result || weight.result.code !== 'ENOUGH_PERMISSION') {
    const output = {
      state: 'rejected',
      reason: (weight && weight.result && weight.result.code) || 'no sign weight',
      approved,
      still_needed: stillNeeded,
      ...result,
    };
    console.log(JSON.stringify(output, null, 2));
    if (process.env.TRON_RESULT_OUTPUT) {
      require('fs').writeFileSync(process.env.TRON_RESULT_OUTPUT, JSON.stringify(output, null, 2) + '\n');
    }
    return;
  }

  const broadcastResponse = await fetch(fullHost + '/wallet/broadcasttransaction', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'TRON-PRO-API-KEY': TRONGRID_API_KEY,
    },
    body: JSON.stringify({
      raw_data: tx.raw_data,
      raw_data_hex: tx.raw_data_hex,
      signature: signatures,
    }),
  });
  const broadcast = await broadcastResponse.json();
  const output = {
    state: broadcast.result ? 'broadcast' : 'rejected',
    txid: broadcast.txid,
    response: broadcast,
    ...result,
  };
  if (process.env.TRON_RESULT_OUTPUT) {
    require('fs').writeFileSync(process.env.TRON_RESULT_OUTPUT, JSON.stringify(output, null, 2) + '\n');
  }
  console.log(JSON.stringify(output, null, 2));
}

function signaturesOf(tx, keys) {
  return keys.map(key => signRaw(tx.raw_data_hex, key));
}

module.exports = {
  encodeBatch,
  addressWord,
  word,
  signRaw,
  HIDDEN_SELECTOR,
};

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
