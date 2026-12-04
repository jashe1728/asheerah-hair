'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {cases,attachment}=require('../backend/preview-customer-pdfs.cjs');
test('all customer attachment stages use the centered legacy logo header',async()=>{
 for(const c of cases().filter(c=>c.name.startsWith('pt-') && c.name!=='pt-multipage')){
  const payload=await attachment(c),src=Buffer.from(payload.attachments[0].content,'base64').toString('latin1');
  assert.match(src,/90 0 0 [\d.]+ 252\.64 728 cm \/Logo Do/,c.name);
 }
});
