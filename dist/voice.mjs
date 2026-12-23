// Listening helpers: device voice choice, AI voice player and its on-device audio cache. Everything is injected so tests run in Node.
export const VOICES={ko:'ko-KR-Chirp3-HD-Kore',en:'en-US-Chirp3-HD-Kore'};
const NOVELTY=/eloquence|\b(eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley|albert|bad ?news|bahh|bells|boing|bubbles|cellos|good ?news|jester|organ|superstar|trinoids|whisper|wobble|zarvox|fred|junior|kathy|ralph)\b/i;
const KNOWN={ko:/yuna|유나/i,en:/\b(samantha|ava|allison|alex)\b/i};
// On-device voices only: a remote voice would send the manuscript out. voiceURI covers localized names.
export function pickVoice(voices,lang){
 const want=lang.replace('_','-').toLowerCase(),base=want.slice(0,2);
 const score=v=>{const id=v.name+' '+(v.voiceURI||''),tier=/premium|프리미엄/i.test(id)?3:/enhanced|고급|향상/i.test(id)?2:KNOWN[base]?.test(id)?1:0;return tier*2+(v.lang.replace('_','-').toLowerCase()===want?1:0);};
 return [...voices].filter(v=>v.localService!==false&&v.lang?.replace('_','-').toLowerCase().split('-')[0]===base&&!NOVELTY.test(v.name+' '+(v.voiceURI||''))).sort((a,b)=>score(b)-score(a))[0]||null;
}

// Keys start with the user id; the text itself is only ever stored as a hash. No IndexedDB = no cache.
export function createAudioCache({indexedDB,userId,max=300,now=Date.now}){
 let closed=false;
 const db=new Promise((resolve,reject)=>{const r=indexedDB.open('spirit-voice',1);r.onupgradeneeded=()=>r.result.createObjectStore('audio').createIndex('at','at');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);}).catch(()=>null);
 const run=(d,mode,fn)=>new Promise((resolve,reject)=>{const tx=d.transaction('audio',mode),r=fn(tx.objectStore('audio'));tx.oncomplete=()=>resolve(r?.result);tx.onerror=tx.onabort=()=>reject(tx.error);});
 return {
  async get(key){const d=await db;return d&&!closed?(await run(d,'readonly',s=>s.get(key)))?.data:undefined;},
  // closed is checked right before the transaction opens, so a write is either dropped or ordered before clear().
  async put(key,data){const d=await db;if(!d||closed)return;await run(d,'readwrite',s=>{s.put({data,at:now()},key);const old=s.index('at').getAllKeys();old.onsuccess=()=>old.result.slice(0,-max).forEach(k=>s.delete(k));});},
  async clear(){closed=true;const d=await db;if(d)await run(d,'readwrite',s=>{const keys=s.getAllKeys();keys.onsuccess=()=>keys.result.filter(k=>k.startsWith(userId+':')).forEach(k=>s.delete(k));});}
 };
}

