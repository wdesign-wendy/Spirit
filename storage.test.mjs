import test from 'node:test';
import assert from 'node:assert/strict';
import {createBrowserStorage,createSupabaseStore} from './dist/supabase-store.mjs';

// Minimal IndexedDB fake: one object store backed by a Map, async callbacks like the real API.
const fakeIDB=(data=new Map())=>({data,open(){const r={};setTimeout(()=>{r.result={createObjectStore(){},transaction(){const tx={};const req=fn=>{const q={};setTimeout(()=>{q.result=fn();tx.oncomplete?.();});return q;};tx.objectStore=()=>({get:k=>req(()=>data.get(k)),put:(v,k)=>req(()=>void data.set(k,v)),delete:k=>req(()=>void data.delete(k))});return tx;}};r.onupgradeneeded?.();r.onsuccess();});return r;}});
const fakeLocal=(init={})=>{const m=new Map(Object.entries(init));return {m,getItem:k=>m.has(k)?m.get(k):null,setItem:(k,v)=>{if(v.length>50)throw Object.assign(Error('quota'),{name:'QuotaExceededError'});m.set(k,v)},removeItem:k=>void m.delete(k)};};

test('IndexedDB storage reads localStorage originals, writes only IndexedDB, keeps originals', async()=>{
  const idb=fakeIDB(),local=fakeLocal({k:'old'});const s=createBrowserStorage({indexedDB:idb,localStorage:local});
  assert.equal(await s.get('k'),'old');
  await s.set('k','x'.repeat(500));
  assert.equal(await s.get('k'),'x'.repeat(500));
  assert.equal(local.m.get('k'),'old');
  await s.remove('k');assert.equal(idb.data.has('k'),false);assert.equal(local.m.has('k'),false);
});

test('falls back to localStorage when IndexedDB is unavailable', async()=>{
  const local=fakeLocal();const s=createBrowserStorage({indexedDB:undefined,localStorage:local});
  await s.set('k','v');assert.equal(local.m.get('k'),'v');assert.equal(await s.get('k'),'v');
});

test('store cache and backupBeforeRestore go through async storage', async()=>{
  const idb=fakeIDB(),local=fakeLocal();const storage=createBrowserStorage({indexedDB:idb,localStorage:local});
  const state={format:'spirit-v2',collections:[],documents:{},trash:[]};
  const client={auth:{getUser:async()=>({data:{user:{id:'u'}}})},rpc:async()=>({data:true}),from:()=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:null})})})})};
  const store=createSupabaseStore({client,userId:'u',projectId:'p',storage,emptyState:()=>structuredClone(state),toState:v=>v?.format==='spirit-v2'?structuredClone(v):null,pruneState:v=>v,scopedDocuments:d=>d});
  await store.load();await store.cache(state);await store.backupBeforeRestore(state);
  assert.ok(idb.data.has('spirit-cloud:p:u:plain-draft'));assert.deepEqual(await store.beforeRestore(),state);
  assert.equal(local.m.size,0);
  await store.clearAccountCache();assert.equal(idb.data.size,0);
});
