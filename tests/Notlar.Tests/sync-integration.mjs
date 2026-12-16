import assert from 'node:assert/strict';
import {derive,random,b64,un64,mac,verifyMac,open,seal,encryptFile,decryptFile,id} from '../../src/Notlar/Web/crypto.js';
import * as Checklist from '../../src/Notlar/Web/checklist.js';
await import('./link-tests.mjs');
// The phone reads and writes the same checklist markers as the PC (Checklist.cs): "○"/"●" + em space.
const O='○', D='●', G=' ', NL=String.fromCharCode(10);
assert(Checklist.isItem(O+G+'Süt')&&Checklist.isDone(D+G+'Süt')&&!Checklist.isItem('Süt'));
assert.equal(Checklist.body(D+G+'Ekmek'),'Ekmek');assert.equal(Checklist.body(O+' Ekmek'),'Ekmek');
assert.equal(Checklist.toggle(O+G+'a'),D+G+'a');assert.equal(Checklist.toggle('plain'),'plain');
assert.equal(Checklist.preview('Plan'+NL+O+G+'Süt'+NL+D+G+'Ekmek'),'Plan'+NL+'Süt'+NL+'✓ Ekmek');
const port=process.argv[2],keys=await derive(un64(process.env.NOTEBOOK_TEST_KEY));
const page=await fetch(`https://localhost:${port}/`);assert.equal(page.status,200);assert.match(await page.text(),/<title>Notlar</);
for(const path of ['start','sw.js','v3/app.js','v3/link.js','v3/editor.js','v3/crypto.js','v3/style.css','v3/app.webmanifest','v3/icon.png','v3/icon-180.png','v2/app.js'])assert.equal((await fetch(`https://localhost:${port}/${path}`)).status,200);
assert.match(await (await fetch(`https://localhost:${port}/start`)).text(),/\/v3\/app\.js/);
const pairWrong=await fetch(`https://localhost:${port}/pair`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:'000000'})});assert.equal(pairWrong.status,403);
const pairOk=await fetch(`https://localhost:${port}/pair`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:process.env.NOTEBOOK_TEST_CODE})});assert.equal(pairOk.status,200);
const paired=await pairOk.json();assert.deepEqual(un64(paired.k),un64(process.env.NOTEBOOK_TEST_KEY));assert.equal(typeof paired.name,'string');
assert.equal((await fetch(`https://localhost:${port}/pair`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:process.env.NOTEBOOK_TEST_CODE})})).status,403);
const wrong=await derive(new Uint8Array(32));
async function client(k){const ws=new WebSocket(`wss://localhost:${port}/sync`);ws.binaryType='arraybuffer';const messages=[],waiters=[];ws.onmessage=e=>{const data=typeof e.data==='string'?JSON.parse(e.data):e.data;const waiter=waiters.shift();if(waiter)waiter(data);else messages.push(data);};const next=()=>messages.length?Promise.resolve(messages.shift()):new Promise(r=>waiters.push(r));await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject;});const send=m=>ws.send(JSON.stringify(m));send({t:'hello',protocol:1,device:id(),name:'Integration test'});const challenge=await next(),cn=random(32),sn=un64(challenge.nonce);send({t:'auth',nonce:b64(cn),mac:b64(new Uint8Array(await mac(k,'client',sn,cn)))});const welcome=await next();return {ws,next,send,welcome,cn,sn};}
const bad=await client(wrong);assert.equal(bad.welcome.t,'rejected');bad.ws.close();
const c=await client(keys);assert.equal(c.welcome.t,'welcome');assert(await verifyMac(keys,un64(c.welcome.mac),'server',c.cn,c.sn));
assert(Array.isArray(c.welcome.addresses)&&c.welcome.host.endsWith('.local')&&c.welcome.idle>0&&c.welcome.port===Number(port));
c.send({t:'ping',id:7});const pong=await c.next();assert.equal(pong.t,'pong');assert.equal(pong.id,7);
c.send({t:'manifest',notes:[],purged:[],files:[]});let desktop,baseline,attachment;
while(true){const m=await c.next();if(m.t==='note'){desktop=await open(keys,m.id,m.rev,un64(m.blob));baseline={rev:m.rev,blob:m.blob};attachment=desktop.Attachments[0];}if(m.t==='done')break;}
assert.equal(desktop.Text,'from PC');c.send({t:'want-files',ids:[attachment.Id]});let chunks=[];
while(true){const m=await c.next();if(m instanceof ArrayBuffer)chunks.push(m);else if(m.t==='file-end')break;}
assert.equal(await (await decryptFile(new Blob(chunks),attachment)).text(),'desktop attachment');
const now=new Date().toISOString(),encrypted=await encryptFile(new File(['phone attachment'],'phone.png',{type:'image/png'}));
// A "video" larger than one chunk with a known byte pattern: the desktop must receive it bit for bit.
const clipBytes=new Uint8Array(2621440+123);for(let i=0;i<clipBytes.length;i++)clipBytes[i]=(i*7+3)&255;
const clip=await encryptFile(new File([clipBytes],'tempImage1234.mov',{type:''}));
assert.match(clip.meta.Name,/^IMG .*\.mov$/);assert.equal(clip.meta.MediaType,'video/quicktime');
assert.deepEqual(new Uint8Array(await (await decryptFile(clip.blob,clip.meta)).arrayBuffer()),clipBytes);
// A third attachment whose file this phone does not have: it answers the PC's request with 'file-missing'.
const ghost=(await encryptFile(new File(['never sent'],'ghost.png',{type:'image/png'}))).meta;
const phone={Id:id(),Title:'Phone',Text:'from phone 🔐',Created:now,Updated:now,Revision:1,Pinned:false,Archived:true,Deleted:false,DeletedAt:null,Attachments:[encrypted.meta,clip.meta,ghost]};
c.send({t:'note',id:phone.Id,rev:1,blob:b64(await seal(keys,phone))});c.send({t:'flush'});
// The PC asks for the new files along with its answer to the note, not after a whole manifest round.
const requested=[];for(let m;(m=await c.next()).t!=='flush';)if(m.t==='want-files')requested.push(...m.ids);
assert.deepEqual(requested.sort(),[encrypted.meta.Id,clip.meta.Id,ghost.Id].sort());
c.send({t:'file-missing',id:ghost.Id});
c.send({t:'file',id:encrypted.meta.Id,size:encrypted.blob.size});c.ws.send(await encrypted.blob.arrayBuffer());c.send({t:'file-end',id:encrypted.meta.Id});
c.send({t:'file',id:clip.meta.Id,size:clip.blob.size});for(let at=0;at<clip.blob.size;at+=262144)c.ws.send(await clip.blob.slice(at,at+262144).arrayBuffer());c.send({t:'file-end',id:clip.meta.Id});
// The PC says so once a file is safely with it (a phone lets go of a file too large for it to open only then), and
// takes the phone's own account of a mishap into its sync log, cut to size and without control characters.
const oks=[];while(oks.length<2){const m=await c.next();if(m.t==='file-ok')oks.push(m.id);}assert.deepEqual(oks,[encrypted.meta.Id,clip.meta.Id]);
c.send({t:'log',lines:['integration says\nhello '+'x'.repeat(400)]});
// Another device changes the note on the PC; this phone then uploads an offline edit of the old base with a higher revision.
const other=await client(keys);assert.equal(other.welcome.t,'welcome');
const changed={...desktop,Revision:2,Text:'PC-side edit'};
other.send({t:'note',id:changed.Id,rev:2,blob:b64(await seal(keys,changed))});other.send({t:'flush'});while((await other.next()).t!=='flush'){}other.ws.close();
const conflict={...desktop,Revision:7,Text:'offline phone edit'},stale=baseline;
c.send({t:'note',id:conflict.Id,rev:7,blob:b64(await seal(keys,conflict)),base:baseline});c.send({t:'flush'});let found=false,copyId=null;
for(let i=0;i<30&&!found;i++){const m=await c.next();if(m.t==='note'){const n=await open(keys,m.id,m.rev,un64(m.blob));if(n.Id===desktop.Id)baseline={rev:m.rev,blob:m.blob};if(n.Id!==desktop.Id&&n.Text==='offline phone edit'){found=true;copyId=n.Id;}}}
while((await c.next()).t!=='flush'){}
// The phone keeps editing on that same stale baseline (its reply never landed): the edits go into the one copy, not into new copies.
const again={...desktop,Revision:8,Text:'offline phone edit, continued'};
c.send({t:'note',id:again.Id,rev:8,blob:b64(await seal(keys,again)),base:stale});c.send({t:'flush'});let continued=null;
for(let i=0;i<30&&!continued;i++){const m=await c.next();if(m.t==='note'){const n=await open(keys,m.id,m.rev,un64(m.blob));if(n.Id===desktop.Id)baseline={rev:m.rev,blob:m.blob};if(n.Text==='offline phone edit, continued')continued=n;}}
assert.equal(continued.Id,copyId);while((await c.next()).t!=='flush'){}
// A phone that types faster than the PC answers is not in conflict with itself.
const fast1={...desktop,Revision:8,Text:'typing a'},fast2={...desktop,Revision:9,Text:'typing ab'};
c.send({t:'note',id:fast1.Id,rev:8,blob:b64(await seal(keys,fast1)),base:baseline});c.send({t:'flush'});
c.send({t:'note',id:fast2.Id,rev:9,blob:b64(await seal(keys,fast2)),base:baseline});c.send({t:'flush'});
let flushes=0,copies=0;while(flushes<2){const m=await c.next();if(m.t==='flush')flushes++;if(m.t==='note'){const n=await open(keys,m.id,m.rev,un64(m.blob));if(n.Id!==desktop.Id&&n.Text.startsWith('typing'))copies++;}}
assert.equal(copies,0);
// The revision numbers of the two sides are counters, not a verdict: the phone edits the PC's latest version while
// its own counter happens to equal (then trail) the PC's. That is an ordinary edit, never a conflict copy and never dropped.
const other2=await client(keys);other2.send({t:'note',id:desktop.Id,rev:20,blob:b64(await seal(keys,{...desktop,Revision:20,Text:'pc twenty'}))});other2.send({t:'flush'});while((await other2.next()).t!=='flush'){}other2.ws.close();
c.send({t:'manifest',notes:[],purged:[],files:[]});let latest=null;
while(true){const m=await c.next();if(m.t==='note'&&m.id===desktop.Id)latest={rev:m.rev,blob:m.blob};if(m.t==='done')break;}
assert.equal((await open(keys,desktop.Id,latest.rev,un64(latest.blob))).Text,'pc twenty');
const edits=[[20,'phone twenty'],[21,'phone twenty-one'],[5,'phone after a stale counter']];let cascade=0,last=null;
for(const [rev,text] of edits){c.send({t:'note',id:desktop.Id,rev,blob:b64(await seal(keys,{...desktop,Revision:rev,Text:text})),base:latest});c.send({t:'flush'});
  while(true){const m=await c.next();if(m.t==='flush')break;if(m.t==='note'){const n=await open(keys,m.id,m.rev,un64(m.blob));if(n.Id!==desktop.Id&&n.Text.startsWith('p'))cascade++;if(n.Id===desktop.Id)last=n;}}}
