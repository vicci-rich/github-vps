// The five-role mirror of the exp deployment, with OUR names:
//   token   = JT (JueJin Token, the plasma ERC20)          <- TWtQzc1E analogue
//   wrapper = TokenWrapper(JT)                              <- TAUVq7fd analogue
//   router  = BusyRouter, hidden 1129361d, ABI cleared      <- TQMvFCNy analogue
//   trigger = fresh EOA signing the pulls                   <- TNvi analogue
//   resources = fresh EOA receiving delegation + top-ups    <- TSAC analogue
//   swapLT  = workspace/USDT.sol, JT pair + USDT pair, Authority
// Flow: holder approves router -> trigger pulls 1129361d (InternalTx: router
// CALL JT, Transfer log at JT) -> distributes to resources; holder wraps JT
// into the wrapper (the TransferFrom settle); delegator supplies energy to
// BOTH triggers (the TM5dMu pattern).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { TronWeb } = require('tronweb');
const { getTronGridApiKey } = require('./trongrid_config');

const ART = JSON.parse(fs.readFileSync(path.join(__dirname, 'contracts/shasta.artifacts.json')));
const SWAP = JSON.parse(fs.readFileSync(path.join(__dirname, 'contracts/SwapLT.artifact.json')));
const KEY = fs.readFileSync(path.join(process.env.HOME, '.justitia/shasta_foundation.key'), 'utf8').trim();
const tw = new TronWeb({ fullHost: 'http://127.0.0.1:8090', privateKey: KEY, headers: { 'TRON-PRO-API-KEY': getTronGridApiKey() } });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pad = (h) => h.replace(/^0x/, '').padStart(64, '0');
const a32 = (a) => pad(tw.address.toHex(a).slice(2));

async function waitTx(txid) {
  for (let i = 0; i < 40; i++) {
    await sleep(2500);
    const info = await tw.fullNode.request('wallet/gettransactioninfobyid', { value: txid }, 'post').catch(() => null);
    if (info && (info.blockNumber || info.receipt)) return info;
  }
  throw new Error('tx never confirmed: ' + txid);
}
async function send(signer, builder) {
  const signed = await signer.trx.sign(builder);
  const r = await signer.trx.sendRawTransaction(signed);
  if (!r.result) throw new Error('broadcast failed: ' + JSON.stringify(r).slice(0, 160));
  return r.transaction.txID;
}
async function deploy(signer, name, bytecode, abi, params) {
  const tx = await signer.transactionBuilder.createSmartContract({
    abi: JSON.stringify(abi), bytecode, parameters: params || [],
    feeLimit: 1000000000, callValue: 0, userFeePercentage: 100, originEnergyLimit: 10000000,
  }, signer.defaultAddress.base58);
  const info = await waitTx(await send(signer, tx));
  const addr = signer.address.fromHex(info.contract_address);
  console.log(`  [deploy] ${name} -> ${addr}`);
  return addr;
}
async function call(signer, contract, fn, args) {
  const tx = await signer.transactionBuilder.triggerSmartContract(contract, fn,
    { feeLimit: 1000000000, callValue: 0 }, args || [], signer.defaultAddress.base58);
  const info = await waitTx(await send(signer, tx.transaction));
  if (info.receipt && info.receipt.result !== 'SUCCESS') throw new Error(fn + ' REVERTED');
  return info;
}
async function readC(contract, fn, args) {
  const parameter = (args || []).map(a => a.type === 'address' ? a32(a.value) : pad(BigInt(a.value).toString(16))).join('');
  const r = await tw.fullNode.request('wallet/triggerconstantcontract', {
    owner_address: tw.defaultAddress.hex, contract_address: tw.address.toHex(contract),
    function_selector: fn, parameter, visible: false }, 'post');
  return r && r.constant_result && r.constant_result[0] ? BigInt('0x' + r.constant_result[0]) : null;
}

