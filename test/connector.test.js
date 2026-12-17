import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dayWindow,parseCsv,cents,comparison,localDate,addDays} from '../src/model.js';
import {openStorage} from '../src/storage.js';
import {summarize} from '../src/shopify.js';
import {createApp} from '../src/server.js';
const sample={gross:10000,vat:750,giftCards:2000,orderCount:1,skipped:0,warnings:[],basis:'test'};
test('Tagesgrenzen berücksichtigen Sommer- und Winterzeit',()=>{
  assert.deepEqual(dayWindow('2026-03-29'),{from:'2026-03-28T23:00:00.000Z',until:'2026-03-29T22:00:00.000Z'});
  assert.deepEqual(dayWindow('2026-10-25'),{from:'2026-10-24T22:00:00.000Z',until:'2026-10-25T23:00:00.000Z'});
});
test('CHF-Beträge und CSV strikt, doppelte Daten abweisen',()=>{
 assert.equal(cents('12,34'),1234);
 assert.deepEqual(parseCsv('date;gross_chf;vat_chf;gift_cards_chf\n2025-01-01;12,34;0,92;0'),[{date:'2025-01-01',gross:1234,vat:92,giftCards:0}]);
 assert.throws(()=>parseCsv('date;gross_chf;vat_chf;gift_cards_chf\n2025-02-30;1;0;0'));
 assert.throws(()=>parseCsv('date;gross_chf;vat_chf;gift_cards_chf\n2025-01-01;1;0;0\n2025-01-01;1;0;0'));
});
test('Shopify Tagesbetrag enthält Rabatt/Versand, Gutscheine separat, Duplikate ausgeschlossen',()=>{
 const order={id:1,created_at:'2026-06-01T14:00:00Z',source_name:'web',financial_status:'paid',currency:'CHF',total_price:'130',current_total_price:'130',total_tax:'8.24',line_items:[{gift_card:true,price:'30',quantity:1,discount_allocations:[{amount:'10'}],tax_lines:[]}]};
 const a=summarize([order,order,{...order,id:2,source_name:'pos'},{...order,id:3,created_at:'2026-06-01T22:00:00Z'}],'2026-06-01');
 assert.equal(a.gross,11000);assert.equal(a.vat,824);assert.equal(a.giftCards,2000);assert.equal(a.orderCount,1);
 assert.equal(summarize([{...order,financial_status:'refunded',refunds:[{}]}],'2026-06-01').warnings.length,1);
});
test('SQLite persistiert Daten, Abgleich und Audit; identische CSV wird nicht dupliziert',()=>{
 const dir=mkdtempSync(join(tmpdir(),'klara-'));const path=join(dir,'test.sqlite');
 try{let s=openStorage(path);s.setShopify('2025-01-01',sample,'test');const row={date:'2025-01-01',gross:10000,vat:750,giftCards:2000};
 assert.deepEqual(s.setKlara([row],'csv'),{changed:1,unchanged:0});assert.deepEqual(s.setKlara([row],'csv'),{changed:0,unchanged:1});s.close();
 s=openStorage(path);assert.equal(s.getDay(row.date).status,'matched');assert.equal(s.audit().length,2);assert.equal(s.getDay(row.date).bookingStatus,'not_connected');
 s.setKlara([{...row,gross:9999}],'manual');assert.equal(s.getDay(row.date).difference.gross,1);assert.equal(s.listDays(row.date,row.date).length,1);s.close();
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('API schützt Daten, blockiert Klara-Schreiben und verhindert parallele Vorbereitung',async()=>{
 const s=openStorage(':memory:');let collections=0;const secret='a'.repeat(32);
 const app=createApp({store:s,secret,shopify:{configured:true,async collect(){collections++;await new Promise(r=>setTimeout(r,50));return sample;}},automatic:false});
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+app.server.address().port;
 const headers={Authorization:'Bearer '+secret,'Content-Type':'application/json'};
 try{
  assert.equal((await fetch(base+'/api/days')).status,401);
  assert.equal((await fetch(base+'/api/status',{headers:{...headers,Origin:'https://evil.example'}})).status,403);
  const path=base+'/api/day/2025-01-01/prepare';const result=await Promise.all([fetch(path,{method:'POST',headers}),fetch(path,{method:'POST',headers})]);assert.equal(result[0].status,200);assert.equal(result[1].status,200);assert.equal(collections,1);
  assert.equal((await fetch(base+'/api/day/2025-01-01/send',{method:'POST',headers})).status,409);
  assert.equal(s.getDay('2025-01-01').bookingStatus,'not_connected');
  assert.equal((await fetch(base+'/api/import/2025/send',{method:'POST',headers})).status,409);
 }finally{await new Promise(r=>app.server.close(r));s.close();}
});
test('Scheduler verarbeitet vergangenen Tag genau einmal und merkt Fortschritt',async()=>{
 const s=openStorage(':memory:');let count=0;
 const yesterday=addDays(localDate(),-1);
 const app=createApp({store:s,secret:'b'.repeat(32),autoFrom:yesterday,clock:()=>new Date(addDays(yesterday,1)+'T10:00:00Z'),shopify:{configured:true,async collect(){count++;return sample;}}});
 await app.tick();await app.tick();assert.equal(count,1);assert.equal(s.setting('auto_next'),addDays(yesterday,1));s.close();
});
test('Buchungsschlüssel eindeutig reserviert, auch nach Neustart; ohne Klara kein Versand',()=>{
 const dir=mkdtempSync(join(tmpdir(),'klara-key-'));const path=join(dir,'test.sqlite');
 try{let s=openStorage(path);const a=s.reserveBooking('2025-05-01');assert.equal(a.reserved,true);s.close();
 s=openStorage(path);assert.deepEqual(s.reserveBooking('2025-05-01'),{bookingKey:a.bookingKey,reserved:false});s.close();}
 finally{rmSync(dir,{recursive:true,force:true});}
});
test('Historischer Import und Ausblenden bleiben persistent; Fehler pausieren Import',async()=>{
 const s=openStorage(':memory:');const secret='c'.repeat(32);let fail=true;
 const app=createApp({store:s,secret,automatic:false,shopify:{configured:true,async collect(date){if(fail&&date==='2025-01-02')throw Error('mock failure');return sample;}}});
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+app.server.address().port;
 const headers={Authorization:'Bearer '+secret,'Content-Type':'application/json'};const post=(path,body)=>fetch(base+path,{method:'POST',headers,body:JSON.stringify(body)});
 try{
 const dates={from:'2025-01-01',to:'2025-01-03'};assert.equal((await post('/api/import/run',dates)).status,202);await app.tick();assert.equal(app.status().importJob.state,'paused');assert.equal(app.status().importJob.completed,1);
 fail=false;assert.equal((await post('/api/import/run',dates)).status,202);await app.tick();assert.equal(app.status().importJob.state,'completed');assert.equal(s.listDays(dates.from,dates.to).length,3);
 assert.equal((await post('/api/day/2025-01-01/ignore',{ignored:true})).status,200);assert.equal(s.getDay('2025-01-01').ignored,true);
 assert.equal((await post('/api/day/2025-01-01/ignore',{ignored:false})).status,200);assert.equal(s.getDay('2025-01-01').ignored,false);
 }finally{await new Promise(r=>app.server.close(r));s.close();}
});
