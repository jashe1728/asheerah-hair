'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {normalizeLanguage}=require('../backend/order-email-i18n.cjs');
const {safeOrder}=require('../backend/business-dashboard.cjs');

test('delay form displays the exact owner-facing labels',()=>{
 const html=fs.readFileSync('gestao/index.html','utf8');
 assert.match(html,/<h3>Avisar atraso na entrega<\/h3>/);
 assert.match(html,/Nova previsão estimada/);
 assert.match(html,/Opcional — enviada exatamente como escrita, sem tradução automática/);
});

test('badge matches backend normalization of the safe order language',async()=>{
 const names={pt:'Português',en:'Inglês',es:'Espanhol',fr:'Francês',de:'Alemão',it:'Italiano'};
 const els=new Map();
 function el(id){if(!els.has(id))els.set(id,{textContent:'',value:'',hidden:false,checked:false,children:[],replaceChildren(...v){this.children=v},append(...v){this.children.push(...v)},removeAttribute(){},addEventListener(){},showModal(){},close(){},querySelector(){return {disabled:false}}});return els.get(id)}
 const document={getElementById:el,createElement:()=>el(Symbol()),addEventListener:(n,f)=>{if(n==='DOMContentLoaded')f()}};
 const ctx={window:{},document,crypto:require('node:crypto').webcrypto,TextEncoder,Uint8Array,Date,JSON,Array,Error};
 vm.runInNewContext(fs.readFileSync('gestao/customer-email.js','utf8'),ctx);
 for(const language of ['en-US',' FR_ca ','de','xx','constructor','toString','en-'+ 'x'.repeat(21),undefined,null]){
  const order=safeOrder({id:'00000000-0000-4000-8000-00000000de01',language,customer:{}},null,{});
  assert.equal(order.language,language);
  const state={order,delayEligible:true,version:0,operations:{stage:'new'},tracking:null,messages:[],carriers:{},audit:[],senderEnabled:true};
  await ctx.window.AHCustomerEmail.open(order,{api:async()=>state});
  assert.ok(el('customerDelayLanguage').textContent.startsWith('Idioma do email: '+names[normalizeLanguage(language)]+'.'),String(language));
 }
});
