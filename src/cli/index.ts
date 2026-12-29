import { levels, stamp } from '../shared/timing.js';
import { measuredDetail } from '../server/measure.js';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isBuiltin } from 'node:module';
import { z } from 'zod';

const help = `Cutdesk · Local review workspace

  cutdesk init [--dir .] [--agents-md]
  cutdesk serve [--port 4780] [--host 127.0.0.1] [--allow-host <hostname>] [--demo] [--open]
  cutdesk add <files...> --asset <id> --stage <stage> [--name <name>]
              [--note <text>] [--author <name>] [--variant <label>] [--rationale <text>]
              [--kind <model|video|audio|image|web|tuner|doc>] [--source <path>]... [--prompt <text>] [--gate <receipt.json>]
  cutdesk restore <asset> [--stage <stage>] [--version v002|2] [--out-media <path>] [--dry-run] [--force]
  cutdesk diff <asset> [--stage <stage>] [--from v001|1] [--to v002|2] [--json]
  cutdesk stats [--json]
  cutdesk matrix [--project <id>] [--stage <stage>] [--out matrix.html] [--json]
  cutdesk pin <asset> --frame <n> --note <text> [--fps <rate>] [--file <name>] [--version v002] [--stage <stage>]
  cutdesk notes [--asset <id>] [--stage <stage>] [--json]
  cutdesk wait --asset <id> [--stage <stage>] [--timeout 300]
  cutdesk export <assetId> [--out review-card.html]
  cutdesk mcp [--demo]
  cutdesk doctor

  Stages    brief, concept, model, look, in_engine, final
  Options   --data .cutdesk   --fixtures fixtures   --project <id>   --help
  Repeat --variant and --rationale in file order. Repeat --allow-host or separate hosts with commas.
  Restore defaults to the current stage and latest version. --force backs up changed files first.
  Diff compares the previous and latest sources at the current stage. Stats covers the entire CAS.
  Supplied paths are relative to the current working directory. Timeouts use seconds.`;

function openBrowser(url: string) {
  const cmd = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(cmd,process.platform === 'win32' ? ['url.dll,FileProtocolHandler',url] : [url],
    {stdio:'ignore',detached:true,windowsHide:true});
  child.on('error',() => console.error('Open the displayed address manually.'));
  child.unref();
}
const workflow = [
  '# Cutdesk workflow for Claude, Codex, Gemini and MCP agents',
  '',
  'Run commands from the project root. Keep secrets out of sources and prompts.',
  '1. Submit each revision with the same asset ID and stage. Repeat --source for each script.',
  '   cutdesk add render.png --asset crate --stage look --source build.py --prompt "Weathered crate"',
  '2. Wait for feedback with cutdesk wait --asset crate --stage look and follow the review notes.',
  '3. Preview recovery with cutdesk restore crate --stage look --version v001 --dry-run.',
  '   Remove --dry-run to restore sources. Add --out-media render.png to export the media.',
  '   Use --force only after checking changes. Originals are saved under .cutdesk/backups/.',
  '',
].join('\n');

function writeText(path: string, text: string) {
  if (existsSync(path) && readFileSync(path,'utf8') === text) return;
  const temp = path+'.'+randomUUID()+'.tmp';
  writeFileSync(temp,text,{flag:'wx'});
  renameSync(temp,path);
}

