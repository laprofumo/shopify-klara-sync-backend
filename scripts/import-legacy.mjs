import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {openStorage} from '../src/storage.js';
import {cents,validDate} from '../src/model.js';
// Run offline against the new persistent directory. Preserve old numbers as
// unverified evidence, not as confirmed accounting bookings.
const input=process.argv[2];if(!input)throw Error('Aufruf: node scripts/import-legacy.mjs <export.json>');
const raw=JSON.parse(readFileSync(input,'utf8'));if(!Array.isArray(raw.days))throw Error('Ungültiger Export.');
const seen=new Set();
const rows=raw.days.map(x=>{const date=validDate(x.date);if(seen.has(date))throw Error('Datumsduplikat');seen.add(date);
return {date,legacyStatus:['prepared','sent','error'].includes(x.status)?x.status:'unknown',summary:{gross:cents(x.umsatz_brutto),vat:cents(x.mwst),giftCards:cents(x.gutscheine),orderCount:null,skipped:null,warnings:['Altdaten aus dem bisherigen Connector: Berechnung und simulierten Sendestatus erneut prüfen.'],basis:'Legacy-Export – unverifizierte ursprüngliche Werte'}}});
const store=openStorage(resolve(process.env.DATA_DIR||'data','connector.sqlite'));
let count=0,skipped=0;
try{for(const row of rows){if(store.getDay(row.date)?.shopify){skipped++;continue;}store.setShopify(row.date,row.summary,'legacy_migration');store.log(row.date,'legacy_status_imported',{status:row.legacyStatus,exportedAt:raw.exportedAt||null,bookingConfirmed:false});count++;}console.log('Importiert:',count,'Bereits vorhanden:',skipped);}finally{store.close();}
