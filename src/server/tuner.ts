import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { author, identifier, now, Problem, safePath, Store } from './db.js';
import type { TunerField, TunerState } from '../shared/types.js';

const scalar = z.union([z.number().finite(),z.boolean()]);
const specSchema = z.object({
  fileName: z.string().min(1), format: z.enum(['json','toml','css','luau']),
  fields: z.array(z.object({
    id: z.string().min(1), group: z.string().default('General'), label: z.string(), path: z.string().min(1),
    type: z.enum(['number','boolean']), min: z.number().optional(), max: z.number().optional(),
    step: z.number().positive().optional(), unit: z.string().optional(), description: z.string().optional(),
    defaultValue: scalar.optional(),
  })).min(1),
});
const update = z.object({
  projectId: identifier.optional(), author, expectedHash:z.string().min(1), values:z.record(z.string(),scalar),
});
const hash = (data: string) => createHash('sha256').update(data).digest('hex');
type Span = { start:number; end:number; value:number | boolean };

// Keep offsets into the original text so untouched numbers, whitespace and comments survive.
function locate(text: string, format: TunerState['format'], targets: Set<string>) {
  const values = new Map<string, Span>();
  function add(key: string, token: string, start: number) {
    if (!targets.has(key)) return;
    if (values.has(key)) throw new Problem('Ambiguous tuner path ' + key);
    const value = token === 'true' ? true : token === 'false' ? false : Number(token.replaceAll('_',''));
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Problem('Invalid numeric field');
    values.set(key, { start,end:start+token.length,value });
  }
  if (format === 'json') {
    JSON.parse(text.replace(/^\uFEFF/,''));
    const tokens = text.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]]|[^\s,:[\]{}"]+/g);
    const next = () => tokens.next().value!;
    function walk(path: string[], token: RegExpMatchArray) {
      if (token[0] === '{') {
        for (let key = next(); key[0] !== '}'; key = next()) walk([...path,JSON.parse(key[0])],next());
      } else if (token[0] === '[') {
        let i = 0;
        for (let item = next(); item[0] !== ']'; item = next()) walk([...path,String(i++)],item);
      } else if (/^(true|false|-?\d)/.test(token[0])) add(path.join('.'),token[0],token.index!);
    }
    walk([],next());
    return values;
  }
  const mask = (match: string) => match.replace(/[^\r\n]/g,' ');
  const number = String.raw`(?:true|false|[+-]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)`;
  if (format === 'css') {
    const css = text.replace(/\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,mask);
    const pattern = new RegExp('(?:^|[;{])\\s*(--[\\w-]+)\\s*:\\s*(' + number + '(?=[a-zA-Z%]*\\s*[;}]))?','g');
    const seen = new Set<string>();
    for (const match of css.matchAll(pattern)) {
      if (!targets.has(match[1])) continue;
      if (seen.has(match[1])) throw new Problem('Ambiguous tuner path ' + match[1]);
      seen.add(match[1]);
      if (match[2]) add(match[1],match[2],match.index+match[0].length-match[2].length);
    }
  } else if (format === 'luau') {
    const source = text.replace(/--\[(=*)\[[\s\S]*?\]\1\]|--[^\r\n]*|\[(=*)\[[\s\S]*?\]\2\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60/g,mask);
    const assignment = new RegExp('^\\s*([\\w.]+)\\s*=\\s*(' + number + ')(?=\\s*;?\\s*$)','gm');
    for (const m of source.matchAll(assignment)) add(m[1],m[2],m.index+m[0].length-m[2].length);
    // Track table depth so Config.Nested.Gain cannot be mistaken for Config.Gain.
    const entry = new RegExp('(?:\\b(\\w+)\\s*=\\s*)?\\{|\\}|(?<=[{,;])\\s*(\\w+)\\s*=\\s*(' + number + ')(?=\\s*[,;}])','g');
    let depth = 0, table = '';
    for (const m of source.matchAll(entry)) {
      if (m[0].endsWith('{')) {
        if (depth++ === 0) table = m[1] ?? '';
      } else if (m[0] === '}') depth--;
      else if (depth === 1 && table) add(table+'.'+m[2],m[3],m.index+m[0].length-m[3].length);
    }
  } else {
    const source = text.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g,mask);
    const assignment = new RegExp('^\\s*([\\w.-]+)\\s*=\\s*(' + number + ')(?=\\s*(?:#.*)?$)');
    let section: string | undefined = '';
    for (const match of source.matchAll(/[^\r\n]+/g)) {
      if (/^\s*\[/.test(match[0])) {
        // Quoted keys and array tables must not inherit the previous table's prefix.
        const header = match[0].match(/^\s*\[\s*([\w.-]+)\s*\]\s*(?:#.*)?$/);
        section = header ? header[1] + '.' : undefined;
        continue;
      }
      if (section === undefined) continue;
      const pair = match[0].match(assignment);
      if (pair) add(section+pair[1],pair[2],match.index+pair[0].length-pair[2].length);
    }
  }
  return values;
}

function load(store: Store, projectId: string, expectedHash?: string) {
  const spec = safePath(store.root,projectId,'tuner.spec.json');
  if (!existsSync(spec)) throw new Problem('No tuner configured for this project',404);
  const { fileName,format,fields } = specSchema.parse(JSON.parse(readFileSync(spec,'utf8').replace(/^\uFEFF/,'')));
  const path = safePath(store.root,projectId,fileName);
  if (!existsSync(path)) throw new Problem('Tuner file unavailable',404);
  const text = readFileSync(path,'utf8');
  const digest = hash(text);
  if (expectedHash && digest !== expectedHash) throw new Problem('Config changed. Refresh before applying.',409);
  const spans = locate(text,format,new Set(fields.map(f => f.path)));
  const current = fields.map(field => {
    const value = spans.get(field.path)?.value;
    if (value === undefined || typeof value !== field.type) throw new Problem('Missing or invalid field ' + field.path);
    return { ...field,value,defaultValue:field.defaultValue ?? value };
  });
  if (new Set(fields.map(f => f.id)).size !== fields.length || new Set(fields.map(f => f.path)).size !== fields.length)
    throw new Problem('Duplicate tuner field');
  const state: TunerState = { projectId,fileName,format,hash:digest,updatedAt:statSync(path).mtime.toISOString(),
    fields:current,history:store.payloads('SELECT payload FROM tuner_saves WHERE projectId=? ORDER BY rowid DESC LIMIT 50',projectId) };
  return { path,text,spans,state };
}
export function readTuner(store: Store, project?: string) {
  return load(store,store.project(project)).state;
}
function validate(field: TunerField, value: number | boolean) {
  if (typeof value !== field.type) throw new Problem('Incorrect type for ' + field.id);
  if (typeof value === 'boolean') return;
  if (value < (field.min ?? -Infinity) || value > (field.max ?? Infinity)) throw new Problem('Out of range for ' + field.id);
  if (field.step) {
    const steps = (value-(field.min ?? 0))/field.step;
    if (!Number.isFinite(steps) || Math.abs(steps - Math.round(steps)) > 1e-7) throw new Problem('Invalid step for ' + field.id);
  }
}
export function applyTuner(store: Store, input: unknown) {
  const request = update.parse(input);
  const projectId = store.project(request.projectId);
  return store.atomic(() => {
    const { state,spans,path,text } = load(store,projectId,request.expectedHash);
    const edits = Object.entries(request.values).map(([id,value]) => {
      const field = state.fields.find(f => f.id === id);
      if (!field) throw new Problem('Unknown field ' + id);
      validate(field,value);
      const span = spans.get(field.path)!;
      let replacement = String(value);
      if (state.format === 'toml' && /^-?\d+$/.test(replacement) && /[.eE]/.test(text.slice(span.start,span.end)))
        replacement += '.0';
      return { ...span,replacement };
    });
    if (!edits.length) throw new Problem('No values supplied');
    let next = text;
    for (const edit of edits.sort((a,b) => b.start-a.start))
      next = next.slice(0,edit.start) + edit.replacement + next.slice(edit.end);
    const tmp = path + '.' + randomUUID() + '.tmp';
    const save = { at:now(),author:request.author,changes:request.values,hash:hash(next) };
    store.addProject(projectId);
    store.run('INSERT INTO tuner_saves VALUES (?,?)',projectId,JSON.stringify(save));
    store.event({ type:'tuner.applied',projectId });
    writeFileSync(tmp,next,{ flag:'wx',mode:statSync(path).mode,flush:true });
    try {
      if (hash(readFileSync(path,'utf8')) !== state.hash) throw new Problem('Config changed during save',409);
      renameSync(tmp,path);
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
    }
    return readTuner(store,projectId);
  });
}
