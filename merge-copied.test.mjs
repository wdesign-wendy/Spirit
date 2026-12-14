import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
const code=fs.readFileSync(new URL('./dist/app.js',import.meta.url),'utf8');
const ctx=vm.createContext({chap:()=>({}),Intl,crypto:webcrypto,structuredClone,persist(){}});
vm.runInContext(code.slice(code.indexOf('function seedParagraphs'),code.indexOf('function edit(){')),ctx);
const J=v=>JSON.parse(JSON.stringify(v));
// Synthetic copied default chapter: heading + 2 paragraphs in section 1, heading + 1 paragraph in section 2.
const copied=()=>{const source={blocks:[
 {type:'heading',section:1,ko:'첫 소제목',en:'First heading'},
 {type:'verse',section:1,koRef:'가 1:1',enRef:'A 1:1',ko:'첫 구절입니다.',en:'First verse.'},
 {type:'paragraph',section:1,ko:'둘째 문장입니다. 셋째 문장입니다.',en:'Second sentence. Third sentence.'},
 {type:'heading',section:2,ko:'둘째 소제목',en:'Second heading'},
 {type:'paragraph',section:2,ko:'넷째 문장입니다.',en:'Fourth sentence.'}]};
 const d={ko:ctx.sourceText(source,'ko'),en:ctx.sourceText(source,'en'),confirmed:false,ratings:{},source};ctx.seedParagraphs(d);return d};
test('copied default chapter: merge next paragraph keeps source blocks aligned',()=>{
 const d=copied(),srcKo=ctx.sourceText(d.source,'ko'),srcEn=ctx.sourceText(d.source,'en');
 ctx.seedSentencePairs(d.paragraphDrafts[1],d.source.blocks[1],1);// only the open paragraph is seeded; the next one is seeded by merge
 d.paragraphDrafts[1].sentencePairs[0].ko='내가 고친 첫 구절.';d.ratings={'block-1-b1s0':'known','block-2-paragraph':'again','block-4-b4s0':'known'};
 assert.equal(ctx.canMergeParagraphs(d,1),true);assert.equal(ctx.canMergeParagraphs(d,2),false,'next is a 소제목');assert.equal(ctx.canMergeParagraphs(d,4),false,'last');
 ctx.mergeParagraphs(d,1);
 assert.equal(d.paragraphDrafts.length,4);assert.equal(d.source.blocks.length,4);
 assert.deepEqual(J(d.source.blocks.map(b=>b.type)),['heading','paragraph','heading','paragraph']);
 const m=d.paragraphDrafts[1],b=d.source.blocks[1];
 assert.deepEqual(J(m.sentencePairs.map(r=>r.ko)),['내가 고친 첫 구절.','둘째 문장입니다.','셋째 문장입니다.']);
 assert.deepEqual(J(m.sentencePairs.map(r=>r.id)),['b1s0','b2s0','b2s1']);
 assert.equal(b.ko,'가 1:1\n첫 구절입니다.\n\n둘째 문장입니다. 셋째 문장입니다.');assert.equal(b.en,'A 1:1\nFirst verse.\n\nSecond sentence. Third sentence.');
 assert.equal(b.section,1);assert.equal(b.koRef,undefined);
 assert.equal(ctx.sourceText(d.source,'ko'),srcKo);assert.equal(ctx.sourceText(d.source,'en'),srcEn);
 assert.equal(ctx.validSource(d.source),true);
 assert.deepEqual(J(d.ratings),{'block-1-b1s0':'known','block-3-b4s0':'known'});
 assert.deepEqual(J(ctx.chapterBlocks(d).map(v=>v.ko)),J(d.source.blocks.map(v=>v.ko)));
 assert.throws(()=>ctx.mergeParagraphs(d,1),/합칠 문단/);
});
