import {AppError,cents} from './model.js';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {documentClient} from './documents.js';
const blocked=()=>new AppError(409,'Klara-Schreibzugriff gesperrt. Keine Buchung erstellt.');
export async function sendDayToKlara(){throw blocked();}
const hash=o=>createHash('sha256').update(JSON.stringify(o)).digest('hex');
const fail=msg=>{throw new AppError(422,msg);};
const sum=(lines,side,code)=>lines.filter(l=>l.side===side&&Number(l.accountCode)===code).reduce((n,l)=>n+cents(l.amount),0);
export function klaraClient(env=process.env,fetcher=fetch){
  let key;
  if(env.KLARA_API_KEY_FILE)key=readFileSync(env.KLARA_API_KEY_FILE,'utf8').trim();
  const configured=!!key;
  const documents=documentClient(env,fetcher);
  const writeEnabled=configured&&env.KLARA_WRITE_ENABLED==='true'&&/^\d{4}-\d{2}-\d{2}$/.test(env.KLARA_APPROVED_DATE||'')&&/^[a-f0-9]{64}$/.test(env.KLARA_APPROVED_DIGEST||'');
  async function call(path,params={},body){
    if(!configured)throw new AppError(503,'Klara-API-Schlüssel fehlt.');
    const url=new URL('https://api.klara.ch/core/v1/'+path);
    Object.entries(params).forEach(([k,v])=>url.searchParams.set(k,String(v)));
    let res;try{res=await fetcher(url,{method:body?'POST':'GET',headers:{'X-API-KEY':key,'Accept':'application/json',...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000),redirect:'error'});}catch{throw new AppError(502,'Klara ist nicht erreichbar; Schreibversuch niemals automatisch wiederholen.');}
    if(!res.ok)throw new AppError(502,'Klara antwortete mit HTTP '+res.status+'.');
    return {data:await res.json(),count:res.headers.get('x-total-count')};
  }
  async function emptyJournal(params){
    const {data,count}=await call('bookings',{...params,limit:100,offset:0});
    if(!Array.isArray(data)||data.length||Number(count)>0)fail('Mögliche bestehende Klara-Buchung; manuelle Doppelbuchungsprüfung erforderlich.');
  }
  async function preview(date,shopify){
    const {summary,orders}=await shopify.bookingOrders(date);
    await emptyJournal({'booking-date-from':date,'booking-date-to':date});
    const details=[],expected=[];
    for(const o of orders){
      await emptyJournal({'search-key':o.name});
      const {data}=await call('accounting/vat-suggestions',{accountCode:3000,direction:'SALE',amountKind:'GROSS_INCLUSIVE',amount:o.gross/100,date});
      if(!Array.isArray(data))fail('Ungültige Klara-MWST-Antwort.');
      const matches=data.filter(r=>env.KLARA_SALES_VAT_CASE&&r.vatCaseCode===env.KLARA_SALES_VAT_CASE&&/^8\.10?%$/.test(r.vatRateDisplay?.replace(/\s/g,''))&&Number(r.vatAccountCode)===2200&&r.vatCaseLink&&r.vatRateLink&&r.previewVat!=null&&r.previewNet!=null&&cents(r.previewVat)===o.vat&&cents(r.previewNet)===o.gross-o.vat);
      if(matches.length!==1)fail('Klara-MWST-Fall oder Rundung nicht eindeutig bestätigt.');
      const r=matches[0],description='Shopify '+o.name+' '+o.gateway+' ['+o.id+']';
      const base={id:0,description,tags:'Shopify',bookingTypeCode:'GENERAL_LEDGER',vatBookingDetail:false};
      details.push({...base,seq:details.length,accountCode:1101,crdrType:'DR',amount:o.gross/100,links:''});
      details.push({...base,seq:details.length,accountCode:3000,crdrType:'CR',amount:o.gross/100,links:r.vatCaseLink+','+r.vatRateLink,vatAccountCode:2200,isExcludeVatAmount:false});
      expected.push({order:o.name,debit:1101,credit:3000,vatAccount:2200,gross:o.gross,net:o.gross-o.vat,vat:o.vat});
    }
    const payload={bookingDate:date+'T00:00:00Z',documentDate:date+'T00:00:00Z',bookingStatus:'BOOKED',businessCase:'Shopify Online-Umsatz '+date,internalComment:'shopify-klara:v1:'+date,documentIds:[],bookingDetails:details};
    const draft={date,summary,orders,expected,payload};
    return {...draft,digest:hash(draft)};
  }
  async function send(date,shopify,store,body){
    if(!writeEnabled||date!==env.KLARA_APPROVED_DATE||body?.confirm!==true||body?.digest!==env.KLARA_APPROVED_DIGEST)throw blocked();
    const prior=store.getDay(date);
    if(!prior?.preview||prior.preview.digest!==body.digest||prior.ignored||prior.bookingStatus!=='not_connected')throw blocked();
    const draft=await preview(date,shopify);
    if(draft.digest!==body.digest)fail('Vorschau hat sich geändert; neue Freigabe erforderlich.');
    // Historical VAT filing and supporting-document review must be confirmed out of band.
    if(env.KLARA_VAT_PERIOD_REVIEWED!=='true'||env.KLARA_EVIDENCE_REVIEWED!=='true')throw blocked();
    if(!documents.configured)throw new AppError(409,'Belegupload nicht eingerichtet. Keine Buchung erstellt.');
    if(!store.reserveBooking(date).reserved)throw blocked();
    let id=null;
    try{
      const documentId=await documents.upload(draft,store);
      const {data}=await call('bookings',{autoCalculateVat:true},{...draft.payload,documentIds:[documentId]});
      id=String(data?.id||'');if(!/^\d+$/.test(id))throw Error('missing id');
      const {data:check}=await call('bookings/'+id);
      const g=draft.summary.gross,v=draft.summary.vat;
      if(!check.documentIds?.includes(documentId)||check.bookingDate!==date||!Array.isArray(check.lines)||sum(check.lines,'DEBIT',1101)!==g||sum(check.lines,'CREDIT',3000)!==g-v||sum(check.lines,'CREDIT',2200)!==v||check.lines.reduce((n,l)=>n+cents(l.amount),0)!==2*g)throw Error('readback mismatch');
      store.bookingOutcome(date,'booked',id);return store.getDay(date);
    }catch{store.bookingOutcome(date,'uncertain',/^\d+$/.test(id||'')?id:null);throw new AppError(502,'Buchungsstatus unklar. Klara-Journal manuell prüfen; keine Wiederholung zulässig.');}
  }
  return {configured,writeEnabled,preview,send,documents};
}
