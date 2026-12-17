export class AppError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const TZ = 'Europe/Zurich';
const fmt = new Intl.DateTimeFormat('en-CA', {timeZone:TZ,year:'numeric',month:'2-digit',day:'2-digit'});
export const localDate = (now = new Date()) => fmt.format(now);
export function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AppError(400,'Datum muss YYYY-MM-DD sein.');
  const d = new Date(date+'T00:00:00Z');
  if (!Number.isFinite(+d) || d.toISOString().slice(0,10) !== date || date<'2020-01-01' || date>'2100-12-31') throw new AppError(400,'Ungültiges Datum.');
  return date;
}
export function addDays(date,n) { validDate(date); const d=new Date(date+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10); }
export function range(a,b,max=366) {
  validDate(a);validDate(b);
  const dates=[]; for(let d=a;d<=b;d=addDays(d,1)){if(dates.length>=max)throw new AppError(400,'Zeitraum ist zu lang.');dates.push(d);}
  if(!dates.length)throw new AppError(400,'Ungültiger Zeitraum.');return dates;
}
export function dayWindow(date) {
  validDate(date);
  // Zurich local midnight, including DST. Search the possible midnight
  // in UTC by local date/hour; Europe/Zurich offsets are +01/+02 hours.
  const midnight = d => {
    const utc=Date.parse(d+'T00:00:00Z');
    for(const offset of [1,2]) {
      const candidate=new Date(utc-offset*3600000);
      if(localDate(candidate)===d && new Intl.DateTimeFormat('en-GB',{timeZone:TZ,hour:'2-digit',hourCycle:'h23'}).format(candidate)==='00')return candidate;
    }
    throw new Error('Zeitzone konnte nicht bestimmt werden');
  };
  return {from:midnight(date).toISOString(),until:midnight(addDays(date,1)).toISOString()};
}
export const cents = value => {
  if(typeof value!=='string' && typeof value!=='number') throw new AppError(400,'Betrag fehlt.');
  const s=String(value).trim().replace(',','.');
  if(!/^-?\d{1,10}(?:\.\d{1,2})?$/.test(s))throw new AppError(400,'Ungültiger CHF-Betrag: maximal 2 Dezimalstellen.');
  const [a,b='']=s.replace('-','').split('.');
  return (s.startsWith('-')?-1:1)*(Number(a)*100+Number(b.padEnd(2,'0')));
};
export const fields=['gross','vat','giftCards'];
export function klaraInput(row) {
  return {date:validDate(row.date),gross:cents(row.gross),vat:cents(row.vat),giftCards:cents(row.giftCards)};
}
export function comparison(shopify,klara) {
  if(!shopify || !klara)return {status:!shopify?'missing_shopify':'missing_klara',difference:null};
  const difference=Object.fromEntries(fields.map(k=>[k,shopify[k]-klara[k]]));
  return {status:shopify.warnings.length?'review':fields.every(k=>difference[k]===0)?'matched':'difference',difference};
}
export function parseCsv(text) {
  if(typeof text!=='string'||text.length>150000)throw new AppError(400,'CSV fehlt oder ist zu gross.');
  const normalized=text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n').trim();
  const lines=normalized.split('\n').filter(x=>x.trim());
  const delimiter=lines[0]?.includes(';')?';':',';
  const parseLine = (line) => {
    const fields=[];let part='',quoted=false,closed=false;
    for(let i=0;i<line.length;i++){
      const ch=line[i];
      if(ch==='"'){if(quoted&&line[i+1]==='"'){part+='"';i++;}else if(quoted){quoted=false;closed=true;}else if(!part&&!closed){quoted=true;}else throw new AppError(400,'Ungültige CSV-Anführungszeichen.');}
      else if(ch===delimiter&&!quoted){fields.push(part.trim());part='';closed=false;}
      else {if(closed&&!/\s/.test(ch))throw new AppError(400,'Ungültige CSV-Spalte.');part+=ch;}
    }
    if(quoted)throw new AppError(400,'CSV-Zeile enthält nicht geschlossene Anführungszeichen.');
    fields.push(part.trim());return fields;
  };
  if(parseLine(lines[0]||'').join('|')!=='date|gross_chf|vat_chf|gift_cards_chf')throw new AppError(400,'CSV-Kopf muss date;gross_chf;vat_chf;gift_cards_chf lauten.');
  if(lines.length<2||lines.length>367)throw new AppError(400,'CSV muss 1 bis 366 Tageszeilen enthalten.');
  const seen=new Set();
  return lines.slice(1).map((line,i)=>{
    try{const row=parseLine(line);if(row.length!==4)throw new AppError(400,'Vier Spalten erforderlich.');const parsed=klaraInput({date:row[0],gross:row[1],vat:row[2],giftCards:row[3]});if(seen.has(parsed.date))throw new AppError(400,'Datum doppelt.');seen.add(parsed.date);return parsed;}
    catch(e){throw new AppError(400,'CSV-Zeile '+(i+2)+': '+e.message);}
  });
}
