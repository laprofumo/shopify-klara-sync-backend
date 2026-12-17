import {readFileSync,writeFileSync,renameSync,mkdirSync,statSync,existsSync,unlinkSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {AppError,validDate} from './model.js';
const API='https://api.klara.ch';
const err=message=>new AppError(422,message);
const digest=b=>createHash('sha256').update(b).digest('hex');
const money=n=>(n/100).toFixed(2);
const safeText=s=>String(s).normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/[^\x20-\x7e]/g,'?').replace(/[\\()]/g,'\\$&');
function atomic(path,contents){const tmp=path+'.'+randomUUID()+'.tmp';try{writeFileSync(tmp,contents,{mode:0o600,flag:'wx',flush:true});renameSync(tmp,path);}finally{if(existsSync(tmp))unlinkSync(tmp);}}
export function receiptPdf(draft){
  validDate(draft.date);
  if(!/^[a-f0-9]{64}$/.test(draft.digest||'')||!draft.orders?.length||draft.orders.reduce((n,o)=>n+o.gross,0)!==draft.summary.gross||draft.orders.reduce((n,o)=>n+o.vat,0)!==draft.summary.vat)throw err('Belegdaten stimmen nicht mit dem Tagesabschluss überein.');
  const pages=[];const pdfText=(x,y,size,s,bold=false)=>`BT /${bold?'F2':'F1'} ${size} Tf ${x} ${y} Td (${safeText(s)}) Tj ET\n`;
  const count=Math.ceil(draft.orders.length/12);
  for(let i=0;i<count;i++){
    let p='0.08 0.22 0.19 rg\n'+pdfText(42,790,11,'LA PROFUMOTECA GMBH',true)+pdfText(42,756,23,'Shopify-Tagesabschluss',true)+pdfText(42,733,11,'Sammelbeleg aus Shopify-Bestell- und Zahlungsdaten')+pdfText(42,706,13,'Datum: '+draft.date+'  |  CHF '+money(draft.summary.gross),true)+pdfText(42,680,10,'Bestellung / Zahlung',true)+pdfText(320,680,10,'Brutto',true)+pdfText(400,680,10,'Netto',true)+pdfText(485,680,10,'MWST',true);
    let y=656;
    for(const o of draft.orders.slice(i*12,(i+1)*12)){
      p+=pdfText(42,y,11,o.name,true)+pdfText(320,y,10,money(o.gross))+pdfText(400,y,10,money(o.gross-o.vat))+pdfText(485,y,10,money(o.vat));
      p+=pdfText(42,y-14,8,'Bestell-ID '+o.id+' | Transaktion '+o.paymentId+' | '+o.gateway);
      y-=42;
    }
    const totalY=Math.max(129,y-10);
    p+=pdfText(42,totalY,11,'Gesamttag: Brutto CHF '+money(draft.summary.gross)+' | Netto CHF '+money(draft.summary.gross-draft.summary.vat)+' | MWST CHF '+money(draft.summary.vat),true);
    p+=pdfText(42,totalY-19,9,'Standard-MWST 8.1%, pro Bestellung gerundet. Nur Online-Shop. Keine Kundenrechnung.');
    p+=pdfText(42,totalY-38,9,'Quelle: Shopify Admin API, erfolgreiche Zahlungstransaktionen. Beleg-ID: '+draft.date);
    p+=pdfText(42,72,8,'Pruefsumme: '+draft.digest)+pdfText(42,53,9,'Seite '+(i+1)+' / '+count);
    pages.push(p);
  }
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>'];
  const refs=[];
  for(const content of pages){const page=objects.length+1,stream=page+1;refs.push(page+' 0 R');objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${stream} 0 R >>`,`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`);}
  objects[1]=`<< /Type /Pages /Kids [${refs.join(' ')}] /Count ${refs.length} >>`;
  let result='%PDF-1.4\n',offsets=[0];
  for(let i=0;i<objects.length;i++){offsets.push(Buffer.byteLength(result));result+=`${i+1} 0 obj\n${objects[i]}\nendobj\n`;}
  const xref=Buffer.byteLength(result);result+=`xref\n0 ${offsets.length}\n0000000000 65535 f \n`+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(result);
}
export function documentClient(env=process.env,fetcher=fetch){
  const path=env.KLARA_TOKEN_FILE,dir=env.KLARA_RECEIPT_DIR;
  const configured=!!(path&&dir&&existsSync(path));
  let pending=null;
  async function request(path,options){let res;try{res=await fetcher(API+path,{...options,redirect:'error',signal:AbortSignal.timeout(30000)});}catch{throw err('Klara-Belegservice nicht erreichbar. Kein automatischer erneuter Upload.');}if(!res.ok)throw err('Klara-Belegservice: HTTP '+res.status+'.');return res;}
  function load(){if(!configured)throw err('Klara-Token fehlt. Belegupload und Buchung gesperrt.');try{const st=statSync(path);if(st.mode&0o077)throw Error();const t=JSON.parse(readFileSync(path));if(!/^\d+$/.test(String(t.companyId))||!t.refreshToken||!t.tenantId||!t.accessToken)throw Error();return t;}catch{throw err('Klara-Token-Datei ist ungültig oder nicht geschützt.');}}
  async function refresh(force=false){
    if(pending)return pending;
    pending=(async()=>{const t=load();if(!force&&t.expiresAt>Date.now()+120000)return t;if(t.refreshExpiresAt&&t.refreshExpiresAt<=Date.now())throw err('Klara-Refresh-Token abgelaufen. Erneute Anmeldung erforderlich.');
      const res=await request('/core/latest/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',refresh_token:t.refreshToken})});const j=await res.json();
      if(!j.access_token||!(Number(j.expires_in)>0)||!j.refreshToken||!(Number(j.refresh_expires_in)>0))throw err('Klara lieferte keine vollständige Token-Erneuerung.');
      const next={...t,accessToken:j.access_token,refreshToken:j.refreshToken,expiresAt:Date.now()+Number(j.expires_in)*1000,refreshExpiresAt:Date.now()+Number(j.refresh_expires_in)*1000};atomic(path,JSON.stringify(next));return next;})();
    try{return await pending;}finally{pending=null;}
  }
  async function upload(draft,store){
    const pdf=receiptPdf(draft),sha=digest(pdf);mkdirSync(dir,{recursive:true,mode:0o700});
    const filename='Shopify-'+draft.date+'-'+draft.digest.slice(0,12)+'.pdf',local=join(dir,filename);
    if(existsSync(local)){if(digest(readFileSync(local))!==sha)throw err('Belegdatei hat sich geändert.');}else writeFileSync(local,pdf,{mode:0o600,flag:'wx',flush:true});
    const previous=store.setting('receipt:'+draft.date);if(previous){const old=JSON.parse(previous);if(old.sha===sha&&old.digest===draft.digest&&old.documentId)return old.documentId;throw err('Vorheriger Upload nicht eindeutig. Bitte Klara-Dokumente prüfen.');}
    const t=await refresh();
    const key=readFileSync(env.KLARA_API_KEY_FILE,'utf8').trim();
    const [a,b]=await Promise.all([request('/core/v1/accounting/companies/current',{headers:{'X-API-KEY':key}}),request('/core/v1/accounting/companies/current',{headers:{Authorization:'Bearer '+t.accessToken}})]);
    const [ka,ba]=await Promise.all([a.json(),b.json()]);
    const companyUri='/luz_compensation/api/'+t.tenantId+'/companies/'+t.companyId;
    if(ka.companyUri!==companyUri||ba.companyUri!==companyUri)throw err('Klara-Token gehört nicht zur Buchhaltungsfirma.');
    // Record before external write; ambiguous uploads may never be repeated automatically.
    store.setSetting('receipt:'+draft.date,JSON.stringify({sha,digest:draft.digest,state:'uploading',filename}));
    const form=new FormData();form.append('category','LIABILITY_UPLOAD');form.append('file',new Blob([pdf],{type:'application/pdf'}),filename);
    const res=await request('/core/latest/companies/'+t.companyId+'/documents',{method:'POST',headers:{Authorization:'Bearer '+t.accessToken},body:form});const j=await res.json();
    if(typeof j.documentId!=='string'||!/^[A-Za-z0-9._:/-]{1,512}$/.test(j.documentId))throw err('Upload ohne eindeutige Beleg-ID. Keine Buchung.');
    store.setSetting('receipt:'+draft.date,JSON.stringify({sha,digest:draft.digest,state:'uploaded',filename,documentId:j.documentId}));store.log(draft.date,'receipt_uploaded',{filename,sha,documentId:j.documentId});return j.documentId;
  }
  return {configured,refresh,upload};
}
