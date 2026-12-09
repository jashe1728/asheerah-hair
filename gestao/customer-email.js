'use strict';
// Existing dashboard controller supplies its authenticated API and lock handling.
window.AHCustomerEmail=(()=>{
 const $=id=>document.getElementById(id);let context=null,generation=0,review=null,key=null,revision=0,pollTimer=null,pollCount=0;
 const ACTIVE=['queued','sending','retryable','ambiguous','needs_review'];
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
  lease_expired:'A reserva de envio expirou antes de concluir; verificar no fornecedor.'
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
 function statusLabel(m){
  if(m.status==='accepted')return m.providerId?'Enviado ao serviço de e-mail':'Aceite (sem identificador do fornecedor)';
  if(m.status==='draft')return 'Por aprovar (não enviado)';
  if(m.status==='queued')return 'Aprovado · na fila';
  if(m.status==='sending')return 'A enviar';
  if(m.status==='retryable')return 'Envio adiado · nova tentativa automática';
  if(m.status==='failed')return m.reviewReason?.startsWith('provider_')?'Rejeitado pelo serviço de e-mail':'Não enviado';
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
  if(r.status==='failed')return (r.reviewReason?.startsWith('provider_')?'Rejeitado pelo serviço de e-mail. ':'Não enviado. ')+(why||'');
  if(r.status==='needs_review'&&!wasAttempted(r))return 'Não enviado · requer revisão.'+(why?' '+why:'');
  if(r.status==='ambiguous'||r.status==='needs_review')return 'Não foi possível confirmar · pedir apoio.'+(why?' '+why:'')+' Verifica no fornecedor antes de tentar outro envio.';
  return statusLabel(r);
 }
 const text=(id,value)=>{const el=$(id);if(el)el.textContent=value;};
 const setHidden=(id,value)=>{const el=$(id);if(el)el.hidden=value;};
 function stopPoll(){if(pollTimer){clearTimeout(pollTimer);pollTimer=null;}pollCount=0;}
 function clearReview(){revision++;review=null;key=null;setHidden('customerReview',true);if($('customerHtmlDetails'))$('customerHtmlDetails').open=false;if($('customerAck'))$('customerAck').checked=false;if($('customerApprove'))$('customerApprove').disabled=true;$('customerHtml')?.removeAttribute('src');$('customerPdf')?.removeAttribute('href');text('customerText','');}
 function focusNotice(){const el=$('customerNotice');el?.scrollIntoView?.({block:'start'});el?.focus?.({preventScroll:true});}
 function reset(){stopPoll();generation++;context=null;clearReview();$('customerEmailDialog')?.close();for(const id of ['customerMessages','customerAudit','customerRecipient','customerNotice','customerSaved','customerSubject','customerHeading','customerSender','customerBlocker'])text(id,'');for(const id of ['customerCode','customerEvidence','customerProviderId','customerDelayNote']){const el=$(id);if(el)el.value='';}if($('customerDelayEta'))$('customerDelayEta').value='none';setHidden('customerBlocker',true);setHidden('customerResolve',true);if($('customerResolveAck'))$('customerResolveAck').checked=false;if($('customerSupportDetails'))$('customerSupportDetails').open=false;}
 function message(error){text('customerNotice',error?.message||String(error));}
 async function call(action,input){const token=generation,result=await context.api('orders/'+encodeURIComponent(context.id)+'/customer-email'+(action?'/'+action:''),input);if(token!==generation)throw Error('Sessão ou encomenda alterada.');return result;}
 function scheduleSendingPoll(){
  if(!context||pollCount>=2||typeof setTimeout!=='function')return;
  const token=generation;pollCount++;
  pollTimer=setTimeout(async()=>{pollTimer=null;if(token!==generation||!context)return;try{const s=await refresh();if(!s.messages.some(m=>m.status==='sending'))stopPoll();}catch{}},2500);
 }
 async function refresh(){
  const r=await call('');context.state=r;const delayMode=context.mode==='delay';
  text('customerHeading',(delayMode?'Avisar atraso · ':'')+'Encomenda #'+r.order.id.slice(-8).toUpperCase());
  text('customerSaved',r.tracking?r.tracking.carrier+' · '+r.tracking.code+' · '+r.tracking.url:'Ainda sem seguimento registado.');
  text('customerSender',r.senderEnabled?'Envio imediato após a tua aprovação final (com reenvio automático apenas se o serviço estiver temporariamente ocupado).':'Envio desativado. Não é possível aprovar nem enviar enquanto o serviço estiver inativo.');
  if($('customerCarrier'))$('customerCarrier').replaceChildren(...Object.keys(r.carriers||{}).map(c=>{const o=document.createElement('option');o.value=c;o.textContent=c;return o}));
  if(r.tracking&&$('customerCarrier')){$('customerCarrier').value=r.tracking.carrier;$('customerCode').value=r.tracking.code;}
  const o=r.order,p=r.operations,pickup=o.fulfillmentMethod==='pickup',shippingReady=!pickup&&['courier_accepted','delivered'].includes(p.stage);
  const blocker=r.messages.find(m=>ACTIVE.includes(m.status));
  setHidden('customerDelaySection',r.delayEligible!==true);
  if(blocker){
   const why=reasonText(blocker.reviewReason);
   const uncertain=['ambiguous','needs_review'].includes(blocker.status);
   text('customerBlocker',(uncertain?'Existe um envio anterior por confirmar nesta encomenda. Verifica o estado e os detalhes de suporte antes de tentar outro envio.':'Já existe um envio em curso ou na fila nesta encomenda. Aguarda ou atualiza o estado antes de continuar.')+(why?' '+why:''));
   setHidden('customerBlocker',false);
  }else if(delayMode&&r.delayEligible!==true){
   text('customerBlocker','Esta encomenda não permite enviar aviso de atraso no estado atual.');
   setHidden('customerBlocker',false);
  }else{
   text('customerBlocker','');setHidden('customerBlocker',true);
  }
  const raw=r.order.language,lang=typeof raw==='string'&&raw.length<=20?raw.trim().toLowerCase().split(/[-_]/)[0]:'pt',names={pt:'Português',en:'Inglês',es:'Espanhol',fr:'Francês',de:'Alemão',it:'Italiano'};
  text('customerDelayLanguage','Idioma do email: '+(Object.hasOwn(names,lang)?names[lang]:names.pt)+'. A nota opcional será enviada tal como escrita.');
  const last=r.messages.filter(m=>m.kind==='delay'&&m.status==='accepted').at(-1),at=last?.acceptedAt||last?.updatedAt||last?.createdAt;
  text('customerDelayLast',last?(last.providerId?'Último aviso enviado ao serviço de e-mail: '+(fmt(at)||'data indisponível')+' (ID: '+last.providerId+'). Entrega na caixa de entrada ainda não confirmada.':'Último aviso registado como aceite (sem identificador do fornecedor): '+(fmt(at)||'data indisponível')+'. Entrega na caixa de entrada ainda não confirmada.'):'Ainda sem aviso de atraso enviado.');
  setHidden('customerTrackingSection',delayMode);
  setHidden('customerTrackingForm',delayMode||!shippingReady);
  setHidden('customerTrackingPreview',true);setHidden('customerCorrection',true);
  if(!shippingReady)text('customerSaved',pickup?(r.delayEligible===true?'Recolha na loja: podes avisar a cliente de um atraso na chegada à loja. Não é necessário código de transportadora.':'A recolha segue o seu fluxo próprio, sem código de transportadora.'):'O seguimento fica disponível após confirmar a entrega à transportadora.');
  if(!r.tracking&&$('customerCode'))$('customerCode').value=r.operations.tracking||'';
  setHidden('customerReceipt',delayMode||!r.receiptAvailable||r.order.method!=='manual_dashboard'||!!r.operations.paidEmail&&r.operations.paidEmail.status!=='dashboard_owned'||r.messages.some(m=>m.kind==='receipt'&&m.status==='accepted'));
  setHidden('customerReviewHeading',delayMode);
  if($('customerMessages'))$('customerMessages').replaceChildren(...r.messages.slice().reverse().map(m=>{
   const box=document.createElement('div');box.className='customer-msg';
   const title=document.createElement('p');
   const kindLabel=m.kind==='receipt'?'Resumo':m.kind==='delay'?'Aviso de atraso':m.kind==='correction'?'Correção':'Seguimento';
   title.textContent=kindLabel+' · '+statusLabel(m);
   box.append(title);
   const metaParts=[];
   const when=fmt(m.acceptedAt||m.approvedAt||m.createdAt);if(when)metaParts.push(when);
   if(m.kind==='delay'&&m.tracking){const eta=ETA_LABELS[m.tracking.etaPreset];if(eta)metaParts.push(eta);if(m.tracking.note)metaParts.push('Nota: '+m.tracking.note);}
   if(['tracking','correction'].includes(m.kind)&&m.tracking?.code)metaParts.push(m.tracking.carrier+' · '+m.tracking.code);
   if(m.status==='accepted'&&m.providerId)metaParts.push('ID: '+m.providerId+' · Entrega na caixa de entrada ainda não confirmada.');
   const why=reasonText(m.reviewReason);if(why)metaParts.push(why);
   if(m.status==='retryable'&&m.nextAttemptAt){const nextAt=fmt(m.nextAttemptAt);if(nextAt)metaParts.push('Nova tentativa após '+nextAt);}
   if(metaParts.length){const meta=document.createElement('p');meta.className='customer-msg-meta';meta.textContent=metaParts.join(' · ');box.append(meta);}
   const details=document.createElement('details'),summary=document.createElement('summary'),info=document.createElement('p');
   summary.textContent='Detalhes técnicos (suporte)';
   info.textContent='Referência de envio: '+m.eventId+' · Chave: dashboard-customer/'+m.eventId+(m.providerId?' · ID do fornecedor: '+m.providerId:'');
   details.append(summary,info);
   if(ACTIVE.includes(m.status)){
    const b=document.createElement('button');b.type='button';b.className='button subtle';
    b.textContent=m.status==='queued'?'Cancelar envio pendente':'Reconciliar após verificar o fornecedor';
    b.onclick=()=>{
     context.resolveId=m.eventId;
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
  if($('customerAudit'))$('customerAudit').replaceChildren(...r.audit.slice(-30).reverse().map(e=>{const li=document.createElement('li');li.textContent=fmt(e.at)+' · '+e.action+' · '+e.by+(e.evidence?' · '+e.evidence:'');return li}));
  if(review&&(r.messages.find(m=>m.eventId===review.eventId)?.status!=='draft'||r.version!==review.version||Date.now()>=review.expiresAt))clearReview();
  if(review&&$('customerApprove'))$('customerApprove').disabled=!$('customerAck').checked||!r.senderEnabled;
  if(context.trackedEventId&&!review){
   const tracked=r.messages.find(m=>m.eventId===context.trackedEventId);
   if(tracked&&(tracked.status!==context.trackedStatus||tracked.providerId!==context.trackedProviderId||tracked.reviewReason!==context.trackedReason)){
    context.trackedStatus=tracked.status;context.trackedProviderId=tracked.providerId;context.trackedReason=tracked.reviewReason;
    message(approveSummary(tracked));
    focusNotice();
    if(['ambiguous','needs_review'].includes(tracked.status)&&$('customerSupportDetails'))$('customerSupportDetails').open=true;
   }
  }
  if(r.messages.some(m=>m.status==='sending'))scheduleSendingPoll();
  return r;
 }
 async function open(order,{api,afterSave,mode}={}){reset();context={id:order.id,api,afterSave,mode:mode==='delay'?'delay':'all'};$('customerEmailDialog')?.showModal();message('A carregar…');try{const s=await refresh();message(context.mode==='delay'?(s.delayEligible?'Escolhe a previsão e revê o aviso antes de confirmar o envio.':'Consulta abaixo o estado desta encomenda.'):'Escolhe a comunicação e revê o email antes de aprovar.');}catch(e){message(e)}}
 const run=fn=>async event=>{event?.preventDefault();const button=event?.submitter||event?.currentTarget;if(button?.tagName==='BUTTON')button.disabled=true;try{await fn()}catch(e){message(e)}finally{if(button?.tagName==='BUTTON'&&button.id!=='customerApprove')button.disabled=false;}};
 document.addEventListener('DOMContentLoaded',()=>{
  if($('customerClose'))$('customerClose').onclick=reset;
  $('customerEmailDialog')?.addEventListener('cancel',reset);
  if($('customerTrackingForm'))$('customerTrackingForm').onsubmit=run(async()=>{clearReview();const blocked=context.state.messages.find(m=>ACTIVE.includes(m.status));if(blocked){message(['ambiguous','needs_review'].includes(blocked.status)?'O resultado anterior é incerto. Verifica no fornecedor antes de tentar outro envio.':'Já existe um envio em curso ou na fila. Atualiza o estado antes de continuar.');return;}const carrier=$('customerCarrier').value,code=$('customerCode').value.trim(),saved=context.state.tracking;let r=context.state;
   if(!saved||saved.carrier!==carrier||saved.code!==code){await call('record',{version:r.version,carrier,code});r=await refresh();await context.afterSave?.(r.order);}
   const prior=r.messages.filter(m=>['tracking','correction'].includes(m.kind)&&m.status==='accepted').at(-1);
   if(prior&&JSON.stringify(prior.tracking)===JSON.stringify(r.tracking)){message('Este código já foi enviado ao serviço de e-mail. Atualiza o estado se precisares de verificar.');return;}
   try{await preview(prior?'correction':'tracking');}catch(e){message('Código guardado, mas não foi possível abrir a revisão. Nenhum email foi aprovado. '+(e.message||e));}
  });
  async function preview(kind,delay){clearReview();if(context){context.trackedEventId=null;context.trackedStatus=null;}const token=revision,result=await call('preview',{version:context.state.version,kind,...(delay?{delay}:{})});if(token!==revision)return;review=result;key=Array.from(crypto.getRandomValues(new Uint8Array(24)),x=>x.toString(16).padStart(2,'0')).join('');const p=review.payload;text('customerRecipient','De: '+p.from+' · Para: '+p.to.join(', ')+' · Responder a: '+p.reply_to);text('customerSubject',p.subject);text('customerText',p.text);const base='/management-api/orders/'+encodeURIComponent(context.id)+'/customer-email/previews/'+review.eventId;if($('customerHtml'))$('customerHtml').src=base+'/html';setHidden('customerPdfWrap',kind==='delay');if(kind!=='delay'&&$('customerPdf'))$('customerPdf').href=base+'/pdf';text('customerAckText',kind==='delay'?'Confirmei a destinatária e o texto exato. Quero enviar este aviso agora.':'Revi o destinatário, o email e o PDF. Aprovo este envio.');setHidden('customerReview',false);message(kind==='delay'?'Revê a destinatária e o texto exato antes de confirmar. A revisão expira em 15 minutos.':'Revê o email e o PDF exatos antes de aprovar. A revisão expira em 15 minutos.');$('customerReview')?.scrollIntoView?.({block:'start'});}
  if($('customerDelayForm'))$('customerDelayForm').onsubmit=run(async()=>{clearReview();if($('customerDelaySection')?.hidden)return;const blocked=context.state.messages.find(m=>ACTIVE.includes(m.status));if(blocked){message(['ambiguous','needs_review'].includes(blocked.status)?'O resultado anterior é incerto. Verifica no fornecedor antes de tentar outro envio.':'Já existe um envio em curso ou na fila. Atualiza o estado antes de continuar.');return;}const etaPreset=$('customerDelayEta').value,note=$('customerDelayNote').value;if(!['none','3_5_business_days','1_week','1_2_weeks'].includes(etaPreset)||note.length>300){message('Seleciona um prazo e limita a nota a 300 caracteres.');return;}await preview('delay',{etaPreset,note});});
  if($('customerTrackingPreview'))$('customerTrackingPreview').onclick=run(()=>preview('tracking'));
  if($('customerCorrection'))$('customerCorrection').onclick=run(()=>preview('correction'));
  if($('customerReceipt'))$('customerReceipt').onclick=run(()=>preview('receipt'));
  $('customerCode')?.addEventListener('input',clearReview);$('customerCarrier')?.addEventListener('change',clearReview);$('customerDelayEta')?.addEventListener('change',clearReview);$('customerDelayNote')?.addEventListener('input',clearReview);
  if($('customerAck'))$('customerAck').onchange=()=>{$('customerApprove').disabled=!$('customerAck').checked||!review||!context.state.senderEnabled};
  if($('customerApprove'))$('customerApprove').onclick=run(async()=>{if(!$('customerAck').checked||!review||!context.state.senderEnabled)return;try{const r=await call('approve',{eventId:review.eventId,version:review.version,digest:review.digest,key,acknowledged:true});const eventId=r.eventId||review.eventId;clearReview();context.trackedEventId=eventId;context.trackedStatus=r.status;context.trackedProviderId=r.providerId;context.trackedReason=r.reviewReason;message(approveSummary(r));focusNotice();if(['ambiguous','needs_review'].includes(r.status)&&$('customerSupportDetails'))$('customerSupportDetails').open=true;const state=await refresh();await context.afterSave?.(state.order);}catch(e){message((e?.message||e)+' O resultado pode ser incerto. Atualiza o estado antes de repetir.');focusNotice();}});
  if($('customerRefresh'))$('customerRefresh').onclick=run(async()=>{stopPoll();await refresh();});
  if($('customerResolveForm'))$('customerResolveForm').onsubmit=run(async()=>{await call('resolve',{version:context.state.version,eventId:context.resolveId,outcome:$('customerOutcome').value,providerId:$('customerProviderId').value.trim(),evidence:$('customerEvidence').value.trim(),acknowledged:$('customerResolveAck').checked});setHidden('customerResolve',true);clearReview();const r=await refresh();await context.afterSave?.(r.order);message('Resultado reconciliado e registado no histórico. Um novo envio exige nova revisão e aprovação.');});
 });
 return {open,reset};
})();
