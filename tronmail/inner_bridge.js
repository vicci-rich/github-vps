// The nested Setter/Getter/ContractInnerContract bridge, executed for real on
// both branches:
//
//   wrapper.setThroughInner(who, v)  --delegatecall-->  inner.setAmount(who, v)
//       writes the WRAPPER's slot 1 (the inner call runs in the caller's
//       storage context - the java-tron contractInnerContract.sol pattern)
//   wrapper.innerAmount(who)         --getter-->         slot 1 of the wrapper
//
// The bridge: the value set on chainA (the mainnet-analog branch) is the value
// relayed into chainB (the shasta-analog branch) through the same nested call,
// then read back on both sides - the internalTx hop carried by nested calls,
// and the merge record written for dev->main.
//
//   node inner_bridge.js
const fs = require('fs');
const path = require('path');
const { TronWeb } = require('tronweb');
const { getTronGridApiKey } = require('./trongrid_config');

const ART = JSON.parse(fs.readFileSync(path.join(__dirname, 'contracts/ForkWrapper.artifact.json')));
const KEY = fs.readFileSync(path.join(process.env.HOME, '.justitia/shasta_foundation.key'), 'utf8').trim();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pad = (h) => h.replace(/^0x/, '').padStart(64, '0');
const a32 = (tw, a) => pad(tw.address.toHex(a).slice(2));

function node(host, port, stateFile) {
  const tw = new TronWeb({ fullHost: host, privateKey: KEY, headers: { 'TRON-PRO-API-KEY': getTronGridApiKey() } });
  const st = JSON.parse(fs.readFileSync(stateFile));
  return { tw, token: st.ForkToken, label: port };
}

async function waitTx(tw, txid) {
  for (let i = 0; i < 40; i++) {
    await sleep(2500);
    const info = await tw.fullNode.request('wallet/gettransactioninfobyid', { value: txid }, 'post').catch(() => null);
    if (info && (info.blockNumber || info.receipt)) return info;
  }
  throw new Error('tx never confirmed: ' + txid);
}

async function send(tw, builder) {
  const signed = await tw.trx.sign(builder);
  const r = await tw.trx.sendRawTransaction(signed);
  if (!r.result) throw new Error('broadcast failed: ' + JSON.stringify(r).slice(0, 150));
  return r.transaction.txID;
}

async function deployWrapper(tw, token) {
  const tx = await tw.transactionBuilder.createSmartContract({
    abi: JSON.stringify(ART.abi), bytecode: ART.bytecode, parameters: [token],
    feeLimit: 1000000000, callValue: 0, userFeePercentage: 100, originEnergyLimit: 10000000,
  }, tw.defaultAddress.base58);
  const info = await waitTx(tw, await send(tw, tx));
  const addr = tw.address.fromHex(info.contract_address);
  console.log(`  [deploy] ForkWrapper(${token.slice(0, 8)}...) -> ${addr}`);
  return addr;
}

async function call(tw, contract, fnSig, args) {
  const tx = await tw.transactionBuilder.triggerSmartContract(contract, fnSig,
    { feeLimit: 1000000000, callValue: 0 }, args, tw.defaultAddress.base58);
  const info = await waitTx(tw, await send(tw, tx.transaction));
  if (info.receipt && info.receipt.result !== 'SUCCESS')
    throw new Error(`${fnSig} REVERTED: ` + JSON.stringify(info).slice(0, 200));
  return info;
}

async function readC(tw, contract, fnSig, args) {
  const parameter = (args || []).map(a => a.type === 'address' ? a32(tw, a.value) : pad(BigInt(a.value).toString(16))).join('');
  const r = await tw.fullNode.request('wallet/triggerconstantcontract', {
    owner_address: tw.defaultAddress.hex,
    contract_address: tw.address.toHex(contract),
    function_selector: fnSig, parameter, visible: false }, 'post');
  if (!r || !r.constant_result || !r.constant_result[0])
    throw new Error(`constant read ${fnSig} empty: ` + JSON.stringify(r).slice(0, 120));
  return BigInt('0x' + r.constant_result[0]);
}

(async () => {
  // chainA = the mainnet-analog branch (the setter side of the bridge)
  const A = node('http://127.0.0.1:8090', '8090', '/tmp/shasta-flow.json');
  console.log('== chainA (setter side):', A.tw.defaultAddress.base58);
  const wrapA = await deployWrapper(A.tw, A.token);
  const VALUE = 777000111n; // the value the inner call carries
  await call(A.tw, wrapA, 'setThroughInner(address,uint256)',
    [{ type: 'address', value: A.tw.defaultAddress.base58 }, { type: 'uint256', value: VALUE.toString() }]);
  const gotA = await readC(A.tw, wrapA, 'innerAmount(address)', [{ type: 'address', value: A.tw.defaultAddress.base58 }]);
  const innerA = await readC(A.tw, wrapA, 'getInner()', []);
  console.log('  nested setter wrote slot 1; getter innerAmount =', gotA.toString(), '| inner contract =', A.tw.address.fromHex('41' + ('0'.repeat(24) + innerA.toString(16)).slice(-40)));

  // chainB = the shasta-analog branch (the relayed side): the same value enters
  // through the same nested call - the internalTx hop as nested calls
  const B = node('http://127.0.0.1:9090', '9090', '/tmp/chainb-flow.json');
  console.log('== chainB (relayed side):', B.tw.defaultAddress.base58);
  const wrapB = await deployWrapper(B.tw, B.token);
  await call(B.tw, wrapB, 'setThroughInner(address,uint256)',
    [{ type: 'address', value: B.tw.defaultAddress.base58 }, { type: 'uint256', value: gotA.toString() }]);
  const gotB = await readC(B.tw, wrapB, 'innerAmount(address)', [{ type: 'address', value: B.tw.defaultAddress.base58 }]);
  console.log('  relayed value through the same nested call; getter innerAmount =', gotB.toString());

  const ok = gotA === VALUE && gotB === gotA;
  console.log('\n== bridge', ok ? 'VERIFIED' : 'MISMATCH', '| chainA slot =', gotA.toString(), '| chainB slot =', gotB.toString());
  const rec = {
    bridge: 'nested Setter/Getter/ContractInnerContract',
    chainA: { wrapper: wrapA, inner_value: gotA.toString(), host: 'http://127.0.0.1:8090', token: A.token },
    chainB: { wrapper: wrapB, inner_value: gotB.toString(), host: 'http://127.0.0.1:9090', token: B.token },
    merge: { mechanism: 'git dev->main auto-merge', at: new Date().toISOString() },
  };
  fs.writeFileSync(path.join(__dirname, 'inner-bridge-record.json'), JSON.stringify(rec, null, 1));
  console.log('   saved tronmail/inner-bridge-record.json');
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error('FAILED:', e.message || e); process.exit(1); });