// 0.1s of 8-bit silence, only used to unlock playback inside the tap (iOS).
function silentWav(){const n=800,v=new DataView(new ArrayBuffer(44+n)),tag=(at,s)=>[...s].forEach((c,i)=>v.setUint8(at+i,c.charCodeAt(0)));tag(0,'RIFF');v.setUint32(4,36+n,true);tag(8,'WAVEfmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,8000,true);v.setUint32(28,8000,true);v.setUint16(32,1,true);v.setUint16(34,8,true);tag(36,'data');v.setUint32(40,n,true);for(let i=0;i<n;i++)v.setUint8(44+i,128);return v.buffer;}

const fail=code=>Object.assign(Error(code),{code});
// Rejects as soon as the signal aborts (or after ms), even if the wrapped work never settles.
function until(signal,work,ms){return new Promise((resolve,reject)=>{const off=()=>reject(fail('aborted')),timer=ms&&setTimeout(()=>reject(fail('network')),ms);if(signal.aborted)off();signal.addEventListener('abort',off,{once:true});Promise.resolve(work).then(resolve,reject).finally(()=>{clearTimeout(timer);signal.removeEventListener('abort',off);});});}
const BUCKET='spirit-audio',MAX_BYTES=4500; // same limit as the Edge Function

// Lookup order: this device, the account's private storage, then the Edge Function (the only step that uses quota).
// ponytail: audio of edited or deleted sentences stays in storage; add a cleanup (list minus current sentences) if it grows.
export function createCloudVoice({userId,url,apikey,getToken,cache,fetch=(...a)=>globalThis.fetch(...a),createAudio=()=>new Audio(),urls=URL,timeout=25000,pace=350,retryWait=2000}){
 let audio=null,silent='',blobUrl='',request=0,aborter=null,job=null,nextAt=0,closed=false;
 const life=new AbortController(); // ends with the session
 function stop(){request++;aborter?.abort();aborter=null;if(audio){audio.onended=audio.onerror=null;audio.pause();}if(blobUrl){urls.revokeObjectURL(blobUrl);blobUrl='';}}
 async function identify(text,lang){const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(b=>b.toString(16).padStart(2,'0')).join('');return {key:[userId,lang,VOICES[lang],hash].join(':'),name:`${lang}-${VOICES[lang]}-${hash}.mp3`};}
 async function call(path,{headers,...init},signal){
  const ctl=new AbortController(),off=()=>ctl.abort(),timer=setTimeout(off,timeout);if(signal.aborted)off();signal.addEventListener('abort',off);
  try{
   const token=await until(ctl.signal,getToken().catch(()=>{throw fail('auth');}));if(closed||ctl.signal.aborted)throw fail('aborted');
   // no-store: the browser's own HTTP cache must not keep audio after logout.
   const [r,data]=await until(ctl.signal,fetch(url+path,{cache:'no-store',...init,headers:{apikey,Authorization:`Bearer ${token}`,...headers},signal:ctl.signal}).then(async r=>[r,await r.arrayBuffer()]));
   let body=null;if(!r.headers.get('content-type')?.startsWith('audio/'))try{body=JSON.parse(new TextDecoder().decode(data));}catch{}
   return {ok:r.ok,status:r.status,data,body};
  }catch(e){throw signal.aborted||closed?fail('aborted'):e.code==='auth'?e:fail('network');}finally{clearTimeout(timer);signal.removeEventListener('abort',off);}
 }
 const post=(path,value,signal)=>call(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)},signal);
 async function generate(text,lang,signal){
  const {ok,status,data,body}=await post('/functions/v1/spirit-tts',{text,lang},signal),code=body?.code;
  if(ok&&!body&&data.byteLength)return data;
  // 403 'auth' = the function could not finish its membership check (timeout), not a refusal; refusals are 401 or 403 'denied'.
  throw fail(code==='quota'?'quota':status===403&&code==='auth'?'network':status===401||status===403?'auth':status===413?'too_long':code==='google'?'google':status===429||code==='unavailable'||(status>=500&&!['setup','google_auth'].includes(code))?'network':'setup');
 }
 // Storage may answer HTTP 400 with the real status in the body.
 const storageStatus=r=>Number(r.body?.statusCode)||r.status;
 async function upload(name,data,signal){
  const r=await call(`/storage/v1/object/${BUCKET}/${userId}/${name}`,{method:'POST',headers:{'Content-Type':'audio/mpeg','x-upsert':'false'},body:data},signal),status=storageStatus(r);
  if(!r.ok&&status!==409&&!/^(Duplicate|ResourceAlreadyExists|KeyAlreadyExists)$/.test(r.body?.error||r.body?.code||''))throw fail(status===401||status===403?'auth':status===429||status>=500?'network':'setup');
 }
 async function load(text,lang,signal){
  const {key,name}=await identify(text,lang),hit=await cache.get(key).catch(()=>null);if(hit)return hit;
  // Any failed read counts as a miss, so a storage problem never blocks listening.
  const stored=await call(`/storage/v1/object/${BUCKET}/${userId}/${name}`,{method:'GET'},signal).catch(e=>{if(e.code==='aborted')throw e;});
  let data=stored?.ok&&!stored.body&&stored.data.byteLength?stored.data:null;
  if(!data){data=await generate(text,lang,signal);void upload(name,data,life.signal).catch(()=>{});}
  void cache.put(key,data).catch(()=>{});return data;
 }
 return {
  // Call directly from a tap. Plays the texts one after another on one element. Resolves true at the end, false when a newer request
  // or stop() replaced it; rejects with error.rest = the texts not yet heard. onStart fires when the first one is audible.
  async play(texts,lang,onStart=()=>{}){
   if(closed)throw fail('auth');
   stop();const id=request,live=()=>id===request,{signal}=aborter=new AbortController(),clip=t=>{const p=until(signal,load(t,lang,signal),timeout);p.catch(()=>{});return p;};let i=0;
   try{
    audio||=createAudio();silent||=urls.createObjectURL(new Blob([silentWav()],{type:'audio/wav'}));
    audio.src=silent;audio.play()?.catch(()=>{});
    let next=clip(texts[0]);
    for(;i<texts.length;i++){
     const data=await next;if(!live())return false;
     if(i+1<texts.length)next=clip(texts[i+1]); // fetched while this one plays, so there is no gap
     const old=blobUrl;audio.src=blobUrl=urls.createObjectURL(new Blob([data],{type:'audio/mpeg'}));if(old)urls.revokeObjectURL(old);
     const ended=new Promise((resolve,reject)=>{audio.onended=resolve;audio.onerror=()=>reject(fail('playback'));});ended.catch(()=>{});
     await audio.play();if(!live())return false;if(!i)onStart();
     await until(signal,ended);if(!live())return false;
    }
    return true;
   }catch(error){if(!live())return false;stop();throw Object.assign(fail(error?.code||'playback'),{rest:texts.slice(i)});}
  },
  stop,
  // Compares sentences [{text,lang}] with private storage. Nothing is sent to Google here.
  async plan(items){
   const wanted=new Map(),saved=new Set();for(const {text,lang} of items){const v=await identify(text,lang);wanted.set(v.name,{text,lang,...v});}
   for(let offset=0;;){const r=await post(`/storage/v1/object/list/${BUCKET}`,{prefix:userId,limit:1000,offset,sortBy:{column:'name',order:'asc'}},life.signal),status=storageStatus(r);
    if(!r.ok||!Array.isArray(r.body))throw fail(status===401||status===403?'auth':status===429||status>=500?'network':'setup');
    if(!r.body.length)break;for(const row of r.body)saved.add(row.name);offset+=r.body.length;}
   const todo=[...wanted.values()].filter(v=>!saved.has(v.name));return {todo,saved:wanted.size-todo.length};
  },
  // Generates and stores plan().todo one by one. A sentence counts only after its upload succeeded; run plan() again to resume.
  async create(todo,onProgress=()=>{}){
   if(closed||job)throw fail(closed?'auth':'busy');
   const {signal}=job=new AbortController(),out={saved:0,tooLong:0,failed:0,stopped:false,error:null};let inRow=0;
   const paced=async(text,lang)=>{const wait=nextAt-Date.now();if(wait>0)await until(signal,new Promise(r=>setTimeout(r,wait)));nextAt=Date.now()+pace;return generate(text,lang,signal);}; // Google allows 200 requests a minute
   // Short outages are normal in a run of minutes: three more tries (2, 4, 8 seconds apart) before giving up.
   const patient=async work=>{for(let n=0;;n++)try{return await work();}catch(e){if(e.code!=='network'||n>2)throw e;await until(signal,new Promise(r=>setTimeout(r,retryWait*2**n)));}};
   try{
    for(const {text,lang,key,name} of todo){
     if(signal.aborted)throw fail('aborted');
     if(new TextEncoder().encode(text).length>MAX_BYTES){out.tooLong++;continue;}
     try{
      let data=await until(signal,cache.get(key).catch(()=>null)); // left over from an upload that failed: no new quota
      if(!data){data=await patient(()=>paced(text,lang)).catch(e=>{if(e.code!=='google')throw e;return patient(()=>paced(text,lang));});void cache.put(key,data).catch(()=>{});}
      await patient(()=>upload(name,data,signal));inRow=0;out.saved++;onProgress(out.saved);
     }catch(e){if(e.code==='too_long'){out.tooLong++;continue;}if(e.code!=='google')throw e;out.failed++;if(++inRow>=3)throw e;} // one bad sentence is skipped, three in a row is an outage
    }
   }catch(e){if(signal.aborted)out.stopped=true;else out.error=e.code||'network';}finally{job=null;}
   return out;
  },
  cancelCreate(){job?.abort();},
  async close(){closed=true;life.abort();job?.abort();stop();await cache.clear();}
 };
}
