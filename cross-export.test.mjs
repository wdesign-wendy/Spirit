import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
const code=fs.readFileSync(new URL('./dist/app.js',import.meta.url),'utf8');
const ctx=vm.createContext({chap:()=>({}),Intl,crypto:webcrypto,structuredClone,persist(){}});
vm.runInContext(code.slice(code.indexOf('function seedParagraphs'),code.indexOf('function edit(){')),ctx);

test('cross export interleaves ko/en across paragraphs without blank lines',()=>{
 const d={paragraphDrafts:[{ko:'',en:'',sentencePairs:[{ko:'가',en:'A'},{ko:'나',en:''}]},{ko:'다\n라',en:'C\nD'}]};
 assert.equal(ctx.crossExportText(d),'가\nA\n나\n다\nC\n라\nD');
 assert.equal(ctx.crossExportText({paragraphDrafts:[]}),'');
});

test('cross export keeps scripture reference and text on one line',()=>{
 assert.equal(ctx.crossExportText({paragraphDrafts:[{ko:'',en:'',sentencePairs:[{ko:'요 3:16\n말씀',en:'John 3:16\nWord'}]}]}),'요 3:16 말씀\nJohn 3:16 Word');
 const src={source:{blocks:[{type:'verse',koRef:'요 1:1',ko:'태초에',enRef:'John 1:1',en:'In the beginning'}]},paragraphDrafts:[{ko:'요 1:1\n태초에',en:'John 1:1\nIn the beginning'}]};
 assert.equal(ctx.crossExportText(src),'요 1:1 태초에\nJohn 1:1 In the beginning');
});
