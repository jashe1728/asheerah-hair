'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {render}=require('../backend/dashboard-customer-email.cjs');
const {fixture}=require('./helpers/dashboard-synthetic.cjs');

test('delay is an apology with no PDF and a relative estimate',async()=>{
 const order={...fixture().order,language:'en'};
 const result=await render(order,null,'delay',{etaPreset:'3_5_business_days',note:''});
 assert.match(result.subject,/delay/i);
 assert.match(result.text,/3.{1,3}5 business days/i);
 assert.match(result.text,/estimate/i);
 assert.match(result.text,/this email/i);
 assert.equal(result.attachments.length,1);
 assert.equal(result.attachments[0].content_id,'asheerah-logo');
 assert.doesNotMatch(result.text,/PDF/i);
});

test('all supported locales render each estimate and use the existing fallback',async()=>{
 const {copy}=require('../backend/dashboard-customer-i18n.cjs');
 for(const lang of ['pt','en','es','fr','de','it','xx']){
  const c=copy(lang),order={...fixture().order,language:lang};
  for(const preset of ['3_5_business_days','1_week','1_2_weeks']){
   const result=await render(order,null,'delay',{etaPreset:preset});
   assert.match(result.html,new RegExp('lang="'+c.lang+'"'));
   assert.ok(result.text.includes(c.delay.eta[preset]));
   assert.ok(result.text.includes(c.delay.estimate));
   assert.ok(result.subject.includes(c.delay.subject));
  }
 }
});

test('none or an invalid preset does not promise a timeframe',async()=>{
 const order={...fixture().order,language:'en'};
 for(const delay of [undefined,{etaPreset:'none'},{etaPreset:'toString'},{etaPreset:'invalid'}]){
  const result=await render(order,null,'delay',delay);
  assert.doesNotMatch(result.text,/estimate|business days|weeks?/i);
 }
});

test('customer fields and notes are escaped in HTML but readable in text',async()=>{
 const original=fixture().order,order={...original,language:'en',customer:{...original.customer,name:'<img src=x onerror=alert(1)> & Jane'}};
 const result=await render(order,{code:'SECRET-TRACKING'},'delay',{etaPreset:'1_week',note:'<script>alert("X")</script> & more\nSecond line'});
 assert.ok(result.text.includes('<script>alert("X")</script> & more\nSecond line'));
 assert.ok(result.html.includes('&lt;script&gt;alert(&quot;X&quot;)&lt;/script&gt; &amp; more'));
 assert.ok(result.html.includes('&lt;img src=x onerror=alert(1)&gt; &amp; Jane'));
 assert.doesNotMatch(result.html,/<script>|<img src=x/);
 assert.doesNotMatch(result.text,/SECRET-TRACKING/);
});

test('delay note preserves leading and trailing whitespace',async()=>{
 const result=await render({...fixture().order,language:'en'},null,'delay',{etaPreset:'none',note:'  exact note  \n'});
 assert.ok(result.text.includes('  exact note  \n'));
 assert.ok(result.html.includes('  exact note  '));
});

test('editorial delay email localizes its details, reassurance and care footer',async()=>{
 const {copy,reference}=require('../backend/dashboard-customer-i18n.cjs');
 const {REPLY}=require('../backend/order-email.cjs');
 for(const lang of ['pt','en','es','fr','de','it']){
  const order={...fixture().order,language:lang},d=copy(lang).delay;
  const result=await render(order,null,'delay',{etaPreset:'1_week',note:'Special note'});
  assert.match(result.html,/font-family:Georgia,Times,serif;font-style:italic[^>]*>Asheerah Hair</);
  assert.ok(d.eyebrow && result.html.includes(d.eyebrow));
  assert.equal(d.eyebrow,d.eyebrow.toLocaleUpperCase(lang));
  assert.match(result.html,/#d8c7a8/i);
  const card=result.html.match(/<div data-delay-details[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(card,'detail card exists');
  for(const value of [reference(order.id),d.eta['1_week'],'Special note']) assert.ok(card[1].includes(value));
  assert.ok(d.reassurance && d.careFooter);
  for(const value of [d.reassurance,d.careFooter,REPLY]){assert.ok(result.text.includes(value));assert.ok(result.html.includes(value));}
  assert.equal(result.reply_to,REPLY);
 }
});

test('existing email kinds retain their PDF attachment',async()=>{
 const order={...fixture().order,language:'en'};
 for(const kind of ['receipt','tracking','correction']){
  const tracking=kind==='receipt'?null:{carrier:'DHL',code:'DEMO',url:'https://example.com'};
  const result=await render(order,tracking,kind,{etaPreset:'1_week',note:'not included'});
  assert.equal(result.attachments.length,2);
  assert.match(result.attachments[0].filename,/\.pdf$/);
  assert.doesNotMatch(result.text,/not included/);
 }
});
