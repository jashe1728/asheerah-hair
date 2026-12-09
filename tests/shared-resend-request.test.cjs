'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const sharedPath=path.resolve(__dirname,'../backend/resend-request.cjs');
function shared(){assert.ok(fs.existsSync(sharedPath),'transactional stages need one shared Resend request module');return require(sharedPath)}

test('shared Resend request preserves sealed bytes, provider response, credentials, key and cancellation without following redirects',async()=>{
 const api=shared(),controller=new AbortController();
 const payload=' { "to": ["client@example.invalid"], "subject": "Olá", "attachments": [] }\n';
 const env={RESEND_API_KEY:'synthetic-key-not-live'},idempotencyKey='opaque/original-key_01';
 let calls=0;
 const response={ok:true,status:200,json(){throw Error('transport must not interpret a stage response')}};
 const actual=await api.postEmail(env,{payload,idempotencyKey,signal:controller.signal},async(url,init)=>{
  calls++;assert.equal(url,'https://api.resend.com/emails');assert.equal(init.method,'POST');assert.equal(init.body,payload);assert.equal(init.redirect,'manual');assert.strictEqual(init.signal,controller.signal);
  assert.deepEqual(init.headers,{Authorization:'Bearer synthetic-key-not-live','Content-Type':'application/json','Idempotency-Key':idempotencyKey});return response;
 });
 assert.strictEqual(actual,response);assert.equal(calls,1);
});

function memoryBucket(){
 const data=new Map();let revision=0;
 return {data,async get(key){const record=data.get(key);return record?{etag:record.etag,text:async()=>record.text}:null},async put(key,text,opts){const prior=data.get(key);if(opts?.onlyIf?.etagDoesNotMatch==='*'&&prior||opts?.onlyIf?.etagMatches!==undefined&&opts.onlyIf.etagMatches!==prior?.etag)return null;const record={text,etag:String(++revision)};data.set(key,record);return {etag:record.etag}},async list({prefix='',limit=100}={}){const keys=[...data.keys()].filter(k=>k.startsWith(prefix)).sort();return {objects:keys.slice(0,limit).map(key=>({key})),truncated:keys.length>limit}}};
}

test('automatic payment confirmation uses the shared sender without changing its payload, idempotency key or duplicate guard',async t=>{
 const api=shared(),original=api.postEmail;let sharedCalls=0,outboundCalls=0;
 t.mock.method(api,'postEmail',(...args)=>{sharedCalls++;return original(...args)});
 t.mock.method(globalThis,'fetch',async(url,init)=>{outboundCalls++;assert.equal(url,'https://api.resend.com/emails');assert.equal(init.body,payload);assert.equal(init.headers['Idempotency-Key'],'order-confirmation/'+order.id);return new Response('{"id":"synthetic-order-confirmation"}')});
 const order=structuredClone(require('../backend/preview-order-email.cjs').fixture);order.customer.email='checkout@example.invalid';
 const bucket=memoryBucket(),env={RESEND_API_KEY:'synthetic-key-not-live',REVIEW_MEDIA:bucket};
 const payload=' { "to":["checkout@example.invalid"], "subject":"Original sealed receipt" }\n';
 await bucket.put('order-email-payloads/'+order.id+'.json',payload);
 const email=require('../backend/order-email.cjs');
 assert.deepEqual(await email.deliver(env,order),{sent:true});
 assert.equal(sharedCalls,1,'working checkout confirmation must use the shared request');assert.equal(outboundCalls,1);assert.equal(order.emailProviderId,'synthetic-order-confirmation');
 assert.deepEqual(await email.deliver(env,order),{sent:true,duplicate:true});assert.equal(sharedCalls,1);assert.equal(outboundCalls,1);
});