assert.equal(cascade,0,'no conflict copies while one phone edits the latest version');
assert.equal(last.Text,'phone after a stale counter');assert(last.Revision>21,'the PC keeps counting up');
// A large file whose link drops halfway: the PC keeps what arrived, says how much that is when it asks again, and
// the phone carries on from there. The finished file is the same, byte for byte.
const long=await encryptFile(new File([clipBytes.slice(0,700000)],'resume.mp4',{type:'video/mp4'}));
const resumed={...phone,Id:id(),Title:'Resume',Archived:false,Attachments:[long.meta]};
const r1=await client(keys);r1.send({t:'note',id:resumed.Id,rev:1,blob:b64(await seal(keys,resumed))});r1.send({t:'flush'});
for(let m;(m=await r1.next()).t!=='want-files';){}
r1.send({t:'file',id:long.meta.Id,size:long.blob.size});r1.ws.send(await long.blob.slice(0,262144).arrayBuffer());
r1.send({t:'ping',id:1});while((await r1.next()).t!=='pong'){}r1.ws.close();
const r2=await client(keys);r2.send({t:'manifest',notes:[],purged:[],files:[long.meta.Id]});r2.send({t:'done'});
let asked2;while(!asked2){const m=await r2.next();if(m.t==="want-files"&&m.ids.includes(long.meta.Id))asked2=m;}
assert.equal(asked2.have[long.meta.Id],262144,'the PC says how much of the file it already holds');
r2.send({t:'file',id:long.meta.Id,size:long.blob.size,from:262144});
for(let at=262144;at<long.blob.size;at+=262144)r2.ws.send(await long.blob.slice(at,at+262144).arrayBuffer());r2.send({t:'file-end',id:long.meta.Id});
for(let m;(m=await r2.next()).t!=='file-ok';){}r2.ws.close();
assert(found);c.ws.close();console.log('PASS checklist markers match the PC, pairing code exchange (wrong code refused, one-time use), fast typing without self-conflict, HTTPS resources, wrong-key rejection, mutual HMAC, C#/WebCrypto notes and attachments both ways, offline conflict preservation');
