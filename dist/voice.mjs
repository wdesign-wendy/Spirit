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

export function createCloudVoice({userId,url,apikey,getToken,cache,fetch=(...a)=>globalThis.fetch(...a),createAudio=()=>new Audio(),urls=URL,timeout=25000}){
 let audio=null,silent='',blobUrl='',request=0,aborter=null,closed=false;
 function stop(){request++;aborter?.abort();aborter=null;audio?.pause();if(blobUrl){urls.revokeObjectURL(blobUrl);blobUrl='';}}
 async function load(text,lang,signal){
  const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(b=>b.toString(16).padStart(2,'0')).join('');
  const key=[userId,lang,VOICES[lang],hash].join(':'),hit=await cache.get(key).catch(()=>null);if(hit)return hit;
  const token=await getToken();signal.throwIfAborted();
  const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',apikey,Authorization:`Bearer ${token}`},body:JSON.stringify({text,lang}),signal});
  if(!r.ok||!r.headers.get('content-type')?.startsWith('audio/'))throw Error('voice');
  const data=await r.arrayBuffer();if(!data.byteLength)throw Error('voice');
  void cache.put(key,data).catch(()=>{});return data;
 }
 return {
  // Call directly from a tap. Resolves true when audio starts, false when a newer request or stop() replaced it; rejects on failure.
  async play(text,lang){
   if(closed)throw Error('voice');
   stop();const id=request,live=()=>id===request,ctl=aborter=new AbortController(),timer=setTimeout(()=>ctl.abort(),timeout);
   try{
    audio||=createAudio();silent||=urls.createObjectURL(new Blob([silentWav()],{type:'audio/wav'}));
    audio.src=silent;audio.play()?.catch(()=>{});
    const data=await Promise.race([load(text,lang,ctl.signal),new Promise((_,reject)=>ctl.signal.addEventListener('abort',()=>reject(Error('aborted'))))]);
    if(!live())return false;
    audio.src=blobUrl=urls.createObjectURL(new Blob([data],{type:'audio/mpeg'}));await audio.play();return live();
   }catch(error){if(!live())return false;stop();throw error;}finally{clearTimeout(timer);}
  },
  stop,
  async close(){closed=true;stop();await cache.clear();}
 };
}
