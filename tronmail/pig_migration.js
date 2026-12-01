// The migrated USDT enters the threePig marketplace as the new Pig:
//   deploy pigOwnership (the app's ERC721 marketplace contract, solc 0.5.9)
//   createPig(breed, id, pigHouse) with the migrated USDT's identity:
//     breed    = 1000001        (the TRC10 USDT id issued by the migration)
//     id       = last 8 hex of the ForkToken address (the 721/bigchaindb id analog)
//     pigHouse = 1
//   verify: totalSupply()==1 and pigIndexToOwner(0)==GEN
const fs = require('fs');
const path = require('path');
const { TronWeb } = require('tronweb');
const { getTronGridApiKey } = require('./trongrid_config');
const ART = JSON.parse(fs.readFileSync(path.join(__dirname, 'contracts/Pig.artifact.json')));
const KEY = fs.readFileSync(path.join(process.env.HOME, '.justitia/shasta_foundation.key'), 'utf8').trim();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pad = (h) => h.replace(/^0x/, '').padStart(64, '0');
const a32 = (tw, a) => pad(tw.address.toHex(a).slice(2));

async function main() {
  const tw = new TronWeb({ fullHost: 'http://127.0.0.1:8090', privateKey: KEY,
    headers: { 'TRON-PRO-API-KEY': getTronGridApiKey() } });
  const gen = tw.defaultAddress.base58;
  const st = JSON.parse(fs.readFileSync('/tmp/shasta-flow.json'));
  console.log('== 1. deploy the threePig marketplace (pigOwnership)');
  const dt = await tw.transactionBuilder.createSmartContract({
    abi: JSON.stringify(ART.abi), bytecode: ART.bytecode, parameters: [],
    feeLimit: 1000000000, callValue: 0, userFeePercentage: 100, originEnergyLimit: 10000000,
  }, gen);
  const dr = await tw.trx.sendRawTransaction(await tw.trx.sign(dt));
  if (!dr.result) throw new Error('deploy failed: ' + JSON.stringify(dr).slice(0, 150));
  await sleep(8000);
  const dinfo = await tw.fullNode.request('wallet/gettransactioninfobyid', { value: dr.transaction.txID }, 'post');
  const pig = tw.address.fromHex(dinfo.contract_address);
  console.log('   pigOwnership ->', pig);

  console.log('== 2. the migrated USDT as the new Pig');
  const tokenHex = tw.address.toHex(st.ForkToken);
  const BREED = 1000001;                          // the TRC10 USDT id of the migration
  const PID = parseInt(tokenHex.slice(-8), 16);   // the 721 id analog from the token address
  const HOUSE = 1;
  const tx = await tw.transactionBuilder.triggerSmartContract(pig, 'createPig(uint256,uint256,int8)',
    { feeLimit: 1000000000, callValue: 0 },
    [{ type: 'uint256', value: BREED.toString() }, { type: 'uint256', value: PID.toString() }, { type: 'int8', value: HOUSE }],
    gen);
  const r = await tw.trx.sendRawTransaction(await tw.trx.sign(tx.transaction));
  if (!r.result) throw new Error('createPig failed: ' + JSON.stringify(r).slice(0, 150));
  await sleep(8000);
  const pinfo = await tw.fullNode.request('wallet/gettransactioninfobyid', { value: r.transaction.txID }, 'post');
  if (pinfo.receipt && pinfo.receipt.result !== 'SUCCESS') throw new Error('createPig REVERTED');

  console.log('== 3. verify the pig on-chain');
  async function readC(fnSig, args) {
    const parameter = (args || []).map(a => a.type === 'address' ? a32(tw, a.value) : pad(BigInt(a.value).toString(16))).join('');
    const rr = await tw.fullNode.request('wallet/triggerconstantcontract', {
      owner_address: tw.defaultAddress.hex, contract_address: tw.address.toHex(pig),
      function_selector: fnSig, parameter, visible: false }, 'post');
    if (!rr || !rr.constant_result || !rr.constant_result[0]) return null;
    return BigInt('0x' + rr.constant_result[0]);
  }
  const total = await readC('totalSupply()', []);
  const owner0 = await readC('pigIndexToOwner(uint256)', [{ type: 'uint256', value: '0' }]);
  const ok = total === 1n && owner0 !== null && '41' + owner0.toString(16).padStart(40, '0') === tw.address.toHex(gen);
  console.log(`   totalSupply=${total} ownerOfPig0=${owner0 !== null ? tw.address.fromHex('41' + owner0.toString(16).padStart(40, '0')) : '?'}`);
  console.log(`\n== PIG ${ok ? 'REGISTERED' : 'MISMATCH'}: migrated USDT (breed ${BREED}, id ${PID}) is pig #0 on ${pig}`);
  const rec = { pig, breed: BREED, pig_id: PID, pigHouse: HOUSE, token: st.ForkToken, txid: r.transaction.txID, total: String(total), at: new Date().toISOString() };
  fs.writeFileSync(path.join(__dirname, 'pig-record.json'), JSON.stringify(rec, null, 1));
  process.exit(ok ? 0 : 1);
}
main().catch(e => { console.error('FAILED:', e.message || e); process.exit(1); });