(async () => {
  console.log('== roles (the exp five, our names; JT at plasma)');
  const gen = tw.defaultAddress.base58;
  const mk = () => { const k = crypto.randomBytes(32).toString('hex'); return { key: k, tw: new TronWeb({ fullHost: 'http://127.0.0.1:8090', privateKey: k }) }; };
  const trigger = mk(), resources = mk(), holder = mk(), delegator = mk();
  console.log('  trigger  (TNvi)  :', trigger.tw.defaultAddress.base58);
  console.log('  resources(TSAC)  :', resources.tw.defaultAddress.base58);
  console.log('  holder           :', holder.tw.defaultAddress.base58);
  console.log('  delegator(TM5dMu):', delegator.tw.defaultAddress.base58);
  for (const r of [trigger, resources, holder, delegator, delegator]) {
    const tx = await tw.transactionBuilder.sendTrx(r.tw.defaultAddress.base58, r === delegator ? 1500e6 : 200e6, gen);
    await waitTx(await send(tw, tx));
  }
  console.log('  funded: trigger/resources/holder 200 TRX, delegator 1700 TRX (for the 1000 TRX freeze)');

  console.log('== deploy the stack');
  // JR = the new USDT (JustitiaRight); JT = its wrapper (the exchange wrapper)
  const jr = await deploy(tw, 'JR (JustitiaRight) = the new USDT', ART.ERC20, ART.ERC20_abi, []);
  const wrapper = await deploy(tw, 'JT wrapper (TAUV analogue) around JR', ART.TokenWrapper, ART.TokenWrapper_abi, [jr]);
  const router = await deploy(trigger.tw, 'router (hidden 1129361d)', ART.BusyRouter, ART.BusyRouter_abi, []);
  const swap = await deploy(tw, 'swapLT (USDT.sol): LSCN/JT pair + USDT/JR pair', SWAP.bytecode, SWAP.abi, [wrapper, jr]);
  await call(tw, swap, 'setAuthority(address)', [{ type: 'address', value: trigger.tw.defaultAddress.base58 }]);
  // the exp router exposes NO on-chain ABI - clear ours the same way
  try {
    const tx = await tw.fullNode.request('wallet/clearabi', { owner_address: tw.address.toHex(trigger.tw.defaultAddress.base58), contract_address: tw.address.toHex(router), visible: false }, 'post');
    if (tx && tx.txID) { await waitTx(await send(trigger.tw, tx)); console.log('  router ABI cleared on-chain'); }
    else console.log('  clearabi response:', JSON.stringify(tx).slice(0, 100));
  } catch (e) { console.log('  clearabi:', e.message.slice(0, 80)); }

  console.log('== flow: holder -> router pull -> trigger -> resources');
  // seed the holder with JT (the deployer holds the plasma supply)
  await call(tw, jr, 'transfer(address,uint256)', [{ type: 'address', value: holder.tw.defaultAddress.base58 }, { type: 'uint256', value: '500' }]);
  await call(holder.tw, jr, 'approve(address,uint256)', [{ type: 'address', value: router }, { type: 'uint256', value: '500' }]);
  // the hidden-selector pull, signed by the trigger (TNvi analogue)
  const jrHex = tw.address.toHex(jr);
  const data = '1129361d' + pad('80') + pad('c0') + pad('100') + a32(trigger.tw.defaultAddress.base58)
    + pad('1') + pad(jrHex.slice(2)) + pad('1') + pad(holder.tw.address ? tw.address.toHex(holder.tw.defaultAddress.base58).slice(2) : '')
    + pad('1') + pad('150');
  const { txJsonToPb, txPbToTxID, txPbToRawDataHex } = require(path.join(__dirname, 'node_modules/tronweb/lib/commonjs/utils/transaction.js'));
  const btx = await trigger.tw.transactionBuilder.triggerSmartContract(router, 'counter()', { feeLimit: 1000000000, callValue: 0 }, [], trigger.tw.defaultAddress.base58);
  btx.transaction.raw_data.contract[0].parameter.value.data = data;
  const pb = txJsonToPb(btx.transaction);
  btx.transaction.txID = txPbToTxID(pb).replace(/^0x/, '');
  btx.transaction.raw_data_hex = txPbToRawDataHex(pb).replace(/^0x/, '');
  const pullInfo = await waitTx(await send(trigger.tw, btx.transaction));
  console.log('  pull confirmed block', pullInfo.blockNumber, '| internal', (pullInfo.internal_transactions || []).length, '| logs', (pullInfo.log || []).length);
  // distribute to resources (TNvi's onward a9059cbb)
  await call(trigger.tw, jr, 'transfer(address,uint256)', [{ type: 'address', value: resources.tw.defaultAddress.base58 }, { type: 'uint256', value: '100' }]);
  // the wrapper settle: holder wraps JT (the TransferFrom leg)
  await call(holder.tw, jr, 'approve(address,uint256)', [{ type: 'address', value: wrapper }, { type: 'uint256', value: '100' }]);
  await call(holder.tw, wrapper, 'wrap(uint256)', [{ type: 'uint256', value: '50' }]);
  const wrapped = await readC(wrapper, 'getWrapped(address)', [{ type: 'address', value: holder.tw.defaultAddress.base58 }]);
  console.log('  JT (wrapped JR) at the holder:', wrapped ? wrapped.toString() : '?');

  console.log('== delegation (TM5dMu pattern: energy to both triggers)');
  const fr = await delegator.tw.transactionBuilder.freezeBalanceV2(1000e6, 'ENERGY', delegator.tw.defaultAddress.base58);
  await waitTx(await send(delegator.tw, fr));
  for (const r of [trigger, resources]) {
    const d = await delegator.tw.transactionBuilder.delegateResource(400e6, r.tw.defaultAddress.base58, 'ENERGY', delegator.tw.defaultAddress.base58, false);
    await waitTx(await send(delegator.tw, d));
  }

  console.log('== verify');
  const bal = async (a) => (await readC(jr, 'balanceOf(address)', [{ type: 'address', value: a }])).toString();
  console.log('  JR balances: trigger', await bal(trigger.tw.defaultAddress.base58), '| resources', await bal(resources.tw.defaultAddress.base58),
              '| holder', await bal(holder.tw.defaultAddress.base58), '| wrapper', await bal(wrapper));
  const eng = async (a) => {
    const acc = await tw.fullNode.request('wallet/getaccount', { address: tw.address.toHex(a), visible: false }, 'post');
    return acc.account_resource ? acc.account_resource.acquired_delegated_frozenV2_balance_for_energy : 0;
  };
  console.log('  acquired energy: trigger', (await eng(trigger.tw.defaultAddress.base58)) / 1e6, 'TRX | resources', (await eng(resources.tw.defaultAddress.base58)) / 1e6, 'TRX');
  const rec = { jr, wrapper, router, swap, trigger: trigger.tw.defaultAddress.base58, resources: resources.tw.defaultAddress.base58,
    holder: holder.tw.defaultAddress.base58, delegator: delegator.tw.defaultAddress.base58,
    balances: { trigger: await bal(trigger.tw.defaultAddress.base58), resources: await bal(resources.tw.defaultAddress.base58),
                holder: await bal(holder.tw.defaultAddress.base58), wrapper: await bal(wrapper) },
    at: new Date().toISOString() };
  fs.writeFileSync(path.join(__dirname, 'mirror-deployment.json'), JSON.stringify(rec, null, 1));
  console.log('== saved tronmail/mirror-deployment.json');
})().catch(e => { console.error('FAILED:', e.message || e); process.exit(1); });
