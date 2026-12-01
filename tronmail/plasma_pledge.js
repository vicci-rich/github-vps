// The plasma game with the migrated USDT as the pledge asset (ERC20/TRC20
// reside/pledge): the TRC20 enters the wrapper's pool through the TransferFrom
// (approve + wrap = the deposit), then the 62-link fib plasma machinery runs:
// hub -> factory -> games -> runner, every game delegatecalling the hub (the
// hub's code executes in the game's storage - the same nested-call pattern).
const fs = require('fs');
const path = require('path');
const { TronWeb } = require('tronweb');
const { getTronGridApiKey } = require('./trongrid_config');
const ART = JSON.parse(fs.readFileSync(path.join(__dirname, 'contracts/plasma.artifacts.json')));
const KEY = fs.readFileSync(path.join(process.env.HOME, '.justitia/shasta_foundation.key'), 'utf8').trim();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pad = (h) => h.replace(/^0x/, '').padStart(64, '0');
const a32 = (tw, a) => pad(tw.address.toHex(a).slice(2));

async function main() {
  const tw = new TronWeb({ fullHost: 'http://127.0.0.1:8090', privateKey: KEY,
    headers: { 'TRON-PRO-API-KEY': getTronGridApiKey() } });
  const gen = tw.defaultAddress.base58;
  const st = JSON.parse(fs.readFileSync('/tmp/shasta-flow.json'));

  async function waitTx(txid) {
    for (let i = 0; i < 40; i++) {
      await sleep(2500);
      const info = await tw.fullNode.request('wallet/gettransactioninfobyid', { value: txid }, 'post').catch(() => null);
      if (info && (info.blockNumber || info.receipt)) return info;
    }
    throw new Error('tx never confirmed: ' + txid);
  }
  async function deploy(name, params) {
    const a = ART[name];
    const tx = await tw.transactionBuilder.createSmartContract({
      abi: JSON.stringify(a.abi), bytecode: a.bytecode, parameters: params || [],
      feeLimit: 1000000000, callValue: 0, userFeePercentage: 100, originEnergyLimit: 10000000,
    }, gen);
    const r = await tw.trx.sendRawTransaction(await tw.trx.sign(tx));
    if (!r.result) throw new Error('deploy ' + name + ' failed: ' + JSON.stringify(r).slice(0, 150));
    const info = await waitTx(r.transaction.txID);
    const addr = tw.address.fromHex(info.contract_address);
    console.log(`  [deploy] ${name} -> ${addr}`);
    return addr;
  }
  async function call(contract, fnSig, args) {
    const tx = await tw.transactionBuilder.triggerSmartContract(contract, fnSig,
      { feeLimit: 1000000000, callValue: 0 }, args || [], gen);
    const r = await tw.trx.sendRawTransaction(await tw.trx.sign(tx.transaction));
    if (!r.result) throw new Error(fnSig + ' broadcast failed: ' + JSON.stringify(r).slice(0, 150));
    const info = await waitTx(r.transaction.txID);
    if (info.receipt && info.receipt.result !== 'SUCCESS')
      throw new Error(fnSig + ' REVERTED: ' + JSON.stringify(info).slice(0, 200));
    return info;
  }
  async function readC(contract, fnSig, args) {
    const parameter = (args || []).map(a => a.type === 'address' ? a32(tw, a.value) : pad(BigInt(a.value).toString(16))).join('');
    const r = await tw.fullNode.request('wallet/triggerconstantcontract', {
      owner_address: tw.defaultAddress.hex, contract_address: tw.address.toHex(contract),
      function_selector: fnSig, parameter, visible: false }, 'post');
    if (!r || !r.constant_result || !r.constant_result[0]) return null;
    return BigInt('0x' + r.constant_result[0]);
  }

  // ---- 1. the ERC20/TRC20 reside/pledge: approve + wrap into the wrapper pool
  console.log('== 1. TRC20 pledge (approve + wrap = the TransferFrom deposit)');
  const PLEDGE = 50000000n; // 50 units of the migrated USDT (6 dec = 50.000000)
  await call(st.ForkToken, 'approve(address,uint256)', [{ type: 'address', value: st.TokenWrapper }, { type: 'uint256', value: PLEDGE.toString() }]);
  await call(st.TokenWrapper, 'wrap(uint256)', [{ type: 'uint256', value: PLEDGE.toString() }]);
  const wrapped = await readC(st.TokenWrapper, 'getWrapped(address)', [{ type: 'address', value: gen }]);
  const total = await readC(st.TokenWrapper, 'total()', []);
  console.log('   pledged in the pool: wrapped(gen) =', wrapped, '| pool total =', total);

  // ---- 2. the plasma game stack: hub -> factory -> games -> runner
  console.log('== 2. plasma machinery (hub / factory / runner + delegatecall games)');
  const hub = await deploy('FibonacciHub', []);
  const factory = await deploy('FibonacciFactory', [hub, st.TokenWrapper]);
  const runner = await deploy('FibonacciRunner', []);
  await call(runner, 'setFactory(address)', [{ type: 'address', value: factory }]);
  await call(factory, 'deployBatch(uint256)', [{ type: 'uint256', value: '3' }]);
  console.log('   games deployed:', (await readC(factory, 'gameCount()', [])).toString());

  // ---- 3. the fib linkage: every game delegatecalls the hub
  console.log('== 3. the linkage (62 delegate calls in the fork flow; 3 games here)');
  await call(runner, 'linkRange(uint256,uint256)', [{ type: 'uint256', value: '0' }, { type: 'uint256', value: '3' }]);
  for (let i = 0; i < 3; i++) {
    const g = tw.address.fromHex('41' + (await readC(factory, 'gameAt(uint256)', [{ type: 'uint256', value: i.toString() }])).toString(16).padStart(40, '0'));
    const res = await readC(g, 'result()', []);
    const calls = await readC(g, 'delegateCalls()', []);
    console.log(`   game[${i}] ${g} | result=${res} delegateCalls=${calls}`);
  }

  const ok = wrapped >= PLEDGE;
  console.log(`\n== RESIDE/PLEDGE ${ok ? 'VERIFIED' : 'MISMATCH'}: ${PLEDGE} TRC20 pledged, plasma games ran`);
  fs.writeFileSync(path.join(__dirname, 'plasma-pledge-record.json'), JSON.stringify({
    token: st.ForkToken, wrapper: st.TokenWrapper, pledge: PLEDGE.toString(),
    wrapped: String(wrapped), pool_total: String(total), hub, factory, runner,
    games: 3, at: new Date().toISOString() }, null, 1));
  process.exit(ok ? 0 : 1);
}
main().catch(e => { console.error('FAILED:', e.message || e); process.exit(1); });
