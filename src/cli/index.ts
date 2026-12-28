import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isBuiltin } from 'node:module';
import { z } from 'zod';

const help = `Cutdesk · Local review workspace

  cutdesk serve [--port 4780] [--host 127.0.0.1] [--allow-host <hostname>] [--demo] [--open]
  cutdesk add <files...> --asset <id> --stage <stage> [--name <name>]
              [--note <text>] [--author <name>] [--variant <label>] [--rationale <text>]
              [--kind <model|video|audio|image|web|tuner|doc>]
  cutdesk notes [--asset <id>] [--stage <stage>] [--json]
  cutdesk wait --asset <id> [--stage <stage>] [--timeout 300]
  cutdesk export <assetId> [--out review-card.html]
  cutdesk mcp [--demo]
  cutdesk doctor

  Stages    brief, concept, model, look, in_engine, final
  Options   --data .cutdesk   --fixtures fixtures   --project <id>   --help
  Repeat --variant and --rationale in file order. Repeat --allow-host or separate hosts with commas.
  Supplied paths are relative to the current working directory. Timeouts use seconds.`;

function openBrowser(url: string) {
  const cmd = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(cmd,process.platform === 'win32' ? ['url.dll,FileProtocolHandler',url] : [url],
    {stdio:'ignore',detached:true,windowsHide:true});
  child.on('error',() => console.error('Open the displayed address manually.'));
  child.unref();
}
async function main() {
  const str = {type:'string'} as const, flag = {type:'boolean'} as const;
  const many = {...str,multiple:true} as const;
  const { positionals:[command,...files],values:v } = parseArgs({allowPositionals:true,options:{
    help:{...flag,short:'h'},port:str,host:str,data:str,fixtures:str,demo:flag,open:flag,project:str,
    asset:str,stage:str,name:str,note:str,author:str,kind:str,variant:many,rationale:many,'allow-host':many,
    json:flag,timeout:str,out:str,
  }});
  if (v.help || !command || command === 'help') return console.log(help);
  const [major,minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || major === 22 && minor < 5) throw Error('Node 22.5 or later is required.');
  if (!isBuiltin('node:sqlite') && !process.execArgv.includes('--experimental-sqlite')) {
    const child = spawn(process.execPath,['--experimental-sqlite',...process.execArgv,...process.argv.slice(1)],{stdio:'inherit'});
    child.on('exit',code => { process.exitCode = code ?? 1; });
    return;
  }
  const opts = {dataDir:v.data,fixturesDir:v.fixtures,demo:v.demo};
  if (command === 'serve') {
    const { startServer } = await import('../server/app.js');
    const host = (v.host ?? '127.0.0.1').replace(/^\[([a-fA-F0-9:]+)\]$/,'$1');
    const port = z.coerce.number().int().min(0).max(65535).parse(v.port ?? 4780);
    const allowHosts = v['allow-host']?.flatMap(value => value.split(','));
    const server = startServer({...opts,port,host,allowHosts});
    server.on('error',err => { console.error(err.message); process.exitCode = 1; });
    server.on('listening',() => {
      const address = server.address();
      if (!address || typeof address === 'string') return;
      const url = 'http://'+(host.includes(':') ? '['+host+']' : host)+':'+address.port;
      console.log('Cutdesk listening at '+url);
      if (v.open) openBrowser(url);
    });
    const close = () => { server.events.close(); server.close(); };
    process.once('SIGINT',close);
    process.once('SIGTERM',close);
    return;
  }
  if (command === 'doctor') {
    const {PKG_ROOT,fixturesPath} = await import('../server/seed.js');
    const {DatabaseSync} = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    const {sqlite} = db.prepare('SELECT sqlite_version() AS sqlite').get()!;
    db.close();
    console.log(JSON.stringify({node:process.version,sqlite,web:existsSync(resolve(PKG_ROOT,'dist/web/index.html')),
      fixtures:existsSync(resolve(fixturesPath(v.fixtures),'tuner.spec.json'))},null,2));
    return;
  }
  if (!['add','notes','wait','export','mcp'].includes(command)) throw Error('Unknown command. Run cutdesk --help.');
  const {openStore} = await import('../server/seed.js');
  const {runMcp,notes,submitFiles,waitVerdict} = await import('../mcp/server.js');
  const store = openStore(opts);
  if (command === 'mcp') return runMcp(store);
  const args = {projectId:v.project,assetId:v.asset,stage:v.stage};
  try {
    switch (command) {
      case 'add': {
        if ((v.variant?.length ?? 0) > files.length || (v.rationale?.length ?? 0) > files.length)
          throw Error('Provide at most one variant and one rationale per file.');
        const entries = files.map((path,i) => ({path,variantLabel:v.variant?.[i],rationale:v.rationale?.[i]}));
        const added = submitFiles(store,{...args,files:entries,name:v.name,note:v.note,author:v.author,kind:v.kind});
        console.log(JSON.stringify(added));
        break;
      }
      case 'notes': {
        const items = notes(store,args);
        if (v.json) console.log(JSON.stringify(items,null,2));
        else for (const item of items) {
          console.log(item.assetId+' / '+item.stage+' v'+item.version+' · '+item.status);
          for (const a of item.annotations) console.log('  '+(a.resolved ? '[x]' : '[ ]')+' '+a.author+' · '+a.text);
          if (item.decision) console.log('  '+item.decision.status+' · '+item.decision.summary);
        }
        break;
      }
      case 'wait': console.log(JSON.stringify(await waitVerdict(store,{...args,timeout:Number(v.timeout ?? 300)}))); break;
      case 'export': {
        if (!files[0]) throw Error('Provide an asset id.');
        const {exportCard} = await import('../server/export.js');
        const out = resolve(v.out ?? 'review-card.html');
        writeFileSync(out,exportCard(store.detail(files[0],v.project)));
        console.log('Exported '+out);
        break;
      }
    }
  } finally { store.db.close(); }
}

main().catch(error => {
  console.error(error instanceof z.ZodError ? error.issues.map(i => i.path.join('.')+' '+i.message).join('\n') : error.message);
  process.exitCode = 1;
});
