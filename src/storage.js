import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {comparison} from './model.js';
const encode=JSON.stringify;
const decode=s=>s?JSON.parse(s):null;
const same=(a,b)=>encode(a)===encode(b);
export function openStorage(filename, now=()=>new Date().toISOString()) {
  if(filename!==':memory:')mkdirSync(dirname(resolve(filename)),{recursive:true});
  const db=new DatabaseSync(filename);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS days(date TEXT PRIMARY KEY, shopify TEXT, klara TEXT, shopify_at TEXT, klara_at TEXT, error TEXT, booking_key TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, date TEXT, action TEXT NOT NULL, detail TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ignored_days(date TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS booking_previews(date TEXT PRIMARY KEY, draft TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS booking_guard(booking_key TEXT PRIMARY KEY, date TEXT NOT NULL UNIQUE, state TEXT NOT NULL, external_id TEXT UNIQUE);
  `);
  const one=db.prepare('SELECT * FROM days WHERE date=?');
  const audit=db.prepare('INSERT INTO audit(at,date,action,detail) VALUES(?,?,?,?)');
  const key=d=>'shopify-klara:v1:'+d;
  const ensure=d=>db.prepare('INSERT OR IGNORE INTO days(date,booking_key) VALUES(?,?)').run(d,key(d));
  const log=(date,action,details={})=>audit.run(now(),date,action,encode(details));
  const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}};
  const shape=r=>{
    if(!r)return null;
    const shopify=decode(r.shopify), klara=decode(r.klara);
    return {date:r.date,shopify,klara,shopifyAt:r.shopify_at,klaraAt:r.klara_at,error:r.error,bookingKey:r.booking_key,preview:decode(db.prepare('SELECT draft FROM booking_previews WHERE date=?').get(r.date)?.draft),bookingStatus:db.prepare('SELECT state FROM booking_guard WHERE date=?').get(r.date)?.state||'not_connected',ignored:!!db.prepare('SELECT 1 FROM ignored_days WHERE date=?').get(r.date),...comparison(shopify,klara)};
  };
  function setShopify(date,summary,source) {
    return tx(()=>{ensure(date);const old=one.get(date);const prior=decode(old.shopify);
      db.prepare('UPDATE days SET shopify=?,shopify_at=?,error=NULL WHERE date=?').run(encode(summary),now(),date);
      log(date,same(prior,summary)?'shopify_verified':'shopify_prepared',{source,previous:prior,current:summary});return shape(one.get(date));});
  }
  function setKlara(rows,source) {
    return tx(()=>{let changed=0,unchanged=0;
      for(const {date,...values} of rows){ensure(date);const old=decode(one.get(date).klara);
        if(same(old,values)){unchanged++;continue;}
        db.prepare('UPDATE days SET klara=?,klara_at=? WHERE date=?').run(encode(values),now(),date);
        log(date,'klara_reference_saved',{source,previous:old,current:values});changed++;
      }return {changed,unchanged};});
  }
  return {db,setShopify,setKlara,getDay:d=>shape(one.get(d)),listDays:(a,b)=>db.prepare('SELECT * FROM days WHERE date BETWEEN ? AND ? ORDER BY date DESC').all(a,b).map(shape),
    setError(date,message,source){tx(()=>{ensure(date);db.prepare('UPDATE days SET error=? WHERE date=?').run(message,date);log(date,'shopify_error',{source,message});});},
    setIgnored(date,ignored){tx(()=>{ensure(date);if(ignored)db.prepare('INSERT OR IGNORE INTO ignored_days(date) VALUES(?)').run(date);else db.prepare('DELETE FROM ignored_days WHERE date=?').run(date);log(date,ignored?'day_ignored':'day_restored',{});});},
    savePreview(date,draft){return tx(()=>{ensure(date);db.prepare('INSERT INTO booking_previews(date,draft) VALUES(?,?) ON CONFLICT(date) DO UPDATE SET draft=excluded.draft').run(date,encode(draft));log(date,'booking_preview',{digest:draft.digest,orders:draft.orders.map(o=>o.name)});return shape(one.get(date));});},
    bookingOutcome(date,state,id){tx(()=>{db.prepare('UPDATE booking_guard SET state=?,external_id=? WHERE date=?').run(state,id,date);log(date,'booking_'+state,{externalId:id});});},
    reserveBooking(date){return tx(()=>{ensure(date);const bookingKey=key(date);const result=db.prepare("INSERT OR IGNORE INTO booking_guard(booking_key,date,state) VALUES(?,?,'reserved')").run(bookingKey,date);return {bookingKey,reserved:result.changes===1};});},
    log(date,action,detail){log(date,action,detail);},
    audit(limit=100){return db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit).map(r=>({...r,detail:decode(r.detail)}));},
    setting:k=>db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value,
    setSetting(k,v){db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k,v);},
    close:()=>db.close()
  };
}
