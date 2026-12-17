#!/usr/bin/env python3
# Execute only on TrueNAS, interactively. Password is never written to disk.
import getpass, json, urllib.request, urllib.parse, pathlib, os, time, sys
ROOT=pathlib.Path('/mnt/Apps_VMs/LaProfumoteca-Shopify-Klara-Sync')
API='https://api.klara.ch'
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*a,**kw): return None
op=urllib.request.build_opener(NoRedirect())
def call(path, form=None, headers=None):
    h=dict(headers or {})
    h['Accept']='application/json'
    data=None
    if form is not None:
        h['Content-Type']='application/x-www-form-urlencoded'
        data=urllib.parse.urlencode(form).encode()
    with op.open(urllib.request.Request(API+path,data=data,headers=h),timeout=25) as r:
        return json.load(r)
def main():
    key=(ROOT/'klara.key').read_text().strip()
    current=call('/core/v1/accounting/companies/current',headers={'X-API-KEY':key})
    company_uri=current['companyUri']; company_id=company_uri.rsplit('/',1)[-1]; tenant_id=company_uri.split('/')[-3]
    if not company_id.isdigit():
        raise ValueError('company id missing')
    username=input('KLARA Benutzername (E-Mail): ').strip()
    password=getpass.getpass('KLARA Passwort (unsichtbar): ')
    tenants=call('/core/latest/tenants',{'username':username,'password':password})
    match=[t for t in tenants if str(t['company_id'])==company_id and t['tenant_id']==tenant_id]
    if len(match)!=1:
        raise ValueError('company mismatch')
    tenant=match[0]
    j=call('/core/latest/token',{'grant_type':'password','username':username,'password':password,'tenant_id':tenant['tenant_id'],'company_id':company_id})
    password=None
    access=j['access_token']; refresh=j['refreshToken']
    check=call('/core/v1/accounting/companies/current',headers={'Authorization':'Bearer '+access})
    if check.get('companyUri')!=company_uri:
        raise ValueError('token company mismatch')
    state=dict(companyId=company_id,tenantId=tenant['tenant_id'],accessToken=access,refreshToken=refresh,expiresAt=int(time.time()*1000)+int(j['expires_in'])*1000,refreshExpiresAt=int(time.time()*1000)+int(j['refresh_expires_in'])*1000)
    folder=ROOT/'data'/'klara-auth'
    folder.mkdir(mode=0o700,exist_ok=True);os.chown(folder,1000,1000);os.chmod(folder,0o700)
    tmp=folder/'.token.new'
    fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w') as f:
        json.dump(state,f);f.flush();os.fsync(f.fileno())
    os.chown(tmp,1000,1000);os.replace(tmp,folder/'token.json')
    print('KLARA_TOKEN_SAVED. Passwort wurde nicht gespeichert.')
    print('Access- und Refresh-Token erhalten, Firmenzuordnung erfolgreich.')
try:main()
except urllib.error.HTTPError as e:
    print('KLARA_TOKEN_SETUP_FAILED HTTP',e.code);sys.exit(1)
except Exception:
    print('KLARA_TOKEN_SETUP_FAILED: Konfiguration oder Firmenzuordnung prüfen.');sys.exit(1)
