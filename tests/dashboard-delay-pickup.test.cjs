'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {workflow}=require('../backend/dashboard-tracking.cjs');
const {fixture,memoryStore,ID}=require('./helpers/dashboard-synthetic.cjs');
function setup(stage='new',method='stripe',onClaim){
 const value=fixture();value.order.fulfillmentMethod='pickup';value.order.fulfillmentAddress='Synthetic collection store';value.operations.stage=stage;value.order.method=method;
 if(method!=='stripe'){value.order.status='awaiting_payment';value.operations.paymentConfirmation={amountCents:value.order.totalCents};if(method==='manual_dashboard'){value.order.version=1;value.order.manualRequestHash='a'.repeat(64);value.operations.paymentConfirmation.orderDigest=crypto.createHash('sha256').update(JSON.stringify(value.order)).digest('hex');}}
 const base=memoryStore(value),calls=[];
 const store={read:base.read,cas:async(id,etag,next)=>{const ok=await base.cas(id,etag,next);if(ok&&onClaim&&next.messages.some(m=>m.status==='sending'))await onClaim(base);return ok;}};
 const f=workflow({store,secret:'synthetic-test-secret-with-32-characters',provider:async p=>{calls.push(p);return {status:'accepted',id:'synthetic-only'}}});return {f,base,calls};
}
const preview=s=>s.f.preview(ID,{version:0,kind:'delay',delay:{etaPreset:'1_week',note:'Synthetic pickup delay'}},'operator');
const approve=p=>({eventId:p.eventId,version:p.version,digest:p.digest,acknowledged:true,key:'a'.repeat(48)});
async function change(s,mutate){const r=await s.base.read(ID);mutate(r.value);await s.base.cas(ID,r.etag,r.value);}
test('paid pickup orders support reviewed delay notices before arrival at the store',async()=>{
 for(const method of ['stripe','orange_money','manual_dashboard'])for(const stage of ['new','supplier_sent','supplier_accepted']){
  const s=setup(stage,method);assert.equal((await s.f.get(ID)).delayEligible,true,method+' '+stage);
  const p=await preview(s);assert.match(p.payload.text,/Synthetic pickup delay/);assert.equal(p.payload.attachments.some(a=>a.filename.endsWith('.pdf')),false);
  await s.f.approve(ID,approve(p),'operator');assert.equal((await s.f.deliver(ID)).status,'accepted');assert.equal(s.calls.length,1);
  const r=await s.base.read(ID);assert.equal(r.value.operations.stage,stage);assert.equal(r.value.tracking,null);
 }
});
test('pickup delay blocks ready, completed, invalid and unclassified stages',async()=>{
 for(const stage of ['pickup_ready','delivered','courier_accepted','needs_review','unknown']){const s=setup(stage);assert.equal((await s.f.get(ID)).delayEligible,false);await assert.rejects(()=>preview(s));assert.equal(s.calls.length,0);}
});
test('pickup delay still requires confirmed payment and an active order',async()=>{
 for(const mutate of [v=>v.order.status='pending_checkout',v=>v.operations.removed=true,v=>v.operations.paymentConfirmation=null]){const s=setup('new','manual_dashboard');await change(s,mutate);assert.equal((await s.f.get(ID)).delayEligible,false);await assert.rejects(()=>preview(s));}
});
test('pickup arrival is rechecked at approval and both dispatch boundaries',async()=>{
 for(const stage of ['pickup_ready','delivered'])for(const phase of ['approval','dispatch','claim']){
  const arrive=async base=>{const r=await base.read(ID);r.value.operations.stage=stage;await base.cas(ID,r.etag,r.value);};
  const s=setup('supplier_accepted','stripe',phase==='claim'?arrive:null),p=await preview(s);
  if(phase==='approval'){await arrive(s.base);await assert.rejects(()=>s.f.approve(ID,approve(p),'operator'));}
  else{await s.f.approve(ID,approve(p),'operator');if(phase==='dispatch')await arrive(s.base);assert.equal((await s.f.deliver(ID)).status,'needs_review');assert.equal((await s.f.get(ID)).messages[0].reviewReason,'order_no_longer_eligible');}
  assert.equal(s.calls.length,0);
 }
});
test('enabling pickup delay never enables carrier tracking',async()=>{
 const s=setup('supplier_accepted');await assert.rejects(()=>s.f.record(ID,{version:0,carrier:'DHL',code:'TEST'},'operator'));
 for(const kind of ['tracking','correction'])await assert.rejects(()=>s.f.preview(ID,{version:0,kind},'operator'));
});
