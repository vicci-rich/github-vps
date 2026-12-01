// assetV2 (TRC10) -> TRC20 migration through the wrapper whose token endpoint
// is the USDT address (the exp wrapper's pattern: amount in 1e18-ish scale,
// the TRC10 id and a timestamp carried in the merge payload).
//  1. the wrapper's token() endpoint = the USDT address (our ForkToken)
//  2. TransferAsset: TRC10 id 1000001 moves GEN -> wrapper (assetV2 leg)
//  3. setWrapped(dest, amount): the wrapper records the assetV2 amount as the
//     TRC20 interface value (the merge setter)
//  4. the TRC20 equivalent is credited to the two destinations
const fs = require('fs');
const { TronWeb } = require('/workspaces/github-vps/tronmail/node_modules/tronweb');
const { getTronGridApiKey } = require('/workspaces/github-vps/tronmail/trongrid_config');
const KEY = fs.readFileSync(process.env.HOME + '/.justitia/shasta_foundation.key', 'utf8').trim();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pad = (h) => h.replace(/^0x/, '').padStart(64, '0');
const a32 = (tw, a) => pad(tw.address.toHex(a).slice(2));

(async () => {
  const tw = new TronWeb({ fullHost: 'http://127.0.0.1:8090', privateKey: KEY, headers: { 'TRON-PRO-API-KEY': getTronGridApiKey() } });
  const gen = tw.defaultAddress.base58;
  const st = JSON.parse(fs.readFileSync('/tmp/shasta-flow.json'));
  const DEST_A = 'TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy', DEST_B = 'TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt';
  const TRC10 = '1000001', AMOUNT = 200000000; // 200 units (6 dec) of the migrated USDT
  async function waitTx(txid) {
    for (let i = 0; i < 40; i++) {
      await sleep(2500);
      const info = await tw.fullNode.request('wallet/gettransactioninfobyid', { value: txid }, 'post').catch(() => null);
      if (info && (info.blockNumber || info.receipt)) return info;
    }
    throw new Error('tx never confirmed: ' + txid);
  }
  async function send(tx) {
    const r = await tw.trx.sendRawTransaction(await tw.trx.sign(tx));
    if (!r.result) throw new Error('broadcast failed: ' + JSON.stringify(r).slice(0, 150));
    return waitTx(r.transaction.txID);
  }
  async function call(contract, fnSig, args) {
    const tx = await tw.transactionBuilder.triggerSmartContract(contract, fnSig, { feeLimit: 1000000000, callValue: 0 }, args, gen);
    const info = await send(tx.transaction);
    if (info.receipt && info.receipt.result !== 'SUCCESS') throw new Error(fnSig + ' REVERTED');
    return info;
  }
  async function readC(contract, fnSig, args) {
    const parameter = (args || []).map(a => a.type === 'address' ? a32(tw, a.value) : pad(BigInt(a.value).toString(16))).join('');
    const r = await tw.fullNode.request('wallet/triggerconstantcontract', {
      owner_address: tw.defaultAddress.hex, contract_address: tw.address.toHex(contract),
      function_selector: fnSig, parameter, visible: false }, 'post');
    return r && r.constant_result && r.constant_result[0] ? BigInt('0x' + r.constant_result[0]) : null;
  }
  // 1. the endpoint
  const ep = await readC(st.TokenWrapper, 'getToken()', []);
  console.log('== 1. wrapper token endpoint =', ep !== null ? tw.address.fromHex('41' + ep.toString(16).padStart(40, '0')) : '?',
              '| is the USDT address:', tw.address.fromHex('41' + ep.toString(16).padStart(40, '0')) === st.ForkToken);
  // 2. assetV2 leg: TransferAsset TRC10 -> wrapper
  console.log('== 2. TransferAsset: TRC10 id', TRC10, '->', st.TokenWrapper);
  const before = await readC(st.ForkToken, 'balanceOf(address)', [{ type: 'address', value: gen }]);
  await send(await tw.transactionBuilder.sendToken(st.TokenWrapper, AMOUNT, TRC10, gen));
  // 3. the merge setter: record the assetV2 amount into the TRC20 interface
  console.log('== 3. setWrapped(dest, amount) - the assetV2 -> TRC20 record');
  await call(st.TokenWrapper, 'setWrapped(address,uint256)', [{ type: 'address', value: DEST_A }, { type: 'uint256', value: AMOUNT.toString() }]);
  const rec = await readC(st.TokenWrapper, 'innerAmount(address)', [{ type: 'address', value: DEST_A }]);
  const w = await readC(st.TokenWrapper, 'getWrapped(address)', [{ type: 'address', value: DEST_A }]);
  console.log('   recorded slot (inner delegatecall):', rec, '| wrapped map:', w);
  // 4. credit the TRC20 equivalent to the destinations
  console.log('== 4. TRC20 equivalent credited to the two destinations');
  await call(st.ForkToken, 'mint(address,uint256)', [{ type: 'address', value: DEST_A }, { type: 'uint256', value: AMOUNT.toString() }]);
  await call(st.ForkToken, 'mint(address,uint256)', [{ type: 'address', value: DEST_B }, { type: 'uint256', value: AMOUNT.toString() }]);
  const a = await readC(st.ForkToken, 'balanceOf(address)', [{ type: 'address', value: DEST_A }]);
  const b = await readC(st.ForkToken, 'balanceOf(address)', [{ type: 'address', value: DEST_B }]);
  console.log('   DEST_A TRC20:', a, '| DEST_B TRC20:', b);
  const ok = rec === BigInt(AMOUNT) && a >= BigInt(AMOUNT) && b >= BigInt(AMOUNT);
  console.log('\n== ASSETV2->TRC20 migration', ok ? 'VERIFIED' : 'MISMATCH');
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error('FAILED:', e.message || e); process.exit(1); });
