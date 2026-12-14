import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
const code=fs.readFileSync(new URL('./dist/app.js',import.meta.url),'utf8');
const ctx=vm.createContext({chap:()=>({}),Intl,crypto:webcrypto,structuredClone,persist(){}});
vm.runInContext(code.slice(code.indexOf('function seedParagraphs'),code.indexOf('function edit(){')),ctx);
const J=v=>JSON.parse(JSON.stringify(v));
const KEY='c1/ch1';
// Synthetic copied default chapter: heading + 2 paragraphs (section 1), heading + 1 paragraph (section 2).
const source=()=>({blocks:[
 {type:'heading',section:1,ko:'첫 소제목',en:'First heading'},
 {type:'paragraph',section:1,ko:'일 문장. 이 문장.',en:'One. Two.'},
 {type:'paragraph',section:1,ko:'삼 문장.',en:'Three.'},
 {type:'heading',section:2,ko:'둘째 소제목',en:'Second heading'},
 {type:'paragraph',section:2,ko:'사 문장.',en:'Four.'}]});
const copied=()=>{const s=source(),d={ko:ctx.sourceText(s,'ko'),en:ctx.sourceText(s,'en'),confirmed:false,ratings:{},source:s};ctx.seedParagraphs(d);return d};
const PASTE='The blue kite rises.\n파란 연이 올라갑니다.\n\nIt flies high.\n높이 납니다.';
const pasted=()=>{const d=copied();assert.equal(ctx.applyBilingualPaste(d,PASTE,{splitParagraphs:true,flat:false}),5);return d};
const kos=d=>J(d.paragraphDrafts.map(p=>p.ko));

test('(a) cross-paste keeps source.blocks aligned and asks for 전체 저장',()=>{
 const d=pasted();
 assert.equal(d.paragraphDrafts.length,7);assert.equal(d.source.blocks.length,7);
 assert.deepEqual(J(d.source.blocks.slice(5)),[{type:'paragraph',section:2,ko:'',en:'',pairs:[]},{type:'paragraph',section:2,ko:'',en:'',pairs:[]}]);
 assert.equal(ctx.validSource(d.source),true);assert.equal(ctx.validDoc(d),true);
 assert.equal(d.paragraphRevision,1,'structural change: per-language save guard forces 전체 저장');
 assert.deepEqual(kos(d).slice(5),['파란 연이 올라갑니다.','높이 납니다.']);
});

test('(b) per-language save with a baseline lacking paragraphDrafts keeps every paragraph',()=>{
 const d=pasted(),base={[KEY]:{ko:ctx.sourceText(source(),'ko'),en:ctx.sourceText(source(),'en'),confirmed:false,ratings:{},source:source()}};
 const r1=ctx.scopedDocuments(base,{[KEY]:d},{chapterKey:KEY,blockIndex:1,language:'ko',mode:'bilingual'})[KEY];
 assert.equal(r1.paragraphDrafts.length,7,'no paragraph dropped');assert.equal(r1.source.blocks.length,7);assert.equal(ctx.validDoc(r1),true);
 const r5=ctx.scopedDocuments(base,{[KEY]:d},{chapterKey:KEY,blockIndex:5,language:'ko',mode:'bilingual'})[KEY];
 assert.equal(r5.paragraphDrafts.length,7);assert.equal(r5.paragraphDrafts[5].ko,'파란 연이 올라갑니다.');assert.equal(r5.paragraphDrafts[5].en,'','other language not saved');
 assert.deepEqual(J(r5.paragraphDrafts[5].sentencePairs.map(r=>[r.id,r.ko])),J(d.paragraphDrafts[5].sentencePairs.map(r=>[r.id,r.ko])));
 const both=ctx.scopedDocuments({[KEY]:r5},{[KEY]:d},{chapterKey:KEY,blockIndex:5,language:'en',mode:'bilingual'})[KEY];
 assert.equal(both.paragraphDrafts[5].en,'The blue kite rises.');assert.equal(both.paragraphDrafts[5].ko,'파란 연이 올라갑니다.');
 assert.deepEqual(J(both.paragraphDrafts[5].sentencePairs.map(r=>[r.ko,r.en])),[['파란 연이 올라갑니다.','The blue kite rises.']]);
 assert.equal(d.source.blocks.length,7,'working doc untouched');
});

