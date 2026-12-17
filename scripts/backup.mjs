import {DatabaseSync,backup} from 'node:sqlite';
import {resolve} from 'node:path';
import {mkdirSync,existsSync} from 'node:fs';
const dir=resolve(process.env.DATA_DIR||'data');
const dbpath=resolve(dir,'connector.sqlite');
if(!existsSync(dbpath))throw Error('Datenbank nicht gefunden.');
const folder=resolve(dir,'backups');mkdirSync(folder,{recursive:true});
const file=resolve(folder,'connector-'+new Date().toISOString().replace(/[:.]/g,'-')+'.sqlite');
const db=new DatabaseSync(dbpath,{readOnly:true});
try{await backup(db,file);console.log('SQLite-Sicherung erstellt:',file);}finally{db.close();}
