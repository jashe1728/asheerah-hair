'use strict';
// Existing dashboard controller supplies its authenticated API and lock handling.
window.AHCustomerEmail=(()=>{
 const $=id=>document.getElementById(id);let context=null,generation=0,review=null,key=null,revision=0,pollTimer=null,pollCount=0,pollEpoch=0,refreshSeq=0,inFlightGets=0,pendingAutoPollEpoch=null,trackingDirty=false,resendDirty=false,pdfBusy=false;
 const ACTIVE=['queued','sending','retryable','ambiguous','needs_review'];
 const isActiveBlocker=m=>ACTIVE.includes(m?.status)&&!m?.superseded;
 const ETA_LABELS={none:'Sem prazo estimado','3_5_business_days':'3–5 dias úteis','1_week':'1 semana','1_2_weeks':'1–2 semanas'};
 const REASON_PT={
  transport_error:'Falha de ligação ao serviço de e-mail; resultado por confirmar.',
  timeout:'Tempo limite excedido ao contactar o serviço de e-mail; resultado por confirmar.',
  unexpected_redirect:'Redirecionamento inesperado bloqueado por segurança; resultado por confirmar.',
  body_missing:'Resposta incompleta do serviço de e-mail; resultado por confirmar.',
  body_too_large:'Resposta inesperada do serviço de e-mail; resultado por confirmar.',
  invalid_json:'Resposta inválida do serviço de e-mail; resultado por confirmar.',
  invalid_provider_id:'O serviço de e-mail não devolveu um identificador válido; resultado por confirmar.',
  provider_rejected:'O serviço de e-mail recusou o pedido.',
  provider_rate_limited:'Serviço de e-mail temporariamente ocupado (limite de pedidos).',
  provider_http_error:'O serviço de e-mail devolveu um erro temporário; resultado por confirmar.',
  attempt_outcome_unknown:'Tentativa interrompida antes de confirmar resposta; verificar no fornecedor.',
  delay_estimate_expired:'O prazo estimado passou das 24 horas antes do envio; cria uma nova revisão.',
  order_no_longer_eligible:'O estado da encomenda mudou e já não permite este envio.',
  snapshot_changed:'Os dados da encomenda mudaram após a aprovação.',
  sealed_payload_invalid:'Falha na verificação de integridade do envio aprovado.',
  retry_window_expired:'A janela automática de 23 horas expirou; verificar no fornecedor.',
  lease_expired:'A reserva de envio expirou antes de concluir; verificar no fornecedor.',
  payload_mismatch:'O conteúdo selado não corresponde à aprovação original.',
  resend_override_invalidated:'O estado de envio da encomenda mudou antes do reenvio; verifica o histórico.'
 };
 function reasonText(code){
  if(!code||typeof code!=='string')return '';
  if(Object.hasOwn(REASON_PT,code))return REASON_PT[code];
  const m=code.match(/^provider_(\d{3})$/);
  if(m){const n=Number(m[1]);if(n===429)return REASON_PT.provider_rate_limited;if(n>=400&&n<500&&n!==408&&n!==409)return 'O serviço de e-mail recusou o pedido (HTTP '+n+').';return 'O serviço de e-mail devolveu HTTP '+n+'; resultado por confirmar.';}
  return '';
 }
 function fmt(at){if(at===undefined||at===null)return '';const d=new Date(at);return isNaN(d.getTime())?'':d.toLocaleString('pt-PT');}
 function wasAttempted(m){return !!(m.firstAttemptAt||Number(m.attempts)>0||['attempt_outcome_unknown','retry_window_expired','lease_expired'].includes(m.reviewReason));}
 function isResolved(m){return !!(m.resolved||m.resolvedAt||m.resolvedBy);}
 function isDefiniteRejection(code){if(!code||typeof code!=='string')return false;if(code==='provider_rejected')return true;const m=code.match(/^provider_(\d{3})$/);if(!m)return false;const n=Number(m[1]);return n>=400&&n<500&&n!==408&&n!==409&&n!==429;}
 function kindLabel(kind){
  if(kind==='order_notification')return 'E-mail automático da encomenda';
  if(kind==='manual_paid_confirmation')return 'Confirmação de pagamento (encomenda manual)';
  if(kind==='receipt')return 'Resumo';
  if(kind==='delay')return 'Aviso de atraso';
  if(kind==='correction')return 'Correção';
  return 'Seguimento';
 }
 function statusLabel(m){
  if(m.status==='accepted')return m.providerId?'Enviado ao serviço de e-mail':'Aceite (sem identificador do fornecedor)';
  if(m.status==='recorded_without_id')return 'Registado como enviado (sem identificador do fornecedor)';
  if(m.status==='attempted_unconfirmed')return 'Tentativa registada (sem confirmação final)';
  if(m.status==='pending')return 'Pendente na fila';
  if(m.status==='unknown')return 'Estado indisponível / desconhecido';
  if(m.status==='draft')return 'Por aprovar (não enviado)';
  if(m.status==='queued')return 'Aprovado · na fila';
  if(m.status==='sending')return 'A enviar';
  if(m.status==='retryable')return 'Envio adiado · nova tentativa automática';
  if(m.status==='failed'){
   if(isResolved(m))return wasAttempted(m)?'Confirmado como não enviado':'Cancelado antes do envio';
   return isDefiniteRejection(m.reviewReason)?'Rejeitado pelo serviço de e-mail':'Não enviado';
  }
  if(m.status==='needs_review')return wasAttempted(m)?'Não foi possível confirmar · pedir apoio':'Não enviado · requer revisão';
  if(m.status==='ambiguous')return 'Não foi possível confirmar · pedir apoio';
  return m.status;
 }
 function approveSummary(r){
  const why=reasonText(r.reviewReason);
  if(r.status==='accepted'&&r.providerId){const at=fmt(r.acceptedAt);return 'Enviado ao serviço de e-mail (ID: '+r.providerId+(at?' · '+at:'')+'). Entrega na caixa de entrada ainda não confirmada.';}
  if(r.status==='accepted')return 'Registado como aceite (sem identificador do fornecedor). Entrega na caixa de entrada ainda não confirmada.';
  if(r.status==='queued'){
   if(r.dispatch==='rate_limited')return 'Aprovado e guardado na fila. Limite temporário de envio atingido; será tentado automaticamente mais tarde.';
   if(r.dispatch==='queued_cutoff')return 'Aprovado e guardado na fila. Aguarda a janela de ativação do envio.';
   return 'Aprovado · na fila para envio. Atualiza o estado dentro de momentos para confirmar.';
  }
  if(r.status==='sending')return 'A enviar ao serviço de e-mail… Atualiza o estado dentro de momentos.';
  if(r.status==='retryable'){const nextAt=fmt(r.nextAttemptAt);return 'Envio adiado (serviço temporariamente ocupado). Nova tentativa automática agendada'+(nextAt?' a partir de '+nextAt:'')+'.';}
  if(r.status==='failed'){
   if(isResolved(r))return wasAttempted(r)?'Confirmado como não enviado.':'Cancelado antes do envio.';
   return (isDefiniteRejection(r.reviewReason)?'Rejeitado pelo serviço de e-mail. ':'Não enviado. ')+(why||'');
  }
  if(r.status==='needs_review'&&!wasAttempted(r))return 'Não enviado · requer revisão.'+(why?' '+why:'');
  if(r.status==='ambiguous'||r.status==='needs_review')return 'Não foi possível confirmar · pedir apoio.'+(why?' '+why:'')+' Não repitas automaticamente; consulta o histórico e as opções disponíveis.';
  return statusLabel(r);
 }
 const text=(id,value)=>{const el=$(id);if(el)el.textContent=value;};
 const setHidden=(id,value)=>{const el=$(id);if(el)el.hidden=value;};
 function stopPoll(){pollEpoch++;pendingAutoPollEpoch=null;if(pollTimer){clearTimeout(pollTimer);pollTimer=null;}pollCount=0;}
 function clearReview(){revision++;review=null;key=null;setHidden('customerReview',true);setHidden('customerReviewRiskBanner',true);if($('customerHtmlDetails'))$('customerHtmlDetails').open=false;if($('customerAck'))$('customerAck').checked=false;if($('customerApprove')){$('customerApprove').disabled=true;$('customerApprove').textContent='Confirmar e enviar agora';}$('customerHtml')?.removeAttribute('src');$('customerPdf')?.removeAttribute('href');text('customerText','');}
 function focusNotice(){const el=$('customerNotice');el?.scrollIntoView?.({block:'start'});el?.focus?.({preventScroll:true});}
 function reset(){stopPoll();generation++;refreshSeq++;inFlightGets=0;context=null;trackingDirty=false;resendDirty=false;pdfBusy=false;clearReview();$('customerEmailDialog')?.close();for(const id of ['customerMessages','customerAudit','customerRecipient','customerNotice','customerSaved','customerSubject','customerHeading','customerSender','customerBlocker'])text(id,'');for(const id of ['customerCode','customerResendCode','customerEvidence','customerProviderId','customerDelayNote']){const el=$(id);if(el)el.value='';}if($('customerDelayEta'))$('customerDelayEta').value='none';setHidden('customerBlocker',true);setHidden('customerBlockerSupportWrap',true);setHidden('customerBlockerSupport',true);setHidden('customerResendOpen',true);setHidden('customerResendSection',true);if($('customerResendRiskAck'))$('customerResendRiskAck').checked=false;if($('customerResendPreview'))$('customerResendPreview').disabled=true;setHidden('customerResolve',true);if($('customerResolveAck'))$('customerResolveAck').checked=false;if($('customerSupportDetails'))$('customerSupportDetails').open=false;for(const id of ['customerCarrier','customerCode','customerTrackingSubmit']){const el=$(id);if(el)el.disabled=false;}}
 function message(error){text('customerNotice',error?.message||String(error));}
 async function call(action,input){const token=generation,result=await context.api('orders/'+encodeURIComponent(context.id)+'/customer-email'+(action?'/'+action:''),input);if(token!==generation)throw Error('Sessão ou encomenda alterada.');return result;}
 function trackedStrength(m){
  if(!m||!m.status)return 0;
  if(m.status==='accepted'&&m.providerId)return 5;
  if(['accepted','failed','ambiguous','needs_review'].includes(m.status))return 4;
  if(m.status==='retryable')return 3;
  if(['queued','sending'].includes(m.status))return 2;
  if(m.status==='draft')return 1;
  return 0;
 }
 function bestTrackedResult(known,fetched){
  if(!fetched)return known;
  if(!known)return fetched;
  return trackedStrength(fetched)>=trackedStrength(known)?fetched:known;
 }
 function hasTrackedSending(r){
  const msgs=r?.messages||[];
  if(context?.trackedEventId){const m=msgs.find(x=>x.eventId===context.trackedEventId);return m?m.status==='sending':false;}
  return msgs.some(m=>m.status==='sending');
 }
 function scheduleSendingPoll(){
  if(!context||pollTimer||pollCount>=2||typeof setTimeout!=='function')return;
  if(inFlightGets>0){pendingAutoPollEpoch=pollEpoch;return;}
  const token=generation,epoch=pollEpoch;
  pollTimer=setTimeout(async()=>{
   pollTimer=null;
   if(token!==generation||epoch!==pollEpoch||!context)return;
   try{
    const s=await refresh({fromPoll:true});
    if(token!==generation||epoch!==pollEpoch||!context||!s)return;
    pollCount++;
    if(!hasTrackedSending(s)){stopPoll();}
    else if(pollCount<2){scheduleSendingPoll();}
    else if(!review){message('Ainda a aguardar confirmação do serviço de e-mail. Clica em «Atualizar estado» para verificar novamente.');}
   }catch{
    if(token!==generation||epoch!==pollEpoch||!context)return;
    stopPoll();
    if(context.trackedStatus!=='accepted'&&!review){message('Não foi possível atualizar o estado automaticamente. Clica em «Atualizar estado» para verificar.');}
   }
  },2500);
 }
 function normalizeHistory(r){
  if(Array.isArray(r.history))return r.history;
  return (r.messages||[]).slice().reverse().map(m=>({...m,id:'dashboard:'+m.eventId,source:'dashboard',at:m.acceptedAt??m.resolvedAt??m.approvedAt??m.createdAt??null,mutableEventId:m.eventId,bodyRetained:false,idempotencyKey:'dashboard-customer/'+m.eventId}));
 }
 function renderMessages(r){
  if(!$('customerMessages')||!r||!context)return;
  const o=r.order||{},p=r.operations||{};
  const items=normalizeHistory(r);
  if(!items.length){
   const empty=document.createElement('p');empty.className='customer-empty';
   const isPaidOrder=o.status==='paid'||!!p.paymentConfirmation;
   empty.textContent=isPaidOrder&&o.method!=='manual_dashboard'?'Sem registo disponível de e-mails para esta encomenda (encomendas anteriores ao registo automático podem não ter histórico guardado).':'Sem e-mails registados para esta encomenda.';
   $('customerMessages').replaceChildren(empty);
   return;
  }
  const mutableIds=new Set((r.messages||[]).map(x=>x.eventId));
  $('customerMessages').replaceChildren(...items.map(m=>{
   const box=document.createElement('div');box.className='customer-msg';
   const title=document.createElement('p');
   const uncertainDraft=m.status==='draft'&&context.pendingAckEventId&&(m.eventId===context.pendingAckEventId||m.mutableEventId===context.pendingAckEventId);
   const supersededLabel=m.superseded&&m.supersededBy?'Não foi possível confirmar · substituído por reenvio manual':null;
   title.textContent=kindLabel(m.kind)+' · '+(uncertainDraft?'Por confirmar após falha de ligação (revisão ainda em rascunho)':(supersededLabel||statusLabel(m)));
   box.append(title);
   const metaParts=[];
   const when=fmt(m.at??m.acceptedAt??m.resolvedAt??m.approvedAt??m.createdAt);
   metaParts.push(when||'Data indisponível');
   if(uncertainDraft)metaParts.push('Aguarda confirmação antes de tentar novamente.');
   if(m.superseded&&m.supersededBy)metaParts.push('Reenvio posterior: '+m.supersededBy.slice(0,8));
   if(Array.isArray(m.resendOf)&&m.resendOf.length)metaParts.push('Reenvio manual apesar de tentativa anterior por confirmar');
   if(m.kind==='delay'&&m.tracking){const eta=ETA_LABELS[m.tracking.etaPreset];if(eta)metaParts.push(eta);if(m.tracking.note)metaParts.push('Nota: '+m.tracking.note);}
   if(['tracking','correction'].includes(m.kind)&&m.tracking?.code)metaParts.push(m.tracking.carrier+' · '+m.tracking.code);
   if(m.status==='accepted')metaParts.push((m.providerId?'ID: '+m.providerId+' · ':'')+'Entrega na caixa de entrada ainda não confirmada.');
   if(m.status==='recorded_without_id')metaParts.push('Sem identificador do fornecedor guardado · Entrega na caixa de entrada ainda não confirmada.');
   if(m.source&&m.source!=='dashboard'&&m.bodyRetained===false)metaParts.push('Conteúdo original não guardado (apenas registo do envio).');
   if(isResolved(m)){
    const resAt=fmt(m.resolvedAt);metaParts.push('Reconciliado'+(resAt?' em '+resAt:''));
   }else if(m.status!=='accepted'){
    const why=reasonText(m.reviewReason);if(why)metaParts.push(why);
   }
   if(m.status==='retryable'&&m.nextAttemptAt){const nextAt=fmt(m.nextAttemptAt);if(nextAt)metaParts.push('Nova tentativa após '+nextAt);}
   if(metaParts.length){const meta=document.createElement('p');meta.className='customer-msg-meta';meta.textContent=metaParts.join(' · ');box.append(meta);}
   const details=document.createElement('details'),summary=document.createElement('summary'),info=document.createElement('p');
   summary.textContent='Detalhes técnicos (suporte)';
   const refParts=[];
   if(m.source==='automatic_order')refParts.push('Origem: envio automático da encomenda');
   else if(m.source==='legacy_manual_paid')refParts.push('Origem: confirmação manual (sistema anterior)');
   else refParts.push('Referência de envio: '+(m.eventId||m.mutableEventId||m.id));
   if(m.idempotencyKey)refParts.push('Chave: '+m.idempotencyKey);
   if(m.providerId)refParts.push('ID do fornecedor: '+m.providerId);
   if(isResolved(m)&&m.reviewReason){const origWhy=reasonText(m.reviewReason);refParts.push('Causa inicial antes da reconciliação: '+(origWhy?origWhy+' ('+m.reviewReason+')':m.reviewReason));}
   info.textContent=refParts.join(' · ');
   details.append(summary,info);
   const mutableId=m.mutableEventId&&mutableIds.has(m.mutableEventId)?m.mutableEventId:null;
   if(mutableId&&ACTIVE.includes(m.status)){
    const b=document.createElement('button');b.type='button';b.className='button subtle';
    b.textContent=m.status==='queued'?'Cancelar envio pendente':'Reconciliar após verificar o fornecedor';
    b.onclick=()=>{
     context.resolveId=mutableId;
     $('customerOutcome').querySelector('[value="accepted"]').disabled=m.status==='queued';
     $('customerOutcome').value=m.status==='queued'?'confirmed_not_sent':'accepted';
     if($('customerSupportDetails'))$('customerSupportDetails').open=true;
     setHidden('customerResolve',false);
     if($('customerEvidence'))$('customerEvidence').value='';
     if($('customerResolveAck'))$('customerResolveAck').checked=false;
     $('customerResolve')?.scrollIntoView?.({block:'start'});
    };
    if(m.status==='queued'){box.append(b,details);}else{details.append(b);box.append(details);}
   }else{box.append(details);}
   return box;
  }));
 }
 function applyKnownEventResult(eventId,res){
  const st=context?.state;
  if(!st||!eventId||!res?.status)return;
  const merge=entry=>{
   if(!entry||(entry.eventId!==eventId&&entry.mutableEventId!==eventId))return entry;
   if(trackedStrength(res)<trackedStrength(entry))return entry;
   return {...entry,status:res.status,...(res.providerId?{providerId:res.providerId}:{}),...(res.acceptedAt?{acceptedAt:res.acceptedAt,at:res.acceptedAt}:{}),...(res.reviewReason?{reviewReason:res.reviewReason}:{}),...(res.nextAttemptAt?{nextAttemptAt:res.nextAttemptAt}:{})};
  };
  if(Array.isArray(st.messages))st.messages=st.messages.map(merge);
  if(Array.isArray(st.history))st.history=st.history.map(merge);
  renderMessages(st);
 }
 async function refresh({fromPoll=false}={}){
  const token=generation,seq=++refreshSeq;
  inFlightGets++;
  let r;
  try{
   r=await call('');
  }finally{
   if(token===generation){
    inFlightGets=Math.max(0,inFlightGets-1);
    if(inFlightGets===0&&pendingAutoPollEpoch!==null&&pendingAutoPollEpoch===pollEpoch&&context&&hasTrackedSending(context.state)){
     pendingAutoPollEpoch=null;
     scheduleSendingPoll();
    }
   }
  }
  if(token!==generation||!context||seq!==refreshSeq)return null;
  context.state=r;
  if(context.pendingAckEventId){
   const pendingMsg=(r.messages||[]).find(m=>m.eventId===context.pendingAckEventId);
   if(pendingMsg&&pendingMsg.status!=='draft')context.pendingAckEventId=null;
  }
  const mode=context.mode||'all',delayMode=mode==='delay',trackingMode=mode==='tracking',historyMode=mode==='history';
  const ref=r.order.id.slice(-8).toUpperCase();
  const o=r.order,p=r.operations||{},pickup=o.fulfillmentMethod==='pickup';
  const shippingReady=typeof r.trackingEligible==='boolean'?r.trackingEligible:!pickup&&['courier_accepted','delivered'].includes(p.stage);
  const previewAllowed=r.trackingPreviewEligible!==false;
  const priorTracking=(r.messages||[]).some(m=>m.status==='accepted'&&['tracking','correction'].includes(m.kind));
  text('customerHeading',(delayMode?'Avisar atraso · ':trackingMode?(priorTracking?'Corrigir seguimento · ':'Seguimento · '):historyMode?'E-mails e histórico · ':'')+'Encomenda #'+ref);
  text('customerSaved',r.tracking?r.tracking.carrier+' · '+r.tracking.code+' · '+r.tracking.url:(p.tracking?'Código interno guardado ('+p.tracking+'). Escolhe a transportadora e revê o e-mail para enviar à cliente.':'Ainda sem seguimento registado.'));
  text('customerSender',historyMode?'Histórico de comunicações registadas para esta encomenda. Novos envios são feitos pelos botões próprios da encomenda.':(r.senderEnabled?'Envio imediato após a tua aprovação final (com reenvio automático apenas se o serviço estiver temporariamente ocupado).':'Envio desativado. Não é possível aprovar nem enviar enquanto o serviço estiver inativo.'));
  const carrierEl=$('customerCarrier'),codeEl=$('customerCode');
  if(carrierEl){
   const prevCarrier=carrierEl.value,keys=Object.keys(r.carriers||{});
   const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='Escolhe a transportadora…';
   carrierEl.replaceChildren(placeholder,...keys.map(c=>{const opt=document.createElement('option');opt.value=c;opt.textContent=c;return opt}));
   if(trackingDirty&&prevCarrier&&keys.includes(prevCarrier))carrierEl.value=prevCarrier;
   else if(!trackingDirty&&r.tracking&&keys.includes(r.tracking.carrier))carrierEl.value=r.tracking.carrier;
   else carrierEl.value='';
  }
  if(codeEl&&!trackingDirty){
   if(r.tracking)codeEl.value=r.tracking.code;
   else codeEl.value=p.tracking||'';
  }
  const resendCarrierEl=$('customerResendCarrier'),resendCodeEl=$('customerResendCode');
  if(resendCarrierEl){
   const prevResendCarrier=resendCarrierEl.value,keys=Object.keys(r.carriers||{});
   const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='Escolhe a transportadora…';
   resendCarrierEl.replaceChildren(placeholder,...keys.map(c=>{const opt=document.createElement('option');opt.value=c;opt.textContent=c;return opt}));
   if(resendDirty&&prevResendCarrier&&keys.includes(prevResendCarrier))resendCarrierEl.value=prevResendCarrier;
   else if(!resendDirty&&r.tracking&&keys.includes(r.tracking.carrier))resendCarrierEl.value=r.tracking.carrier;
   else resendCarrierEl.value='';
  }
  if(resendCodeEl&&!resendDirty){
   if(r.tracking)resendCodeEl.value=r.tracking.code;
   else resendCodeEl.value=p.tracking||'';
  }
  const blocker=(r.messages||[]).find(isActiveBlocker);
  setHidden('customerDelaySection',historyMode||trackingMode||r.delayEligible!==true);
  const trackingLocked=!!blocker;
  for(const id of ['customerCarrier','customerCode','customerTrackingSubmit']){const el=$(id);if(el)el.disabled=trackingLocked;}
  if($('customerTrackingSubmit'))$('customerTrackingSubmit').textContent=!previewAllowed&&shippingReady&&!blocker?'Guardar código internamente':'Guardar e rever email';
  const canManualResend=!delayMode&&!historyMode&&r.manualResendEligible===true&&r.senderEnabled===true&&Array.isArray(r.manualResendBlockers)&&r.manualResendBlockers.length>0;
  setHidden('customerBlockerSupportWrap',true);
  setHidden('customerBlockerSupport',true);
  setHidden('customerResendOpen',true);
  if(!canManualResend){
   setHidden('customerResendSection',true);
   if($('customerResendRiskAck'))$('customerResendRiskAck').checked=false;
   if($('customerResendPreview'))$('customerResendPreview').disabled=true;
  }else if($('customerResendPreview')){
   $('customerResendPreview').disabled=!$('customerResendRiskAck')?.checked;
  }
  if(blocker){
   const why=reasonText(blocker.reviewReason);
   const uncertain=['ambiguous','needs_review'].includes(blocker.status);
   const kindName=kindLabel(blocker.kind);
   text('customerBlocker',(uncertain?(canManualResend?'Existe um envio anterior por confirmar ('+kindName+') nesta encomenda. Verifica o estado no histórico e nos detalhes de suporte, ou usa «Reenviar mesmo sem confirmação» se aceitares o risco de email duplicado.':'Existe um envio anterior por confirmar ('+kindName+') nesta encomenda. Não repitas automaticamente; consulta o histórico e os detalhes de suporte.'):'Já existe um envio em curso ou na fila ('+kindName+') nesta encomenda. Aguarda ou atualiza o estado antes de continuar.')+(why?' '+why:''));
   setHidden('customerBlocker',false);
   setHidden('customerResendOpen',!canManualResend);
   setHidden('customerBlockerSupport',!uncertain);
   setHidden('customerBlockerSupportWrap',!(uncertain||canManualResend));
  }else if(delayMode&&r.delayEligible!==true){
   text('customerBlocker','Esta encomenda não permite enviar aviso de atraso no estado atual.');
   setHidden('customerBlocker',false);
  }else if(trackingMode&&!shippingReady){
   text('customerBlocker',pickup?'A recolha na loja não utiliza código de transportadora.':'O seguimento fica disponível apenas após confirmar a entrega à transportadora.');
   setHidden('customerBlocker',false);
  }else if(!delayMode&&!historyMode&&shippingReady&&!previewAllowed){
   text('customerBlocker','Os valores desta encomenda precisam de revisão antes de gerar o e-mail/PDF de seguimento. Podes guardar o código apenas para registo interno; nenhum e-mail será enviado.');
   setHidden('customerBlocker',false);
  }else{
   text('customerBlocker','');setHidden('customerBlocker',true);
  }
  const raw=r.order.language,lang=typeof raw==='string'&&raw.length<=20?raw.trim().toLowerCase().split(/[-_]/)[0]:'pt',names={pt:'Português',en:'Inglês',es:'Espanhol',fr:'Francês',de:'Alemão',it:'Italiano'};
  text('customerDelayLanguage','Idioma do email: '+(Object.hasOwn(names,lang)?names[lang]:names.pt)+'. A nota opcional será enviada tal como escrita.');
  const last=(r.messages||[]).filter(m=>m.kind==='delay'&&m.status==='accepted').at(-1),at=last?.acceptedAt||last?.updatedAt||last?.createdAt;
  text('customerDelayLast',last?(last.providerId?'Último aviso enviado ao serviço de e-mail: '+(fmt(at)||'data indisponível')+' (ID: '+last.providerId+'). Entrega na caixa de entrada ainda não confirmada.':'Último aviso registado como aceite (sem identificador do fornecedor): '+(fmt(at)||'data indisponível')+'. Entrega na caixa de entrada ainda não confirmada.'):'Ainda sem aviso de atraso enviado.');
  setHidden('customerTrackingSection',delayMode||historyMode||(trackingMode&&!shippingReady));
  setHidden('customerTrackingForm',delayMode||historyMode||!shippingReady);
  setHidden('customerTrackingPreview',true);setHidden('customerCorrection',true);
  if(!shippingReady)text('customerSaved',pickup?(r.delayEligible===true?'Recolha na loja: podes avisar a cliente de um atraso na chegada à loja. Não é necessário código de transportadora.':'A recolha segue o seu fluxo próprio, sem código de transportadora.'):'O seguimento fica disponível após confirmar a entrega à transportadora.');
  const hideReceipt=delayMode||trackingMode||historyMode||!r.receiptAvailable||r.order.method!=='manual_dashboard'||!!p.paidEmail&&p.paidEmail.status!=='dashboard_owned'||(r.messages||[]).some(m=>m.kind==='receipt'&&m.status==='accepted');
  setHidden('customerReceipt',hideReceipt);
  setHidden('customerReviewSection',historyMode);
  setHidden('customerReviewHeading',delayMode||trackingMode||historyMode||(hideReceipt&&!review));
  renderMessages(r);
  if($('customerAudit'))$('customerAudit').replaceChildren(...(r.audit||[]).slice(-30).reverse().map(e=>{const li=document.createElement('li');li.textContent=fmt(e.at)+' · '+e.action+' · '+e.by+(e.evidence?' · '+e.evidence:'');return li}));
  if(review&&((r.messages||[]).find(m=>m.eventId===review.eventId)?.status!=='draft'||r.version!==review.version||Date.now()>=review.expiresAt))clearReview();
  if(review&&$('customerApprove'))$('customerApprove').disabled=!$('customerAck').checked||!r.senderEnabled;
  if(review&&context.trackedEventId===review.eventId&&context.trackedStatus==='unknown_error'){
   context.trackedStatus='draft';
   message('A revisão ainda aparece por aprovar. Se houve falha de ligação, aguarda alguns segundos e volta a atualizar o estado antes de tentar novamente.');
   focusNotice();
  }
  if(context.trackedEventId&&!review){
   const tracked=(r.messages||[]).find(m=>m.eventId===context.trackedEventId);
   if(tracked){
    if(context.refreshWarning||tracked.status!==context.trackedStatus||(tracked.providerId||null)!==(context.trackedProviderId||null)||(tracked.reviewReason||null)!==(context.trackedReason||null)){
     context.refreshWarning=false;
     context.trackedResult=tracked;
     context.trackedStatus=tracked.status;context.trackedProviderId=tracked.providerId||null;context.trackedReason=tracked.reviewReason||null;
     message(approveSummary(tracked));
     focusNotice();
     if(['ambiguous','needs_review'].includes(tracked.status)&&$('customerSupportDetails'))$('customerSupportDetails').open=true;
    }
   }else if(!tracked&&context.trackedStatus==='unknown_error'){
    context.refreshWarning=false;
    context.pendingAckEventId=null;
    context.trackedEventId=null;context.trackedStatus=null;context.trackedResult=null;
    message('A revisão anterior já não está ativa. Verifica o histórico abaixo antes de criar uma nova revisão.');
    focusNotice();
   }
  }
  if(!fromPoll&&hasTrackedSending(r))scheduleSendingPoll();
  return r;
 }
 async function open(order,{api,fetchFile,afterSave,mode}={}){
  reset();
  const normalized=['delay','tracking','history'].includes(mode)?mode:'all';
  const token=generation;
  context={id:order.id,api,fetchFile,afterSave,mode:normalized};
  $('customerEmailDialog')?.showModal();
  message('A carregar…');
  try{
   const s=await refresh();
   if(!s||token!==generation||!context)return;
   if(normalized==='delay')message(s.delayEligible?'Escolhe a previsão e revê o aviso antes de confirmar o envio.':'Consulta abaixo o estado desta encomenda.');
   else if(normalized==='tracking')message(s.trackingEligible?(s.trackingPreviewEligible===false?'Os valores desta encomenda precisam de revisão antes de enviar e-mail de seguimento. Podes guardar o código apenas para registo interno.':'Regista o código de seguimento e revê o e-mail antes de confirmar o envio.'):'Consulta abaixo o estado desta encomenda.');
   else if(normalized==='history')message('Histórico de e-mails registados para esta encomenda.');
   else message('Escolhe a comunicação e revê o email antes de aprovar.');
  }catch(e){if(token===generation&&context)message(e);}
 }
 const run=fn=>{
  let activeToken=null;
  return async event=>{
   event?.preventDefault();
   const token=generation;
   if(activeToken===token)return;
   activeToken=token;
   const target=event?.submitter||(event?.currentTarget?.tagName==='FORM'?event.currentTarget.querySelector?.('button[type="submit"]'):event?.currentTarget);
   const button=target?.tagName==='BUTTON'?target:null;
   if(button)button.disabled=true;
   try{await fn(event,token);}
   catch(e){if(token===generation&&context)message(e);}
   finally{
    if(activeToken===token)activeToken=null;
    if(button&&button.id!=='customerApprove'&&token===generation){
     const keepBlocked=button.id==='customerTrackingSubmit'&&context?.state&&(context.state.messages||[]).some(isActiveBlocker);
     const keepResend=button.id==='customerResendPreview'&&(!$('customerResendRiskAck')?.checked||!context?.state?.manualResendEligible||!context?.state?.senderEnabled);
     button.disabled=!!(keepBlocked||keepResend);
    }
   }
  };
 };
 document.addEventListener('DOMContentLoaded',()=>{
  if($('customerClose'))$('customerClose').onclick=reset;
  $('customerEmailDialog')?.addEventListener('cancel',reset);
  if($('customerBlockerSupport'))$('customerBlockerSupport').onclick=()=>{
   if($('customerSupportDetails'))$('customerSupportDetails').open=true;
   $('customerMessages')?.scrollIntoView?.({block:'start'});
  };
  if($('customerResendOpen'))$('customerResendOpen').onclick=()=>{
   if(!context?.state?.manualResendEligible||!context?.state?.senderEnabled)return;
   clearReview();
   if($('customerResendRiskAck'))$('customerResendRiskAck').checked=false;
   if($('customerResendPreview'))$('customerResendPreview').disabled=true;
   setHidden('customerResendSection',false);
   $('customerResendSection')?.scrollIntoView?.({block:'start'});
  };
  if($('customerResendCancel'))$('customerResendCancel').onclick=()=>{
   resendDirty=false;
   if($('customerResendRiskAck'))$('customerResendRiskAck').checked=false;
   if($('customerResendPreview'))$('customerResendPreview').disabled=true;
   setHidden('customerResendSection',true);
   clearReview();
  };
  if($('customerResendRiskAck'))$('customerResendRiskAck').onchange=()=>{
   if($('customerResendPreview'))$('customerResendPreview').disabled=!$('customerResendRiskAck').checked||!context?.state?.manualResendEligible||!context?.state?.senderEnabled;
  };
  $('customerResendCode')?.addEventListener('input',()=>{resendDirty=true;clearReview();});
  $('customerResendCarrier')?.addEventListener('change',()=>{resendDirty=true;clearReview();});
  if($('customerResendForm'))$('customerResendForm').onsubmit=run(async(_,token)=>{
   clearReview();
   const st=context?.state;
   if(!st?.manualResendEligible||!st?.senderEnabled||!Array.isArray(st.manualResendBlockers)||!st.manualResendBlockers.length){
    message('O reenvio manual não está disponível para esta encomenda. Atualiza o estado.');focusNotice();return;
   }
   if(!$('customerResendRiskAck')?.checked){
    message('Confirma primeiro que compreendes o risco de email duplicado.');focusNotice();return;
   }
   const carrier=$('customerResendCarrier')?.value||'',code=($('customerResendCode')?.value||'').trim();
   if(!carrier){message('Escolhe a transportadora antes de continuar.');focusNotice();return;}
   if(!code){message('Introduz o código de seguimento antes de continuar.');focusNotice();return;}
   if(/^https?:\/\//i.test(code)){message('Introduz apenas o código de seguimento (sem link/URL).');focusNotice();return;}
   const prior=(st.messages||[]).filter(m=>['tracking','correction'].includes(m.kind)&&m.status==='accepted').at(-1);
   const kind=prior&&(prior.tracking?.carrier!==carrier||prior.tracking?.code!==code)?'correction':'tracking';
   try{
    await preview(kind,null,{duplicateRiskAcknowledged:true,sourceEventIds:st.manualResendBlockers,carrier,code});
   }catch(e){
    if(token!==generation||!context)return;
    message('Não foi possível abrir a revisão do reenvio. Nenhum email foi aprovado. '+(e.message||e));focusNotice();
   }
  });
  if($('customerTrackingForm'))$('customerTrackingForm').onsubmit=run(async(_,token)=>{clearReview();const blocked=(context.state.messages||[]).find(isActiveBlocker);if(blocked){message(['ambiguous','needs_review'].includes(blocked.status)?'O resultado anterior é incerto. Verifica no fornecedor antes de tentar outro envio.':'Já existe um envio em curso ou na fila. Atualiza o estado antes de continuar.');return;}const carrier=$('customerCarrier').value,code=$('customerCode').value.trim(),saved=context.state.tracking;if(!carrier){message('Escolhe a transportadora antes de continuar.');focusNotice();return;}if(/^https?:\/\//i.test(code)){message('Introduz apenas o código de seguimento (sem link/URL).');focusNotice();return;}let r=context.state;
   if(!saved||saved.carrier!==carrier||saved.code!==code){await call('record',{version:r.version,carrier,code});if(token!==generation||!context)return;trackingDirty=false;r=await refresh();if(!r||token!==generation||!context)return;try{await context.afterSave?.(r.order);}catch{}}
   if(token!==generation||!context)return;
   if(r.trackingPreviewEligible===false){message('Código guardado internamente. Nenhum e-mail foi enviado porque os valores desta encomenda precisam de revisão antes de gerar o PDF.');focusNotice();return;}
   const prior=(r.messages||[]).filter(m=>['tracking','correction'].includes(m.kind)&&m.status==='accepted').at(-1);
   if(prior&&JSON.stringify(prior.tracking)===JSON.stringify(r.tracking)){message('Este código já foi enviado ao serviço de e-mail. Atualiza o estado se precisares de verificar.');return;}
   try{await preview(prior?'correction':'tracking');}catch(e){if(token!==generation||!context)return;message('Código guardado, mas não foi possível abrir a revisão. Nenhum email foi aprovado. '+(e.message||e));focusNotice();}
  });
  async function preview(kind,delay,resendOverride){clearReview();if(context){context.trackedEventId=null;context.trackedStatus=null;context.trackedProviderId=null;context.trackedReason=null;context.trackedResult=null;context.pendingAckEventId=null;context.refreshWarning=false;}const token=revision,gen=generation,result=await call('preview',{version:context.state.version,kind,...(delay?{delay}:{}),...(resendOverride?{resendOverride}:{})});if(token!==revision||gen!==generation||!context)return;review=result;key=Array.from(crypto.getRandomValues(new Uint8Array(24)),x=>x.toString(16).padStart(2,'0')).join('');const p=review.payload,isResend=!!review.resendOverride;text('customerRecipient','De: '+p.from+' · Para: '+p.to.join(', ')+' · Responder a: '+p.reply_to);text('customerSubject',p.subject);text('customerText',p.text);const base='/management-api/orders/'+encodeURIComponent(context.id)+'/customer-email/previews/'+review.eventId;if($('customerHtml'))$('customerHtml').src=base+'/html';setHidden('customerPdfWrap',kind==='delay');if(kind!=='delay'&&$('customerPdf'))$('customerPdf').href=base+'/pdf';setHidden('customerReviewRiskBanner',!isResend);text('customerAckText',isResend?'Revi o destinatário, o código, o email e o PDF. Aceito o risco de email duplicado e aprovo este reenvio agora.':(kind==='delay'?'Confirmei a destinatária e o texto exato. Quero enviar este aviso agora.':'Revi o destinatário, o email e o PDF. Aprovo este envio.'));if($('customerApprove'))$('customerApprove').textContent=isResend?'Confirmar e reenviar agora':'Confirmar e enviar agora';setHidden('customerReview',false);message(isResend?'Revê o destinatário, o código, o email e o PDF antes de confirmar o reenvio. A revisão expira em 15 minutos.':(kind==='delay'?'Revê a destinatária e o texto exato antes de confirmar. A revisão expira em 15 minutos.':'Revê o email e o PDF exatos antes de aprovar. A revisão expira em 15 minutos.'));$('customerReview')?.scrollIntoView?.({block:'start'});}
  if($('customerPdf'))$('customerPdf').onclick=async event=>{
   event?.preventDefault();
   if(pdfBusy||!review||!context)return;
   const href=$('customerPdf').href;
   if(!href)return;
   pdfBusy=true;
   const token=generation,ref=context.state?.order?.id?.slice(-8).toUpperCase()||'encomenda';
   try{
    const fetcher=typeof context.fetchFile==='function'?context.fetchFile:(u=>fetch(u,{method:'GET',credentials:'same-origin',cache:'no-store'}));
    const res=await fetcher(href);
    if(token!==generation||!context)return;
    if(res.status===401){message('Sessão expirada. Entra novamente com o teu e-mail para continuar.');focusNotice();return;}
    if(res.status===410){message('A pré-visualização expirou. Clica novamente para gerar uma nova revisão.');focusNotice();return;}
    if(!res.ok){message('Não foi possível descarregar o PDF. Atualiza o estado e tenta novamente.');focusNotice();return;}
    const ct=(res.headers?.get?.('content-type')||'').toLowerCase();
    if(ct&&!ct.includes('application/pdf')){message('Não foi possível descarregar o PDF. Atualiza o estado e tenta novamente.');focusNotice();return;}
    const blob=await res.blob();
    if(token!==generation||!context)return;
    const cd=res.headers?.get?.('content-disposition')||'';
    const match=cd.match(/filename="([^"]+)"/i);
    const filename=match?match[1]:'Asheerah-Hair-'+ref+'.pdf';
    const objUrl=URL.createObjectURL(blob);
    const a=document.createElement('a');a.href=objUrl;a.download=filename;a.click();
    setTimeout(()=>URL.revokeObjectURL(objUrl),1000);
   }catch{
    if(token!==generation||!context)return;
    message('Não foi possível descarregar o PDF. Atualiza o estado e tenta novamente.');focusNotice();
   }finally{
    pdfBusy=false;
   }
  };
  if($('customerDelayForm'))$('customerDelayForm').onsubmit=run(async()=>{clearReview();if($('customerDelaySection')?.hidden)return;const blocked=(context.state.messages||[]).find(isActiveBlocker);if(blocked){message(['ambiguous','needs_review'].includes(blocked.status)?'O resultado anterior é incerto. Verifica no fornecedor antes de tentar outro envio.':'Já existe um envio em curso ou na fila. Atualiza o estado antes de continuar.');return;}const etaPreset=$('customerDelayEta').value,note=$('customerDelayNote').value;if(!['none','3_5_business_days','1_week','1_2_weeks'].includes(etaPreset)||note.length>300){message('Seleciona um prazo e limita a nota a 300 caracteres.');return;}await preview('delay',{etaPreset,note});});
  if($('customerTrackingPreview'))$('customerTrackingPreview').onclick=run(()=>preview('tracking'));
  if($('customerCorrection'))$('customerCorrection').onclick=run(()=>preview('correction'));
  if($('customerReceipt'))$('customerReceipt').onclick=run(()=>preview('receipt'));
  $('customerCode')?.addEventListener('input',()=>{trackingDirty=true;clearReview();});
  $('customerCarrier')?.addEventListener('change',()=>{trackingDirty=true;clearReview();});
  $('customerDelayEta')?.addEventListener('change',clearReview);
  $('customerDelayNote')?.addEventListener('input',clearReview);
  if($('customerAck'))$('customerAck').onchange=()=>{$('customerApprove').disabled=!$('customerAck').checked||!review||!context.state.senderEnabled};
  if($('customerApprove'))$('customerApprove').onclick=run(async(_,token)=>{
   if(!$('customerAck').checked||!review||!context.state.senderEnabled)return;
   const targetReview=review,reqKey=key;
   context.trackedEventId=targetReview.eventId;
   context.trackedStatus='approving';
   context.trackedProviderId=null;
   context.trackedReason=null;
   context.trackedResult=null;
   let r;
   try{
    const approveBody={eventId:targetReview.eventId,version:targetReview.version,digest:targetReview.digest,key:reqKey,acknowledged:true,...(targetReview.resendOverride?{duplicateRiskAcknowledged:true,sourceEventIds:(targetReview.resendOverride.sources||[]).map(s=>s.eventId)}:{})};
    r=await call('approve',approveBody);
   }catch(e){
    if(token!==generation||!context)return;
    context.trackedStatus='unknown_error';
    const msg=e?.message||String(e);
    if(e?.status===409&&/expirada/i.test(msg)){
     context.pendingAckEventId=null;
     message('A revisão expirou ou ficou desatualizada antes de aprovar. Atualiza o estado e cria uma nova revisão.');
    }else if(e?.status===409&&/suspenso|inativo/i.test(msg)){
     context.pendingAckEventId=null;
     message(msg);
    }else{
     context.pendingAckEventId=targetReview.eventId;
     renderMessages(context.state);
     message(msg+' O resultado pode ser incerto. Atualiza o estado antes de repetir.');
    }
    focusNotice();
    return;
   }
   if(token!==generation||!context)return;
   const eventId=r.eventId||targetReview.eventId;
   clearReview();
   if(targetReview.resendOverride){resendDirty=false;setHidden('customerResendSection',true);if($('customerResendRiskAck'))$('customerResendRiskAck').checked=false;if($('customerResendPreview'))$('customerResendPreview').disabled=true;}
   context.pendingAckEventId=null;
   context.trackedEventId=eventId;
   context.trackedResult=r;
   context.trackedStatus=r.status;
   context.trackedProviderId=r.providerId||null;
   context.trackedReason=r.reviewReason||null;
   context.refreshWarning=false;
   applyKnownEventResult(eventId,r);
   const summary=approveSummary(r);
   message(summary);
   focusNotice();
   if(['ambiguous','needs_review'].includes(r.status)&&$('customerSupportDetails'))$('customerSupportDetails').open=true;
   let state;
   try{
    state=await refresh();
   }catch{
    if(token!==generation||!context)return;
    context.refreshWarning=true;
    message(summary+' Não foi possível atualizar a vista agora; clica em «Atualizar estado».');
    focusNotice();
    return;
   }
   if(!state||token!==generation||!context)return;
   try{
    await context.afterSave?.(state.order);
   }catch{
    if(token!==generation||!context||context.trackedEventId!==eventId||review)return;
    context.refreshWarning=true;
    const latestTracked=(context.state?.messages||[]).find(m=>m.eventId===eventId)||(state.messages||[]).find(m=>m.eventId===eventId);
    const best=bestTrackedResult(bestTrackedResult(r,context.trackedResult),latestTracked);
    message(approveSummary(best)+' Não foi possível atualizar a lista de encomendas agora; clica em «Atualizar estado».');
    focusNotice();
   }
  });
  if($('customerRefresh'))$('customerRefresh').onclick=run(async()=>{stopPoll();await refresh();});
  if($('customerResolveForm'))$('customerResolveForm').onsubmit=run(async(_,token)=>{await call('resolve',{version:context.state.version,eventId:context.resolveId,outcome:$('customerOutcome').value,providerId:$('customerProviderId').value.trim(),evidence:$('customerEvidence').value.trim(),acknowledged:$('customerResolveAck').checked});if(token!==generation||!context)return;context.trackedEventId=null;context.trackedStatus=null;context.trackedProviderId=null;context.trackedReason=null;context.trackedResult=null;context.pendingAckEventId=null;context.refreshWarning=false;setHidden('customerResolve',true);clearReview();const r=await refresh();if(!r||token!==generation||!context)return;try{await context.afterSave?.(r.order);}catch{}if(token!==generation||!context)return;message('Resultado reconciliado e registado no histórico. Um novo envio exige nova revisão e aprovação.');focusNotice();});
 });
 return {open,reset};
})();
