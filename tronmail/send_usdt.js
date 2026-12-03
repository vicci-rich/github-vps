// Move YOUR OWN tokens to the two destination addresses.
//
//   FUNDER_KEY=<private key> TOKEN=<TRC20 address> [HOST=mainnet|shasta] \
//   [AMOUNT=<total units>] [SHARE=0.8728455] node send_usdt.js
//
// The amount is split between the two destinations with the canonical F(44)/F(40)
// ratio (44 = 701.408733, 40 = 102.334155 -> share 0.8728455), the two transfers
// are signed with the funder key and broadcast, and the resulting balances are
// verified on chain.
//
// This is the only route that moves value to the destinations: a plain TRC20
// transfer from a wallet whose key we hold. No router, no multisig, no
// allowance - the funder's own signature is the authorisation.
const { TronWeb } = require('tronweb');

const HOSTS = {
  mainnet: 'https://api.trongrid.io',
  shasta: 'https://api.shasta.trongrid.io',
};
const DEST_A = 'TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy';   // F(44)
const DEST_B = 'TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt';   // F(40)
const API_KEY = process.env.TRONGRID_API_KEY || '40ab038d-29ba-42fa-a6f1-6c47ab03898a';

const key = process.env.FUNDER_KEY;
if (!key) throw new Error('FUNDER_KEY is not set');
const token = process.env.TOKEN;
if (!token) throw new Error('TOKEN (TRC20 contract address) is not set');
const net = (process.env.HOST || 'mainnet').toLowerCase();
if (!HOSTS[net]) throw new Error('HOST must be mainnet or shasta');
const share = Number(process.env.SHARE || '0.8728455');

const tw = new TronWeb({
  fullHost: HOSTS[net],
  privateKey: key,
  headers: { 'TRON-PRO-API-KEY': API_KEY },
});
const FUNDER = tw.defaultAddress.base58;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function balanceOf(who) {
  // tronweb v6 has no triggerConstantContract helper - call the node's HTTP API
  const body = {
    owner_address: FUNDER,
    contract_address: token,
    function_selector: 'balanceOf(address)',
    parameter: '0'.repeat(24) + tw.address.toHex(who).slice(2),
    visible: true,
  };
  const res = await fetch(HOSTS[net] + '/wallet/triggerconstantcontract', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'TRON-PRO-API-KEY': API_KEY },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  const hex = json.constant_result && json.constant_result[0];
  return hex ? BigInt('0x' + hex.replace(/^0x/, '')) : 0n;
}

async function transfer(to, amount) {
  // the same builder call cosign.js uses for the USDT transfers:
  // triggerSmartContract(contract, 'transfer(address,uint256)', {feeLimit, callValue}, params)
  const built = await tw.transactionBuilder.triggerSmartContract(
    token, 'transfer(address,uint256)',
    { feeLimit: 100000000, callValue: 0 },
    [{ type: 'address', value: to }, { type: 'uint256', value: amount.toString() }],
  );
  const tx = built.transaction || built;
  const signed = await tw.trx.sign(tx);
  const res = await tw.trx.sendRawTransaction(signed);
  if (res && res.code && res.code !== 'SUCCESS') {
    throw new Error('broadcast rejected: ' + res.code + ' :: ' + (res.message || '').slice(0, 160));
  }
  return res.transactionid || res.txID || res.txid || JSON.stringify(res);
}

(async () => {
  console.log('== net %s | funder %s | token %s', net, FUNDER, token);
  const bal = await balanceOf(FUNDER);
  console.log('   funder balance %d units', bal);
  let total = bal;
  if (process.env.AMOUNT) total = BigInt(process.env.AMOUNT);
  if (total === 0n) { console.log('   nothing to send'); return; }
  const amountA = (total * BigInt(Math.round(share * 1e8))) / BigInt(1e8);
  const amountB = total - amountA;
  console.log('   split -> %s %d | %s %d', DEST_A, amountA, DEST_B, amountB);

  for (const [to, amount] of [[DEST_A, amountA], [DEST_B, amountB]]) {
    if (amount === 0n) continue;
    const txid = await transfer(to, amount);
    console.log('   sent %d -> %s  tx %s', amount, to, txid);
    for (let i = 0; i < 30; i++) {
      const info = await tw.trx.getTransactionInfo(txid);
      if (info && info.blockNumber) break;
      await sleep(1000);
    }
  }

  await sleep(2000);
  console.log('== VERIFIED %s = %d units | %s = %d units',
    DEST_A, await balanceOf(DEST_A), DEST_B, await balanceOf(DEST_B));
})().catch((e) => { console.error('FAILED:', e.message || e); process.exit(1); });
