import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {pickVoice,createAudioCache,createCloudVoice} from './dist/voice.mjs';

const tick=()=>new Promise(r=>setTimeout(r,5));
const v=(name,lang,extra={})=>({name,lang,localService:true,voiceURI:'',...extra});

test('pickVoice prefers quality, skips remote and novelty voices',()=>{
  const ko=[v('Eddy (한국어)','ko-KR'),v('로코','ko-KR',{voiceURI:'com.apple.eloquence.ko-KR.Rocko'}),v('Google 한국의','ko-KR',{localService:false})];
  assert.equal(pickVoice(ko,'ko-KR'),null);assert.equal(pickVoice([],'en-US'),null);
  assert.equal(pickVoice([...ko,v('Sora','ko_KR'),v('유나','ko_KR')],'ko-KR').name,'유나');
  const en=[v('Albert','en-US'),v('Bad News','en-US'),v('Zarvox','en-US'),v('Tom','en-US'),v('Samantha','en-US'),v('Yuna','ko-KR')];
  assert.equal(pickVoice(en,'en-US').name,'Samantha');
  assert.equal(pickVoice([...en,v('Evan (Enhanced)','en-US')],'en-US').name,'Evan (Enhanced)');
  assert.equal(pickVoice([...en,v('Evan (Enhanced)','en-US'),v('Zoe','en-US',{voiceURI:'com.apple.voice.premium.en-US.Zoe'})],'en-US').name,'Zoe');
});

// Small IndexedDB fake: transactions run one after another, requests in order, like the real API.
function fakeIDB(){
  const data=new Map();let chain=Promise.resolve();
  const transaction=()=>{const tx={},queue=[];const req=fn=>{const r={};queue.push(()=>{r.result=fn();r.onsuccess?.();});return r;};
    const byAt=()=>[...data].sort((a,b)=>a[1].at-b[1].at).map(e=>e[0]);
    tx.objectStore=()=>({get:k=>req(()=>data.get(k)),put:(x,k)=>req(()=>void data.set(k,x)),delete:k=>req(()=>void data.delete(k)),getAllKeys:()=>req(()=>[...data.keys()]),index:()=>({getAllKeys:()=>req(byAt)})});
    chain=chain.then(async()=>{await null;while(queue.length)queue.shift()();tx.oncomplete?.();});return tx;};
  return {data,open(){const r={};setTimeout(()=>{r.result={createObjectStore:()=>({createIndex(){}}),transaction};r.onupgradeneeded();r.onsuccess();});return r;}};
}
// Each clip ends by itself unless hold is set. The server fake keeps files in a Map like the private bucket.
class FakeAudio{plays=[];src='';paused=true;hold=false;play(){this.paused=false;this.plays.push(this.src);if(!this.hold)setTimeout(()=>this.onended?.());return Promise.resolve();}pause(){this.paused=true;}}
const mp3=()=>new Response('MP3',{headers:{'content-type':'audio/mpeg'}}),json=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{'content-type':'application/json'}});
function setup({tts=mp3,upload,read,cache,files=new Map(),getToken=async()=>'user-token',idb=fakeIDB()}={}){
  const audio=new FakeAudio(),requests=[],live=new Set(),base='https://db.test/storage/v1/object/';let n=0;
  const fetch=async(url,init)=>{
    const name=url.startsWith(base+'spirit-audio/')?url.slice((base+'spirit-audio/').length):null,kind=url==='https://db.test/functions/v1/spirit-tts'?'tts':url===base+'list/spirit-audio'?'list':name&&init.method==='GET'?'read':name?'upload':assert.fail(url);
    requests.push({kind,name,...init});
    if(kind==='tts')return tts(JSON.parse(init.body));
    if(kind==='list'){const q=JSON.parse(init.body);return json([...files.keys()].filter(k=>k.startsWith(q.prefix+'/')).slice(q.offset,q.offset+Math.min(q.limit,2)).map(k=>({name:k.split('/')[1]})));}
    if(kind==='read')return read?read():files.has(name)?mp3():json({statusCode:'404',error:'not_found'},400);
    if(upload)return upload(name);if(files.has(name))return json({statusCode:'409',error:'Duplicate'},400);files.set(name,init.body);return json({Key:name});
  };
  const voice=createCloudVoice({userId:'u1',url:'https://db.test',apikey:'pub',getToken,cache:cache||createAudioCache({indexedDB:idb,userId:'u1'}),createAudio:()=>audio,fetch,pace:0,retryWait:0,urls:{createObjectURL(){const u='blob:'+ ++n;live.add(u);return u;},revokeObjectURL:u=>live.delete(u)}});
  return {voice,audio,requests,idb,live,files,kinds:()=>requests.map(r=>r.kind),count:k=>requests.filter(r=>r.kind===k).length};
}
const items=(...texts)=>texts.map(text=>({text,lang:'en'}));

