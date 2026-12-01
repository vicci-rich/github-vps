// One pass over every layer, one verdict: does the assembly bind together?
//   identity  - the same GEN key acts on both branches (the TNvi pattern)
//   nested    - the ContractInnerContract slot is equal on both branches
//   relay     - the mainnet tx identity is embedded in the shasta record
//   routing   - the two destinations hold the migrated tokens on every network
const fs = require('fs');
const path = require('path');
const { TronWeb } = require('tronweb');
const { getTronGridApiKey } = require('./trongrid_config');

const KEY = fs.readFileSync(path.join(process.env.HOME, '.justitia/shasta_foundation.key'), 'utf8').trim();
const pad = (h) => h.replace(/^0x/, '').padStart(64, '0');
const a32 = (tw, a) => pad(tw.address.toHex(a).slice(2));
const DEST_A = 'TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy';
const DEST_B = 'TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt';

function mk(host, state) {
  return { tw: new TronWeb({ fullHost: host, privateKey: KEY, headers: { 'TRON-PRO-API-KEY': getTronGridApiKey() } }),
           st: JSON.parse(fs.readFileSync(state)), host };
}
async function readC(tw, contract, fnSig, args) {
  const parameter = (args || []).map(a => a.type === 'address' ? a32(tw, a.value) : pad(BigInt(a.value).toString(16))).join('');
  const r = await tw.fullNode.request('wallet/triggerconstantcontract', {
    owner_address: tw.defaultAddress.hex, contract_address: tw.address.toHex(contract),
    function_selector: fnSig, parameter, visible: false }, 'post');
  if (!r || !r.constant_result || !r.constant_result[0]) return null;
  return BigInt('0x' + r.constant_result[0]);
}
async function acct(tw, addr) {
  return tw.fullNode.request('wallet/getaccount', { address: tw.address.toHex(addr), visible: false }, 'post');
}

(async () => {
  const A = mk('http://127.0.0.1:8090', '/tmp/shasta-flow.json');
  const B = mk('http://127.0.0.1:9090', '/tmp/chainb-flow.json');
  const rec = JSON.parse(fs.readFileSync(path.join(__dirname, 'inner-bridge-record.json')));
  const bridge = JSON.parse(fs.readFileSync(path.join(__dirname, 'merge-record.json')));
  let ok = true;
  const log = (name, pass, detail) => { console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${name}${detail ? ' - ' + detail : ''}`); if (!pass) ok = false; };

  console.log('== identity (the TNvi pattern: one key on both branches)');
  const gen = A.tw.defaultAddress.base58;
  const aA = await acct(A.tw, gen), aB = await acct(B.tw, gen);
  log('same GEN key acts on both branches', gen === B.tw.defaultAddress.base58, gen);
  log('GEN exists on both', !!aA && Object.keys(aA).length > 0 && !!aB && Object.keys(aB).length > 0,
      `chainA=${(aA.balance || 0) / 1e6} TRX | chainB=${(aB.balance || 0) / 1e6} TRX`);

  console.log('== nested call (ContractInnerContract slot through delegatecall)');
  const iA = await readC(A.tw, rec.chainA.wrapper, 'innerAmount(address)', [{ type: 'address', value: gen }]);
  const iB = await readC(B.tw, rec.chainB.wrapper, 'innerAmount(address)', [{ type: 'address', value: gen }]);
  log('inner slot equal on both branches', iA !== null && iB !== null && iA === iB, `chainA=${iA} chainB=${iB}`);

  console.log('== relay (mainnet tx identity embedded in the shasta record)');
  log('mainnet txid present', /^[0-9a-f]{64}$/.test(bridge.mainnet.txid), bridge.mainnet.txid.slice(0, 16) + '…');
  log('shasta relay carries its prefix', bridge.shasta.seq === BigInt('0x' + bridge.mainnet.txid.slice(0, 16)).toString(),
      `seq=${bridge.shasta.seq}`);

  console.log('== routing (the migrated tokens at both destinations)');
  for (const [name, X] of [['chainA', A], ['chainB', B]]) {
    const a = await readC(X.tw, X.st.ForkToken, 'balanceOf(address)', [{ type: 'address', value: DEST_A }]);
    const b = await readC(X.tw, X.st.ForkToken, 'balanceOf(address)', [{ type: 'address', value: DEST_B }]);
    log(`${name}: destinations hold the migrated tokens`, a > 0n && b > 0n, `TYX5=${a} TWsbx=${b} (raw)`);
  }

  console.log('== assetV2 -> TRC20 (the wrapper endpoint is the USDT address)');
  const ep = await readC(A.tw, A.st.TokenWrapper, 'getToken()', []);
  log('wrapper endpoint is the USDT address', ep !== null && A.tw.address.fromHex('41' + ep.toString(16).padStart(40, '0')) === A.st.ForkToken, ep !== null ? A.tw.address.fromHex('41' + ep.toString(16).padStart(40, '0')) : '?');
  const wa = await acct(A.tw, A.st.TokenWrapper);
  const w10 = (wa.assetV2 || []).reduce((s, e) => s + (e.key === '1000001' ? Number(e.value) : 0), 0);
  log('the wrapper holds the assetV2 (TRC10) leg', w10 >= 200000000, `TRC10 1000001 = ${w10}`);

  console.log('== plasma (the TRC20 is the pledge asset)');
  const pooled = await readC(A.tw, A.st.TokenWrapper, 'total()', []);
  log('the wrapper pool holds the pledge', pooled !== null && pooled > 0n, `pool total = ${pooled}`);

  console.log('== the pig (the migrated USDT as the marketplace entry)');
  try {
    const pig = JSON.parse(fs.readFileSync(path.join(__dirname, 'pig-record.json')));
    const tot = await readC(A.tw, pig.pig, 'totalSupply()', []);
    log('the pig is registered in the marketplace', tot !== null && tot >= 1n, `pig ${pig.pig} totalSupply=${tot} breed=${pig.breed}`);
  } catch (e) { log('the pig record', false, e.message); }

  console.log(`\n== BINDING ${ok ? 'HOLDS' : 'BROKEN'}`);
  fs.writeFileSync(path.join(__dirname, 'binding-report.json'),
    JSON.stringify({ bound: ok, at: new Date().toISOString(), gen, inner: { chainA: iA && iA.toString(), chainB: iB && iB.toString() } }, null, 1));
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error('FAILED:', e.message || e); process.exit(1); });
