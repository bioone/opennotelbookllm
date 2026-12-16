// From the extracted project root. Only a new temporary fixture created by tests/fixtures.mjs is opened.
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import path from 'node:path'
const {startCore}=await import(pathToFileURL(path.resolve('tests/fixtures.mjs')))
const a=await startCore()
try {
 const d=new DatabaseSync(path.join(a.dataDir,'notebook.sqlite3'),{readOnly:true})
 const tables=d.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
 const counts=d.prepare("SELECT type,count(*) n FROM sqlite_schema GROUP BY type").all()
 console.log(JSON.stringify({schema:d.prepare('SELECT version FROM schema_meta').get().version,counts,tables},null,2))
 d.close()
} finally {await a.cleanup()}