test('looks on the device, then private storage, then generates once and uploads',async()=>{
  const s=setup(),first=s.voice.play(['Hello'],'en');
  assert.deepEqual(s.audio.plays,['blob:1'],'silent clip starts inside the tap');
  assert.equal(await first,true);assert.equal(s.audio.plays.at(-1),'blob:2');await tick();
  assert.deepEqual(s.kinds(),['read','tts','upload']);
  const up=s.requests[2];assert.match(up.name,/^u1\/en-en-US-Chirp3-HD-Kore-[0-9a-f]{64}\.mp3$/);assert.equal(up.headers['Content-Type'],'audio/mpeg');assert.equal(up.headers['x-upsert'],'false');
  for(const r of s.requests){assert.equal(r.headers.Authorization,'Bearer user-token');assert.equal(r.headers.apikey,'pub');assert.equal(r.cache,'no-store');}
  assert.equal(await s.voice.play(['Hello'],'en'),true);assert.equal(s.requests.length,3,'second play comes from the device');
  assert.deepEqual([...s.live],['blob:1','blob:3'],'old audio URL is revoked');
  const [key]=s.idb.data.keys();assert.match(key,/^u1:en:en-US-Chirp3-HD-Kore:[0-9a-f]{64}$/);
  const other=setup({files:s.files});assert.equal(await other.voice.play(['Hello'],'en'),true);await tick();assert.deepEqual(other.kinds(),['read'],'another device uses no quota');assert.equal(other.idb.data.size,1);
});

test('stop or a newer request during fetch prevents late playback without an error',async()=>{
  const release=[],s=setup({tts:()=>new Promise(r=>release.push(r))});
  const one=s.voice.play(['one'],'en');await tick();s.voice.stop();
  assert.equal(await one,false);assert.equal(s.requests[1].signal.aborted,true);release[0](mp3());await tick();
  assert.deepEqual(s.audio.plays,['blob:1']);assert.equal(s.audio.paused,true);
  const two=s.voice.play(['two'],'en');await tick();const three=s.voice.play(['three'],'en');await tick();
  release[2](mp3());release[1](mp3());
  assert.equal(await two,false);assert.equal(await three,true);assert.equal(s.audio.plays.filter(u=>u!=='blob:1').length,1);
});

test('stop while the login token is read sends nothing',async()=>{
  let release;const s=setup({getToken:()=>new Promise(r=>release=r)}),p=s.voice.play(['one'],'en');
  await tick();s.voice.stop();release('t');assert.equal(await p,false);await tick();assert.equal(s.requests.length,0);
});

test('generation failure rejects; cache, storage read or upload trouble does not block playback',async()=>{
  await assert.rejects(setup({tts:()=>json({code:'quota'},429)}).voice.play(['a'],'en'),{code:'quota'});
  const broken=async()=>{throw Error('idb')};
  for(const o of [{cache:{get:broken,put:broken,clear:broken}},{cache:createAudioCache({indexedDB:undefined,userId:'u1'})},{read:()=>json({},500)},{upload:()=>json({},500)}])assert.equal(await setup(o).voice.play(['a'],'en'),true);
});

