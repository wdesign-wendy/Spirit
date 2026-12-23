// @ts-nocheck
// SPIRIT AI 음성 (Supabase Edge Function 이름: spirit-tts). 이 파일 하나를 대시보드 편집기에 그대로 붙여 넣는다.
// 필요한 비밀 값: GOOGLE_TTS_SERVICE_ACCOUNT (서비스 계정 JSON 전체). SUPABASE_* 값은 자동으로 들어온다.
// 로그인·초대 여부는 아래에서 spirit_access_status로 직접 확인한다. 원고·토큰·비밀 값은 로그나 응답에 남기지 않는다.
const ORIGINS=new Set(['https://spirit-ebon.vercel.app','http://127.0.0.1:4173','http://localhost:4173']);
const PREVIEW=/^https:\/\/spirit-[a-z0-9-]+-designwendy\.vercel\.app$/;
const VOICES={ko:{languageCode:'ko-KR',name:'ko-KR-Chirp3-HD-Kore'},en:{languageCode:'en-US',name:'en-US-Chirp3-HD-Kore'}};
const MAX_TEXT=4500; // UTF-8 bytes; Google allows 5000 per request
const MAX_BODY=30000; // room for \uXXXX-escaped JSON
const TOKEN_URL='https://oauth2.googleapis.com/token';
const encoder=new TextEncoder();
const base64url=bytes=>btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const fail=(status,code)=>Object.assign(new Error(code),{status,code});

async function readBody(req){
 const reader=req.body?.getReader();if(!reader)return '';
 const decoder=new TextDecoder();let size=0,out='';
 for(;;){const {done,value}=await reader.read();if(done)return out+decoder.decode();size+=value.length;if(size>MAX_BODY){await reader.cancel();throw fail(413,'too_long');}out+=decoder.decode(value,{stream:true});}
}
async function signJwt(account,now){
 const part=v=>base64url(encoder.encode(JSON.stringify(v))),iat=Math.floor(now/1000);
 const unsigned=part({alg:'RS256',typ:'JWT'})+'.'+part({iss:account.client_email,scope:'https://www.googleapis.com/auth/cloud-platform',aud:TOKEN_URL,iat,exp:iat+3600});
 const der=Uint8Array.from(atob(account.private_key.replace(/-----[^-]+-----|\s/g,'')),c=>c.charCodeAt(0));
 const key=await crypto.subtle.importKey('pkcs8',der,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['sign']);
 return unsigned+'.'+base64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',key,encoder.encode(unsigned))));
}

export function createHandler({env,fetch=globalThis.fetch,now=Date.now}){
 let cached=null; // Google access token, memory only
 const rpc=(name,body,apikey,bearer)=>fetch(`${env('SUPABASE_URL')}/rest/v1/rpc/${name}`,{method:'POST',headers:{'Content-Type':'application/json',apikey,Authorization:`Bearer ${bearer}`},body:JSON.stringify(body),signal:AbortSignal.timeout(8000)});
 async function googleToken(account){
  if(cached&&now()<cached.until)return cached.token;
  const r=await fetch(TOKEN_URL,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion:await signJwt(account,now())}).toString(),signal:AbortSignal.timeout(8000)});
  if(!r.ok)throw fail(502,'google_auth');
  const v=await r.json();if(!v.access_token)throw fail(502,'google_auth');
  cached={token:v.access_token,until:now()+((v.expires_in||3600)-60)*1000};return cached.token;
 }
 async function synthesize(req){
  const bearer=req.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];if(!bearer)throw fail(401,'auth');
  const access=await rpc('spirit_access_status',{},env('SUPABASE_ANON_KEY'),bearer).catch(()=>null);
  if(!access?.ok)throw fail(access?.status===401?401:403,'auth');
  if(await access.json().catch(()=>null)!==true)throw fail(403,'denied');
  let input;const raw=await readBody(req);try{input=JSON.parse(raw);}catch{throw fail(400,'invalid');}
  const text=typeof input?.text==='string'?input.text.trim():'',voice=Object.hasOwn(VOICES,input?.lang)?VOICES[input.lang]:null;
  if(!text||!voice)throw fail(400,'invalid');
  if(encoder.encode(text).length>MAX_TEXT)throw fail(413,'too_long');
  let account;try{account=JSON.parse(env('GOOGLE_TTS_SERVICE_ACCOUNT'));}catch{}
  if(!account?.client_email||!account?.private_key)throw fail(503,'setup');
  // Counted before Google is called and never refunded, so failures can only make us stop early, never overspend.
  const service=env('SUPABASE_SERVICE_ROLE_KEY'),quota=await rpc('spirit_reserve_tts',{char_count:[...text].length},service,service);
  const reserved=quota.ok?await quota.json():null;
  if(reserved===false)throw fail(429,'quota');
  if(reserved!==true)throw fail(503,'setup');
  const r=await fetch('https://texttospeech.googleapis.com/v1/text:synthesize',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${await googleToken(account)}`},body:JSON.stringify({input:{text},voice,audioConfig:{audioEncoding:'MP3'}}),signal:AbortSignal.timeout(20000)});
  if(!r.ok){if(r.status===401)cached=null;throw fail(502,'google');}
  const {audioContent}=await r.json();if(!audioContent)throw fail(502,'google');
  return Uint8Array.from(atob(audioContent),c=>c.charCodeAt(0));
 }
 return async req=>{
  const origin=req.headers.get('origin')||'',allowed=ORIGINS.has(origin)||PREVIEW.test(origin);
  const headers={Vary:'Origin','Cache-Control':'no-store',...(allowed?{'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Methods':'POST, OPTIONS','Access-Control-Allow-Headers':'authorization, apikey, content-type'}:{})};
  const error=(status,code)=>new Response(JSON.stringify({code}),{status,headers:{...headers,'Content-Type':'application/json'}});
  if(!allowed)return error(403,'origin');
  if(req.method==='OPTIONS')return new Response(null,{status:204,headers});
  if(req.method!=='POST')return error(405,'method');
  try{return new Response(await synthesize(req),{headers:{...headers,'Content-Type':'audio/mpeg'}});}
  catch(e){return e?.status&&e.code?error(e.status,e.code):error(503,'unavailable');} // generic codes only
 };
}
if(typeof Deno!=='undefined')Deno.serve(createHandler({env:name=>Deno.env.get(name)}));
