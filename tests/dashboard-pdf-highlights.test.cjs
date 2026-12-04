'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {makeCustomerPdf}=require('../backend/dashboard-customer-pdf.cjs');
const {fixture}=require('./helpers/dashboard-synthetic.cjs');
const {PDFDocument}=require('../backend/node_modules/pdf-lib');
const backgrounds=bytes=>(Buffer.from(bytes).toString('latin1').match(/q 0\.975 0\.941 0\.878 rg 36 [\d.]+ 523 [\d.]+ re f Q/g)||[]).length;
test('receipt highlights final total; tracking and correction also highlight tracking information',async()=>{
 const o=fixture().order; const track={carrier:'DHL',code:'TEST123',url:'https://example.invalid/track'};
 const receipt=await makeCustomerPdf(o,null),tracking=await makeCustomerPdf(o,track),correction=await makeCustomerPdf(o,track,true);
 assert.ok(backgrounds(receipt)>=1,'receipt total highlighted');
 assert.ok(backgrounds(tracking)>=3,'tracking total, section and code highlighted');
 assert.ok(backgrounds(correction)>=3,'correction total, section and code highlighted');
 for(const b of [receipt,tracking,correction]) assert.equal((await PDFDocument.load(b)).getPageCount(),1);
});
