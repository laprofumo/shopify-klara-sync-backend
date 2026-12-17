import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {klaraClient} from '../src/klara.js';
import {openStorage} from '../src/storage.js';
test('Klara: Vorschau ohne POST, exakte Rundung, Freigabe und Doppelbuchungssperre',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'klara-mock-')),file=join(dir,'key');writeFileSync(file,'fake-key');
 const token=join(dir,'token.json');writeFileSync(token,JSON.stringify({companyId:1,tenantId:'tenant',accessToken:'mock-access',refreshToken:'mock-refresh',expiresAt:Date.now()+600000}),{mode:0o600});
 const store=openStorage(':memory:'),date='2025-01-08';
 const order={id:'123',name:'N.1427',gross:2300,vat:172,paymentId:'456',gateway:'w | Pay with TWINT'};
 const shopify={async bookingOrders(){return {summary:{gross:4600,vat:344,giftCards:0,orderCount:2,warnings:[]},orders:[order,{...order,id:'124',name:'N.1428',paymentId:'457'}]};}};
 let posts=0,duplicate=false,timeout=false;
 const mock=async(url,opts)=>{let data;
  if(String(url).includes('/companies/current'))data={companyUri:'/luz_compensation/api/tenant/companies/1'};
  else if(String(url).includes('/documents'))data={documentId:'doc-123'};
  else if(opts.method==='POST'){posts++;if(timeout)throw Error('timeout');data={id:123};}
  else if(new URL(url).pathname.endsWith('/bookings/123'))data={bookingDate:date,documentIds:['doc-123'],lines:[{side:'DEBIT',accountCode:1101,amount:46},{side:'CREDIT',accountCode:3000,amount:42.56},{side:'CREDIT',accountCode:2200,amount:3.44}]};
  else if(new URL(url).pathname.endsWith('/bookings'))data=duplicate?[{id:99}]:[];
  else data=[{vatCaseCode:'TAXABLE_SUPPLY',vatRateDisplay:'8.10%',vatAccountCode:2200,vatCaseLink:'vat_case:1',vatRateLink:'vat_rate:1',previewVat:1.72,previewNet:21.28}];
  return new Response(JSON.stringify(data),{headers:{'X-Total-Count':Array.isArray(data)?String(data.length):'1'}});
 };
 try{
 const env={KLARA_API_KEY_FILE:file,KLARA_SALES_VAT_CASE:'TAXABLE_SUPPLY',KLARA_TOKEN_FILE:token,KLARA_RECEIPT_DIR:dir};
 const client=klaraClient(env,mock),draft=await client.preview(date,shopify);store.savePreview(date,draft);assert.equal(posts,0);assert.equal(draft.expected[0].vat,172);assert.equal(draft.payload.bookingDetails.length,4);
 await assert.rejects(client.send(date,shopify,store,{confirm:true,digest:draft.digest}),/gesperrt/);assert.equal(posts,0);
 duplicate=true;await assert.rejects(client.preview(date,shopify),/Doppelbuchung/);duplicate=false;
 const enabled=klaraClient({...env,KLARA_WRITE_ENABLED:'true',KLARA_APPROVED_DATE:date,KLARA_APPROVED_DIGEST:draft.digest,KLARA_VAT_PERIOD_REVIEWED:'true',KLARA_EVIDENCE_REVIEWED:'true'},mock);
 await assert.rejects(enabled.send(date,shopify,store,{confirm:false,digest:draft.digest}),/gesperrt/);
 const r=await enabled.send(date,shopify,store,{confirm:true,digest:draft.digest});assert.equal(r.bookingStatus,'booked');assert.equal(posts,1);
 await assert.rejects(enabled.send(date,shopify,store,{confirm:true,digest:draft.digest}),/gesperrt/);assert.equal(posts,1);
 }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
