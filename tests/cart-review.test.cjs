'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const source = fs.readFileSync(require.resolve('../assets/js/app.js'),'utf8');
const item = {handle:'wig',opts:{opt1:'16'},priceEur:100,qty:2};

function tab() {
  const state = {cart:[{...item}],coupon:'ONIKA01',flags:new Map()};
  const note = {append(button){state.action=button;}};
  const form = {querySelector:()=>state.checkbox};
  const context = {
    getAppliedCoupon:()=>({code:state.coupon}), getCart:()=>state.cart,
    document:{
      documentElement:{lang:'en'},
      getElementById:id=>id==='checkoutForm'?form:note,
      createElement:()=>({focus(){},addEventListener(){}})
    },
    sessionStorage:{setItem:(k,v)=>state.flags.set(k,v),getItem:k=>state.flags.get(k)},
    crypto:crypto.webcrypto, TextEncoder
  };
  vm.runInNewContext(source.slice(source.indexOf('function cartReviewCopy()'),source.indexOf('function renderCheckoutPage()')),context);
  function paint(shipping=7.99) {
    context.recordCartReview(form,context.cartReviewRows(state.cart),state.coupon,'PT','delivery',
      {shippingKnown:true,couponDiscount:7,shipping,totalFinal:193+shipping});
  }
  paint();
  return {state,form,paint,context,submit:()=>context.cartReviewHeader(state.cart,'PT','delivery',state.coupon)};
}

test('the card checkout sends the review of the displayed amounts without client prices or customer details in the digest',async()=>{
  const {context,state}=tab();
  const expected=crypto.createHash('sha256').update(JSON.stringify([
    [['wig','16','','','',2,10000]],'PT','delivery','ONIKA01',700,799,20099
  ])).digest('hex');
  let submitted;
  Object.assign(context,{resolveCountryCode:()=> 'PT',CONFIG:{stripeCheckoutURL:'https://shop.invalid/create-checkout-session'},
    fetch:async(_,init)=>{submitted=init;return {status:409,ok:false,json:async()=>({code:'cart_review_required'})};}});
  vm.runInNewContext(source.slice(source.indexOf('async function startStripeCheckout('),source.indexOf('function placeOrder(')),context);
  assert.equal(await context.startStripeCheckout({country:'PT',address:'Sample'},state.cart),false);
  assert.equal(submitted.headers['X-Cart-Review'],expected);
  assert.deepEqual(Object.keys(JSON.parse(submitted.body).items[0]).sort(),['handle','options','quantity']);
  assert.ok(state.action);
  assert.ok(context.cartReviewPending());
});

test('a change to another tab or the quote during hashing stops submission',async()=>{
  for(const key of ['qty','opts','coupon','shipping']){
    const {submit,state,paint}=tab();
    const pending=submit();
    if(key==='qty')state.cart[0].qty=3;
    if(key==='opts')state.cart[0].opts={opt1:'18'};
    if(key==='coupon')state.coupon='OTHER';
    if(key==='shipping')paint(20);
    assert.equal(await pending,null,key);
    assert.ok(state.action);
    assert.equal(await submit(),null);
  }
});

test('a changed total requires a fresh confirmation and all checkout languages have review prompts',async()=>{
  const {context,submit,state,paint}=tab();
  state.checkbox={checked:false,focus(){},reportValidity(){}};
  assert.equal(await submit(),null);
  state.checkbox.checked=true;
  assert.match(await submit(),/^[a-f0-9]{64}$/);
  paint(7.99);
  assert.equal(state.checkbox.checked,true);
  paint(20);
  assert.equal(state.checkbox.checked,false);
  const prompts=new Set();
  for(const lang of ['pt','fr','it','en','es','de']){
    context.document.documentElement.lang=lang;
    prompts.add(context.cartReviewCopy()[2]);
  }
  assert.equal(prompts.size,6);
});
