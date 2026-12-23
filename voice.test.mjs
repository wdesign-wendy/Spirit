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
class FakeAudio{plays=[];src='';paused=true;play(){this.paused=false;this.plays.push(this.src);return Promise.resolve();}pause(){this.paused=true;}}
function setup({fetch,cache,getToken=async()=>'user-token'}={}){
  const idb=fakeIDB(),audio=new FakeAudio(),requests=[],live=new Set();let n=0;
  const ok=()=>new Response('MP3',{headers:{'content-type':'audio/mpeg'}});
  const voice=createCloudVoice({userId:'u1',url:'https://fn.test',apikey:'pub',getToken,cache:cache||createAudioCache({indexedDB:idb,userId:'u1'}),createAudio:()=>audio,fetch:(url,init)=>{requests.push(init);return (fetch||(async()=>ok()))(init);},urls:{createObjectURL(){const u='blob:'+ ++n;live.add(u);return u;},revokeObjectURL:u=>live.delete(u)}});
  return {voice,audio,requests,idb,live,ok};
}

test('unlocks synchronously, then plays; the same sentence is fetched once',async()=>{
  const s=setup(),first=s.voice.play('Hello','en');
  assert.deepEqual(s.audio.plays,['blob:1'],'silent clip starts inside the tap');
  assert.equal(await first,true);assert.equal(s.audio.plays.at(-1),'blob:2');await tick();
  assert.equal(await s.voice.play('Hello','en'),true);
  assert.equal(s.requests.length,1);assert.equal(s.requests[0].headers.Authorization,'Bearer user-token');
  assert.deepEqual([...s.live],['blob:1','blob:3'],'old audio URL is revoked');
  const [key]=s.idb.data.keys();assert.match(key,/^u1:en:en-US-Chirp3-HD-Kore:[0-9a-f]{64}$/);
});

test('stop or a newer request during fetch prevents late playback without an error',async()=>{
  const release=[],s=setup({fetch:()=>new Promise(r=>release.push(r))});
  const one=s.voice.play('one','en');await tick();s.voice.stop();
  assert.equal(await one,false);assert.equal(s.requests[0].signal.aborted,true);release[0](s.ok());await tick();
  assert.deepEqual(s.audio.plays,['blob:1']);assert.equal(s.audio.paused,true);
  const two=s.voice.play('two','en');await tick();const three=s.voice.play('three','en');await tick();
  release[2](s.ok());release[1](s.ok());
  assert.equal(await two,false);assert.equal(await three,true);assert.equal(s.audio.plays.filter(u=>u!=='blob:1').length,1);
});

test('stop while the login token is read sends nothing',async()=>{
  let release;const s=setup({getToken:()=>new Promise(r=>release=r)}),p=s.voice.play('one','en');
  await tick();s.voice.stop();release('t');assert.equal(await p,false);await tick();assert.equal(s.requests.length,0);
});

test('server failure rejects; a broken cache does not block playback',async()=>{
  await assert.rejects(setup({fetch:async()=>new Response('{"code":"quota"}',{status:429})}).voice.play('a','en'));
  const broken=async()=>{throw Error('idb')};
  assert.equal(await setup({cache:{get:broken,put:broken,clear:broken}}).voice.play('a','en'),true);
  assert.equal(await setup({cache:createAudioCache({indexedDB:undefined,userId:'u1'})}).voice.play('a','en'),true);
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
  let release;const s=setup({fetch:()=>new Promise(r=>release=r)}),p=s.voice.play('one','en');await tick();
  await s.voice.close();release(s.ok());assert.equal(await p,false);await tick();assert.equal(s.idb.data.size,0);
});

// The real speak() glue from app.js, with the DOM and device speech faked.
function app({stored=null,play=async()=>true,cloud=true,voices=[v('Samantha','en-US')]}={}){
  const code=fs.readFileSync(new URL('./dist/app.js',import.meta.url),'utf8'),els={},sent=[],spoken=[],toasts=[],dialogs=[],saved=new Map(stored?[['spirit-listen:u1',stored]]:[]);
  class SpeechSynthesisUtterance{constructor(text){this.text=text;}}
  const speechSynthesis={cancel(){},speak:u=>{if(u.text)spoken.push(u);},getVoices:()=>voices};
  const ctx=vm.createContext({window:{speechSynthesis},speechSynthesis,SpeechSynthesisUtterance,setTimeout,clearTimeout,Date,store:{userId:'u1'},localStorage:{getItem:k=>saved.get(k)??null,setItem:(k,x)=>saved.set(k,x)},$:s=>els[s]||={setAttribute(){},close(){}},toast:t=>toasts.push(t),storageDialog:(title,text,actions)=>dialogs.push({title,text,actions}),pickVoice,play:(t,l)=>{sent.push([t,l]);return play();}});
  const part=code.slice(code.indexOf('let aiVoice=null'),code.indexOf('function rehearse(){')).replace(/^import\(.*$/m,'voiceKit={pickVoice};');
  vm.runInContext(part+(cloud?';aiVoice={play,stop(){}};':''),ctx);
  return {speak:ctx.speak,sent,spoken,toasts,dialogs,saved,els};
}

test('nothing is sent before consent; the choice is remembered per account',async()=>{
  const a=app();a.speak('Hello');assert.equal(a.sent.length,0);assert.equal(a.spoken.length,0);assert.equal(a.dialogs[0].title,'AI 음성으로 듣기');assert.equal(a.saved.size,0);
  a.dialogs[0].actions[0].action();assert.deepEqual(a.sent,[['Hello','en']]);assert.equal(a.saved.get('spirit-listen:u1'),'ai');
  const b=app();b.speak('Hello');b.dialogs[0].actions[1].action();assert.equal(b.sent.length,0);assert.equal(b.spoken.length,1);
  b.els['#listen-mode'].onclick();assert.equal(b.dialogs.length,2,'switching to AI shows the consent text');assert.equal(b.saved.get('spirit-listen:u1'),'device');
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
