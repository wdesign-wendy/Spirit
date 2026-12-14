import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
const code=fs.readFileSync(new URL('./dist/app.js',import.meta.url),'utf8');
const ctx=vm.createContext({chap:()=>({}),Intl,crypto:webcrypto,structuredClone,persist(){}});
vm.runInContext(code.slice(code.indexOf('function seedParagraphs'),code.indexOf('function edit(){')),ctx);
const J=v=>JSON.parse(JSON.stringify(v));
// Synthetic own chapter: 3 paragraphs, sentence ids pN-k.
const own=()=>{const d={paragraphDrafts:[['가.','나.'],['다.'],['라.','마.']].map((ks,p)=>{const draft={sentencePairs:ks.map((ko,k)=>({id:`p${p}-${k}`,ko,en:`E${p}${k}.`,stale:false}))};ctx.syncSentencePairs(draft);return draft}),ratings:{'block-0-p0-0':'known','block-2-p2-1':'again','block-1-paragraph':'known'},confirmed:true};ctx.joinParagraphs(d);d.confirmed=true;return d};
// Synthetic copied default chapter: heading + 2 paragraphs (section 1), heading + 1 paragraph (section 2).
const copied=()=>{const source={blocks:[
 {type:'heading',section:1,ko:'첫 소제목',en:'First heading'},
 {type:'paragraph',section:1,ko:'일 문장. 이 문장.',en:'One. Two.'},
 {type:'paragraph',section:1,ko:'삼 문장.',en:'Three.'},
 {type:'heading',section:2,ko:'둘째 소제목',en:'Second heading'},
 {type:'paragraph',section:2,ko:'사 문장.',en:'Four.'}]};
 const d={ko:ctx.sourceText(source,'ko'),en:ctx.sourceText(source,'en'),confirmed:false,ratings:{},source};ctx.seedParagraphs(d);return d};
const ko=d=>J(d.paragraphDrafts.map(p=>p.ko));

test('reorder own chapter moves rows, ids and ratings together',()=>{
 const d=own();ctx.moveParagraph(d,0,2);
 assert.deepEqual(ko(d),['다.','라. 마.','가. 나.']);
 assert.deepEqual(J(d.paragraphDrafts[2].sentencePairs.map(r=>r.id)),['p0-0','p0-1']);
 assert.deepEqual(J(d.ratings),{'block-2-p0-0':'known','block-1-p2-1':'again','block-0-paragraph':'known'});
 assert.equal(d.ko,'다.\n\n라. 마.\n\n가. 나.');assert.equal(d.confirmed,false);
 ctx.moveParagraph(d,2,0);assert.deepEqual(ko(d),['가. 나.','다.','라. 마.']);
 assert.throws(()=>ctx.moveParagraph(d,0,3),/옮길 문단/);
});

test('copied chapter: move across a 소제목 keeps source.blocks aligned and remaps ratings',()=>{
 const d=ctx.stageParagraphs(copied());
 assert.deepEqual(J(d.paragraphDrafts[1].sentencePairs.map(r=>r.id)),['b1s0','b1s1'],'seeded at original index');
 d.ratings={'block-1-b1s0':'known','block-4-b4s0':'again'};
 ctx.moveParagraph(d,1,4);// first paragraph to the end, past the second heading
 assert.deepEqual(J(d.source.blocks.map(b=>b.type+b.section)),['heading1','paragraph1','heading2','paragraph2','paragraph2']);
 assert.deepEqual(J(d.source.blocks.map(b=>b.ko)),J(d.paragraphDrafts.map((p,i)=>d.source.blocks[i].type==='heading'?p.ko:d.source.blocks[i].ko)));
 assert.equal(d.paragraphDrafts[4].sentencePairs[0].id,'b1s0');assert.equal(d.source.blocks[4].ko,'일 문장. 이 문장.');
 assert.deepEqual(J(d.ratings),{'block-4-b1s0':'known','block-3-b4s0':'again'});
 assert.equal(ctx.validSource(d.source),true);
 assert.equal(ctx.canMergeParagraphs(d,3),true,'same section after the move');
 ctx.mergeParagraphs(d,3);assert.equal(d.source.blocks.length,d.paragraphDrafts.length);
 assert.throws(()=>ctx.moveParagraph(d,0,1),/옮길 문단/,'소제목 itself is fixed');
});

test('staged edits leave the document untouched until commit; one history entry; undo restores',()=>{
 const d=own(),orig=J(d),st=ctx.stageParagraphs(d);
 ctx.moveParagraph(st,2,0);ctx.mergeParagraphs(st,1);ctx.splitParagraph(st,0,1);ctx.deleteParagraph(st,0);
 assert.deepEqual(J(d),orig,'cancel = drop the staged copy');
 assert.deepEqual(ko(st),['마.','가. 나. 다.']);assert.equal(st.paragraphHistory.length,1);
 const before=ctx.commitParagraphStage(d,st);
 assert.deepEqual(ko(d),['마.','가. 나. 다.']);assert.equal(d.history.length,1);assert.equal(d.history[0].reason,'문단 편집 이전 원고');assert.equal(d.history[0].ko,orig.ko);
 ctx.undoParagraphEdit(d,before);
 for(const k of ['paragraphDrafts','ratings','ko','en','confirmed'])assert.deepEqual(J(d[k]),orig[k],k);
});

test('staged copied chapter: merge, delete keep source aligned; cancel leaves original',()=>{
 const d=copied(),orig=J(d),st=ctx.stageParagraphs(d);
 ctx.mergeParagraphs(st,1);assert.equal(st.source.blocks.length,st.paragraphDrafts.length);
 ctx.deleteParagraph(st,3);// last paragraph of section 2 -> its 소제목 goes too
 assert.deepEqual(J(st.source.blocks.map(b=>b.type)),['heading','paragraph']);assert.equal(st.paragraphDrafts.length,2);
 assert.deepEqual(J(d),orig);
});
