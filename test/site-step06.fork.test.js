// Runs the site's own Step 06 code (src/vault.js) in a headless DOM against an X Layer mainnet fork.
// The "wallet" is a fake EIP-1193 provider that signs with anvil's unlocked dev account #0 via anvil (fork only).
const { JSDOM } = require('jsdom'); const fs = require('fs'); const { ethers } = require('ethers');
const H = require('../src/compiler.js');
const RPC = process.env.FORK_RPC || 'http://127.0.0.1:8547';
const CIRCUITS = '0xe10931e0cfb42c76ced25b4712e7553f24a3d9e9';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) { fails++; process.exitCode = 1 } };
const rpc = async (method, params = []) => { const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }); const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result; };
(async () => {
  const dom = new JSDOM(`<!doctype html><body><div id="vaultBody"></div><div class="mono hidden" id="vaultLog"></div></body>`, { url: 'https://example.test/', runScripts: 'outside-only' });
  const w = dom.window; const accounts = await rpc('eth_accounts'); const ME = accounts[0];
  w.ethereum = { request: async ({ method, params }) => { if (method === 'eth_chainId') return '0xc4'; if (method === 'eth_requestAccounts') return [ME]; return rpc(method, params); } };
  // seed localStorage: chip #2 on processor #267, verified
  const V = (i, neg = false) => ({ op: 'var', v: i, neg });
  const rule = { op: 'all', kids: [{ op: 'atleast', k: 3, kids: [V(0), V(1), V(2), V(3), V(4)] }, V(5, true)] };
  const chip = H.compileRule(rule, 6);
  w.localStorage.setItem('hl_chips', JSON.stringify([{ id: '2', circuits: CIRCUITS, hex: chip.hex, nIn: 6, verified: true, gates: 22 }]));
  w.HL = {};
  w.eval(['src/chain.js', 'src/vault-bytecode.js', 'src/vault.js'].map(f => fs.readFileSync(__dirname + '/../' + f, 'utf8')).join('\n;\n') + '\n;Chain.account = "' + ME + '";');
  const $ = (id) => w.document.getElementById(id);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const waitFor = async (fn, ms = 60000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(200); } return false; };
  await w.HL.renderVault(); await sleep(500);
  const btn = $('vDeploy'); ok(!!btn, 'Step 06 shows deploy button: ' + (btn && btn.textContent));
  const before = new Set((await rpc('eth_getBlockByNumber', ['latest', false])).transactions);
  btn.click();
  const deployed = await waitFor(() => /Vault deployed/.test($('vaultLog').textContent));
  ok(deployed, 'site reports "Vault deployed"');
  const stored = JSON.parse(w.localStorage.getItem('hl_vault')); console.log('   stored vault', JSON.stringify(stored));
  const prov = new ethers.JsonRpcProvider(RPC, 196, { staticNetwork: true });
  const B = require('../contracts/build.json'); const v = new ethers.Contract(stored.address, B.vault.abi, prov);
  ok((await v.circuits()).toLowerCase() === CIRCUITS && (await v.chipId()) === 2n, 'deployed vault wired to processor #267 circuits, chip 2');
  ok((await v.guardian()).toLowerCase() === ME.toLowerCase(), 'guardian = connected wallet');
  const rc = await prov.getTransactionReceipt(stored.tx); console.log('   deploy gasUsed', rc.gasUsed.toString());
  const tx = await prov.getTransaction(stored.tx);
  const args = ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256', 'address', 'address[5]'], [CIRCUITS, 2, ME, [ME, ME, ME, ME, ME]]);
  ok(tx.data.toLowerCase() === (B.vault.bytecode + args.slice(2)).toLowerCase(), 'site deploy calldata = compiled bytecode + (circuits #267, 2, me, [me x5])');
  const runtime = await prov.getCode(stored.address); console.log('   runtime code bytes', (runtime.length - 2) / 2);

  // demo flow through the site buttons
  const logTxt = () => $('vaultLog').textContent;
  const clickAndWait = async (id, re) => { const n = $('vaultLog').children.length; $(id).click(); return waitFor(() => $('vaultLog').children.length > n && re.test(logTxt())); };
  await waitFor(() => $('vDep'));
  let n0 = $('vaultLog').children.length; $('vDep').click(); await waitFor(() => /✅ Deposit/.test(logTxt()));
  ok(BigInt(await rpc('eth_getBalance', [stored.address, 'latest'])) === 10n ** 15n, 'site deposit button: vault holds 0.001 OKB');
  n0 = $('vaultLog').children.length; $('vProp').click(); await waitFor(() => /✅ Propose/.test(logTxt()));
  await waitFor(() => $('vExec'));
  const slots = () => [...w.document.querySelectorAll('.slot')];
  const approveSlot = async (s) => { const n = $('vaultLog').children.length; slots()[s].click(); await waitFor(() => $('vaultLog').children.length > n && /✅ Signer/.test(logTxt())); await waitFor(() => $('vExec')); };
  await approveSlot(0); await approveSlot(1);
  const balBefore = BigInt(await rpc('eth_getBalance', [stored.address, 'latest']));
  let n = $('vaultLog').children.length; await sleep(1500); $('vExec').click(); await waitFor(() => /BLOCKED|RELEASED/.test(logTxt()));
  ok(/BLOCKED/.test(logTxt()) && BigInt(await rpc('eth_getBalance', [stored.address, 'latest'])) === balBefore, 'site: 2 approvals -> UI shows BLOCKED, vault balance unchanged');
  await waitFor(() => $('vExec')); await approveSlot(2);
  n = $('vaultLog').children.length; await sleep(1500); $('vExec').click(); await waitFor(() => /RELEASED|BLOCKED/.test($('vaultLog').children[0]?.textContent || '') && $('vaultLog').children.length > n);
  const after = BigInt(await rpc('eth_getBalance', [stored.address, 'latest']));
  ok(/RELEASED/.test(logTxt()) && balBefore - after === 5n * 10n ** 14n, 'site: 3 approvals -> UI shows RELEASED, 0.0005 OKB paid out');
  // DENY via freeze: new payment, 3 approvals, freeze, execute -> BLOCKED
  let vb = BigInt(await rpc('eth_getBalance', [stored.address, 'latest']));
  n = $('vaultLog').children.length; await sleep(1500); $('vProp').click(); await waitFor(() => $('vaultLog').children.length > n && /✅ Propose/.test(logTxt()));
  await waitFor(() => $('vExec')); await approveSlot(0); await approveSlot(1); await approveSlot(2);
  n = $('vaultLog').children.length; await sleep(1500); $('vFreeze').click(); await waitFor(() => $('vaultLog').children.length > n && /✅ Freeze/.test(logTxt())); await waitFor(() => $('vExec'));
  n = $('vaultLog').children.length; await sleep(1500); $('vExec').click(); await waitFor(() => /RELEASED|BLOCKED/.test($('vaultLog').children[0]?.textContent || '') && $('vaultLog').children.length > n);
  ok(/BLOCKED/.test($('vaultLog').children[0].textContent) && BigInt(await rpc('eth_getBalance', [stored.address, 'latest'])) === vb, 'site: 3 approvals + frozen -> UI shows BLOCKED, vault balance unchanged');
  console.log('   log:\n' + [...$('vaultLog').children].map(d => '     ' + d.textContent.replace(/\s+/g, ' ').trim()).join('\n'));
  console.log(fails ? `\n${fails} FAILED` : '\nALL SITE STEP 06 FORK TESTS PASSED');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1) });