test('a paragraph plays its sentences in order, stops midway, and reports what is left on failure',async()=>{
  const s=setup();let started=0;assert.equal(await s.voice.play(['a','b','c'],'en',()=>started++),true);
  assert.deepEqual(s.requests.filter(r=>r.kind==='tts').map(r=>JSON.parse(r.body).text),['a','b','c']);assert.equal(started,3);assert.equal(s.audio.plays.length,4);
  const h=setup();h.audio.hold=true;const p=h.voice.play(['a','b','c'],'en');await tick();assert.equal(h.audio.plays.length,2);h.voice.stop();
  assert.equal(await p,false);await tick();assert.equal(h.audio.plays.length,2);assert.equal(h.audio.paused,true);assert.equal(h.count('tts'),2,'only one sentence is fetched ahead');
  const f=setup({tts:({text})=>text==='b'?json({code:'google'},502):mp3()});
  await assert.rejects(f.voice.play(['a','b','c'],'en'),e=>{assert.deepEqual(e.rest,['b','c']);return true;});
});

test('bulk: plan pages through storage and dedupes, create saves the rest',async()=>{
  const s=setup();await s.voice.create((await s.voice.plan(items('a','b','c'))).todo);
  const plan=await s.voice.plan(items('a','b','c','d','d','e'));assert.equal(plan.saved,3);assert.deepEqual(plan.todo.map(v=>v.text),['d','e']);
  const seen=[],before=s.audio.plays.length,r=await s.voice.create([...plan.todo,...(await s.voice.plan(items('가'.repeat(1501)))).todo],n=>seen.push(n));
  assert.deepEqual([r.saved,r.tooLong,r.failed,r.stopped,r.error],[2,1,0,false,null]);assert.deepEqual(seen,[1,2]);assert.equal(s.files.size,5);assert.equal(s.count('tts'),5);assert.equal(s.audio.plays.length,before);
});

test('bulk: a failed upload is not counted and is retried later without new quota',async()=>{
  let down=true;const files=new Map(),s=setup({files,upload:name=>down?json({statusCode:'404',error:'Bucket not found'},400):(files.set(name,1),json({}))});
  const {todo}=await s.voice.plan(items('a','b')),r=await s.voice.create(todo);assert.deepEqual([r.saved,r.error],[0,'setup']);assert.equal(s.count('tts'),1);
  down=false;assert.equal((await s.voice.create((await s.voice.plan(items('a','b'))).todo)).saved,2);assert.equal(s.count('tts'),2);
  const dup=setup();dup.files.set(`u1/${todo[0].name}`,1);assert.equal((await dup.voice.create([todo[0]])).saved,1,'already exists counts as saved');
});

test('bulk: stops at once on quota, auth and setup errors; rides out short outages; one retry on 502',async()=>{
  for(const [tts,code] of [[()=>json({code:'quota'},429),'quota'],[()=>json({code:'auth'},401),'auth'],[()=>json({code:'denied'},403),'auth'],[()=>json({code:'setup'},503),'setup'],[()=>json({code:'NOT_FOUND'},404),'setup']]){
    let n=0;const s=setup({tts:v=>++n===2?tts():mp3()}),r=await s.voice.create((await s.voice.plan(items('a','b','c'))).todo);assert.deepEqual([r.saved,r.error],[1,code]);assert.equal(n,2);}
  for(const tts of [()=>{throw TypeError('down')},()=>json({code:'unavailable'},503),()=>json({code:'auth'},403)]){
    let n=0;const s=setup({tts:v=>[2,3,4].includes(++n)?tts():mp3()}),r=await s.voice.create((await s.voice.plan(items('a','b','c'))).todo);assert.deepEqual([r.saved,r.error],[3,null]);
    let m=0;const d=setup({tts:v=>++m>1?tts():mp3()}),o=await d.voice.create((await d.voice.plan(items('a','b','c'))).todo);assert.deepEqual([o.saved,o.error],[1,'network']);assert.equal(m,5);}
  let up=0;const files=new Map(),u=setup({files,upload:name=>++up<3?json({},503):(files.set(name,1),json({}))});assert.equal((await u.voice.create((await u.voice.plan(items('a'))).todo)).saved,1);assert.equal(u.count('tts'),1,'an upload retry uses no quota');
  let n=0;const once=setup({tts:()=>++n===1?json({code:'google'},502):mp3()});assert.equal((await once.voice.create((await once.voice.plan(items('a'))).todo)).saved,1);assert.equal(n,2);
  const bad=setup({tts:({text})=>text==='b'?json({code:'google'},502):mp3()}),r=await bad.voice.create((await bad.voice.plan(items('a','b','c'))).todo);assert.deepEqual([r.saved,r.failed,r.error],[2,1,null]);assert.equal(bad.count('tts'),4);
  const out=setup({tts:()=>json({code:'google'},502)}),o=await out.voice.create((await out.voice.plan(items('a','b','c','d'))).todo);assert.deepEqual([o.saved,o.failed,o.error],[0,3,'google']);assert.equal(out.count('tts'),6);
});