async function init(dir: string, includeAgents: boolean) {
  const {safePath} = await import('../server/db.js');
  const {openStore} = await import('../server/seed.js');
  mkdirSync(dir,{recursive:true});
  const root = realpathSync(dir);
  const dataDir = safePath(root,'.cutdesk');
  const store = openStore({dataDir});
  store.db.close();
  mkdirSync(safePath(dataDir,'cas'),{recursive:true});
  const guide = safePath(dataDir,'AGENT_WORKFLOW.md');
  writeText(guide,workflow);
  if (includeAgents) {
    const path = safePath(root,'AGENTS.md');
    const original = existsSync(path) ? readFileSync(path,'utf8') : '';
    const begin = '<!-- cutdesk:begin -->', end = '<!-- cutdesk:end -->';
    const i = original.indexOf(begin), j = original.indexOf(end);
    const nl = original.includes('\r\n') ? '\r\n' : '\n';
    const block = [begin,'Read .cutdesk/AGENT_WORKFLOW.md for submission, review and restore commands.',end].join(nl);
    if (i === -1 && j === -1) {
      writeText(path,original+(original && !original.endsWith('\n') ? nl : '')+block+nl);
    } else {
      if (i === -1 || j < i || original.lastIndexOf(begin) !== i || original.lastIndexOf(end) !== j)
        throw Error('Ambiguous Cutdesk markers. AGENTS.md left unchanged.');
      writeText(path,original.slice(0,i)+block+original.slice(j+end.length));
    }
  }
  console.log(JSON.stringify({dataDir,workflow:guide,agentsMd:includeAgents,
    mcpServers:{cutdesk:{command:'cutdesk',args:['mcp','--data',dataDir]}}},null,2));
}

