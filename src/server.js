import {createServer} from 'node:http';
import {createHash,timingSafeEqual} from 'node:crypto';
import {resolve,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {AppError,localDate,addDays,validDate,range,klaraInput,parseCsv} from './model.js';
import {openStorage} from './storage.js';
import {shopifyClient} from './shopify.js';
import {sendDayToKlara,klaraClient} from './klara.js';

const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'});res.end(JSON.stringify(value));};
async function readJson(req){
  if(!(req.headers['content-type']||'').startsWith('application/json'))throw new AppError(415,'JSON erforderlich.');
  let size=0;const parts=[];
  for await(const chunk of req){size+=chunk.length;if(size>180000)throw new AppError(413,'Anfrage zu gross.');parts.push(chunk);}
  try{const obj=JSON.parse(Buffer.concat(parts).toString('utf-8'));if(!obj||typeof obj!=='object'||Array.isArray(obj))throw Error();return obj;}catch{throw new AppError(400,'Ungültiger JSON-Inhalt.');}
}
function equal(a,b){return timingSafeEqual(createHash('sha256').update(a).digest(),createHash('sha256').update(b).digest());}
const safeDate=d=>{validDate(d);if(d>=localDate())throw new AppError(400,'Nur abgeschlossene Tage (bis gestern) sind zulässig.');return d;};
export function createApp({store,shopify,klara=klaraClient({}),secret,origins=['https://dashing-pika-cb19be.netlify.app'],clock=()=>new Date(),automatic=true,autoFrom=null}){
  if(typeof secret!=='string'||secret.length<32)throw Error('CONNECTOR_ACCESS_TOKEN muss mindestens 32 Zeichen haben.');
  const active=new Map();let scheduledRunning=false;let nextTokenCheck=0;
  const autoEnabled=()=>store.setting('auto_enabled')==null?automatic:store.setting('auto_enabled')==='true';
  const importStatus=()=>JSON.parse(store.setting('import_job')||'null');
  const saveImport=job=>store.setSetting('import_job',JSON.stringify(job));
  function startImport(from,to){
    safeDate(from);safeDate(to);const dates=range(from,to);
    const old=importStatus();
    if(old?.state==='running')throw new AppError(409,'Ein Import läuft bereits.');
    const same=old?.from===from&&old?.to===to&&old?.state==='paused';
    const job=same?{...old,state:'running',error:null}:{from,to,next:from,total:dates.length,completed:0,state:'running',startedAt:clock().toISOString(),error:null};
    saveImport(job);store.log(null,'import_started',{from,to,resumed:!!same});return job;
  }
  async function importTick(){
    let job=importStatus();if(job?.state!=='running')return;
    for(let n=0;n<7&&job.next<=job.to;n++){
      try{
        await prepare(job.next,'historical_import',false);
        job={...job,next:addDays(job.next,1),completed:job.completed+1};
        if(job.next>job.to){job.state='completed';job.finishedAt=clock().toISOString();store.log(null,'import_completed',{from:job.from,to:job.to,total:job.completed});}
        saveImport(job);
      }catch(e){job={...job,state:'paused',error:e.message};saveImport(job);store.log(job.next,'import_paused',{message:e.message});break;}
    }
  }
  async function prepare(date,source='manual',refresh=true){
    safeDate(date);
    if(active.has(date))return active.get(date);
    if(!refresh&&store.getDay(date)?.shopify&&!store.getDay(date)?.error)return store.getDay(date);
    const promise=(async()=>{try{const summary=await shopify.collect(date);return store.setShopify(date,summary,source);}
      catch(e){const message=e instanceof AppError?e.message:'Shopify-Tagesdaten konnten nicht abgerufen werden.';store.setError(date,message,source);throw new AppError(e.status||502,message);}})();
    active.set(date,promise);
    try{return await promise;}finally{active.delete(date);}
  }
  function status(){return {shopifyConfigured:shopify.configured,klaraConnected:klara.configured,klaraWriteEnabled:klara.writeEnabled,klaraDocumentsConfigured:klara.documents?.configured||false,klaraTokenHealth:store.setting('klara_token_health')||null,storage:'sqlite',automatic:autoEnabled(),importJob:importStatus(),autoFrom:store.setting('auto_from')||autoFrom,lastAutomatic:store.setting('auto_last')||null,timezone:'Europe/Zurich',cutoff:'02:15',onlineSources:shopify.sources||[]};}
  async function tick(){
    if(scheduledRunning)return;
    scheduledRunning=true;
    try{
      const now=clock();
      if(klara.documents?.configured&&+now>=nextTokenCheck){nextTokenCheck=+now+3600000;try{await klara.documents.refresh();store.setSetting('klara_token_health','ok');}catch(e){store.setSetting('klara_token_health','error');store.log(null,'klara_token_error',{message:e instanceof AppError?e.message:'Token-Prüfung fehlgeschlagen.'});}}
      const hhmm=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Zurich',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now);
      const today=localDate(now),yesterday=addDays(today,-1),lastEligible=hhmm>='02:15'?yesterday:addDays(today,-2);
      if(autoEnabled()&&!store.setting('auto_from')){const start=autoFrom||yesterday;validDate(start);store.setSetting('auto_from',start);store.log(null,'scheduler_initialized',{from:start,timezone:'Europe/Zurich',cutoff:'02:15'});}
      if(!shopify.configured){if(importStatus()?.state==='running'){const job=importStatus();saveImport({...job,state:'paused',error:'Shopify-Zugangsdaten fehlen.'});}return;}
      if(autoEnabled()){let date=store.setting('auto_next')||store.setting('auto_from');
      // Bounded catch-up: don't skip failures; retry failed date at next tick.
      for(let n=0;n<7&&date<=lastEligible;n++){
        try{await prepare(date,'automatic',false);store.setSetting('auto_last',clock().toISOString());date=addDays(date,1);store.setSetting('auto_next',date);}
        catch{break;}
      }}
      await importTick();
    }finally{scheduledRunning=false;}
  }
  const server=createServer(async(req,res)=>{
    const origin=req.headers.origin;
    if(origin&&origins.includes(origin)){res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');}
    if(origin&&!origins.includes(origin))return json(res,403,{error:'Origin nicht zugelassen.'});
    if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/'&&req.method==='GET')return json(res,200,{service:'shopify-klara-sync',version:2,klaraConnected:false});
    if(url.pathname==='/health'&&req.method==='GET')return json(res,200,{ok:true,version:2});
    if(!url.pathname.startsWith('/api/'))return json(res,404,{error:'Nicht gefunden.'});
    const auth=req.headers.authorization||'';
    if(!auth.startsWith('Bearer ')||!equal(auth.slice(7),secret))return json(res,401,{error:'Zugriff verweigert. Zugangsschlüssel prüfen.'});
    try{
      const method=req.method,p=url.pathname;
      if(method==='GET'&&p==='/api/status')return json(res,200,status());
      if(method==='GET'&&p==='/api/days'){
        const to=url.searchParams.get('to')||addDays(localDate(),-1),from=url.searchParams.get('from')||addDays(to,-30);
        range(from,to);return json(res,200,store.listDays(from,to));
      }
      if(method==='GET'&&p==='/api/open-days')return json(res,200,store.listDays('2020-01-01','2100-12-31').filter(x=>!x.ignored&&(x.status!=='matched'||x.error)));
      if(method==='GET'&&p==='/api/audit')return json(res,200,store.audit(100));
      if(method==='POST'&&p==='/api/klara/import'){const body=await readJson(req);const rows=parseCsv(body.csv);rows.forEach(r=>safeDate(r.date));return json(res,200,store.setKlara(rows,'csv'));}
      if(method==='POST'&&p==='/api/import/2025/send')await sendDayToKlara();
      if(method==='POST'&&p==='/api/import/2025/run')return json(res,202,startImport('2025-01-01','2025-12-31'));
      if(method==='POST'&&p==='/api/import/run'){const body=await readJson(req);return json(res,202,startImport(body.from,body.to));}
      if(method==='POST'&&p==='/api/settings/automatic'){const body=await readJson(req);if(typeof body.enabled!=='boolean')throw new AppError(400,'enabled muss boolean sein.');store.setSetting('auto_enabled',String(body.enabled));store.log(null,'automatic_changed',{enabled:body.enabled});return json(res,200,status());}
      const m=p.match(/^\/api\/day\/(\d{4}-\d{2}-\d{2})(?:\/(prepare|klara|send|ignore|preview))?$/);
      if(m){
        const date=safeDate(m[1]),action=m[2];
        if(method==='GET'&&!action)return json(res,200,store.getDay(date)||{date,shopify:null,klara:null,status:'missing_shopify',bookingStatus:'not_connected',difference:null});
        if(method==='POST'&&action==='prepare')return json(res,200,await prepare(date,'manual',true));
        if(method==='POST'&&action==='klara'){const body=await readJson(req);store.setKlara([klaraInput({...body,date})],'manual');return json(res,200,store.getDay(date));}
        if(method==='POST'&&action==='ignore'){const body=await readJson(req);if(typeof body.ignored!=='boolean')throw new AppError(400,'ignored muss boolean sein.');store.setIgnored(date,body.ignored);return json(res,200,store.getDay(date));}
        if(method==='POST'&&action==='preview'){const draft=await klara.preview(date,shopify);store.setShopify(date,draft.summary,'klara_preview');return json(res,200,store.savePreview(date,draft));}
        if(method==='POST'&&action==='send'){if(!klara.writeEnabled){store.log(date,'booking_blocked',{reason:'Klara write disabled'});await sendDayToKlara();}return json(res,200,await klara.send(date,shopify,store,await readJson(req)));}
      }
      return json(res,404,{error:'Nicht gefunden.'});
    }catch(e){console.error('[Connector]',e instanceof AppError?e.message:'Interner Fehler');return json(res,e instanceof AppError?e.status:500,{error:e instanceof AppError?e.message:'Interner Fehler. Bitte Protokoll prüfen.'});}
  });
  return {server,tick,prepare,status};
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const dir=process.env.DATA_DIR;
  const prod=process.env.NODE_ENV==='production'||process.env.RENDER==='true';
  if(prod&&(!dir||!isAbsolute(dir)))throw Error('DATA_DIR muss auf ein persistentes Volume zeigen.');
  const filename=resolve(dir||'data','connector.sqlite');
  const store=openStorage(filename);
  const app=createApp({store,shopify:shopifyClient(),klara:klaraClient(),secret:process.env.CONNECTOR_ACCESS_TOKEN,origins:(process.env.ALLOWED_ORIGINS||'https://dashing-pika-cb19be.netlify.app').split(',').map(s=>s.trim()),automatic:process.env.AUTO_CLOSE_ENABLED!=='false',autoFrom:process.env.AUTO_CLOSE_FROM||null});
  app.server.listen(Number(process.env.PORT)||3000,()=>console.log('Connector v2 bereit – Klara-Schreibzugriff deaktiviert.'));
  const timer=setInterval(()=>app.tick().catch(()=>console.error('Scheduler-Fehler')),60000);app.tick().catch(()=>console.error('Scheduler-Fehler'));
  function shutdown(){clearInterval(timer);app.server.close(()=>{store.close();process.exit(0);});}
  process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
}