test('bulk: stop, no double run, resume; logout ends it without further requests',async()=>{
  let release;const s=setup({tts:({text})=>text==='b'&&!release?new Promise(r=>release=r):mp3()}),{todo}=await s.voice.plan(items('a','b','c'));
  const run=s.voice.create(todo);await tick();await assert.rejects(s.voice.create(todo),{code:'busy'});s.voice.cancelCreate();
  const r=await run;assert.deepEqual([r.saved,r.stopped,r.error],[1,true,null]);
  const again=await s.voice.plan(items('a','b','c'));assert.equal(again.saved,1);assert.equal((await s.voice.create(again.todo)).saved,2);
  let late;const l=setup({tts:()=>new Promise(x=>late=x)}),job=l.voice.create((await l.voice.plan(items('a','b'))).todo);await tick();await l.voice.close();const total=l.requests.length;late(mp3());
  assert.equal((await job).saved,0);await tick();assert.equal(l.requests.length,total);assert.equal(l.files.size,0);assert.equal(l.idb.data.size,0);
  await assert.rejects(l.voice.create(todo));await assert.rejects(l.voice.plan(items('a')));assert.equal(l.requests.length,total);
});

test('cache evicts the oldest entries',async()=>{
  let at=0;const idb=fakeIDB(),cache=createAudioCache({indexedDB:idb,userId:'u1',max:2,now:()=>++at});
  for(const k of ['u1:c','u1:b','u1:a'])await cache.put(k,new ArrayBuffer(1));
  assert.deepEqual([...idb.data.keys()].sort(),['u1:a','u1:b']);
});

test('logout clears only this account and drops a late write',async()=>{
  const idb=fakeIDB(),cache=createAudioCache({indexedDB:idb,userId:'u1'});
  idb.data.set('u2:x',{at:1});await cache.put('u1:a',new ArrayBuffer(1));
  const racing=cache.put('u1:b',new ArrayBuffer(1)),cleared=cache.clear();await Promise.all([racing,cleared]);
  await cache.put('u1:c',new ArrayBuffer(1));assert.deepEqual([...idb.data.keys()],['u2:x']);
  let release;const s=setup({tts:()=>new Promise(r=>release=r)}),p=s.voice.play(['one'],'en');await tick();
  await s.voice.close();release(mp3());assert.equal(await p,false);await tick();assert.equal(s.idb.data.size,0);assert.equal(s.count('upload'),0);
});

