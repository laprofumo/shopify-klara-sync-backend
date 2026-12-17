// One-time repair of the already verified and booked 08.01.2025 day. Never creates a booking.
import {openStorage} from '../src/storage.js';
import {documentClient} from '../src/documents.js';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
const date='2025-01-08',id='1061',digest='c22af28e44747c12549e4f84453eff74f2e02498d71cc5c5ca56d67920032d4e';
const store=openStorage(join(process.env.DATA_DIR,'connector.sqlite'));
try{
 const prior=store.getDay(date),guard=store.db.prepare('SELECT state,external_id FROM booking_guard WHERE date=?').get(date);
 if(prior?.preview?.digest!==digest||guard?.state!=='booked'||guard?.external_id!==id)throw Error('Buchungsnachweis stimmt nicht.');
 const key=readFileSync(process.env.KLARA_API_KEY_FILE,'utf8').trim();
 const url='https://api.klara.ch/core/v1/bookings/'+id,headers={'X-API-KEY':key,'Accept':'application/json'};
 const read=async()=>{const r=await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(20000)});if(!r.ok)throw Error('Klara Journal HTTP '+r.status);return await r.json();};
 const before=await read();
 if(String(before.id)!==id||before.bookingDate!==date||before.documentDate!==date||Number(before.totalAmount)!==46)throw Error('Buchung widerspricht Vorschau.');
 const doc=JSON.parse(store.setting('receipt:'+date)||'null');
 if(before.documentIds?.length){if(doc?.documentId&&before.documentIds.includes(doc.documentId)){console.log('ALREADY_ATTACHED',id);process.exitCode=0;}else throw Error('Es gibt bereits einen Beleg. Keine Änderung.');}
 else{
  const documentId=await documentClient().upload(prior.preview,store);
  const check=await read();if(check.documentIds?.length||check.documentDate!==before.documentDate)throw Error('Buchung wurde zwischenzeitlich geändert; keine Belegersetzung.');
  const r=await fetch(url+'/documents',{method:'PUT',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({documentDate:date,documentIds:[documentId]}),redirect:'error',signal:AbortSignal.timeout(20000)});
  if(!r.ok)throw Error('Belegzuordnung HTTP '+r.status+'; keine erneute Buchung und kein erneuter Upload.');
  const after=await read();if(!after.documentIds?.includes(documentId)||JSON.stringify(after.lines)!==JSON.stringify(before.lines)||after.documentDate!==date)throw Error('Zuordnung unklar; Klara prüfen.');
  store.log(date,'receipt_attached',{bookingId:id,documentId});
  console.log('ATTACHED_VERIFIED',id,documentId);
 }
}catch(e){console.log('ATTACH_FAILED',e.message);process.exitCode=1;}
finally{store.close();}
