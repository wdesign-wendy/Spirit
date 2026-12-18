import test from 'node:test';
import assert from 'node:assert/strict';
import {createAutoSync,createSupabaseStore} from './dist/supabase-store.mjs';

const tick=()=>new Promise(r=>setTimeout(r));
const fakeTimers=()=>{const t={queue:new Map(),id:0,setTimeout(fn){t.queue.set(++t.id,fn);return t.id},clearTimeout(id){t.queue.delete(id)},fire(){const fns=[...t.queue.values()];t.queue.clear();fns.forEach(f=>f())}};return t};
// Fake store: posts resolve when the test releases them, so concurrency is observable.
const fakeStore=({version=1}={})=>{const s={remote:version,saved:version,dirty:false,posts:[],active:0,maxActive:0,fail:null,
  async saveAll(state){s.active++;s.maxActive=Math.max(s.maxActive,s.active);s.posts.push(state);await new Promise(r=>s.release=r);s.active--;if(s.fail){const e=s.fail;s.fail=null;throw e}s.saved=++s.remote;s.dirty=false},
  async remoteVersion(){return s.remote},savedVersion:()=>s.saved,isDirty:()=>s.dirty,
  async fetchSaved(){return {exists:true,version:s.remote,state:{v:s.remote}}}};return s};
const setup=(store,extra={})=>{const timers=fakeTimers(),status=[],calls={conflict:0,applied:[]};let busy=false;
  const sync=createAutoSync({store,timers,getState:()=>({n:store.posts.length}),apply:async v=>{calls.applied.push(v.version);store.saved=v.version},isBusy:()=>busy,onStatus:s=>status.push(s),onConflict:()=>calls.conflict++,...extra});
  return {sync,timers,status,calls,setBusy:v=>busy=v}};

test('debounce coalesces edits into one save and never posts twice at once', async()=>{
  const store=fakeStore(),{sync,timers,status}=setup(store);
  store.dirty=true;sync.schedule();sync.schedule();sync.schedule();
  assert.equal(timers.queue.size,1);timers.fire();await tick();
  assert.equal(store.posts.length,1);
  const second=sync.saveNow();await tick();assert.equal(store.active,1,'manual save waits for the running post');
  store.release();await tick();store.release();assert.equal(await second,true);
  assert.equal(store.posts.length,2);assert.equal(store.maxActive,1);assert.equal(status.at(-1),'saved');
});

test('conflict pauses autosave and asks; resume restarts it', async()=>{
  const store=fakeStore(),{sync,timers,status,calls}=setup(store);
  store.dirty=true;sync.schedule();timers.fire();await tick();
  store.fail=Object.assign(Error('x'),{code:'conflict'});store.release();await tick();
  assert.equal(calls.conflict,1);assert.equal(sync.paused,true);assert.equal(status.at(-1),'conflict');
  sync.schedule();assert.equal(timers.queue.size,0,'no autosave while paused');
  assert.equal(await sync.saveNow(),false);assert.equal(calls.conflict,2,'manual save re-opens the choice');
  sync.resume();assert.equal(timers.queue.size,1);
});

test('pull applies newer remote when clean, conflicts when dirty, defers while busy', async()=>{
  let store=fakeStore(),t=setup(store);
  store.remote=2;await t.sync.pull();assert.deepEqual(t.calls.applied,[2]);assert.equal(t.calls.conflict,0);
  await t.sync.pull();assert.deepEqual(t.calls.applied,[2],'same version: nothing to do');

  store=fakeStore();t=setup(store);store.remote=2;store.dirty=true;
  await t.sync.pull();assert.equal(t.calls.conflict,1);assert.deepEqual(t.calls.applied,[]);assert.equal(t.sync.paused,true);

  store=fakeStore();t=setup(store);store.remote=2;t.setBusy(true);
  await t.sync.pull();assert.deepEqual(t.calls.applied,[]);
  t.setBusy(false);await t.sync.idle();assert.deepEqual(t.calls.applied,[2]);
});

test('conflict while busy waits for idle before asking', async()=>{
  const store=fakeStore(),t=setup(store);store.remote=2;store.dirty=true;t.setBusy(true);
  await t.sync.pull();assert.equal(t.calls.conflict,0);assert.equal(t.status.at(-1),'conflict');
  t.setBusy(false);t.sync.idle();assert.equal(t.calls.conflict,1);
});

test('offline save keeps the draft and retries on the next check', async()=>{
  const store=fakeStore(),{sync,timers,status}=setup(store);
  store.dirty=true;sync.schedule();timers.fire();await tick();
  store.fail=Object.assign(Error('net'),{code:'network'});store.release();await tick();
  assert.equal(status.at(-1),'offline');assert.equal(store.dirty,true);
  const retry=sync.pull();await tick();store.release();await retry;
  assert.equal(store.posts.length,2);assert.equal(store.dirty,false);assert.equal(status.at(-1),'saved');
});

test('store reports remote version, saved version and dirty draft', async()=>{
  const state={format:'spirit-v2',collections:[],documents:{},trash:[]},mem=new Map();
  const storage={get:async k=>mem.get(k)??null,set:async(k,v)=>void mem.set(k,v),remove:async k=>void mem.delete(k)};
  const row={state,version:4,updated_at:'t'};
  const client={auth:{getUser:async()=>({data:{user:{id:'u'}}})},rpc:async()=>({data:true}),from:()=>({select:cols=>({eq:()=>({maybeSingle:async()=>({data:cols==='version'?{version:7}:row})})})})};
  const store=createSupabaseStore({client,userId:'u',projectId:'p',storage,emptyState:()=>structuredClone(state),toState:v=>v?.format==='spirit-v2'?structuredClone(v):null,pruneState:v=>v,scopedDocuments:d=>d});
  await store.load();
  assert.equal(await store.remoteVersion(),7);assert.equal(store.savedVersion(),4);assert.equal(store.isDirty(),false);
  await store.cache({...state,trash:[{id:'x'}]});assert.equal(store.isDirty(),true);
  const prev=store.acceptSaved({version:9,state});assert.equal(prev.version,4);assert.equal(store.savedVersion(),9);
});