// The real speak() glue from app.js, with the DOM and device speech faked.
function app({stored=null,play=async()=>true,cloud=true,voices=[v('Samantha','en-US')]}={}){
  const code=fs.readFileSync(new URL('./dist/app.js',import.meta.url),'utf8'),els={},sent=[],spoken=[],toasts=[],dialogs=[],saved=new Map(stored?[['spirit-listen-v2:u1',stored]]:[]);
  class SpeechSynthesisUtterance{constructor(text){this.text=text;}}
  const speechSynthesis={cancel(){},speak:u=>{if(u.text)spoken.push(u);},getVoices:()=>voices};
  const ctx=vm.createContext({window:{speechSynthesis},speechSynthesis,SpeechSynthesisUtterance,setTimeout,clearTimeout,Date,store:{userId:'u1'},localStorage:{getItem:k=>saved.get(k)??null,setItem:(k,x)=>saved.set(k,x)},$:s=>els[s]||={setAttribute(){},close(){},addEventListener(){}},toast:t=>toasts.push(t),storageDialog:(title,text,actions)=>dialogs.push({title,text,actions}),pickVoice,$$:()=>[],document:{addEventListener(){}},play:(t,l)=>{sent.push([[...t],l]);return play();}});
  const part=code.slice(code.indexOf('let aiVoice=null'),code.indexOf('function rehearse(){')).replace(/^import\(.*$/m,'voiceKit={pickVoice};');
  vm.runInContext(part+(cloud?';aiVoice={play,stop(){}};':''),ctx);
  return {speak:ctx.speak,sent,spoken,toasts,dialogs,saved,els};
}

test('nothing is sent before consent; the choice is remembered per account',async()=>{
  const a=app();a.speak('Hello');assert.equal(a.sent.length,0);assert.equal(a.spoken.length,0);assert.equal(a.dialogs[0].title,'AI 음성으로 듣기');assert.equal(a.saved.size,0);
  a.dialogs[0].actions[0].action();assert.deepEqual(a.sent,[[['Hello'],'en']]);assert.equal(a.saved.get('spirit-listen-v2:u1'),'ai');
  const b=app();b.speak('Hello');b.dialogs[0].actions[1].action();assert.equal(b.sent.length,0);assert.equal(b.spoken.length,1);
  b.els['#listen-mode'].onclick();assert.equal(b.dialogs.length,2,'switching to AI shows the consent text');assert.equal(b.saved.get('spirit-listen-v2:u1'),'device');
  const local=app({cloud:false});local.speak('Hello');assert.equal(local.dialogs.length,0);assert.equal(local.spoken.length,1);
});

test('AI failure falls back to the device voice with one toast',async()=>{
  const a=app({stored:'ai',play:async()=>{throw Error('quota')}});a.speak('One');await tick();a.speak('Two');await tick();
  assert.deepEqual(a.spoken.map(u=>u.text),['One','Two']);assert.equal(a.sent.length,1);assert.equal(a.toasts.length,1);
});

test('device voice: canceled is silent, no local voice means no speech',async()=>{
  const a=app({cloud:false});a.speak('One');a.spoken[0].onerror({error:'canceled'});a.spoken[0].onerror({error:'interrupted'});assert.equal(a.toasts.length,0);
  a.spoken[0].onerror({error:'synthesis-failed'});assert.equal(a.toasts.length,1);
  const b=app({cloud:false,voices:[v('Google US English','en-US',{localService:false})]});b.speak('One');assert.equal(b.spoken.length,0);assert.match(b.toasts[0],/영어 음성이 없어요/);
});

test('a failed paragraph continues with the device voice from the unheard sentence',async()=>{
  const a=app({stored:'ai',play:async()=>{throw Object.assign(Error('x'),{rest:['B.','C.']})}});a.speak('A. B. C.','en-US',null,['A.',' B. ','','C.']);await tick();
  assert.deepEqual(a.sent,[[['A.','B.','C.'],'en']]);assert.deepEqual(a.spoken.map(u=>u.text),['B. C.']);
});

test('collected sentences match what practice plays, and documents stay untouched',()=>{
  const code=fs.readFileSync(new URL('./dist/app.js',import.meta.url),'utf8'),cut=(a,b)=>code.slice(code.indexOf(a),code.indexOf(b));
  const row=(id,ko,en,x={})=>({id,ko,en,...x}),draft=(...rows)=>({ko:rows.map(r=>r.ko).join(' '),en:rows.map(r=>r.en).join(' '),sentencePairs:rows}),doc=x=>({ko:'',en:'',confirmed:false,ratings:{},...x});
  const data={documents:{
    'c/bi':doc({paragraphDrafts:[draft(row('a',' 가나. ','One.'),row('b','다라.','')),draft(row('c','마바.','Two.'))]}),
    'c/ko':doc({paragraphDrafts:[draft(row('a','제목','',{cue:true}),row('b','사아.',''))]}),
    'c/en':doc({paragraphDrafts:[draft(row('a','','Three.'))]}),
    'c/src':doc({source:{blocks:[{type:'heading',ko:'머리',en:'Head'},{type:'verse',koRef:'시 1:1',ko:'자차.',enRef:'Ps 1:1',en:'Four.'}]}})}};
  const ctx=vm.createContext({Intl,crypto,structuredClone,data,console});
  vm.runInContext(cut('function seedParagraphs','function edit(){')+cut('function truthUnits','// Mastery from doc.ratings')+';'+cut('function chapterSentences','let makeSeq=0'),ctx);
  const c={id:'c',mode:'bilingual'},get=(id,mode)=>[...ctx.chapterSentences(c,{id,mode})].map(v=>v.lang+':'+v.text),before=JSON.stringify(data);
  assert.deepEqual(get('bi'),['ko:가나.','en:One.','ko:마바.','en:Two.']);
  assert.deepEqual(get('ko','ko'),['ko:사아.']);assert.deepEqual(get('en','en'),['en:Three.']);assert.deepEqual(get('none'),[]);
  const src=get('src');assert.equal(JSON.stringify(data),before);
  // What practice shows after the chapter was opened (edit() seeds the drafts first).
  const opened=ctx.seedFromSource(structuredClone(data.documents['c/src']),'bilingual');ctx.seedParagraphs(opened);
  assert.deepEqual(src,[...ctx.unitsFor(opened,'bilingual','','sentence',null)].flatMap(u=>['ko:'+u.ko.trim(),'en:'+u.en.trim()]));assert.ok(src.length>=2&&!src.join().includes('Head'));
});

test('bulk dialog: counts first, creates only after 만들기, closing stops it, logout stays silent',async()=>{
  const code=fs.readFileSync(new URL('./dist/app.js',import.meta.url),'utf8'),part=code.slice(code.indexOf('let makeSeq=0'),code.indexOf('function speakDevice(')),els={},dialogs=[],toasts=[],warn=new Set();let created=0,finish,close,mode='';
  const voice={plan:async()=>({todo:[{text:'가나'},{text:'다'}],saved:4}),create:(todo,on)=>{created++;on(1);return new Promise(r=>finish=r);},cancelCreate(){finish?.({saved:1,tooLong:0,failed:0,stopped:true,error:null});}};
  const ctx=vm.createContext({aiVoice:voice,data:{collections:[{id:'c',chapters:[{id:'x'}]}]},colId:'c',chId:'x',homeView:false,libraryView:false,defaultOpen:null,chapterSentences:()=>[],setListenMode:v=>mode=v,toast:t=>toasts.push(t),addEventListener:(k)=>warn.add(k),removeEventListener:k=>warn.delete(k),
    storageDialog:(title,text,actions)=>dialogs.push({text,actions}),$:s=>els[s]||={close(){close()},addEventListener:(k,f)=>{close=f}}});
  vm.runInContext(part,ctx);const last=()=>dialogs.at(-1),press=label=>last().actions.find(a=>a.label===label).action();
  els['#listen-make'].onclick();assert.deepEqual([...last().actions].map(a=>a.label),['이 장','모든 발표']);press('이 장');await tick();
  assert.match(last().text,/새로 만들 문장 2개 · 약 3자\n이미 저장된 문장 4개/);assert.match(last().text,/Google로 보내/);assert.equal(created,0);assert.equal(mode,'');
  press('만들기');assert.equal(created,1);assert.equal(mode,'ai');assert.equal(els['#storage-status'].textContent,'1 / 2 저장');assert.ok(warn.has('beforeunload'));
  close();await tick();assert.match(toasts[0],/멈췄어요.\n2개 중 1개를 저장했어요/);assert.equal(warn.size,0);
  els['#listen-make'].onclick();press('모든 발표');await tick();press('만들기');const shown=dialogs.length;ctx.aiVoice=null;finish({saved:0,error:'auth'});await tick();assert.equal(dialogs.length,shown);assert.equal(toasts.length,1);
});

test('play reports every clip as it starts',async()=>{
  const s=setup(),seen=[];await s.voice.play(['a','b','c'],'en',i=>seen.push([i,s.audio.plays.length]));assert.deepEqual(seen,[[0,2],[1,3],[2,4]]);
});

// 대본 전체 듣기 with a small fake screen: edit() draws the rows of selectedBlock, like the app.
function reader({mode='ai',play}={}){
  const code=fs.readFileSync(new URL('./dist/app.js',import.meta.url),'utf8'),toasts=[],spoken=[],log=[];let rows=[],stopped=0;
  const el=dataset=>({dataset,cls:new Set(),attrs:{},label:{textContent:''},setAttribute(k,x){this.attrs[k]=x},removeAttribute(k){delete this.attrs[k]},querySelector(){return this.label},scrollIntoView(){log.push('scroll '+dataset.row)},focus(){log.push('focus '+dataset.lang)},matches:()=>true,classList:{toggle(){}}});
  const row=(id,ko,en,x={})=>({id,ko,en,...x}),doc={source:{blocks:[{type:'p',section:1},{type:'p',section:1},{type:'heading',section:2},{type:'p',section:2}]},paragraphDrafts:[
    {sentencePairs:[row('z','앞','Before')]},{sentencePairs:[row('a',' 가 ','A'),row('b','','B'),row('q','큐','Cue',{cue:true})]},{sentencePairs:[row('h','제목','Title')]},{sentencePairs:[row('c','다','C'),row('d','라','D')]}]};
  const buttons=()=>rows.filter(e=>e.button);
  class SpeechSynthesisUtterance{constructor(text){this.text=text;}}
  const speechSynthesis={cancel(){},speak:u=>{if(u.text)spoken.push(u)},getVoices:()=>[v('Samantha','en-US'),v('유나','ko-KR')]};
  const ctx=vm.createContext({window:{speechSynthesis,matchMedia:()=>({matches:true})},speechSynthesis,SpeechSynthesisUtterance,setTimeout,clearTimeout,Date,store:{userId:'u1'},localStorage:{getItem:()=>mode,setItem(){}},document:{addEventListener(k,f){ctx.focusin=f},get activeElement(){return ctx.active}},
    $:s=>s==='.outline-row.is-playing'?rows.find(e=>e.cls.has('is-playing')):s.startsWith('.listen-all')?buttons().find(e=>s.includes(`"${e.dataset.lang}"`)):{setAttribute(){},close(){},addEventListener(){}},
    $$:s=>s==='.listen-all'?buttons():rows.filter(e=>!e.button),toast:t=>toasts.push(t),storageDialog(){},pickVoice,doc:()=>doc,chapterBlocks:d=>d.source.blocks,seedSentencePairs(){},enhanceControls(){},selectedBlock:1,selectedSection:1,
    edit(){log.push('edit '+ctx.selectedBlock);rows=['ko','en'].flatMap(lang=>[Object.assign(el({lang}),{button:true}),...doc.paragraphDrafts[ctx.selectedBlock].sentencePairs.map(r=>{const e=el({lang,row:r.id});e.classList.toggle=(c,on)=>on?e.cls.add(c):e.cls.delete(c);return e})])}});
  vm.runInContext(code.slice(code.indexOf('let aiVoice=null'),code.indexOf('function rehearse(){')).replace(/^import\(.*$/m,'voiceKit={pickVoice};')+';aiVoice={play:(...a)=>globalThis.playAi(...a),stop(){globalThis.stopped()}};globalThis.flow=()=>listenFlow;',Object.assign(ctx,{playAi:play,stopped:()=>stopped++}));
  ctx.edit();log.length=0;
  return {ctx,log,toasts,spoken,doc,press:lang=>ctx.listenAll(lang,ctx.$(`.listen-all[data-lang="${lang}"]`)),playing:()=>rows.filter(e=>e.cls.has('is-playing')).map(e=>e.dataset.lang+e.dataset.row).join(),button:lang=>{const b=buttons().find(e=>e.dataset.lang===lang);return [b.label.textContent,b.attrs['aria-pressed'],b.attrs['aria-label']].join('|')},stops:()=>stopped};
}

test('listen all: highlights, crosses paragraphs, and stopping leaves the reader there',async()=>{
  let start,sent;const r=reader({play:(texts,lang,on)=>{sent=[[...texts],lang];start=on;return new Promise(()=>{})}}),before=JSON.stringify(r.doc);
  r.press('en');assert.deepEqual(sent,[['A','B','C','D'],'en']);assert.equal(r.button('en'),'멈춤|true|듣기 멈춤');assert.equal(r.button('ko'),'듣기|false|한국어 전체 듣기');
  start(0);assert.equal(r.playing(),'ena');start(1);assert.equal(r.playing(),'enb');assert.ok(!r.log.includes('edit 1'));
  r.ctx.active=r.ctx.$('.listen-all[data-lang="en"]');start(2);assert.equal(r.ctx.selectedBlock,3);assert.equal(r.ctx.selectedSection,2);assert.equal(r.playing(),'enc');assert.equal(r.button('en'),'멈춤|true|듣기 멈춤');assert.deepEqual(r.log,['scroll a','scroll b','edit 3','focus en','scroll c']);
  r.press('en');assert.equal(r.ctx.flow(),null);assert.equal(r.playing(),'');assert.equal(r.button('en'),'듣기|false|영어 전체 듣기');start(3);assert.equal(r.playing(),'','late clip is ignored');
  r.press('ko');assert.deepEqual(sent,[['다','라'],'ko'],'resumes from the paragraph on screen');r.ctx.focusin({target:{closest:()=>true}});assert.equal(r.ctx.flow(),null,'typing stops it');
  assert.equal(JSON.stringify(r.doc),before);
});

test('listen all: the device voice takes over at the unheard sentence and ends cleanly',async()=>{
  const r=reader({play:async(texts,lang,on)=>{on(0);throw Object.assign(Error('x'),{rest:[...texts].slice(1)})}});r.press('ko');await tick();
  assert.deepEqual(r.spoken.map(u=>u.text),['다','라']);assert.equal(r.toasts.length,1);r.spoken[0].onstart();assert.equal(r.ctx.selectedBlock,3);assert.equal(r.playing(),'koc');r.spoken[1].onstart();assert.equal(r.playing(),'kod');
  r.spoken[1].onend();assert.equal(r.ctx.flow(),null);assert.equal(r.button('ko'),'듣기|false|한국어 전체 듣기');
});

test('listen all: device mode queues sentences; an error or an empty language ends it',()=>{
  const r=reader({mode:'device'});r.press('en');assert.deepEqual(r.spoken.map(u=>u.text),['A','B','C','D']);r.spoken[0].onstart();assert.equal(r.playing(),'ena');
  r.spoken[0].onerror({error:'synthesis-failed'});assert.equal(r.ctx.flow(),null);assert.equal(r.toasts.length,1);r.spoken[1].onstart();assert.equal(r.playing(),'');
  for(const p of r.doc.paragraphDrafts)for(const s of p.sentencePairs)s.ko='';r.press('ko');assert.match(r.toasts[1],/한국어 원고를 먼저/);assert.equal(r.ctx.flow(),null);assert.equal(r.spoken.length,4);
});
