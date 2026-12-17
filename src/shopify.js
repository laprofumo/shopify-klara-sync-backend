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
  async function fetchOrders(date){
    if(date<addDays(localDate(),-59)){
      const response=await request(origin+'/admin/oauth/access_scopes.json');
      const json=await response.json();
      if(!json.access_scopes?.some(s=>s.handle==='read_all_orders'))throw new AppError(422,'Shopify-Berechtigung read_all_orders fehlt; historische Tage können nicht zuverlässig abgerufen werden.');
    }
    const {from,until}=dayWindow(date);
    const params=new URLSearchParams({status:'any',created_at_min:from,created_at_max:until,limit:'250',order:'created_at asc',fields:'id,name,shipping_lines,taxes_included,created_at,cancelled_at,test,source_name,financial_status,currency,total_price,total_tax,current_total_price,total_outstanding,line_items,refunds'});
    let url=origin+'/admin/api/'+version+'/orders.json?'+params;
    const orders=[];const seen=new Set();
    while(url){if(seen.size>=100||seen.has(url))throw new AppError(502,'Shopify-Seitenlimit überschritten; keine unvollständigen Tagesdaten gespeichert.');seen.add(url);
      const res=await request(url);const json=await res.json();if(!Array.isArray(json.orders))throw new AppError(502,'Shopify-Antwort ist ungültig.');orders.push(...json.orders);
      const link=res.headers.get('link')||'';url=link.match(/<([^>]+)>\s*;\s*rel="?next"?/i)?.[1]||null;
    }
    return orders;
  }
  return {configured:true,sources,async collect(date){return summarize(await fetchOrders(date),date,sources);},
    async bookingOrders(date){
      const orders=await fetchOrders(date), summary=summarize(orders,date,sources);
      const eligible=orders.filter(o=>!o.test&&!o.cancelled_at&&o.source_name==='web'&&localDate(new Date(o.created_at))===date&&['paid','partially_refunded','refunded','partially_paid'].includes(o.financial_status));
      const fail=()=>{throw new AppError(422,'Bestellung benötigt manuelle Prüfung (Zahlung, Gutschein, MWST oder Änderung).');};
      if(summary.warnings.length||summary.giftCards||!eligible.length||eligible.length!==summary.orderCount)fail();
      const result=[];
      for(const o of eligible.sort((a,b)=>String(a.id).localeCompare(String(b.id)))){
        const gross=cents(o.total_price),vat=cents(o.total_tax);
        if(o.financial_status!=='paid'||!o.name||!/^\d+$/.test(String(o.id))||o.currency!=='CHF'||o.refunds?.length||cents(o.current_total_price)!==gross||cents(o.total_outstanding)!==0||gross<=0||vat<=0||o.taxes_included!==true)fail();
        const taxable=[...o.line_items,...(o.shipping_lines||[]).filter(l=>cents(l.price)>0)];
        if(taxable.some(l=>l.gift_card||!l.tax_lines?.length||l.tax_lines.some(t=>Number(t.rate)!==0.081))||taxable.reduce((n,l)=>n+l.tax_lines.reduce((m,t)=>m+cents(t.price),0),0)!==vat)fail();
        const res=await request(origin+'/admin/api/'+version+'/orders/'+o.id+'/transactions.json');
        const {transactions}=await res.json();
        if(!Array.isArray(transactions)||transactions.some(t=>t.kind==='refund'))fail();
        const payments=transactions.filter(t=>t.status==='success'&&['sale','capture'].includes(t.kind));
        if(payments.length!==1)fail();
        const t=payments[0];
        if(!['w | Pay with TWINT','w | Pay with Card','shopify_payments'].includes(t.gateway)||t.currency!=='CHF'||!t.processed_at||localDate(new Date(t.processed_at))!==date||cents(t.amount)!==gross||!t.id)fail();
        result.push({id:String(o.id),name:o.name,gross,vat,paymentId:String(t.id),gateway:t.gateway});
      }
      if(new Set(result.map(o=>o.id)).size!==result.length)fail();
      return {summary,orders:result};
    }};

}
