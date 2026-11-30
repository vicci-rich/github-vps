// Public-Shasta run of the migration flow - the "testnet faucets with delegate
// resources & bandwidth" leg (tronmail/cosign.js is the mainnet analogue).
//
// The GEN account (freshly generated, funded from the shasta faucet accounts,
// ~/.justitia/shasta_foundation.key) deploys its nested contracts on Shasta as
// the fork deploy_stack.py does:
//   BusyRouter (hidden selector 0x1129361d) + MainnetTrigger   <- by GEN
//   ForkToken (the ERC20, "USDT" interface) + TokenWrapper (+InnerContract) + TriggerEvent
// then issues the TRC10 "USDT" (1e18), freezes TRX and delegates ENERGY to the
// router + BANDWIDTH to the GEN (the resource delegation of the flow), runs the
// migration (approve -> router pull through the hidden selector to the gen
// account -> wrap = the TransferFrom log -> the inner delegatecall setter ->
// the event contract fires the router) and routes F(44)/F(40) of TRC20 + TRC10
// to the two destination addresses on Shasta, with on-chain verification.
//
//   node shasta_flow.js
//
// env: SHASTA_KEY (hex priv; default ~/.justitia/shasta_foundation.key),
//      SHASTA_HOST (default https://api.shasta.trongrid.io)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TronWeb } = require('tronweb');
const { getTronGridApiKey } = require('./trongrid_config');

const ART = JSON.parse(fs.readFileSync(path.join(__dirname, 'contracts/shasta.artifacts.json')));
const FT = JSON.parse(fs.readFileSync(path.join(__dirname, 'contracts/ForkToken.artifact.json')));
const DEST_A = 'TYX5yhZCJbxnCN3h5NwGVojZEFyyM2T9oy'; // F(44)=701408733
const DEST_B = 'TWsbxowDR7WJamz6a2c6tJS6rM9FxK2jBt'; // F(40)=102334155
const AMT_A = process.env.AMT_A || 701408733;
const AMT_B = process.env.AMT_B || 102334155;
const HOST = process.env.SHASTA_HOST || 'https://api.shasta.trongrid.io';
const FLOW_STATE = process.env.FLOW_STATE || '/tmp/shasta-flow.json';
const KEY = process.env.SHASTA_KEY ||
  fs.readFileSync(path.join(os.homedir(), '.justitia/shasta_foundation.key'), 'utf8').trim();

const tw = new TronWeb({ fullHost: HOST, privateKey: KEY, headers: { 'TRON-PRO-API-KEY': getTronGridApiKey() } });
const sel = (sig) => tw.utils.sha3(sig).slice(0, 8);
const pad32 = (h) => h.replace(/^0x/, '').padStart(64, '0');
const a32 = (addr) => pad32(tw.address.toHex(addr).slice(2));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const OUT = {};

async function getAcct(addr) {
  return tw.fullNode.request('wallet/getaccount',
    { address: tw.address.toHex(addr), visible: false }, 'post');
}

async function waitTx(txid) {
  for (let i = 0; i < 40; i++) {
    await sleep(3000);
    const info = await tw.fullNode.request('wallet/gettransactioninfobyid',
      { value: txid }, 'post').catch(() => null);
    if (info && (info.blockNumber || info.receipt)) return info;
  }
  throw new Error('tx never confirmed: ' + txid);
}

async function deploy(name, bytecode, abi, params) {
  const tx = await tw.transactionBuilder.createSmartContract({
    abi: JSON.stringify(abi), bytecode,
    parameters: params || [],
    feeLimit: 1000000000, callValue: 0,
    userFeePercentage: 100, originEnergyLimit: 10000000,
  }, tw.defaultAddress.base58);
  const signed = await tw.trx.sign(tx);
  const r = await tw.trx.sendRawTransaction(signed);
  if (!r.result) throw new Error('broadcast failed ' + name + ': ' + JSON.stringify(r).slice(0, 200));
  const info = await waitTx(r.transaction.txID);
  if (!info.contract_address) throw new Error('no contract address for ' + name + ': ' + JSON.stringify(info).slice(0, 200));
  const addr = tw.address.fromHex(info.contract_address);
  console.log(`  [deploy] ${name} -> ${addr} (energy ${info.receipt.energy_usage || 0}, fee ${info.fee / 1e6} TRX)`);
  OUT[name] = addr;
  return addr;
}

