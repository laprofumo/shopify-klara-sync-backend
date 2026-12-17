import {AppError,cents,dayWindow,localDate,addDays} from './model.js';
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export function summarize(orders,date,sources=['web']) {
  const {from,until}=dayWindow(date);
  let gross=0,vat=0,giftCards=0,orderCount=0,skipped=0;const warnings=new Set();
  const ids=new Set();
  for(const o of orders){
    if(!o.id||!o.created_at||!Number.isFinite(Date.parse(o.created_at)))throw new AppError(502,'Shopify lieferte unvollständige Bestelldaten.');
    if(ids.has(String(o.id)))continue;ids.add(String(o.id));
    if(Date.parse(o.created_at)<Date.parse(from)||Date.parse(o.created_at)>=Date.parse(until)||o.test||o.cancelled_at||!sources.includes(o.source_name)){skipped++;continue;}
    if(!['paid','partially_refunded','refunded'].includes(o.financial_status)){skipped++;if(o.financial_status==='partially_paid')warnings.add('Teilzahlungen sind ausgeschlossen und müssen geprüft werden.');continue;}
    if(o.currency!=='CHF')throw new AppError(422,'Bestellung in anderer Shop-Währung; CHF-Abgleich nicht möglich.');
    try{
      const total=cents(o.total_price), tax=cents(o.total_tax);
      if(!Array.isArray(o.line_items))throw new Error('no line items');
      let gc=0;
      for(const l of o.line_items.filter(l=>l.gift_card)){
        if(!Number.isSafeInteger(l.quantity)||l.quantity<=0)throw new Error('quantity');
        const discount=(l.discount_allocations||[]).reduce((sum,x)=>sum+cents(x.amount),0);
        gc+=cents(l.price)*l.quantity-discount;
        if(l.tax_lines?.some(t=>cents(t.price)!==0))warnings.add('Gutschein mit Steuerbetrag; prüfen.');
      }
      if(gc<0||gc>total||tax<0||tax>total-gc)throw new Error('invalid sums');
      gross+=total-gc;vat+=tax;giftCards+=gc;orderCount++;
      if(![gross,vat,giftCards].every(Number.isSafeInteger))throw new Error('overflow');
      if(o.financial_status!=='paid'||o.refunds?.length||o.current_total_price==null||cents(o.current_total_price)!==total)
        warnings.add('Mindestens eine Bestellung mit Rückerstattung oder Änderung – Korrekturen separat prüfen.');
      if(o.total_outstanding!=null&&cents(o.total_outstanding)!==0)warnings.add('Offener Bestellbetrag vorhanden.');
    }catch(e){throw new AppError(502,'Shopify-Beträge fehlen oder sind inkonsistent; kein Tagesabschluss gespeichert.');}
  }
  return {gross,vat,giftCards,orderCount,skipped,warnings:[...warnings].sort(),basis:'Bestelldatum Europe/Zurich; bezahlte Online-Bestellungen; ursprünglicher Bestellbetrag inkl. Versand und Rabatten; Gutscheine separat; Rückerstattungen separat prüfen'};
}
export function shopifyClient(env=process.env,fetcher=fetch) {
  const domain=env.SHOPIFY_STORE_DOMAIN?.trim().toLowerCase(),token=env.SHOPIFY_ADMIN_API_ACCESS_TOKEN;
  const version=env.SHOPIFY_API_VERSION||'2026-10';
  const sources=(env.SHOPIFY_ONLINE_SOURCES||'web').split(',').map(s=>s.trim()).filter(Boolean);
  if(!domain||!/^([a-z0-9][a-z0-9-]*)\.myshopify\.com$/.test(domain)||!token||!/^\d{4}-(01|04|07|10)$/.test(version))
    return {configured:false,async collect(){throw new AppError(503,'Shopify-Zugangsdaten fehlen oder sind ungültig.');}};
  const origin='https://'+domain;
  async function request(url){
    if(new URL(url).origin!==origin)throw new AppError(502,'Ungültiger Shopify-Folgeseitenlink.');
    for(let i=0;i<3;i++){
      let res;try{res=await fetcher(url,{headers:{'X-Shopify-Access-Token':token,'Accept':'application/json'},signal:AbortSignal.timeout(15000),redirect:'error'});}catch{throw new AppError(502,'Shopify ist nicht erreichbar.');}
      if(res.status===429&&i<2){await wait(Math.min(5000,1000*Number(res.headers.get('retry-after')||1)));continue;}
      if(!res.ok)throw new AppError(502,'Shopify antwortete mit HTTP '+res.status+'. Zugang und Berechtigungen prüfen.');
      return res;
    }
    throw new AppError(502,'Shopify-Limit erreicht.');
  }
  return {configured:true,sources,async collect(date){
    if(date<addDays(localDate(),-59)){
      const response=await request(origin+'/admin/oauth/access_scopes.json');
      const json=await response.json();
      if(!json.access_scopes?.some(s=>s.handle==='read_all_orders'))throw new AppError(422,'Shopify-Berechtigung read_all_orders fehlt; historische Tage können nicht zuverlässig abgerufen werden.');
    }
    const {from,until}=dayWindow(date);
    const params=new URLSearchParams({status:'any',created_at_min:from,created_at_max:until,limit:'250',order:'created_at asc',fields:'id,created_at,cancelled_at,test,source_name,financial_status,currency,total_price,total_tax,current_total_price,total_outstanding,line_items,refunds'});
    let url=origin+'/admin/api/'+version+'/orders.json?'+params;
    const orders=[];const seen=new Set();
    while(url){if(seen.size>=100||seen.has(url))throw new AppError(502,'Shopify-Seitenlimit überschritten; keine unvollständigen Tagesdaten gespeichert.');seen.add(url);
      const res=await request(url);const json=await res.json();if(!Array.isArray(json.orders))throw new AppError(502,'Shopify-Antwort ist ungültig.');orders.push(...json.orders);
      const link=res.headers.get('link')||'';url=link.match(/<([^>]+)>\s*;\s*rel="?next"?/i)?.[1]||null;
    }
    return summarize(orders,date,sources);
  }};
}
