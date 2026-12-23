// No DOM or SDK import: inject a client so the adapter can be tested offline.
// Async key-value storage: IndexedDB first (phone localStorage is ~5MB), localStorage as read fallback and as store when IndexedDB is unavailable.
// localStorage originals are never deleted here except by remove() (logout), so older drafts survive the move.
export function createBrowserStorage({indexedDB,localStorage}){
  const db=new Promise((resolve,reject)=>{const r=indexedDB.open('spirit-cache',1);r.onupgradeneeded=()=>r.result.createObjectStore('kv');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);}).catch(()=>null);
  const run=(d,mode,fn)=>new Promise((resolve,reject)=>{const tx=d.transaction('kv',mode),r=fn(tx.objectStore('kv'));tx.oncomplete=()=>resolve(r.result);tx.onerror=tx.onabort=()=>reject(tx.error||r.error);});
  return {
    async get(key){const d=await db;const v=d?await run(d,'readonly',s=>s.get(key)):undefined;return v??localStorage.getItem(key);},
    async set(key,value){const d=await db;if(d)await run(d,'readwrite',s=>s.put(value,key));else localStorage.setItem(key,value);},
    async remove(key){const d=await db;if(d)await run(d,'readwrite',s=>s.delete(key));localStorage.removeItem(key);}
  };
}
export const savedStateQuery=(client,userId)=>client.from('spirit_states').select('state,version,updated_at').eq('user_id',userId).maybeSingle();
export const defaultChaptersQuery=client=>client.from('spirit_default_chapters').select('stage,chapter,title_ko,title_en,mode,body,updated_at').order('stage').order('chapter');
// preloaded={saved,defaults}: responses login already requested. Pass it only after the same login passed the user and membership checks;
// each is used once, by the first load, and every later call checks access again.
export function createSupabaseStore({client,userId,projectId,storage,emptyState,toState,pruneState,scopedDocuments,vault,onAccessDenied,preloaded}) {
  let firstSaved=preloaded?.saved,firstDefaults=preloaded?.defaults;
  const prefix=`spirit-cloud:${projectId}:${userId}`;
  const draftKey=prefix+':plain-draft';
  vault ||= {open:async v=>{if(v?.format==='spirit-vault-v1')throw Object.assign(Error('예전 잠금 비밀번호로 이전이 필요합니다.'),{code:'migration'});return structuredClone(v)},seal:async v=>structuredClone(v),lock(){}};
  const clone=v=>structuredClone(v);
  const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
  const same=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
  let saved=null,loaded=false,busy=false,invalidated=false,working=null,writeQueue=Promise.resolve();
  const deadline=promise=>{let timer;return Promise.race([promise,new Promise((_,reject)=>timer=setTimeout(()=>reject(Object.assign(Error('접근 권한 확인 시간이 초과되었습니다.'),{code:'network'})),10000))]).finally(()=>clearTimeout(timer));};
  const failure=(message,code='failed')=>Object.assign(new Error(message),{code});
  const check=()=>{if(invalidated)throw failure('로그인이 바뀌었습니다. 다시 로그인해 주세요.','auth');};
  const read=async key=>{const raw=await storage.get(key);return raw?await vault.open(JSON.parse(raw),key===draftKey?'cache':'backup'):null;};
  const write=async(key,value)=>{const encrypted=await vault.seal(value,key===draftKey?'cache':'backup');check();await storage.set(key,JSON.stringify(encrypted));};
  const flush=()=>{writeQueue=writeQueue.catch(()=>{}).then(()=>write(draftKey,{state:clone(working),saved:clone(saved)}));return writeQueue;};
  const validSnapshot=v=>v&&Number.isSafeInteger(v.version)&&v.version>=0&&toState(v.state);
  const apiError=e=>e?.code==='42501'?failure('접근 권한이 취소되었거나 허용되지 않은 계정입니다.','denied'):e?.code==='40001'||e?.code==='23505'?failure('다른 기기에서 먼저 저장했습니다. 현재 대본을 백업한 뒤 클라우드 저장본을 불러와 주세요.','conflict'):e?.code==='42P01'||e?.code==='PGRST202'||e?.code==='PGRST205'?failure('클라우드 테이블이 준비되지 않았습니다. SQL 마이그레이션 적용을 확인해 주세요.','setup'):failure('클라우드에 연결하지 못했습니다. 로그인과 네트워크를 확인해 주세요.','network');
  async function owner(){check();const {data,error}=await deadline(client.auth.getUser());check();if(error||data?.user?.id!==userId)throw failure('로그인이 만료되었거나 계정이 바뀌었습니다. 다시 로그인해 주세요.','auth');const access=await deadline(client.rpc('spirit_access_status'));check();if(access.error)throw apiError(access.error);if(access.data!==true){invalidated=true;vault.lock();onAccessDenied?.();throw failure('접근 권한이 취소되었거나 허용되지 않은 계정입니다.','denied');}}

  const store={
    kind:'supabase', userId,
    async fetchDefaultChapters(){
      // No storage cache or saved-version changes; RLS checks current invitation membership.
      const first=firstDefaults;firstDefaults=null;if(!first)await owner();try{const r=await deadline(first||defaultChaptersQuery(client));check();if(r.error||!Array.isArray(r.data))return [];const seen=new Set();return r.data.filter(row=>{const id=row.stage+'/'+row.chapter;if(seen.has(id)||!Number.isInteger(row.stage)||row.stage<1||row.stage>5||!Number.isInteger(row.chapter)||row.chapter<1||row.chapter>10||typeof row.title_ko!=='string'||!row.title_ko.trim()||row.title_ko.length>120||typeof row.title_en!=='string'||!['bilingual','ko','en'].includes(row.mode))return false;if(row.body!==null&&!toState({format:'spirit-v2',collections:[{id:'template',name:'template',mode:'bilingual',order:0,chapters:[{id:'chapter',title:'',order:0,mode:row.mode}]}],documents:{'template/chapter':row.body},trash:[]}))return false;seen.add(id);return true}).map(row=>clone(row));}catch(e){check();return []}
    }, lastChapterKey:prefix+':last-chapter', backupKey:prefix+':plain-before-restore',
    async clearAccountCache(){this.invalidate();await writeQueue.catch(()=>{});for(const key of [draftKey,this.backupKey,this.lastChapterKey])await storage.remove(key);},
    invalidate(){invalidated=true;vault.lock();},
    savedState(){check();return saved?clone(saved.state):null;},
    async fetchSaved(){const first=firstSaved;firstSaved=null;if(!first)await owner();let response;try{response=await (first||savedStateQuery(client,userId));}catch{throw apiError();}check();if(response.error)throw apiError(response.error);if(!response.data)return {exists:false,version:0,state:emptyState(),legacy:false};const state=toState(await vault.open(response.data.state,'state'));check();if(!state||!Number.isSafeInteger(response.data.version))throw failure('클라우드 저장본 형식이 올바르지 않습니다.');return {exists:true,version:response.data.version,savedAt:response.data.updated_at,state,legacy:false};},
    async remoteVersion(){check();let r;try{r=await deadline(client.from('spirit_states').select('version').eq('user_id',userId).maybeSingle());}catch{throw apiError();}check();if(r.error)throw apiError(r.error);return r.data?.version??0;},
    savedVersion(){return saved?.version??0;},
    isDirty(){return !!(working&&saved&&!same(working,saved.state));},
    acceptSaved(snapshot){check();const previous=saved;saved={version:snapshot.version||0,savedAt:snapshot.savedAt,state:clone(snapshot.state||emptyState())};return previous;},
    async load(){
      check();if(!firstSaved)await owner();let cached=null;try{cached=await read(draftKey);}catch{throw failure('이 계정의 브라우저 임시 저장본을 읽을 수 없습니다. 저장소를 지우지 말고 백업을 확인해 주세요.');}
      if(cached&&(!toState(cached.state)||!validSnapshot(cached.saved)))throw failure('이 계정의 임시 저장 형식이 올바르지 않습니다.');
      const remote=await this.fetchSaved();
      const dirty=cached&&!same(cached.state,cached.saved.state);
      if(dirty){saved=clone(cached.saved);working=toState(cached.state);loaded=true;return {state:toState(cached.state),legacy:null,notice:remote.version!==saved.version?'다른 기기의 저장본이 있습니다. 현재 임시 대본은 보존했으며, 백업 후 클라우드 저장본을 확인해 주세요.':'이 계정의 임시 대본을 복원했습니다.'};}
      this.acceptSaved(remote);working=clone(remote.state);loaded=true;return {state:clone(remote.state),legacy:null};
    },
    async cache(state){check();if(!loaded)throw failure('저장본을 불러온 뒤 수정해 주세요.');const next=toState(pruneState(state));if(!next)throw failure('대본 형식을 확인해 주세요.');working=next;await flush();},
    async saveCollection(state){return this.cache(state);},
    async listVersions(){const v=await this.fetchSaved();return v.exists?[{version:v.version,savedAt:v.savedAt}]:[];},
    async post(state){
      check();if(!loaded)throw failure('저장본을 먼저 불러와 주세요.');if(busy)throw failure('다른 저장이 진행 중입니다. 잠시 후 다시 눌러주세요.');
      const next=toState(pruneState(state));if(!next)throw failure('대본 형식을 확인해 주세요.');busy=true;
      try{await writeQueue;const encrypted=await vault.seal(next,'state');await owner();check();let r;try{r=await client.rpc('save_spirit_state',{expected_version:saved.version,next_state:encrypted,expected_user_id:userId});}catch{throw apiError();}check();if(r.error)throw apiError(r.error);const row=Array.isArray(r.data)?r.data[0]:r.data;if(!row||!Number.isSafeInteger(row.version)||row.version!==saved.version+1)throw failure('클라우드 저장 결과를 확인하지 못했습니다. 백업 후 다시 불러와 주세요.');saved={version:row.version,savedAt:row.saved_at,state:clone(next)};
        // Preserve unsaved edits (including the opposite language) and advance only their base revision.
        try{if(!working)working=clone(next);await flush();}catch{return {version:saved.version,savedAt:saved.savedAt,warning:'클라우드에는 저장했지만 브라우저 임시 저장 공간이 부족합니다. 백업을 내려받아 주세요.'};}
        return {version:saved.version,savedAt:saved.savedAt};
      }finally{busy=false;}
    },
    async backupBeforeRestore(state){check();await write(this.backupKey,state);},
    async beforeRestore(){check();return read(this.backupKey);},
    async exportBackup(state){check();return vault.seal(pruneState(state),'backup');},
    async importBackup(payload){await owner();return vault.open(payload,'backup');},
    async checkAccess(){return owner();},
    async saveAll(state){await this.cache(state);return this.post(state);},
    async saveDoc(collectionId,chapterId,doc,{language,blockIndex,state}){await this.cache(state);const base=this.savedState()||emptyState(),k=collectionId+'/'+chapterId,mode=state.collections.find(c=>c.id===collectionId)?.mode;const documents=scopedDocuments(base.documents,{[k]:doc},{chapterKey:k,blockIndex,language,mode});return this.post({format:'spirit-v2',collections:clone(state.collections),documents,trash:clone(state.trash||[])});}
  };
  return store;
}
// Cloud autosync (DOM-free): debounced whole-state save, single-flight posts, version polling. Never merges two devices' edits:
// a newer remote with local unsaved edits (or a save conflict) pauses autosave until the app resolves it via onConflict → resume().
export function createAutoSync({store,getState,apply,isBusy=()=>false,onStatus=()=>{},onConflict=()=>{},delay=3000,timers=globalThis}){
  let timer=null,saving=null,again=false,paused=false,pending=null,stopped=false;
  const fail=e=>{if(e?.code==='conflict')return conflict();onStatus(e?.code==='network'?'offline':'error',e);return false;};
  function conflict(){paused=true;timers.clearTimeout(timer);timer=null;onStatus('conflict');if(isBusy())pending='conflict';else{pending=null;onConflict();}return false;}
  function save(){
    timers.clearTimeout(timer);timer=null;if(stopped||paused)return Promise.resolve(false);if(saving){again=true;return saving;}
    saving=(async()=>{try{do{again=false;onStatus('saving');await store.saveAll(getState());}while(again&&!paused);onStatus(timer?'pending':'saved');return true;}catch(e){return fail(e);}finally{saving=null;}})();
    return saving;
  }
  async function pull(){
    if(stopped||saving)return;if(paused)return idle();
    let v;try{v=await store.remoteVersion();}catch(e){return void fail(e);}
    if(stopped||paused||saving)return;
    if(v<=store.savedVersion()){if(store.isDirty()&&!timer)await save();return;} // also retries drafts left by offline/failed saves
    if(timer||store.isDirty())return void conflict();
    if(isBusy()){pending='pull';return;}
    pending=null;
    try{const snap=await store.fetchSaved();if(stopped||paused)return;if(timer||saving||store.isDirty())return void conflict();await apply(snap);onStatus('saved');}catch(e){fail(e);}
  }
  function idle(){if(!pending||isBusy())return;const p=pending;pending=null;return p==='conflict'?onConflict():pull();}
  return {
    schedule(){if(stopped)return;if(paused)return onStatus('conflict');timers.clearTimeout(timer);timer=timers.setTimeout(save,delay);onStatus('pending');},
    saveNow(){if(paused){onConflict();return Promise.resolve(false);}return save();},
    flush(){return !paused&&(timer||store.isDirty())?save():saving||Promise.resolve(!store.isDirty());},
    pull,idle,
    resume(){paused=false;pending=null;if(store.isDirty())this.schedule();else onStatus('saved');},
    stop(){stopped=true;timers.clearTimeout(timer);timer=null;},
    get paused(){return paused;}
  };
}