test('approved manual payment uses the same shared request with its explicit transport and keeps scheduler gates and sealed bytes',async t=>{
 const api=shared(),original=api.postEmail;let sharedCalls=0,outboundCalls=0;
 t.mock.method(api,'postEmail',(...args)=>{sharedCalls++;return original(...args)});
 t.mock.method(globalThis,'fetch',async()=>{throw Error('manual payment must never fall back to default network')});
 const d=require('../backend/business-dashboard.cjs'),manual=require('../backend/manual-paid-email.cjs'),crypto=require('node:crypto');
 const order={...structuredClone(require('../backend/preview-order-email.cjs').fixture),version:1,manualRequestHash:'a'.repeat(64),method:'manual_dashboard',status:'awaiting_payment'};order.customer.email='manual@example.invalid';
 const digest=d.safeOrder(order,null).orderDigest;
 let op=d.applyAction(order,d.blankOperations(),{version:0,action:'confirm_payment',acknowledged:true,reference:'synthetic receipt',expectedOrderDigest:digest},'operator@example.invalid');
 op=d.applyAction(order,op,{version:1,action:'approve_paid_email',acknowledged:true,expectedOrderDigest:digest,recipient:order.customer.email,idempotencyKey:'x'.repeat(32)},'operator@example.invalid');
 const bucket=memoryBucket(),opKey='business-operations/'+order.id+'.json';
 await bucket.put('business-orders/'+order.id+'.json',JSON.stringify(order));await bucket.put(opKey,JSON.stringify(op));
 const env={REVIEW_MEDIA:bucket,RESEND_API_KEY:'synthetic-key-not-live',WORKER_GAS_SECRET:'synthetic-manual-secret-32-characters',ORDER_EMAIL_ENABLED:'1',MANUAL_PAID_SCHEDULER_ENABLED:'1'};
 const now=new Date(),transport=async(url,init)=>{
  outboundCalls++;const current=JSON.parse(bucket.data.get(opKey).text);
  assert.equal(url,'https://api.resend.com/emails');assert.equal(init.body,current.paidEmail.payload);assert.equal(init.headers['Idempotency-Key'],'manual-paid/'+crypto.createHash('sha256').update(JSON.stringify([order.id,op.paidEmail.eventId])).digest('hex'));
  return new Response('{"id":"synthetic-manual-payment"}');
 };
 assert.equal((await manual.runScheduledPaidEmail(env,{now:()=>now})).status,'disabled');assert.equal(sharedCalls,0);assert.equal(outboundCalls,0);
 assert.equal((await manual.runScheduledPaidEmail(env,{fetch:transport,now:()=>now})).status,'ok');
 assert.equal(sharedCalls,1,'approved manual payment must use the shared request');assert.equal(outboundCalls,1);
 const accepted=JSON.parse(bucket.data.get(opKey).text);assert.equal(accepted.paidEmail.status,'accepted');assert.equal(accepted.paidEmail.providerId,'synthetic-manual-payment');
 await manual.runScheduledPaidEmail(env,{fetch:transport,now:()=>now});assert.equal(sharedCalls,1);assert.equal(outboundCalls,1);
});

test('tracking and delay use that exact shared sender while retaining approval, payload bytes and duplicate protection',async t=>{
 const api=shared(),original=api.postEmail;let sharedCalls=0,outboundCalls=0;
 t.mock.method(api,'postEmail',(...args)=>{sharedCalls++;return original(...args)});
 t.mock.method(globalThis,'fetch',async()=>{throw Error('dashboard must preserve its explicit test transport')});
 const {workflow}=require('../backend/dashboard-tracking.cjs'),service=require('../backend/dashboard-customer-service.cjs');
 const {fixture,memoryStore,ID}=require('./helpers/dashboard-synthetic.cjs');
 for(const kind of ['tracking','delay']){
  const store=memoryStore(fixture());let payload,eventId;
  const provider=service.providerFor({RESEND_API_KEY:'synthetic-key-not-live'},async(url,init)=>{
   outboundCalls++;assert.equal(url,'https://api.resend.com/emails');assert.equal(init.body,payload);assert.equal(init.headers['Idempotency-Key'],'dashboard-customer/'+eventId);assert.ok(init.signal instanceof AbortSignal);
   return new Response(JSON.stringify({id:'synthetic-dashboard-'+kind}));
  });
  const flow=workflow({store,secret:'synthetic-dashboard-secret-32-characters',provider});
  if(kind==='tracking')await flow.record(ID,{version:0,carrier:'DHL',code:'SYNTHETIC'},'operator@example.invalid');
  const p=await flow.preview(ID,{version:(await flow.get(ID)).version,kind,...(kind==='delay'?{delay:{etaPreset:'none',note:'Synthetic delay'}}:{})},'operator@example.invalid');
  payload=(await store.read(ID)).value.messages.find(m=>m.eventId===p.eventId).payload;eventId=p.eventId;
  await flow.approve(ID,{eventId:p.eventId,version:p.version,digest:p.digest,key:'a'.repeat(48),acknowledged:true},'operator@example.invalid');
  const sent=await flow.deliver(ID,{eventId:p.eventId});assert.equal(sent.status,'accepted');assert.equal(sent.providerId,'synthetic-dashboard-'+kind);
  assert.equal(sharedCalls,outboundCalls,'dashboard must use the same shared request as payment confirmations');
  assert.equal((await flow.deliver(ID,{eventId:p.eventId})).status,'idle');assert.equal(sharedCalls,outboundCalls);
 }
 assert.equal(sharedCalls,2);assert.equal(outboundCalls,2);
});
