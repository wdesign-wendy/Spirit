import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createSupabaseStore,savedStateQuery,defaultChaptersQuery} from './dist/supabase-store.mjs';

const stateOf=name=>({format:'spirit-v2',collections:[{id:name}],documents:{},trash:[]});
const row={state:stateOf('remote'),version:3,updated_at:'t'};
const memory=()=>{const values=new Map();return {values,get:async k=>values.get(k)??null,set:async(k,v)=>void values.set(k,v),remove:async k=>void values.delete(k)}};
function fakeClient({allowed=true,userId='u',saved={data:row},defaults={data:[]},wait=()=>Promise.resolve()}={}){
 const calls=[],answer=(name,value)=>{calls.push(name);return wait(name).then(()=>value)};
 return {calls,allow(v){allowed=v},auth:{getUser:token=>answer(token?'user+token':'user',{data:{user:{id:userId}}})},rpc:name=>answer(name,{data:allowed}),
  from:table=>({select:()=>({eq:()=>({maybeSingle:()=>answer(table,saved)}),order:()=>({order:()=>answer(table,defaults)})})})};
}
const store=(client,storage,preloaded)=>createSupabaseStore({client,userId:'u',projectId:'p',storage,preloaded,emptyState:()=>stateOf('empty'),toState:v=>v?.format==='spirit-v2'?structuredClone(v):null,pruneState:v=>v,scopedDocuments:d=>d});
const preload=client=>({saved:savedStateQuery(client,'u'),defaults:defaultChaptersQuery(client)});

test('first load reuses the login responses once; later reads check access again',async()=>{
 const client=fakeClient(),s=store(client,memory(),preload(client));
 assert.deepEqual((await s.load()).state,row.state);assert.equal(s.savedVersion(),3);await s.fetchDefaultChapters();
 assert.deepEqual(client.calls,['spirit_states','spirit_default_chapters']);
 client.calls.length=0;await s.fetchSaved();assert.deepEqual(client.calls,['user','spirit_access_status','spirit_states']);
 client.calls.length=0;await s.fetchDefaultChapters();assert.deepEqual(client.calls,['user','spirit_access_status','spirit_default_chapters']);
 client.allow(false);await assert.rejects(s.fetchSaved(),e=>e.code==='denied');
});
test('an unsaved draft still wins over the preloaded copy',async()=>{
 const storage=memory(),a=store(fakeClient(),storage);await a.load();await a.cache(stateOf('unsaved'));
 const client=fakeClient({saved:{data:{...row,version:4}}}),loaded=await store(client,storage,preload(client)).load();
 assert.equal(loaded.state.collections[0].id,'unsaved');assert.match(loaded.notice,/다른 기기/);
});
test('a failed preloaded read fails the load and a logged-out store never uses it',async()=>{
 let client=fakeClient({saved:{error:{code:'offline'}}});await assert.rejects(store(client,memory(),preload(client)).load(),e=>e.code==='network');
 client=fakeClient();const s=store(client,memory(),preload(client));s.invalidate();await assert.rejects(s.load(),e=>e.code==='auth');
});

// authorize() and access() from cloud.mjs without the DOM.
function login(client,{needsPassword=false}={}){
 const code=fs.readFileSync(new URL('./dist/cloud.mjs',import.meta.url),'utf8'),opened=[],messages=[];
 const c=vm.createContext({client,savedStateQuery,defaultChaptersQuery,opened,messages,localStorage:{getItem:()=>null},projectId:'p',setTimeout,clearTimeout,
  progress(){},show(){},setMode(mode){messages.push('mode:'+mode)},tell(text){messages.push(text)},endSession(){},finish(user,vault,preloaded){opened.push({id:user.id,preloaded})}});
 const deadline=code.slice(code.indexOf(' const deadline=promise'),code.indexOf('\n',code.indexOf(' const deadline=promise')));
 vm.runInContext(`let activeId=null,pending=null,authorizing=false,resolved=false,generation=0,loadingScripts=false,submitting=false,needsPassword=${needsPassword};${deadline}\n${code.slice(code.indexOf(' async function access('),code.indexOf(' function finish('))}`,c);
 return {opened,messages,run:id=>vm.runInContext(`authorize({user:{id:'${id||'u'}'},access_token:'fake'})`,c)};
}
test('login starts every request at once and opens nothing until access is confirmed',async()=>{
 const gates={},client=fakeClient({wait:name=>new Promise(resolve=>gates[name]=resolve)}),l=login(client),done=l.run();
 await new Promise(r=>setTimeout(r));assert.deepEqual([...client.calls].sort(),['spirit_access_status','spirit_default_chapters','spirit_states','user+token']);
 gates.spirit_states();gates.spirit_default_chapters();gates['user+token']();await new Promise(r=>setTimeout(r));assert.equal(l.opened.length,0);
 gates.spirit_access_status();await done;assert.equal(l.opened.length,1);assert.ok(l.opened[0].preloaded);
});
test('denied, mismatched or failed checks never open the preloaded manuscript',async()=>{
 for(const [options,message] of [[{allowed:false},/허용 명단/],[{userId:'other'},/로그인 정보/],[{saved:{error:{}}},/접근 권한을 확인하지/]]){
  const l=login(fakeClient(options));await l.run();assert.equal(l.opened.length,0);assert.match(l.messages.at(-1),message);
 }
});
test('setting a password does not request manuscripts',async()=>{
 const client=fakeClient(),l=login(client,{needsPassword:true});await l.run();assert.equal(l.opened.length,0);assert.ok(l.messages.includes('mode:password'));assert.ok(!client.calls.includes('spirit_states'));
});
