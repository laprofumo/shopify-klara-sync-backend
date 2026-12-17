// Run only before stopping the old service. No Klara writes.
// The old API enumerates open days only; optional dates must be known to have
// been previously loaded. Reading an unknown day can recalculate it.
import {writeFileSync} from 'node:fs';
import {validDate} from '../src/model.js';
const base='https://shopify-klara-sync-backend.onrender.com';
const output=process.argv[2];if(!output)throw Error('Aufruf: node scripts/export-legacy.mjs <export.json> [bekannte-Daten...]');
async function get(path){const res=await fetch(base+path,{signal:AbortSignal.timeout(120000)});if(!res.ok)throw Error('Legacy API HTTP '+res.status);return res.json();}
const open=await get('/api/open-days');if(!Array.isArray(open))throw Error('Ungültige Liste aus Alt-API.');
const dates=[...new Set([...open.map(d=>validDate(d.date)),...process.argv.slice(3).map(validDate)])].sort();
const days=[];
for(const date of dates){const day=await get('/api/day/'+date);if(day.date!==date)throw Error('Unerwartetes Rückgabedatum.');days.push(day);}
writeFileSync(output,JSON.stringify({exportedAt:new Date().toISOString(),days},null,2),{mode:0o600,flag:'wx'});
console.log('Legacy-Tage exportiert:',days.length,'Hinweis: Bereits als sent markierte Tage sind nicht automatisch auflistbar.');