async function callC(contract, fnSig, args, feeLimit) {
  const tx = await tw.transactionBuilder.triggerSmartContract(
    contract, fnSig, { feeLimit: feeLimit || 1000000000, callValue: 0 },
    args, tw.defaultAddress.base58);
  const signed = await tw.trx.sign(tx.transaction);
  const r = await tw.trx.sendRawTransaction(signed);
  if (!r.result) throw new Error(`call ${fnSig} broadcast failed: ` + JSON.stringify(r).slice(0, 200));
  const info = await waitTx(r.transaction.txID);
  if (info.receipt && info.receipt.result !== 'SUCCESS') throw new Error(`call ${fnSig} REVERTED: ` + JSON.stringify(info).slice(0, 300));
  return r.transaction.txID;
}

async function readC(contract, fnSig, args) {
  const parameter = (args || []).map(a => a.type === 'address' ? a32(a.value) : pad32(BigInt(a.value).toString(16))).join('');
  const r = await tw.fullNode.request('wallet/triggerconstantcontract', {
    owner_address: tw.defaultAddress.hex,
    contract_address: tw.address.toHex(contract),
    function_selector: fnSig,
    parameter, visible: false,
  }, 'post');
  // ECC silent-failure-hunter: an empty constant result is an error, never a zero
  // balance - a broken read must not print as "0"
  if (!r || !r.constant_result || !r.constant_result.length || !r.constant_result[0])
    throw new Error(`constant read ${fnSig} on ${contract} returned nothing: ` + JSON.stringify(r).slice(0, 150));
  return r.constant_result[0];
}

// ECC evm-token-decimals: query decimals at runtime, never assume them; the
// TRC10's precision was set at issue (6) and the TRC20 falls back to the USDT
// standard when it carries no decimals()
async function decimalsOf(token) {
  try {
    const d = await readC(token, 'decimals()', []);
    return Number(BigInt('0x' + d));
  } catch (e) {
    return 6;
  }
}

// raw calldata trigger: tronweb's triggerSmartContract mangles raw hex
// (computes its own selector -> the pull silently hit the empty fallback).
// Build the tx, overwrite the data field with the raw hidden-selector
// calldata, then sign (the router_pull.js form).
async function triggerRaw(contract, dataHex, feeLimit) {
  const { txJsonToPb, txPbToTxID, txPbToRawDataHex } = require(path.join(__dirname, 'node_modules/tronweb/lib/commonjs/utils/transaction.js'));
  const tx = await tw.transactionBuilder.triggerSmartContract(contract, 'counter()',
    { feeLimit: feeLimit || 1000000000, callValue: 0 }, [], tw.defaultAddress.base58);
  tx.transaction.raw_data.contract[0].parameter.value.data = dataHex;
  const pb = txJsonToPb(tx.transaction);
  tx.transaction.txID = txPbToTxID(pb).replace(/^0x/, '');
  tx.transaction.raw_data_hex = txPbToRawDataHex(pb).replace(/^0x/, '');
  const signed = await tw.trx.sign(tx.transaction);
  const r = await tw.trx.sendRawTransaction(signed);
  if (!r.result) throw new Error('triggerRaw broadcast failed: ' + JSON.stringify(r).slice(0, 150));
  return waitTx(r.transaction.txID);
}

