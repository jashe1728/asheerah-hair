'use strict';
const {makeCustomerPdf}=require('./dashboard-customer-pdf.cjs');
const {copy,reference}=require('./dashboard-customer-i18n.cjs');
const brand=require('./dashboard-brand-assets.json');
const {FROM,REPLY}=require('./order-email.cjs');
const esc=s=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function render(order,tracking,kind,delay){
 const c=copy(order.language),ref=reference(order.id),intro=c[kind+'Intro'];
 if(kind==='delay'){
  const d=c.delay, preset=delay?.etaPreset, eta=Object.hasOwn(d.eta,preset)?d.eta[preset]:null;
  const note=typeof delay?.note==='string'?delay.note:'';
  const t=require('./order-email-i18n.cjs').translator(c.lang),SITE='https://asheerahhair.com';
  const details=[`${t('Encomenda')} ${ref}`,...(eta?[`${d.estimate} ${eta}`]:[]),...(note?[`${d.note}: ${note}`]:[])];
  const greeting=`${c.greeting} ${order.customer.name}.`,reassurance=`${d.reassurance} ${REPLY}.`;
  const text=[greeting,d.intro,...details,d.closing,reassurance,`${t('Com carinho,')}\n${t('A equipa Asheerah Hair')}`,d.careFooter].join('\n\n');
  const rawDate=typeof order.createdAt==='string'?order.createdAt.slice(0,10):'',parsedDate=Date.parse(rawDate);
  const date=/^\d{4}-\d{2}-\d{2}$/.test(rawDate) && Number.isFinite(parsedDate) && new Date(parsedDate).toISOString().slice(0,10)===rawDate && Number.isFinite(Date.parse(order.createdAt))?rawDate:'';
  const optional=details.slice(1),paragraph=p=>'<p style="font-size:14px;line-height:1.7;white-space:pre-wrap;overflow-wrap:anywhere">'+esc(p)+'</p>';
  const html=`<div lang="${c.lang}" style="margin:0;background:#eee4d6;color:#503522;font-family:Arial,Helvetica,sans-serif"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="600" cellspacing="0" cellpadding="0" style="width:100%;max-width:600px;background:#fffcf6;border:1px solid #dfceb8;border-radius:18px;overflow:hidden">
<tr><td align="center" bgcolor="#f8efdf" style="padding:28px 24px 24px;border-top:6px solid #503522"><img src="cid:asheerah-logo" alt="Asheerah Hair" width="120" style="display:block;width:120px;height:auto;margin:0 auto 14px"><p style="margin:0;color:#8b6b48;font-size:10px;letter-spacing:3px">${esc(t('UM CUIDADO ESPECIAL, SÓ PARA SI'))}</p></td></tr>
<tr><td style="padding:30px 28px 8px"><h1 style="font-family:Georgia,serif;font-size:32px;line-height:1.2;font-weight:400;text-align:center;margin:0 0 24px;color:#503522">${esc(d.heading)}</h1><p style="font-size:16px;line-height:1.8;margin-bottom:8px">${esc(greeting)}</p><p style="font-size:15px;line-height:1.85;margin-top:0">${esc(d.intro)}</p><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:24px 0"><tr><td bgcolor="#503522" style="padding:16px 18px;color:#fff6e8;border-radius:10px"><strong style="font-size:14px">${esc(d.status)}</strong><br><span style="font-size:11px;line-height:1.8;overflow-wrap:anywhere">${esc(t('Encomenda'))} ${esc(ref)}${date?'<br>'+esc(date):''}</span></td></tr></table>${optional.length?'<div data-delay-details style="padding:16px;background:#f8efdf;border-radius:10px;line-height:1.7;font-size:14px;color:#503522">'+optional.map(paragraph).join('')+'</div>':''}${paragraph(d.closing)}${paragraph(reassurance)}<table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin:26px auto"><tr><td bgcolor="#503522" style="border-radius:24px"><a href="${SITE}/pages/contact.html" style="display:inline-block;padding:15px 28px;color:#fff6e8;text-decoration:none;font-size:14px;font-weight:bold">${esc(t('Estamos aqui para si'))}</a></td></tr></table><p style="font-family:Georgia,serif;font-size:20px;line-height:1.6;text-align:center;margin:28px 0">${esc(t('Com carinho,'))}<br><span style="font-size:17px">${esc(t('A equipa Asheerah Hair'))}</span></p></td></tr>
<tr><td align="center" bgcolor="#503522" style="padding:24px;color:#f8efdf;font-size:12px;line-height:1.9"><span style="letter-spacing:1px">BECAUSE YOU DESERVE THE BEST</span><br>${esc(t('Pode responder a este email para'))}<br><a href="mailto:${REPLY}" style="color:#f8efdf">${REPLY}</a><br><a href="${SITE}" style="color:#e6cda8">${esc(t('Visite a nossa loja'))}</a></td></tr></table></td></tr></table></div>`;
  return {from:FROM,to:[order.customer.email],reply_to:REPLY,subject:d.subject+' '+ref+' | Asheerah Hair',text,html,attachments:[{filename:'asheerah-logo.png',content:brand.png,content_type:'image/png',content_id:'asheerah-logo'}]};
 }
 const text=[`${c.greeting} ${order.customer.name}.`,intro,`${c.reference}: ${ref}`,...(tracking?[`${c.carrier}: ${tracking.carrier}`,`${c.code}: ${tracking.code}`,tracking.url,c.instruction]:[]),c.attachment,c.signoff].join('\n');
 const pdf=await makeCustomerPdf(order,tracking,kind==='correction');
 return {from:FROM,to:[order.customer.email],reply_to:REPLY,subject:c[kind+'Subject']+' '+ref+' | Asheerah Hair',text,html:'<div lang="'+c.lang+'" style="background:#faf5e8;color:#382119;padding:32px;font:16px Georgia,serif;overflow-wrap:anywhere"><img src="cid:asheerah-logo" width="112" height="100" alt="Asheerah Hair" style="display:block;object-fit:contain"><h1 style="font-family:Georgia,Times,serif;font-style:italic;font-weight:400;font-size:34px;line-height:1.2">Asheerah Hair</h1>'+text.split('\n').map(s=>'<p>'+esc(s)+'</p>').join('')+'</div>',attachments:[{filename:'Asheerah-Hair-'+ref.slice(1)+'.pdf',content:pdf.toString('base64')},{filename:'asheerah-logo.png',content:brand.png,content_type:'image/png',content_id:'asheerah-logo'}]};
}
module.exports={render};