async function main() {
  const str = {type:'string'} as const, flag = {type:'boolean'} as const;
  const many = {...str,multiple:true} as const;
  const { positionals:[command,...files],values:v } = parseArgs({allowPositionals:true,options:{
    help:{...flag,short:'h'},port:str,host:str,data:str,fixtures:str,demo:flag,open:flag,project:str,
    asset:str,stage:str,name:str,note:str,author:str,kind:str,variant:many,rationale:many,'allow-host':many,
    json:flag,timeout:str,out:str,dir:str,'agents-md':flag,source:many,prompt:str,
    gate:str,frame:str,fps:str,file:str,version:str,from:str,to:str,'out-media':str,'dry-run':flag,force:flag,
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
  if (command === 'init') {
    if (v.data !== undefined) throw Error('cutdesk init always creates <dir>/.cutdesk; omit --data.');
    return init(v.dir ?? '.',v['agents-md'] ?? false);
  }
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
    console.log(JSON.stringify({node:process.version,sqlite,web:['index.html','matrix.html'].every(name=>existsSync(resolve(PKG_ROOT,'dist/web',name))),
      fixtures:existsSync(resolve(fixturesPath(v.fixtures),'tuner.spec.json'))},null,2));
    return;
  }
  if (!['add','restore','diff','stats','pin','matrix','notes','wait','export','mcp'].includes(command)) throw Error('Unknown command. Run cutdesk --help.');
  const data = resolve(v.data ?? '.cutdesk');
  if (['restore','diff','stats','pin','matrix'].includes(command) && !existsSync(resolve(data,'cutdesk.sqlite')))
    throw Error('Cutdesk store not found. Check the project directory or --data.');
  if (command === 'stats') {
    if (files.length) throw Error('cutdesk stats takes no positional arguments.');
    const {DatabaseSync} = await import('node:sqlite');
    const {safePath} = await import('../server/db.js');
    const {casStats} = await import('../server/cas.js');
    const root = realpathSync(data);
    const db = new DatabaseSync(safePath(root,'cutdesk.sqlite'),{readOnly:true});
    try {
      const stats = casStats({root,db});
      if (v.json) console.log(JSON.stringify(stats,null,2));
      else console.log([
        'CAS blobs       '+stats.blobs,
        'Logical files   '+stats.logicalFiles,
        'Logical bytes   '+stats.logicalBytes,
        'Stored bytes    '+stats.storedBytes,
        'Saved bytes     '+stats.savedBytes,
        'Backup folders  '+stats.backupDirs,
      ].join('\n'));
    } finally { db.close(); }
    return;
  }
  const {openStore} = await import('../server/seed.js');
  const {runMcp,notes,pin,submitFiles,waitVerdict,diffSources,versionNumber} = await import('../mcp/server.js');
  const store = openStore(command === 'restore' || command === 'diff' ? {dataDir:v.data} : opts);
  if (command === 'mcp') return runMcp(store);
  const args = {projectId:v.project,assetId:v.asset,stage:v.stage};
  try {
    switch (command) {
      case 'add': {
        if ((v.variant?.length ?? 0) > files.length || (v.rationale?.length ?? 0) > files.length)
          throw Error('Provide at most one variant and one rationale per file.');
        const entries = files.map((path,i) => ({path,variantLabel:v.variant?.[i],rationale:v.rationale?.[i]}));
        const added = submitFiles(store,{...args,files:entries,name:v.name,note:v.note,author:v.author,kind:v.kind,
          sources:v.source,prompt:v.prompt},{gate:v.gate});
        console.log(JSON.stringify(added));
        break;
      }
      case 'matrix': {
        if (files.length) throw Error('Use --project and --stage to filter the matrix.');
        const {matrix,exportMatrix} = await import('../server/matrix.js');
        const result = await matrix(store,{projectId:v.project,stage:v.stage});
        if (v.out) exportMatrix(store,result,resolve(v.out));
        if (v.json) console.log(JSON.stringify(result,null,2));
        else {
          console.log(result.projectName+' · '+result.clips.length+' clips · '+result.url);
          for (const clip of result.clips) console.log([clip.name,'v'+clip.version,clip.aspect,
            clip.file.durationSec ? clip.file.durationSec.toFixed(2)+'s' : '—',levels(clip.file).replace('LUFS','LUFS-I'),
            clip.gate,clip.listening,clip.verdict ?? 'Pending'].join('  '));
          if (v.out) console.log('Exported '+resolve(v.out)+' and its .media folder');
        }
        break;
      }
      case 'restore': {
        if (files.length !== 1) throw Error('Provide one asset id.');
        const {stageId} = await import('../server/db.js');
        const {restoreVersion} = await import('../server/sources.js');
        const version = versionNumber.optional().parse(v.version);
        const result = restoreVersion(store,{projectId:v.project,assetId:files[0],stage:stageId.optional().parse(v.stage),
          version,outMedia:v['out-media'],dryRun:v['dry-run'],force:v.force});
        console.log(JSON.stringify(result,null,2));
        break;
      }
      case 'diff': {
        if (files.length !== 1) throw Error('Provide one asset id.');
        const result = diffSources(store,{...args,assetId:files[0],from:v.from,to:v.to});
        if (v.json) return console.log(JSON.stringify(result,null,2));
        const changed = result.diffs.filter(d => d.status !== 'unchanged');
        if (!changed.length) return console.log('No source changes.');
        const prefix = {add:'+',del:'-',context:' '};
        for (const diff of changed) {
          console.log('--- '+(diff.status === 'added' ? '/dev/null' : 'v'+diff.fromVersion+'/'+diff.path));
          console.log('+++ '+(diff.status === 'removed' ? '/dev/null' : 'v'+diff.toVersion+'/'+diff.path));
          for (const line of diff.lines) console.log(prefix[line.kind]+line.text);
        }
        break;
      }
      case 'pin': {
        if (files.length !== 1 || !v.frame?.trim()) throw Error('Provide one asset id and --frame.');
        const result = await pin(store,{...args,assetId:files[0],fileName:v.file,frame:Number(v.frame),
          fps:v.fps === undefined ? undefined : Number(v.fps),version:v.version,text:v.note,author:v.author});
        console.log(v.json ? JSON.stringify(result) : stamp(result)+' · '+result.text);
        break;
      }
      case 'notes': {
        const items = await notes(store,args);
        if (v.json) console.log(JSON.stringify(items,null,2));
        else for (const item of items) {
          console.log(item.assetId+' / '+item.stage+' v'+item.version+' · '+item.status);
          for (const f of item.files) console.log('  '+f.name+' · '+levels(f));
          for (const a of item.annotations) console.log('  '+(a.resolved ? '[x]' : '[ ]')+' '+(a.timeSec === undefined ? '' : stamp(a)+' · ')+a.author+' · '+a.text);
          if (item.decision) console.log('  '+item.decision.status+' · '+item.decision.summary);
        }
        break;
      }
      case 'wait': console.log(JSON.stringify(await waitVerdict(store,{...args,timeout:Number(v.timeout ?? 300)}))); break;
      case 'export': {
        if (!files[0]) throw Error('Provide an asset id.');
        const {exportCard} = await import('../server/export.js');
        const out = resolve(v.out ?? 'review-card.html');
        writeFileSync(out,exportCard(await measuredDetail(store,files[0],v.project)));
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