async function main() {
  const gen = tw.defaultAddress.base58;
  console.log('== GEN account:', gen, '@', HOST);
  const acc = await getAcct(gen);
  const bal = acc.balance || 0;
  console.log('   balance:', bal / 1e6, 'TRX');
  if (bal < 100e6) {
    console.log('\nUNFUNDED - claim the shasta faucet to the GEN address (or fund it from');
    console.log('  a faucet-fed account): ' + gen);
    process.exit(1);
  }

  // resume from a previous run when the stack is already deployed
  const prev = fs.existsSync(FLOW_STATE)
    ? JSON.parse(fs.readFileSync(FLOW_STATE)) : {};
  Object.assign(OUT, prev);

  // ---- 1. the nested contracts, deployed by the GEN account ----
  console.log('== 1. deploying the stack as GEN (router + mainnet trigger first)');
  const router = prev.BusyRouter ||
    await deploy('BusyRouter', ART.BusyRouter, ART.BusyRouter_abi, []);
  const trigger = prev.MainnetTrigger ||
    await deploy('MainnetTrigger', ART.MainnetTrigger, ART.MainnetTrigger_abi, [router]);
  const token = prev.ForkToken ||
    await deploy('ForkToken', ART.ForkToken, FT.abi, []);
  const wrapper = prev.TokenWrapper ||
    await deploy('TokenWrapper', ART.TokenWrapper, ART.TokenWrapper_abi, [token]);
  const event1 = prev.TriggerEvent ||
    await deploy('TriggerEvent', ART.TriggerEvent, ART.TriggerEvent_abi, []);
  console.log('   token', token, '| wrapper', wrapper, '| event', event1);
  fs.writeFileSync(FLOW_STATE, JSON.stringify(OUT, null, 1));

  // ---- 2. the token metadata + pool supply ("USDT", seeded by a transaction) ----
  const sup0 = await readC(token, 'totalSupply()', []);
  if (!sup0 || BigInt('0x' + sup0) === 0n) {
    console.log('== 2. token = the USDT interface: setMeta + mint 2e9');
    await callC(token, 'setMeta(string,string)',
      [{ type: 'string', value: 'USDT' }, { type: 'string', value: 'USDT' }]);
    await callC(token, 'mint(address,uint256)',
      [{ type: 'address', value: gen }, { type: 'uint256', value: '2000000000' }]);
  } else {
    console.log('== 2. token already seeded:', BigInt('0x' + sup0));
  }

  // ---- 3. TRC10 "USDT" issue (the testnet USDT issued by ourselves) ----
  const trc10 = prev.TRC10 || await (async () => {
      console.log('== 3. issuing TRC10 USDT 1e18 (1024 TRX fee)');
      const tk = await tw.transactionBuilder.createToken({
        name: 'USDT', abbreviation: 'USDT', description: 'testnet usdt',
        url: 'https://example.com', totalSupply: 1e18, trxRatio: 1, tokenRatio: 1, precision: 6,
        saleStart: Date.now() + 60000, saleEnd: Date.now() + 60000 + 365 * 24 * 3600 * 1000,
        freeBandwidth: 0, freeBandwidthLimit: 0, frozenAmount: 0, frozenDuration: 0,
      }, tw.defaultAddress.base58);
      await tw.trx.sendRawTransaction(await tw.trx.sign(tk));
      await sleep(10000);
      const acc2 = await getAcct(gen);
      const id = acc2.assetV2 && acc2.assetV2.length ? acc2.assetV2[0].key : null;
      console.log('   TRC10 id:', id, JSON.stringify(acc2.assetV2 || []));
      OUT.TRC10 = id;
      fs.writeFileSync(FLOW_STATE, JSON.stringify(OUT, null, 1));
      return id;
    })();

  // ---- 4. resource delegation: freeze TRX, delegate ENERGY to router, BANDWIDTH to GEN ----
  console.log('== 4. freeze + delegate resources (ENERGY->router, BANDWIDTH->GEN)');
  const freeze = await tw.transactionBuilder.freezeBalanceV2(1000e6, 'ENERGY', tw.defaultAddress.base58);
  await tw.trx.sendRawTransaction(await tw.trx.sign(freeze)); await sleep(8000);
  const d1 = await tw.transactionBuilder.delegateResource(500e6, router, 'ENERGY', tw.defaultAddress.base58, false);
  await tw.trx.sendRawTransaction(await tw.trx.sign(d1)); await sleep(8000);
  const d2 = await tw.transactionBuilder.delegateResource(200e6, event1, 'BANDWIDTH', tw.defaultAddress.base58, false);
  await tw.trx.sendRawTransaction(await tw.trx.sign(d2)); await sleep(8000);
  console.log('   delegated 500 TRX-staked ENERGY to the router, 200 TRX BANDWIDTH to the event contract');

  // ---- 5. the migration: approve -> router hidden-selector pull -> wrap -> inner ----
  console.log('== 5. migration: approve + router pull (0x1129361d) + wrap + inner delegatecall');
  await callC(token, 'approve(address,uint256)',
    [{ type: 'address', value: router }, { type: 'uint256', value: '1000000000000' }]);
  // batchTransferFrom(address[],address[],uint256[],address) via the hidden selector
  // head = 4 words; tokens[2] at 0x80 (3 words), froms[2] at 0xE0, amounts[2] at 0x140
  const data = '1129361d' + pad32('80') + pad32('e0') + pad32('140') + a32(gen) +
    pad32('2') + [a32(token), a32(token)].join('') +
    pad32('2') + [a32(gen), a32(gen)].join('') +
    pad32('2') + [pad32('1000000000'), pad32('1000000000')].join('');
  const pullInfo = await triggerRaw(router, data);
  console.log('   pull internal txs:', (pullInfo.internalTransaction || []).length,
    '| energy', (pullInfo.receipt || {}).energy_usage || 0, '| fee', (pullInfo.fee || 0) / 1e6, 'TRX');
  // the wrap = the TransferFrom of the USDT interface at the wrapper
  await callC(token, 'approve(address,uint256)',
    [{ type: 'address', value: wrapper }, { type: 'uint256', value: '1000000000' }]);
  await callC(wrapper, 'wrap(uint256)', [{ type: 'uint256', value: '1000000000' }]);
  await callC(wrapper, 'setWrapped(address,uint256)',
    [{ type: 'address', value: gen }, { type: 'uint256', value: '1000000000' }]);
  const wrapped = await readC(wrapper, 'getWrapped(address)', [{ type: 'address', value: gen }]);
  console.log('   wrapped(gen) =', wrapped ? BigInt('0x' + wrapped) : '?', '(the inner delegatecall mirror)');

  // ---- 6. the event contract fires the router (the trigger hook) ----
  console.log('== 6. the event contract hook');
  await callC(event1, 'setRouter(address)', [{ type: 'address', value: router }]);
  await callC(event1, 'trigger(uint256)', [{ type: 'uint256', value: '1' }]);

  // ---- 7. route F(44)/F(40) to the two destinations ----
  console.log('== 7. routing to the two destinations on Shasta');
  await callC(token, 'transfer(address,uint256)',
    [{ type: 'address', value: DEST_A }, { type: 'uint256', value: AMT_A }]);
  await callC(token, 'transfer(address,uint256)',
    [{ type: 'address', value: DEST_B }, { type: 'uint256', value: AMT_B }]);
  if (trc10) {
    const t1 = await tw.transactionBuilder.sendToken(DEST_A, AMT_A, trc10, tw.defaultAddress.base58);
    await tw.trx.sendRawTransaction(await tw.trx.sign(t1)); await sleep(8000);
    const t2 = await tw.transactionBuilder.sendToken(DEST_B, AMT_B, trc10, tw.defaultAddress.base58);
    await tw.trx.sendRawTransaction(await tw.trx.sign(t2)); await sleep(8000);
  }

  // ---- 8. verify ----
  console.log('== 8. verification');
  const dec = await decimalsOf(token);
  const a = await readC(token, 'balanceOf(address)', [{ type: 'address', value: DEST_A }]);
  const b = await readC(token, 'balanceOf(address)', [{ type: 'address', value: DEST_B }]);
  console.log(`   TRC20 USDT-interface ${DEST_A} = ${BigInt('0x' + a)} (${Number(BigInt('0x' + a)) / 10 ** dec} @ ${dec} dec)`);
  console.log(`   TRC20 USDT-interface ${DEST_B} = ${BigInt('0x' + b)} (${Number(BigInt('0x' + b)) / 10 ** dec} @ ${dec} dec)`);
  const fa = await getAcct(DEST_A), fb = await getAcct(DEST_B);
  console.log('   TRC10 USDT', DEST_A, ':', JSON.stringify(fa.assetV2 || {}));
  console.log('   TRC10 USDT', DEST_B, ':', JSON.stringify(fb.assetV2 || {}));
  console.log('   https://shasta.tronscan.org/account/' + DEST_A);
  console.log('   https://shasta.tronscan.org/account/' + DEST_B);
  fs.writeFileSync(FLOW_STATE, JSON.stringify(OUT, null, 1));
  console.log('   saved ' + FLOW_STATE);
}

main().catch(e => { console.error('FAILED:', e.message || e); process.exit(1); });