test('(c) an appended paragraph moves to the top across 소제목 with source/ratings aligned',()=>{
 const d=pasted(),st=ctx.stageParagraphs(d),moved=st.paragraphDrafts[6].sentencePairs[0].id;
 st.ratings={'block-6-paragraph':'known',['block-6-'+moved]:'known','block-1-b1s0':'again'};
 ctx.moveParagraph(st,6,1);
 assert.equal(st.paragraphDrafts.length,7);assert.equal(st.source.blocks.length,7);
 assert.deepEqual(kos(st),[d.paragraphDrafts[0].ko,'높이 납니다.',d.paragraphDrafts[1].ko,d.paragraphDrafts[2].ko,d.paragraphDrafts[3].ko,d.paragraphDrafts[4].ko,'파란 연이 올라갑니다.']);
 assert.equal(st.source.blocks[1].ko,'');assert.equal(st.source.blocks[1].section,1,'takes new neighbour section');assert.equal(st.source.blocks[2].ko,'일 문장. 이 문장.');
 assert.deepEqual(J(st.ratings),{'block-1-paragraph':'known',['block-1-'+moved]:'known','block-2-b1s0':'again'});
 ctx.commitParagraphStage(d,st);assert.equal(d.paragraphDrafts[1].sentencePairs[0].id,moved);
});

test('(d) already-misaligned stored doc heals without losing anything',()=>{
 const good=pasted(),old=J(good);old.source.blocks=old.source.blocks.slice(0,5);// as stored by older code
 const before=J(old.paragraphDrafts);
 ctx.seedParagraphs(old);assert.equal(old.source.blocks.length,7);assert.deepEqual(J(old.paragraphDrafts),before);
 const old2=J(good);old2.source.blocks=old2.source.blocks.slice(0,5);ctx.moveParagraph(old2,5,1);assert.equal(old2.paragraphDrafts[1].ko,'파란 연이 올라갑니다.');assert.equal(old2.source.blocks.length,7);
 // saved baseline itself misaligned (전체 저장 by old code) + working doc misaligned
 const base=J(good);base.source.blocks=base.source.blocks.slice(0,5);const cur=J(good);cur.source.blocks=cur.source.blocks.slice(0,5);
 const r=ctx.scopedDocuments({[KEY]:base},{[KEY]:cur},{chapterKey:KEY,blockIndex:6,language:'en',mode:'bilingual'})[KEY];
 assert.equal(r.paragraphDrafts.length,7);assert.equal(r.source.blocks.length,7);assert.deepEqual(kos(r),kos(good));assert.equal(r.paragraphDrafts[6].en,'It flies high.');
});

test('(e) merge and delete on appended paragraphs',()=>{
 const d=pasted(),srcKo=ctx.sourceText(d.source,'ko');
 assert.equal(ctx.canMergeParagraphs(d,5),true);ctx.mergeParagraphs(d,5);
 assert.equal(d.paragraphDrafts.length,6);assert.equal(d.source.blocks.length,6);
 assert.deepEqual(J(d.paragraphDrafts[5].sentencePairs.map(r=>r.ko)),['파란 연이 올라갑니다.','높이 납니다.']);
 assert.equal(d.source.blocks[5].ko,'');assert.equal(ctx.sourceText(d.source,'ko'),srcKo.replace(/\n\n$/,''));
 ctx.mergeParagraphs(d,4);// original + appended
 assert.equal(d.source.blocks[4].ko,'사 문장.');assert.deepEqual(J(d.paragraphDrafts[4].sentencePairs.map(r=>r.ko)),['사 문장.','파란 연이 올라갑니다.','높이 납니다.']);
 const e=pasted();ctx.deleteParagraph(e,6);assert.equal(e.paragraphDrafts.length,6);assert.equal(e.source.blocks.length,6);assert.equal(e.paragraphHistory.at(-1).ko,'높이 납니다.');
 assert.deepEqual(J(e.source.blocks.map(b=>b.type)),['heading','paragraph','paragraph','heading','paragraph','paragraph']);
});
