// Fork test: HardlineVault against the REAL TapeOut processor #267 circuits contract on an X Layer mainnet fork (anvil).
// Run: anvil --fork-url https://rpc.xlayer.tech --port 8547   then   node test/vault.fork.test.js
const {ethers}=require('ethers'),B=require('../contracts/build.json'),H=require('../src/compiler.js');
const RPC=process.env.FORK_RPC||'http://127.0.0.1:8547';
const CIRCUITS='0xe10931e0cfb42c76ced25b4712e7553f24a3d9e9', CHIP=2n;
const V=(i,neg=false)=>({op:'var',v:i,neg});
const rule={op:'all',kids:[{op:'atleast',k:3,kids:[V(0),V(1),V(2),V(3),V(4)]},V(5,true)]};
let fails=0; const ok=(c,m)=>{console.log((c?'PASS ':'FAIL ')+m); if(!c){fails++;process.exitCode=1}};
const evName=(v,rc)=>rc.logs.map(l=>{try{return v.interface.parseLog(l)?.name}catch(e){return null}}).filter(Boolean);
(async()=>{
 const prov=new ethers.JsonRpcProvider(RPC,undefined,{staticNetwork:true,batchMaxCount:1}); prov.pollingInterval=200; const net=await prov.getNetwork();
 console.log('chainId',net.chainId.toString(),'block',await prov.getBlockNumber());
 ok(net.chainId===196n,'fork is X Layer (196)');
 // real chip netlist == compiler output for the treasury rule
 const ci=new ethers.Contract(CIRCUITS,['function circuitInfo(uint256) view returns (uint256,uint256,uint256,uint256)','function netlist(uint256) view returns (bytes)','function eval(uint256,bytes) view returns (bytes)'],prov);
 const info=await ci.circuitInfo(CHIP); const nl=await ci.netlist(CHIP); const chip=H.compileRule(rule,6);
 console.log('chip #2 info nIn/nOut/nState/gates',info.map(String).join('/'));
 ok(nl.toLowerCase()===chip.hex.toLowerCase() && info[3]===22n && info[0]===6n,'onchain chip #2 netlist == compiled treasury 3-of-5 + not-frozen rule (22 gates)');
 // real chip truth table directly
 let bad=0; for(let m=0;m<64;m++){ const out=await ci.eval(CHIP,H.evalBytes([0,1,2,3,4,5].map(i=>m>>i&1)));
   const got=parseInt(out.slice(2,4)||'0',16)&1, want=H.evalRule(rule,[0,1,2,3,4,5].map(i=>m>>i&1)); if(got!==want) bad++; }
 ok(bad===0,'real chip eval() matches rule on all 64 inputs');

 const [me,other,rcptS]=await Promise.all([0,1,2].map(async i=>await prov.getSigner(i))); const my=await me.getAddress(), rcpt=await rcptS.getAddress(), oth=await other.getAddress();
 const vf=new ethers.ContractFactory(B.vault.abi,B.vault.bytecode,me);
 // deploy exactly like the site: bytecode + abi.encode(circuits, chipId, guardian, address[5] signers)
 const args=ethers.AbiCoder.defaultAbiCoder().encode(['address','uint256','address','address[5]'],[CIRCUITS,CHIP,my,[my,my,my,my,my]]);
 const depData=B.vault.bytecode+args.slice(2);
 const depTx=await vf.getDeployTransaction(CIRCUITS,CHIP,my,[my,my,my,my,my]);
 ok(depTx.data.toLowerCase()===depData.toLowerCase(),'site-style deploy calldata == ethers deploy calldata');
 const est=await prov.estimateGas({from:my,data:depData}); console.log('deploy gas estimate',est.toString());
 const h=await me.sendTransaction({data:depData}); const r0=await h.wait(); const vAddr=r0.contractAddress;
 console.log('deployed vault (fork)',vAddr,'gasUsed',r0.gasUsed.toString());
 const v=new ethers.Contract(vAddr,B.vault.abi,me);
 ok((await v.circuits()).toLowerCase()===CIRCUITS && (await v.chipId())===CHIP && (await v.guardian()).toLowerCase()===my.toLowerCase(),'constructor args stored: circuits #267, chip 2, guardian = deployer');
 let sg=[]; for(let i=0;i<5;i++) sg.push((await v.signers(i)).toLowerCase()); ok(sg.every(a=>a===my.toLowerCase()),'all 5 signer slots = deployer');

 // deposit 0.001 OKB
 let rc=await (await v.deposit({value:ethers.parseEther('0.001')})).wait(); console.log('deposit gas',rc.gasUsed.toString());
 ok(evName(v,rc).includes('Deposited') && (await prov.getBalance(vAddr))===ethers.parseEther('0.001'),'deposit 0.001 OKB credited');

 // full truth table through vault.check() which calls the real chip
 let bad2=0; const rows=[];
 for(let m=0;m<64;m++){ await (await v.propose(rcpt,1n)).wait(); const id=(await v.paymentsCount())-1n;
   for(let s2=0;s2<5;s2++) if(m>>s2&1) await (await v.approve(id,s2)).wait();
   const fz=!!(m>>5&1); if((await v.frozen())!==fz) await (await v.setFrozen(fz)).wait();
   const [allowed,facts]=await v.check(id); const want=H.evalRule(rule,[0,1,2,3,4,5].map(i=>m>>i&1));
   if(Number(facts)!==m || (allowed?1:0)!==want){bad2++; rows.push(m);} }
 ok(bad2===0,'vault.check() -> real chip matches rule on all 64 fact combos'+(rows.length?' bad='+rows:''));
 await (await v.setFrozen(false)).wait();

 // scenario A: payment with 2 approvals -> DENY
 await (await v.propose(my,ethers.parseEther('0.0005'))).wait(); let idA=(await v.paymentsCount())-1n;
 await (await v.approve(idA,0)).wait(); await (await v.approve(idA,1)).wait();
 let vb=await prov.getBalance(vAddr); rc=await (await v.execute(idA)).wait(); console.log('execute (DENY) gas',rc.gasUsed.toString());
 let names=evName(v,rc); let pa=await v.payments(idA);
 ok(names.includes('Blocked') && !names.includes('Released') && (await prov.getBalance(vAddr))===vb && !pa.done,'2 approvals -> Blocked, nothing moved, payment still open');
 console.log('   facts',await v.factsFor(idA));
 // 3rd approval -> ALLOW
 await (await v.approve(idA,2)).wait();
 // frozen -> DENY
 await (await v.setFrozen(true)).wait(); vb=await prov.getBalance(vAddr); rc=await (await v.execute(idA)).wait();
 ok(evName(v,rc).includes('Blocked') && (await prov.getBalance(vAddr))===vb,'3 approvals + frozen -> Blocked');
 await (await v.setFrozen(false)).wait();
 const meB=await prov.getBalance(my); vb=await prov.getBalance(vAddr); rc=await (await v.execute(idA)).wait(); console.log('execute (ALLOW) gas',rc.gasUsed.toString());
 const gasCost=rc.gasUsed*rc.gasPrice;
 ok(evName(v,rc).includes('Released') && vb-(await prov.getBalance(vAddr))===ethers.parseEther('0.0005'),'3 approvals, not frozen -> Released 0.0005 OKB');
 try{await (await v.execute(idA)).wait();ok(false,'double execute')}catch(e){ok(true,'cannot execute twice')}

 // all 64 combos through execute(): expect Released iff rule true, else Blocked
 await (await me.sendTransaction({to:vAddr,value:ethers.parseEther('1')})).wait();
 let bad3=0, rel=0, blk=0;
 for(let m=0;m<64;m++){ await (await v.propose(rcpt,1n)).wait(); const id=(await v.paymentsCount())-1n;
   for(let s2=0;s2<5;s2++) if(m>>s2&1) await (await v.approve(id,s2)).wait();
   const fz=!!(m>>5&1); if((await v.frozen())!==fz) await (await v.setFrozen(fz)).wait();
   const before=await prov.getBalance(rcpt); rc=await (await v.execute(id)).wait(); const after=await prov.getBalance(rcpt);
   const n=evName(v,rc); const want=H.evalRule(rule,[0,1,2,3,4,5].map(i=>m>>i&1));
   const released=n.includes('Released'), blocked=n.includes('Blocked'), moved=after-before;
   if(released) rel++; if(blocked) blk++;
   if(!(want===1 ? (released&&!blocked&&moved===1n) : (!released&&blocked&&moved===0n))) {bad3++; console.log('  mismatch m=',m.toString(2));} }
 ok(bad3===0,`execute() on all 64 combos via real chip: ${rel} Released, ${blk} Blocked, all as the rule says`);
 await (await v.setFrozen(false)).wait();

 // access control
 const vo=v.connect(other);
 await (await v.propose(rcpt,1n)).wait(); const idB=(await v.paymentsCount())-1n;
 for(const [f,args2,label] of [['approve',[idB,0],'stranger cannot approve'],['setFrozen',[true],'stranger cannot freeze'],['propose',[rcpt,1n],'stranger cannot propose'],['execute',[idB],'stranger cannot execute']]){
   try{await (await vo[f](...args2)).wait();ok(false,label)}catch(e){ok(true,label)}}
 // insufficient balance revert
 const big=(await prov.getBalance(vAddr))+1n; await (await v.propose(rcpt,big)).wait(); const idC=(await v.paymentsCount())-1n;
 for(let s2=0;s2<3;s2++) await (await v.approve(idC,s2)).wait();
 try{await (await v.execute(idC)).wait();ok(false,'over-balance')}catch(e){ok(true,'payment larger than vault balance reverts (not marked done)')}
 ok(!(await v.payments(idC)).done,'over-balance payment still open');
 // direct OKB send via receive()
 rc=await (await me.sendTransaction({to:vAddr,value:1n})).wait(); ok(evName(v,rc).includes('Deposited'),'plain OKB transfer to vault -> Deposited');
 console.log(fails?`\n${fails} FAILED`:'\nALL FORK TESTS PASSED');
})().catch(e=>{console.error(e);process.exit(1)});
