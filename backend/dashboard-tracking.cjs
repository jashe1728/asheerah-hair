'use strict';
const crypto=require('node:crypto');
const {render}=require('./dashboard-customer-email.cjs');
const {validateAmounts}=require('./dashboard-customer-amounts.cjs');
const CARRIERS=Object.freeze({DHL:'https://www.dhl.com/pt-en/home/tracking.html','17TRACK':'https://extcall.17track.net/pt/multiline',FedEx:'https://www.fedex.com/pt-pt/tracking.html'});
const SAFE_PROVIDER_REASONS=new Set(['transport_error','timeout','unexpected_redirect','body_missing','body_too_large','invalid_json','invalid_provider_id','provider_rejected','provider_rate_limited','provider_http_error']);
const SAFE_WORKFLOW_REASONS=new Set(['attempt_outcome_unknown','delay_estimate_expired','order_no_longer_eligible','snapshot_changed','sealed_payload_invalid','retry_window_expired','lease_expired','payload_mismatch','resend_override_invalidated']);
const PROVIDER_ID_RE=/^[A-Za-z0-9_-]{1,128}$/;
function safeTime(v){if(typeof v==='number'&&Number.isFinite(v))return v;if(typeof v==='string'&&v.trim()){const t=Date.parse(v);if(Number.isFinite(t))return t;}return null;}
function safeProviderId(v){return typeof v==='string'&&PROVIDER_ID_RE.test(v)?v:null;}
function safeReason(v){return typeof v==='string'&&(/^provider_\d{3}$/.test(v)||SAFE_PROVIDER_REASONS.has(v)||SAFE_WORKFLOW_REASONS.has(v))?v:undefined;}
function safeTrackingMeta(kind,t){if(!t||typeof t!=='object')return null;if(kind==='delay')return {etaPreset:typeof t.etaPreset==='string'?t.etaPreset:'none',note:typeof t.note==='string'?t.note:''};if(['tracking','correction'].includes(kind)&&typeof t.carrier==='string'&&typeof t.code==='string')return {carrier:t.carrier,code:t.code};return null;}
function buildOrderHistory(order,operations,messages=[],{secret,id}={}){
 const items=[],seen=new Set();
 const push=entry=>{if(!entry?.id||seen.has(entry.id))return;seen.add(entry.id);items.push(entry);};
 if(order&&order.method!=='manual_dashboard'&&(order.emailSentAt!=null&&order.emailSentAt!==''||order.emailAttemptAt!=null&&order.emailAttemptAt!==''||order.emailProviderId!=null&&order.emailProviderId!=='')){
  const sentAt=safeTime(order.emailSentAt),attemptAt=safeTime(order.emailAttemptAt),providerId=safeProviderId(order.emailProviderId);
  const status=sentAt!==null&&providerId?'accepted':sentAt!==null?'recorded_without_id':sentAt===null&&attemptAt!==null&&!providerId?'attempted_unconfirmed':'unknown';
  push({id:'auto:'+order.id,source:'automatic_order',kind:'order_notification',status,at:sentAt??attemptAt??null,acceptedAt:sentAt,firstAttemptAt:attemptAt,providerId,mutableEventId:null,bodyRetained:false,idempotencyKey:'order-confirmation/'+order.id});
 }
 const legacy=operations?.paidEmail;
 if(legacy&&typeof legacy==='object'&&legacy.status!=='dashboard_owned'){
  const providerId=safeProviderId(legacy.providerId),acceptedAt=safeTime(legacy.acceptedAt),firstAttemptAt=safeTime(legacy.firstAttemptAt),createdAt=safeTime(legacy.createdAt),reason=safeReason(legacy.reviewReason);
  const status=legacy.status==='accepted'?(providerId?'accepted':'recorded_without_id'):legacy.status==='pending'?'pending':legacy.status==='claimed'?'sending':['needs_review','ambiguous','failed','retryable'].includes(legacy.status)?legacy.status:'unknown';
  push({id:'legacy_paid:'+(typeof legacy.eventId==='string'&&legacy.eventId?legacy.eventId:order?.id||'unknown'),source:'legacy_manual_paid',kind:'manual_paid_confirmation',status,at:acceptedAt??firstAttemptAt??createdAt??null,acceptedAt,firstAttemptAt,createdAt,providerId,...(reason?{reviewReason:reason}:{}),mutableEventId:null,bodyRetained:false});
 }
 const list=Array.isArray(messages)?messages:[];
 for(const m of list){
  if(!m||typeof m.eventId!=='string'||!m.eventId)continue;
  const providerId=safeProviderId(m.providerId),acceptedAt=safeTime(m.acceptedAt),approvedAt=safeTime(m.approvedAt),createdAt=safeTime(m.createdAt),firstAttemptAt=safeTime(m.firstAttemptAt),resolvedAt=safeTime(m.resolvedAt),nextAttemptAt=safeTime(m.nextAttemptAt),reason=safeReason(m.reviewReason),tracking=safeTrackingMeta(m.kind,m.tracking);
  const sup=secret&&id?isSuperseded(secret,id,{messages:list},m):false;
  const resendOf=m.resendOverride&&Array.isArray(m.resendOverride.sources)?m.resendOverride.sources.map(s=>s?.eventId).filter(Boolean):null;
  push({id:'dashboard:'+m.eventId,eventId:m.eventId,source:'dashboard',kind:m.kind,status:m.status,at:acceptedAt??resolvedAt??approvedAt??createdAt??null,acceptedAt,approvedAt,createdAt,firstAttemptAt,resolvedAt,resolved:!!(resolvedAt!==null||m.resolvedBy),...(nextAttemptAt!==null?{nextAttemptAt}:{}),...(Number.isSafeInteger(m.attempts)&&m.attempts>0?{attempts:m.attempts}:{}),providerId,...(reason?{reviewReason:reason}:{}),...(tracking?{tracking}:{}),...(sup?{superseded:true,supersededBy:m.supersededBy.eventId}:{}),...(resendOf&&resendOf.length?{resendOf}:{}),mutableEventId:m.eventId,bodyRetained:false,idempotencyKey:'dashboard-customer/'+m.eventId});
 }
 return items.sort((a,b)=>(a.at===null&&b.at===null)?0:a.at===null?1:b.at===null?-1:b.at-a.at);
}
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
const fail=(message,status=409)=>{throw Object.assign(Error(message),{status})};
const tag=(secret,id,m)=>crypto.createHmac('sha256',secret).update(JSON.stringify(m.resendOverride?['dashboard-customer/v2-resend',id,m.eventId,m.version,m.kind,m.tracking,m.resendOverride,m.createdAt,m.expiresAt,m.orderDigest,m.digest,m.payload]:['dashboard-customer/v1',id,m.eventId,m.version,m.kind,m.tracking,m.createdAt,m.expiresAt,m.orderDigest,m.digest,m.payload])).digest('hex');
function valid(secret,id,m){try{return hash(m.payload)===m.digest&&crypto.timingSafeEqual(Buffer.from(tag(secret,id,m),'hex'),Buffer.from(m.seal,'hex'))}catch{return false}}
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
const approvalTag=(secret,id,m)=>crypto.createHmac('sha256',secret).update(JSON.stringify(m.resendOverride?['dashboard-customer/approval/v2-resend',id,m.eventId,m.digest,m.version,m.resendOverride,m.approvedBy,m.approvedAt,m.approvalKey]:['dashboard-customer/approval/v1',id,m.eventId,m.digest,m.version,m.approvedBy,m.approvedAt,m.approvalKey])).digest('hex');
const validSourceApproval=(secret,id,m)=>!!(m&&typeof m.approvalKey==='string'&&/^[a-f0-9]{64}$/.test(m.approvalKey)&&equal(m.approvalSeal,approvalTag(secret,id,m)));
const LEGACY_PAID_ALLOWED=new Set(['accepted','failed','dashboard_owned']);
const legacyPaidBlocker=r=>{const p=r?.operations?.paidEmail;return !!(p&&typeof p==='object'&&!LEGACY_PAID_ALLOWED.has(p.status));};
const sourceSnap=m=>({eventId:m.eventId,status:m.status,digest:m.digest});
function sameIds(inputIds,expectedSorted){
 if(!Array.isArray(inputIds)||inputIds.length!==expectedSorted.length)return false;
 if(inputIds.some(x=>typeof x!=='string'||!x))return false;
 const sorted=[...new Set(inputIds)].sort((a,b)=>a.localeCompare(b));
 return sorted.length===expectedSorted.length&&sorted.every((x,i)=>x===expectedSorted[i]);
}
const sameSources=(a,b)=>a.length===b.length&&a.every((x,i)=>x.eventId===b[i].eventId&&x.status===b[i].status&&x.digest===b[i].digest);
function isSuperseded(secret,id,r,m){
 if(!secret||!id||!m||!['ambiguous','needs_review'].includes(m.status))return false;
 const sup=m.supersededBy;
 if(!sup||typeof sup!=='object'||typeof sup.eventId!=='string'||!sup.eventId||sup.eventId===m.eventId)return false;
 const child=(r?.messages||[]).find(x=>x.eventId===sup.eventId);
 if(!child||child.status!=='accepted'||!safeProviderId(child.providerId)||!['tracking','correction'].includes(child.kind))return false;
 if(!child.resendOverride||child.resendOverride.duplicateRiskAcknowledged!==true||!Array.isArray(child.resendOverride.sources)||!child.resendOverride.sources.length)return false;
 if(!child.approvalKey||!equal(child.approvalSeal,approvalTag(secret,id,child)))return false;
 const entry=child.resendOverride.sources.find(s=>s&&s.eventId===m.eventId);
 return !!entry&&entry.digest===m.digest&&entry.status===m.status;
}
function stampSuperseded(v,acceptedMsg,at,by){
 if(!acceptedMsg?.resendOverride||!Array.isArray(acceptedMsg.resendOverride.sources))return;
 for(const src of acceptedMsg.resendOverride.sources){
  const anc=(v.messages||[]).find(x=>x.eventId===src.eventId);
  if(anc&&['ambiguous','needs_review'].includes(anc.status)&&anc.digest===src.digest&&anc.status===src.status){
   anc.supersededBy={eventId:acceptedMsg.eventId,at,by};
  }
 }
}
function delayInput(d){if(!d||typeof d!=='object'||Array.isArray(d)||!['none','3_5_business_days','1_week','1_2_weeks'].includes(d.etaPreset)||typeof d.note!=='string'||d.note.length>300)fail('Prazo ou nota inválidos.',400);return {etaPreset:d.etaPreset,note:d.note};}
function eligibleKind(r,kind){eligible(r,kind==='tracking'||kind==='correction');if(kind==='delay'){const stages=r.order.fulfillmentMethod==='pickup'?['new','supplier_sent','supplier_accepted']:['new','supplier_sent','supplier_accepted','courier_accepted'];if(!stages.includes(r.operations.stage))fail('Atualização indisponível para esta encomenda.');}}
function isDelayEligible(order,operations){try{eligibleKind({order,operations:operations||{}},'delay');return true;}catch{return false;}}
function isTrackingEligible(order,operations){try{eligible({order,operations:operations||{}},true,false);return true;}catch{return false;}}
function trackingPreviewState(order,operations){if(!isTrackingEligible(order,operations))return {eligible:false,reason:null};try{validateAmounts(order);return {eligible:true,reason:null};}catch{return {eligible:false,reason:'invalid_amounts'};}}
function eligible(r,tracking=true,document=true){
 const o=r.order,p=r.operations;
 if(document)validateAmounts(o);
 if(o.isTest||!o.customer||typeof o.customer.name!=='string'||o.customer.name.length>200||typeof o.customer.email!=='string'||o.customer.email.length>254||! /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.customer.email)||!Number.isSafeInteger(o.totalCents)||o.totalCents<0||!Array.isArray(o.items)||!o.items.length||o.items.length>100||o.items.some(i=>typeof i.title!=='string'||i.title.length>1000||!Number.isSafeInteger(i.qty)||i.qty<1||i.qty>1000||String(i.variant||'').length>2000))fail('Encomenda inválida.');
 const manuallyPaid=['manual_dashboard','orange_money'].includes(o.method)&&o.status==='awaiting_payment'&&p.paymentConfirmation?.amountCents===o.totalCents;
 if(p.removed||!(o.status==='paid'||manuallyPaid)||o.method==='manual_dashboard'&&(o.version!==1||!/^[a-f0-9]{64}$/.test(o.manualRequestHash||'')||p.paymentConfirmation?.orderDigest!==hash(JSON.stringify(o))))fail('Pagamento não confirmado.');
 if(p.stage==='needs_review')fail('Classifica primeiro o histórico.');
 if(tracking&&(o.fulfillmentMethod==='pickup'||!['courier_accepted','delivered'].includes(p.stage)))fail('Seguimento apenas após entrega à transportadora; recolha tem fluxo próprio.');
}
// A store implements atomic read(id) -> {etag,value}, cas(id,etag,value). One
// record owns snapshot, tracking, sealed previews, approvals, attempts and audit.
function workflow({store,secret,now=()=>Date.now(),provider}){
 if(!store||typeof secret!=='string'||secret.length<32)throw Error('Missing private workflow configuration');
 const read=async id=>{const r=await store.read(id);if(!r)fail('Encomenda não encontrada.',404);return r};
 const write=async(id,r,value)=>{if(value.audit.length>1000||value.messages.length>100||Buffer.byteLength(JSON.stringify(value))>2500000)fail('Histórico ou documento demasiado grande; requer revisão.',413);if(!await store.cas(id,r.etag,value))fail('Conflito. Atualiza e revê novamente.');return value};
 const audit=(r,action,by,extra={})=>r.audit.push({action,by,at:new Date(now()).toISOString(),...extra});
 const admit=r=>{if(r.audit.length>=750)fail('Histórico próximo do limite. Requer revisão antes de nova comunicação.',413);};
 const inFlight=(r,excludeId=null)=>r.messages.some(m=>m.eventId!==excludeId&&['queued','sending','retryable'].includes(m.status));
 const unresolvedUncertain=(id,r,excludeId=null)=>r.messages.filter(m=>m.eventId!==excludeId&&['ambiguous','needs_review'].includes(m.status)&&!isSuperseded(secret,id,r,m)).sort((a,b)=>a.eventId.localeCompare(b.eventId));
 const busy=(id,r)=>inFlight(r)||unresolvedUncertain(id,r).length>0;
 return {
  async previewContent(id,eventId){
   const r=await read(id),m=r.value.messages.find(m=>m.eventId===eventId);
   if(!m)fail('Pré-visualização expirada. Reveja novamente.',410);
   let raw=m.payload;
   if(raw===undefined&&m.payloadArchived===true&&typeof store.readArchivedPayload==='function'){
    raw=await store.readArchivedPayload(id,m.eventId,m.digest);
   }
   if(typeof raw!=='string'||!valid(secret,id,{...m,payload:raw})||m.status==='draft'&&(now()>=m.expiresAt||m.version!==r.value.version))fail('Pré-visualização expirada. Reveja novamente.',410);
   return JSON.parse(raw);
  },
  async get(id){
   const {value:r}=await read(id);
   const delayEligible=isDelayEligible(r.order,r.operations),trackingEligible=isTrackingEligible(r.order,r.operations),previewState=trackingPreviewState(r.order,r.operations);
   const blockers=unresolvedUncertain(id,r);
   const manualResendEligible=trackingEligible&&previewState.eligible&&!inFlight(r)&&!legacyPaidBlocker(r)&&blockers.length>0&&blockers.every(m=>['tracking','correction'].includes(m.kind)&&validSourceApproval(secret,id,m));
   const messages=r.messages.map(m=>{
    const sup=isSuperseded(secret,id,r,m);
    const resendOf=m.resendOverride&&Array.isArray(m.resendOverride.sources)?m.resendOverride.sources.map(s=>s?.eventId).filter(Boolean):null;
    return {eventId:m.eventId,kind:m.kind,status:m.status,digest:m.digest,tracking:m.tracking,createdAt:m.createdAt,approvedBy:m.approvedBy,approvedAt:m.approvedAt,firstAttemptAt:m.firstAttemptAt,acceptedAt:m.acceptedAt,resolvedAt:m.resolvedAt,resolved:!!(m.resolvedAt||m.resolvedBy),providerId:m.providerId,attempts:m.attempts,nextAttemptAt:m.nextAttemptAt,reviewReason:m.reviewReason,superseded:sup,...(sup?{supersededBy:m.supersededBy.eventId}:{}),...(resendOf&&resendOf.length?{resendOf}:{})};
   });
   return {delayEligible,trackingEligible,trackingPreviewEligible:previewState.eligible,...(previewState.reason?{trackingPreviewReason:previewState.reason}:{}),manualResendEligible,manualResendBlockers:manualResendEligible?blockers.map(m=>m.eventId):[],order:r.order,operations:r.operations,version:r.version,receiptOwned:!!r.receiptOwner||r.messages.some(m=>m.kind==='receipt'),tracking:r.tracking,carriers:CARRIERS,audit:r.audit,messages,history:buildOrderHistory(r.order,r.operations,r.messages,{secret,id})};
  },
  async record(id,input,by){const r=await read(id),v=structuredClone(r.value);admit(v);eligible(v,true,false);if(input.version!==v.version||busy(id,v))fail('Versão desatualizada ou envio por resolver.');
   if(!Object.hasOwn(CARRIERS,input.carrier)||typeof input.code!=='string'||! /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,99}$/.test(input.code))fail('Transportadora ou código inválido.',400);
   v.tracking={carrier:input.carrier,code:input.code.trim(),url:CARRIERS[input.carrier]};v.version++;audit(v,'record_tracking',by,{tracking:v.tracking});return write(id,r,v);
  },
  async preview(id,input,by){
   const r=await read(id),v=structuredClone(r.value);const kind=input.kind||'tracking';admit(v);
   if(!['tracking','correction','receipt','delay'].includes(kind))fail('Tipo inválido.',400);
   eligibleKind(v,kind);
   if(input.version!==v.version)fail('Atualiza antes de rever.');
   const override=input.resendOverride;
   if(override!==undefined){
    if(!override||typeof override!=='object'||Array.isArray(override)||!['tracking','correction'].includes(kind))fail('Reenvio manual indisponível para este tipo de comunicação.');
    if(inFlight(v))fail('Já existe um envio em curso ou na fila. Atualiza o estado antes de continuar.');
    if(legacyPaidBlocker(v))fail('Existe uma confirmação anterior por resolver nesta encomenda. Verifica o histórico antes de continuar.');
    const blockers=unresolvedUncertain(id,v);
    if(!blockers.length||!blockers.every(b=>['tracking','correction'].includes(b.kind)))fail('Reenvio manual disponível apenas para seguimento por confirmar.');
    if(override.duplicateRiskAcknowledged!==true||!sameIds(override.sourceEventIds,blockers.map(b=>b.eventId)))fail('Confirma o risco de e-mail duplicado e os envios anteriores por confirmar.');
    let stagedTracking;
    if(override.carrier!==undefined||override.code!==undefined){
     if(!Object.hasOwn(CARRIERS,override.carrier)||typeof override.code!=='string'||! /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,99}$/.test(override.code))fail('Transportadora ou código inválido.',400);
     stagedTracking={carrier:override.carrier,code:override.code.trim(),url:CARRIERS[override.carrier]};
    }else if(v.tracking){
     stagedTracking=v.tracking;
    }else{
     fail('Guarda primeiro o código.');
    }
    const prior=v.messages.filter(m=>m.status==='accepted'&&['tracking','correction'].includes(m.kind)).at(-1);
    const expectedKind=prior&&JSON.stringify(prior.tracking)!==JSON.stringify(stagedTracking)?'correction':'tracking';
    if(kind!==expectedKind)fail(expectedKind==='correction'?'Usa a ação explícita de correção.':'Usa o modelo normal de seguimento para reenviar o mesmo código.');
    for(const src of blockers){
     if(!validSourceApproval(secret,id,src))fail('O registo anterior não tem aprovação íntegra; requer verificação técnica.');
     if(typeof src.payload==='string'){
      if(!valid(secret,id,src))fail('O registo anterior está corrompido e requer verificação técnica.');
      if(typeof store.archivePayload!=='function')fail('Arquivo de segurança indisponível para preservar o envio anterior.',503);
      await store.archivePayload(id,src.eventId,src.digest,src.payload);
      delete src.payload;src.payloadArchived=true;
      audit(v,'archive_uncertain_payload',by,{eventId:src.eventId,digest:src.digest});
     }else if(src.payloadArchived===true){
      if(typeof src.digest!=='string'||!/^[a-f0-9]{64}$/.test(src.digest))fail('O registo anterior está corrompido e requer verificação técnica.');
     }else{
      fail('O registo anterior não tem evidência íntegra; requer verificação técnica.');
     }
    }
    const resendOverride={duplicateRiskAcknowledged:true,sources:blockers.map(sourceSnap)};
    const payload=JSON.stringify(await render(v.order,stagedTracking,kind));
    const m={eventId:crypto.randomUUID(),kind,tracking:stagedTracking,resendOverride,version:v.version,status:'draft',createdAt:now(),expiresAt:now()+15*60000,orderDigest:hash(JSON.stringify(v.order)),payload,digest:hash(payload)};
    m.seal=tag(secret,id,m);
    v.messages=v.messages.filter(x=>x.status!=='draft');v.messages.push(m);
    audit(v,'preview_resend',by,{eventId:m.eventId,digest:m.digest,sourceEventIds:resendOverride.sources.map(s=>s.eventId)});
    await write(id,r,v);
    return {eventId:m.eventId,digest:m.digest,version:m.version,kind:m.kind,payload:JSON.parse(payload),expiresAt:m.expiresAt,resendOverride:m.resendOverride};
   }
   if(busy(id,v))fail('Atualiza antes de rever.');if(['tracking','correction'].includes(kind)&&!v.tracking)fail('Guarda primeiro o código.');
   const prior=v.messages.filter(m=>m.status==='accepted'&&['tracking','correction'].includes(m.kind)).at(-1);
   if(kind==='correction'&&(!prior||JSON.stringify(prior.tracking)===JSON.stringify(v.tracking)))fail('Uma correção requer um envio anterior e um código diferente.');
   if(kind==='tracking'&&prior)fail('Usa a ação explícita de correção.');
   if(kind==='receipt'&&v.messages.some(m=>m.kind==='receipt'&&m.status==='accepted'))fail('Resumo já aceite pelo fornecedor de email.');
   if(kind==='receipt'&&v.order.method!=='manual_dashboard')fail('O resumo manual é reservado às encomendas criadas no dashboard.');
   // Keep the legacy seal format: delay metadata occupies its sealed tracking slot,
   // not the provider payload (which must contain only provider-supported fields).
   const tracking=kind==='delay'?delayInput(input.delay):kind==='receipt'?null:v.tracking;
   const legacy=v.operations.paidEmail;
   if(kind==='receipt'&&legacy&&!(v.receiptOwner==='dashboard-v1'&&legacy.status==='dashboard_owned'&&legacy.owner==='dashboard-v1'))fail('O email anterior requer revisão; não duplique a confirmação.');
   const payload=JSON.stringify(kind==='delay'?await render(v.order,null,kind,tracking):await render(v.order,tracking,kind));
   if(kind==='receipt')v.receiptOwner='dashboard-v1';
   const m={eventId:crypto.randomUUID(),kind,tracking,version:v.version,status:'draft',createdAt:now(),expiresAt:now()+15*60000,orderDigest:hash(JSON.stringify(v.order)),payload,digest:hash(payload)};m.seal=tag(secret,id,m);v.messages=v.messages.filter(m=>m.status!=='draft');v.messages.push(m);audit(v,'preview',by,{eventId:m.eventId,digest:m.digest});await write(id,r,v);return {eventId:m.eventId,digest:m.digest,version:m.version,payload:JSON.parse(payload),expiresAt:m.expiresAt};
  },
  async approve(id,input,by){const r=await read(id),v=structuredClone(r.value),m=v.messages.find(m=>m.eventId===input.eventId);if(!m||input.acknowledged!==true||input.digest!==m.digest||input.version!==m.version||typeof input.key!=='string'||! /^[a-f0-9]{48}$/.test(input.key))fail('Revê o email e o PDF antes de aprovar.');
   if(m.approvalKey===hash(input.key)&&equal(m.approvalSeal,approvalTag(secret,id,m)))return {status:m.status,eventId:m.eventId,approvedAt:m.approvedAt,...(m.providerId?{providerId:m.providerId}:{}),...(m.acceptedAt?{acceptedAt:m.acceptedAt}:{}),...(m.reviewReason?{reviewReason:m.reviewReason}:{}),...(m.nextAttemptAt?{nextAttemptAt:m.nextAttemptAt}:{})};
   admit(v);if(!valid(secret,id,m))fail('Payload inválido.');
   eligibleKind(v,m.kind);
   if(m.status!=='draft'||v.version!==m.version||m.orderDigest!==hash(JSON.stringify(v.order))||now()>=m.expiresAt)fail('Aprovação expirada ou desatualizada.');
   if(m.resendOverride){
    if(input.duplicateRiskAcknowledged!==true||!sameIds(input.sourceEventIds,m.resendOverride.sources.map(s=>s.eventId)))fail('Confirma o risco de e-mail duplicado antes de aprovar o reenvio.');
    if(inFlight(v)||legacyPaidBlocker(v)||!sameSources(unresolvedUncertain(id,v).map(sourceSnap),m.resendOverride.sources))fail('Aprovação expirada ou desatualizada.');
    if(m.tracking)v.tracking=m.tracking;
   }else{
    if(busy(id,v))fail('Aprovação expirada ou desatualizada.');
   }
   m.status='queued';m.approvedBy=by;m.approvedAt=now();m.approvalKey=hash(input.key);m.approvalSeal=approvalTag(secret,id,m);v.version++;audit(v,m.resendOverride?'approve_resend':'approve',by,{eventId:m.eventId,digest:m.digest,...(m.resendOverride?{sourceEventIds:m.resendOverride.sources.map(s=>s.eventId)}:{})});await write(id,r,v);return {status:'queued',eventId:m.eventId,approvedAt:m.approvedAt};
  },
  async resolve(id,input,by){
   const r=await read(id),v=structuredClone(r.value),m=v.messages.find(x=>x.eventId===input.eventId);
   const unattempted=m?.status==='queued'&&m.firstAttemptAt===undefined&&input.outcome==='confirmed_not_sent';
   if(input.version!==v.version||input.acknowledged!==true||!m||!unattempted&&!['ambiguous','needs_review','sending','retryable'].includes(m.status)||m.status==='sending'&&now()<m.leaseExpiresAt||typeof input.evidence!=='string'||input.evidence.trim().length<10||input.evidence.length>300||!['accepted','confirmed_not_sent'].includes(input.outcome))fail('Confirme o resultado no fornecedor e registe evidência.');
   if(input.outcome==='accepted'&&(typeof input.providerId!=='string'||! /^[A-Za-z0-9_-]{1,128}$/.test(input.providerId)))fail('Identificador do fornecedor obrigatório.');
   m.status=input.outcome==='accepted'?'accepted':'failed';if(input.outcome==='accepted'){m.providerId=input.providerId;m.acceptedAt=now();stampSuperseded(v,m,m.acceptedAt,m.approvedBy||by);}m.resolvedBy=by;m.resolvedAt=now();delete m.payload;v.version++;
   audit(v,'resolve',by,{eventId:m.eventId,outcome:input.outcome,evidence:input.evidence.trim(),providerId:m.providerId||null});await write(id,r,v);return {status:m.status};
  },
  async recover(id){const r=await read(id),v=structuredClone(r.value),m=v.messages.find(x=>x.status==='sending'&&now()>=x.leaseExpiresAt);if(!m)return {status:'idle'};m.status='needs_review';m.reviewReason='attempt_outcome_unknown';audit(v,'needs_review','server',{eventId:m.eventId});await write(id,r,v);return {status:'needs_review'};},
  async deliver(id,{eventId,notBefore}={}){if(typeof provider!=='function')return {status:'disabled'};const r=await read(id),v=structuredClone(r.value),m=eventId?v.messages.find(x=>x.eventId===eventId&&['queued','retryable'].includes(x.status)):v.messages.find(x=>['queued','retryable'].includes(x.status));if(!m)return {status:'idle'};
   if(Number.isFinite(notBefore)&&(!Number.isFinite(m.approvedAt)||m.approvedAt<notBefore))return {status:'idle'};
   const review=async reason=>{m.status='needs_review';m.reviewReason=reason;if(reason==='sealed_payload_invalid')delete m.payload;audit(v,'needs_review','server',{eventId:m.eventId,reason});await write(id,r,v);return {status:'needs_review',eventId:m.eventId,reviewReason:reason};};
   if(!m.approvalKey||!valid(secret,id,m)||!equal(m.approvalSeal,approvalTag(secret,id,m)))return review('sealed_payload_invalid');
   if(m.orderDigest!==hash(JSON.stringify(v.order)))return review('snapshot_changed');
   try{eligibleKind(v,m.kind)}catch{return review('order_no_longer_eligible')}
   if(m.resendOverride&&(inFlight(v,m.eventId)||legacyPaidBlocker(v)||!sameSources(unresolvedUncertain(id,v,m.eventId).map(sourceSnap),m.resendOverride.sources)))return review('resend_override_invalidated');
   if(m.kind==='delay'&&m.tracking?.etaPreset!=='none'&&(!Number.isFinite(m.createdAt)||now()<m.createdAt||now()-m.createdAt>=24*3600000))return review('delay_estimate_expired');
   if(m.firstAttemptAt!==undefined&&(!Number.isFinite(m.firstAttemptAt)||now()<m.firstAttemptAt||now()-m.firstAttemptAt>=23*3600000)){m.status='needs_review';m.reviewReason='retry_window_expired';audit(v,'retry_window_expired','server',{eventId:m.eventId});await write(id,r,v);return {status:'needs_review',eventId:m.eventId,reviewReason:'retry_window_expired'}}
   if(m.nextAttemptAt&&now()<m.nextAttemptAt)return {status:'waiting',eventId:m.eventId,nextAttemptAt:m.nextAttemptAt};
   m.status='sending';m.attempts=(m.attempts||0)+1;m.reservedAt=now();m.leaseExpiresAt=now()+300000;m.attemptId=crypto.randomUUID();m.firstAttemptAt??=now();m.lastAttemptAt=now();audit(v,'attempt','server',{eventId:m.eventId,attemptId:m.attemptId});await write(id,r,v);
   const final=await read(id),fm=final.value.messages.find(x=>x.eventId===m.eventId);
   if(fm?.status!=='sending'||fm.attemptId!==m.attemptId||eventId&&fm.eventId!==eventId)return {status:'ambiguous',eventId:m.eventId};
   const reviewClaim=async reason=>{const fresh=structuredClone(final.value),claim=fresh.messages.find(x=>x.eventId===m.eventId);claim.status='needs_review';claim.reviewReason=reason;if(reason==='sealed_payload_invalid')delete claim.payload;audit(fresh,'needs_review','server',{eventId:m.eventId,reason});await write(id,final,fresh);return {status:'needs_review',eventId:m.eventId,reviewReason:reason};};
   if(now()>=fm.leaseExpiresAt)return reviewClaim('lease_expired');
   if(fm.payload!==m.payload||!valid(secret,id,fm))return reviewClaim('sealed_payload_invalid');
   if(fm.orderDigest!==hash(JSON.stringify(final.value.order)))return reviewClaim('snapshot_changed');
   try{eligibleKind(final.value,fm.kind)}catch{return reviewClaim('order_no_longer_eligible')}
   if(fm.resendOverride&&(inFlight(final.value,fm.eventId)||legacyPaidBlocker(final.value)||!sameSources(unresolvedUncertain(id,final.value,fm.eventId).map(sourceSnap),fm.resendOverride.sources)))return reviewClaim('resend_override_invalidated');
   if(fm.kind==='delay'&&fm.tracking?.etaPreset!=='none'&&(!Number.isFinite(fm.createdAt)||now()<fm.createdAt||now()-fm.createdAt>=24*3600000))return reviewClaim('delay_estimate_expired');
   let result;try{result=await provider({payload:m.payload,idempotencyKey:'dashboard-customer/'+m.eventId})}catch{result={status:'ambiguous',reason:'transport_error'}}
   const current=await read(id),next=structuredClone(current.value),saved=next.messages.find(x=>x.eventId===m.eventId);
   if(saved?.status!=='sending'||saved.attemptId!==m.attemptId)return {status:'ambiguous',eventId:m.eventId};
   saved.status=result?.status==='accepted'&&typeof result.id==='string'&&result.id?'accepted':result?.status==='retryable'?'retryable':result?.status==='rejected'?'failed':'ambiguous';
   if(saved.status==='accepted'){saved.providerId=result.id;saved.acceptedAt=now();delete saved.reviewReason;stampSuperseded(next,saved,saved.acceptedAt,saved.approvedBy);}
   else if(result?.reason==='unexpected_redirect')saved.reviewReason='unexpected_redirect';
   else if(Number.isInteger(result?.httpStatus))saved.reviewReason='provider_'+result.httpStatus;
   else if(SAFE_PROVIDER_REASONS.has(result?.reason))saved.reviewReason=result.reason;
   else if(saved.status==='ambiguous')saved.reviewReason='transport_error';
   if(saved.status==='retryable')saved.nextAttemptAt=now()+Math.min(3600000,Math.max(60000*2**Math.min(saved.attempts-1,6),Number(result.retryAfterMs)||0));
   if(['accepted','failed'].includes(saved.status))delete saved.payload;
   audit(next,saved.status,'server',{eventId:m.eventId});try{await write(id,current,next)}catch{return {status:'ambiguous',eventId:m.eventId}}
   return {status:saved.status,eventId:m.eventId,...(saved.providerId?{providerId:saved.providerId}:{}),...(saved.acceptedAt?{acceptedAt:saved.acceptedAt}:{}),...(saved.reviewReason?{reviewReason:saved.reviewReason}:{}),...(saved.nextAttemptAt?{nextAttemptAt:saved.nextAttemptAt}:{})};
  }
 };
}
module.exports={workflow,CARRIERS,hash,isDelayEligible,isTrackingEligible,buildOrderHistory,isSuperseded};
