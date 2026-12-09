'use strict';
// Dashboard-only document. Shared checkout/email renderers are deliberately untouched.
const {PDFDocument,StandardFonts}=require('./dashboard-pdf-writer.cjs');
const {copy,reference,options,formatter}=require('./dashboard-customer-i18n.cjs');
const {validateAmounts}=require('./dashboard-customer-amounts.cjs');
const glyphs=require('./order-pdf-template.json').glyphs;
const COLORS={carob:[.314,.208,.133],gold:[.49,.38,.29],ivory:[1,.989,.965],cream:[.975,.941,.878],white:[1,.975,.93]};
async function makeCustomerPdf(order,tracking,correction=false){
 validateAmounts(order);
 const c=copy(order.language),ref=reference(order.id);
 const doc=await PDFDocument.load(),regular=await doc.embedFont(StandardFonts.Helvetica),bold=await doc.embedFont(StandardFonts.HelveticaBold),editorial=await doc.embedFont(StandardFonts.TimesItalic);
 doc.setTitle('Asheerah Hair '+ref);
 let page,y,pageNumber=0;
 const clean=s=>{const text=String(s??'').normalize('NFC').replace(/[\r\n\t\u00a0\u202f]/g,' ').replace(/″/g,'"').replace(/′/g,"'").replace(/−/g,'-');if(Array.from(text).some(c=>!glyphs[c]))throw Object.assign(Error('O PDF não suporta um dos caracteres nos dados desta encomenda. Nenhum novo envio foi aprovado nesta revisão.'),{status:422});return text;};
 const start=()=>{page=doc.addPage();pageNumber++;y=680;page.drawRectangle({x:0,y:0,width:595.28,height:841.89,color:COLORS.ivory});page.drawRectangle({x:0,y:824,width:595.28,height:18,color:COLORS.carob});page.drawRectangle({x:0,y:707,width:595.28,height:117,color:COLORS.cream});page.drawLogo({x:252.64,y:728,width:90});page.drawText('BECAUSE YOU DESERVE THE BEST',{x:201,y:715,size:8,font:regular,color:COLORS.gold});page.drawRectangle({x:36,y:47,width:523,height:1,color:COLORS.gold});page.drawText(c.footer,{x:36,y:30,size:9,font:regular,color:COLORS.carob});page.drawText(String(pageNumber),{x:547,y:30,size:9,font:regular,color:COLORS.gold});};
 // The lightweight writer starts with one page; use it for the first page.
 const add=doc.addPage.bind(doc);let first=true;doc.addPage=()=>{if(first){first=false;return doc.getPage(0)}return add()};
 start();
 const wrap=(value,size,font,maxWidth=515)=>{const lines=[];let current='';for(const word of clean(value).split(/\s+/)){if(current&&font.widthOfTextAtSize(current+' '+word,size)>maxWidth){lines.push(current);current='';}for(const ch of (current?' ':'')+word){if(current&&font.widthOfTextAtSize(current+ch,size)>maxWidth){lines.push(current);current='';}current+=ch;}}if(current)lines.push(current);return lines;};
 const line=(text,size=11,strong=false)=>{const font=strong?bold:regular;for(const textLine of wrap(text,size,font)){if(y<65)start();page.drawText(textLine,{x:36,y,size,font,color:COLORS.carob});y-=size+9;}y-=3;};
 const height=(text,size=11,strong=false)=>wrap(text,size,strong?bold:regular).length*(size+9)+3;
 const keepTogether=needed=>{if(needed<585&&y-needed<65)start();};
 const highlight=(value,size=12)=>{for(const textLine of wrap(value,size,bold,499)){if(y<75)start();page.drawRectangle({x:36,y:y-6,width:523,height:size+12,color:COLORS.cream});page.drawText(textLine,{x:48,y,size,font:bold,color:COLORS.carob});y-=size+12;}y-=3;};
 const heading=correction?c.correctedHeading:c.heading, headingLines=wrap(heading,20,bold), headingHeight=headingLines.length*29+12;
 keepTogether(headingHeight);page.drawRectangle({x:36,y:y-headingHeight+20,width:523,height:headingHeight,color:COLORS.carob});
 for(const headingLine of headingLines){page.drawText(headingLine,{x:48,y,size:20,font:bold,color:COLORS.white});y-=29;}y-=12;
 line(c.reference+': '+ref);line(c.greeting+' '+order.customer.name+'.');
 line(correction?c.correctionIntro:c.receiptIntro);y-=12;
 for(const item of order.items){const title=item.qty+' x '+item.title,variant=options(item);keepTogether(height(title,13,true)+height(variant));line(title,13,true);line(variant);}
 const money=n=>formatter(order.language).format(n/100);
 line(c.subtotal+': '+money(order.subtotalCents));line(c.discount+': '+money(order.discountCents||0));line(c.shipping+': '+money(order.shippingCents||0));y-=7;highlight(c.total+': '+money(order.totalCents),16);y-=12;
 line(order.fulfillmentMethod==='pickup'?c.pickup+': '+(order.fulfillmentAddress||'Midana Beauty, Amadora'):c.delivery+': '+(order.fulfillmentAddress||[order.customer.address,order.customer.postalCode,order.customer.city,order.customer.country].filter(Boolean).join(', ')));
 if(tracking){const code=tracking.carrier+' | '+c.code+': '+tracking.code,instruction=c.instruction;y-=7;keepTogether(height(c.tracking,10,true)+height(code,14,true)+height(tracking.url,10)+height(instruction)+8);highlight(c.tracking,10);highlight(code,14);line(tracking.url,10);line(instruction);}
 return Buffer.from(await doc.save());
}
module.exports={makeCustomerPdf,COLORS};
