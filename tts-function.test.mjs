import test from 'node:test';
import assert from 'node:assert/strict';
import {createHandler} from './supabase/functions/spirit-tts/index.ts';

const {publicKey,privateKey}=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const pem=`-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey('pkcs8',privateKey)).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
const ENV={SUPABASE_URL:'https://db.test',SUPABASE_ANON_KEY:'anon-key',SUPABASE_SERVICE_ROLE_KEY:'service-key',GOOGLE_TTS_SERVICE_ACCOUNT:JSON.stringify({client_email:'tts@example.test',private_key:pem})};
const SITE='https://spirit-ebon.vercel.app',json=(v,status=200)=>new Response(JSON.stringify(v),{status});
function setup({env={},...routes}={}){
  const calls=[],clock={now:1_800_000_000_000},values={...ENV,...env};
  const answers={access:()=>json(true),quota:()=>json(true),token:()=>json({access_token:'google-token',expires_in:3600}),tts:()=>json({audioContent:btoa('MP3!')}),...routes};
  const fetch=async(url,init)=>{const name=url.endsWith('spirit_access_status')?'access':url.endsWith('spirit_reserve_tts')?'quota':url==='https://oauth2.googleapis.com/token'?'token':url==='https://texttospeech.googleapis.com/v1/text:synthesize'?'tts':assert.fail(url);calls.push({name,...init});return answers[name]();};
  const handler=createHandler({env:k=>values[k],fetch,now:()=>clock.now});
  const call=(body={text:'Hello',lang:'en'},{origin=SITE,auth='Bearer user-token',method='POST'}={})=>handler(new Request('https://fn.test/',{method,headers:{...(origin&&{origin}),...(auth&&{authorization:auth})},body:method==='POST'?(typeof body==='string'?body:JSON.stringify(body)):undefined}));
  return {call,calls,clock,names:()=>calls.map(c=>c.name)};
}

test('only exact site, local and team preview origins pass',async()=>{
  const {call,calls}=setup();
  for(const origin of [SITE,'http://127.0.0.1:4173','http://localhost:4173','https://spirit-git-feat-ai-designwendy.vercel.app']){const r=await call(null,{origin,method:'OPTIONS'});assert.equal(r.status,204);assert.equal(r.headers.get('access-control-allow-origin'),origin);assert.equal(r.headers.get('vary'),'Origin');assert.equal(r.headers.get('cache-control'),'no-store');}
  for(const origin of ['','null','https://evil.test','https://spirit-x-designwendy.vercel.app.evil.test','https://spirit-x-other.vercel.app','http://spirit-x-designwendy.vercel.app',SITE+'.evil.test']){const r=await call(undefined,{origin});assert.equal(r.status,403);assert.equal(r.headers.get('access-control-allow-origin'),null);}
  assert.equal(calls.length,0);
});

test('missing, expired or uninvited login stops before quota and Google',async()=>{
  const none=setup();assert.equal((await none.call(undefined,{auth:''})).status,401);assert.deepEqual(none.names(),[]);
  for(const [access,status] of [[()=>json({},401),401],[()=>json(false),403],[()=>json('true'),403],[()=>json({},500),403],[()=>{throw Error('down')},403]]){const s=setup({access});assert.equal((await s.call()).status,status);assert.deepEqual(s.names(),['access']);}
  const ok=setup();await ok.call();assert.equal(ok.calls[0].headers.Authorization,'Bearer user-token');assert.equal(ok.calls[0].headers.apikey,'anon-key');
});

test('invalid input never reserves quota; the limit is UTF-8 bytes',async()=>{
  for(const [body,status] of [['{',400],['null',400],[{text:'  ',lang:'en'},400],[{text:5,lang:'en'},400],[{text:'a',lang:'fr'},400],[{text:'a',lang:'constructor'},400],[{text:'가'.repeat(1501),lang:'ko'},413],[{text:'a'.repeat(4501),lang:'en'},413],['x'.repeat(40000),413]]){const s=setup();assert.equal((await s.call(body)).status,status);assert.deepEqual(s.names(),['access']);}
  const s=setup();assert.equal((await s.call({text:'가'.repeat(1500),lang:'ko'})).status,200);
});

test('quota is reserved by code points before Google, and fails closed',async()=>{
  const full=setup({quota:()=>json(false)}),r=await full.call();assert.equal(r.status,429);assert.deepEqual(await r.json(),{code:'quota'});assert.deepEqual(full.names(),['access','quota']);
  for(const quota of [()=>json({},500),()=>json(null),()=>{throw Error('down')}]){const s=setup({quota});assert.equal((await s.call()).status,503);assert.deepEqual(s.names(),['access','quota']);}
  const ok=setup();await ok.call({text:' 가 나🙂 ',lang:'ko'});const q=ok.calls[1];assert.deepEqual(JSON.parse(q.body),{char_count:4});assert.equal(q.headers.Authorization,'Bearer service-key');
  const unset=setup({env:{GOOGLE_TTS_SERVICE_ACCOUNT:undefined}});assert.equal((await unset.call()).status,503);assert.deepEqual(unset.names(),['access']);
});

test('sends a valid RS256 assertion and the expected Google request, returns MP3',async()=>{
  const s=setup(),r=await s.call({text:' 안녕하세요 ',lang:'ko'});
  assert.equal(r.status,200);assert.equal(r.headers.get('content-type'),'audio/mpeg');assert.equal(await r.text(),'MP3!');
  assert.deepEqual(s.names(),['access','quota','token','tts']);
  const form=new URLSearchParams(s.calls[2].body),[h,p,sig]=form.get('assertion').split('.'),part=v=>JSON.parse(Buffer.from(v,'base64url'));
  assert.equal(form.get('grant_type'),'urn:ietf:params:oauth:grant-type:jwt-bearer');assert.deepEqual(part(h),{alg:'RS256',typ:'JWT'});
  const iat=s.clock.now/1000;assert.deepEqual(part(p),{iss:'tts@example.test',scope:'https://www.googleapis.com/auth/cloud-platform',aud:'https://oauth2.googleapis.com/token',iat,exp:iat+3600});
  assert.equal(await crypto.subtle.verify('RSASSA-PKCS1-v1_5',publicKey,Buffer.from(sig,'base64url'),new TextEncoder().encode(h+'.'+p)),true);
  assert.equal(s.calls[3].headers.Authorization,'Bearer google-token');
  assert.deepEqual(JSON.parse(s.calls[3].body),{input:{text:'안녕하세요'},voice:{languageCode:'ko-KR',name:'ko-KR-Chirp3-HD-Kore'},audioConfig:{audioEncoding:'MP3'}});
  await s.call();assert.equal(JSON.parse(s.calls.at(-1).body).voice.name,'en-US-Chirp3-HD-Kore');
});

test('Google token is reused until a minute before expiry',async()=>{
  const s=setup(),count=()=>s.names().filter(n=>n==='token').length;
  await s.call();s.clock.now+=3539_000;await s.call();assert.equal(count(),1);
  s.clock.now+=1000;await s.call();assert.equal(count(),2);
});

test('failures expose and log nothing but a generic code',async t=>{
  const logged=[];for(const m of ['log','warn','error','info'])t.mock.method(console,m,(...a)=>logged.push(a));
  const secret='SECRET-LINE';
  for(const routes of [{tts:()=>json({error:secret},400)},{token:()=>json({error:secret},400)},{tts:()=>{throw Error(secret)}},{tts:()=>json({})},{env:{GOOGLE_TTS_SERVICE_ACCOUNT:'{"client_email":"SECRET-LINE","private_key":"SECRET-LINE"}'}}]){
    const r=await setup(routes).call({text:secret,lang:'en'}),body=await r.text();assert.ok(r.status>=500);assert.match(body,/^\{"code":"[a-z_]+"\}$/);
  }
  assert.deepEqual(logged,[]);
});
