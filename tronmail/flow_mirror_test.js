// The exp-flow mirror test: curl the five reference addresses and assert the
// relationships the flow was reconstructed from. Run against mainnet (+ the
// shasta side for the dual-network identity).
//   node flow_mirror_test.js
const https = require('https');
const API = '40ab038d-29ba-42fa-a6f1-6c47ab03898a';
async function call(host, path, body, tries = 4) {
  for (let i = 0; i < tries; i++) {
    const r = await callOnce(host, path, body);
    if (r !== null) return r;
    await new Promise(s => setTimeout(s, 2500));
  }
  return null;
}
function callOnce(host, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request({ hostname: host, path: '/' + path, method: body ? 'POST' : 'GET',
      headers: Object.assign({ 'TRON-PRO-API-KEY': API }, data ? { 'Content-Type': 'application/json' } : {}) }, (res) => {
      let buf = '';
      res.on('data', (d) => buf += d);
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { resolve(null); } });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const M = 'api.trongrid.io', S = 'api.shasta.trongrid.io';
const ADDR = {
  wrapper: 'TAUVq7fdL6usuP6ZK4Vpnp8ZfkUu4yAVKj',
  token: 'TWtQzc1EdKCbaKg17ASpoxnx1kVgXxp6Mx',
  router: 'TQMvFCNyhnCEDBeQ6fGPzLGddzaRw6cso6',
  gen: 'TNviBTAmdtQC95oGA4YcWjmnVM19FLPQ4F',
  res: 'TSACyoeqgCqmGfeLzkw3ZAHnq7j3BdEJpa',
};
let pass = 0, fail = 0;
const t = (n, ok, d) => { console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${n}${d ? ' - ' + d : ''}`); ok ? pass++ : fail++; };
const hx = (b58) => require('child_process').execSync(`python3 -c "import base58;print('41'+base58.b58decode('${b58}')[1:-4].hex())"`).toString().trim();
(async () => {
  console.log('== network: the five on mainnet, only the gen on shasta');
  for (const [k, a] of Object.entries(ADDR)) {
    const m = await call(M, 'wallet/getaccount', { address: hx(a), visible: false });
    t(`${k} exists on mainnet`, m && Object.keys(m).length > 0, k);
    if (k === 'gen') {
      const s = await call(S, 'wallet/getaccount', { address: hx(a), visible: false });
      t('gen also exists on shasta (dual network)', s && Object.keys(s).length > 0);
    } else {
      const s = await call(S, 'wallet/getaccount', { address: hx(a), visible: false });
      t(`${k} absent on shasta`, s && Object.keys(s).length === 0);
    }
  }
  console.log('== connections: router called by the gen with the hidden selector');
  const rt = await call(M, `v1/accounts/${hx(ADDR.router)}/transactions?limit=10&only_confirmed=true`);
  const pulls = (rt && rt.data || []).filter(x => {
    const c = x.raw_data.contract[0];
    return c.type === 'TriggerSmartContract' && (c.parameter.value.data || '').startsWith('1129361d');
  });
  t('router history is the 1129361d pull', pulls.length >= 3, `${pulls.length}/10`);
  const signers = new Set(pulls.map(x => x.raw_data.contract[0].parameter.value.owner_address));
  t("signed by the gen account", signers.size === 1 && [...signers][0] === hx(ADDR.gen), `${signers.size} signer(s)`);
  console.log('== connections: wrapper is permissionless (many distinct callers)');
  const wt = await call(M, `v1/accounts/${hx(ADDR.wrapper)}/transactions?limit=10&only_confirmed=true`);
  const callers = new Set((wt && wt.data || []).map(x => x.raw_data.contract[0].parameter.value.owner_address));
  t('wrapper called by >=3 distinct accounts', callers.size >= 3, `${callers.size} callers`);
  console.log('== identities: router has a cleared ABI and the hidden dispatch');
  const info = await call(M, 'wallet/getcontractinfo', { value: hx(ADDR.router), visible: false });
  const sc = (info && info.smart_contract) || {};
  t('router ABI has no functions on-chain', !sc.abi || !(sc.abi.entrys || []).some(e => e.type === 'Function'));
  t('hidden selector in the bytecode', (sc.bytecode || '').includes('631129361d'));
  t('token contract name is Laurus', (await call(M, 'wallet/getcontractinfo', { value: hx(ADDR.token), visible: false })).smart_contract.name === 'Laurus');
  console.log('== resources: the res account receives delegation');
  const rest = await call(M, `v1/accounts/${hx(ADDR.res)}/transactions?limit=20&only_confirmed=true`);
  const deleg = (rest && rest.data || []).filter(x => x.raw_data.contract[0].type === 'DelegateResourceContract');
  t('res receives DelegateResource', deleg.length >= 1, `${deleg.length} delegations in 20 txs`);
  console.log(`\n== FLOW MIRROR ${fail === 0 ? 'HOLDS' : 'BROKEN'} (${pass} passed, ${fail} failed)`);
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
