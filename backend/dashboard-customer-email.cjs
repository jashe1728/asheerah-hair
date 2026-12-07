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
  const details=[`${c.reference}: ${ref}`,...(eta?[`${d.estimate} ${eta}`]:[]),...(note?[`${d.note}: ${note}`]:[])];
  const greeting=`${c.greeting} ${order.customer.name}.`,reassurance=`${d.reassurance} ${REPLY}.`;
  const text=[greeting,d.intro,...details,d.closing,reassurance,c.signoff,d.careFooter].join('\n\n');
  const paragraph=p=>'<p style="line-height:1.6;white-space:pre-wrap">'+esc(p)+'</p>';
  const html='<div lang="'+c.lang+'" style="background:#faf5e8;color:#382119;padding:32px;font:16px Georgia,serif;overflow-wrap:anywhere"><div style="max-width:600px;margin:auto;background:#fffdf8;padding:32px;border:1px solid #d8c7a8"><img src="cid:asheerah-logo" width="112" height="100" alt="Asheerah Hair" style="display:block;object-fit:contain"><p style="font-family:Georgia,Times,serif;font-style:italic;font-size:30px">Asheerah Hair</p><p style="font:12px Arial,sans-serif;letter-spacing:2px;text-transform:uppercase">'+esc(d.eyebrow)+'</p><h1 style="font-style:italic;font-weight:400;font-size:34px;line-height:1.2">'+esc(d.heading)+'</h1><div style="height:1px;background:#d8c7a8;margin:24px 0"></div>'+paragraph(greeting)+paragraph(d.intro)+'<div data-delay-details style="border:1px solid #d8c7a8;padding:16px">'+details.map(paragraph).join('')+'</div>'+[d.closing,reassurance,c.signoff].map(paragraph).join('')+'<p style="border-top:1px solid #d8c7a8;padding-top:20px">'+esc(d.careFooter)+'</p></div></div>';
  return {from:FROM,to:[order.customer.email],reply_to:REPLY,subject:d.subject+' '+ref+' | Asheerah Hair',text,html,attachments:[{filename:'asheerah-logo.png',content:brand.png,content_type:'image/png',content_id:'asheerah-logo'}]};
 }
 const text=[`${c.greeting} ${order.customer.name}.`,intro,`${c.reference}: ${ref}`,...(tracking?[`${c.carrier}: ${tracking.carrier}`,`${c.code}: ${tracking.code}`,tracking.url,c.instruction]:[]),c.attachment,c.signoff].join('\n');
 const pdf=await makeCustomerPdf(order,tracking,kind==='correction');
 return {from:FROM,to:[order.customer.email],reply_to:REPLY,subject:c[kind+'Subject']+' '+ref+' | Asheerah Hair',text,html:'<div lang="'+c.lang+'" style="background:#faf5e8;color:#382119;padding:32px;font:16px Georgia,serif;overflow-wrap:anywhere"><img src="cid:asheerah-logo" width="112" height="100" alt="Asheerah Hair" style="display:block;object-fit:contain"><h1 style="font-family:Georgia,Times,serif;font-style:italic;font-weight:400;font-size:34px;line-height:1.2">Asheerah Hair</h1>'+text.split('\n').map(s=>'<p>'+esc(s)+'</p>').join('')+'</div>',attachments:[{filename:'Asheerah-Hair-'+ref.slice(1)+'.pdf',content:pdf.toString('base64')},{filename:'asheerah-logo.png',content:brand.png,content_type:'image/png',content_id:'asheerah-logo'}]};
}
module.exports={render};
