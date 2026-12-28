#!/usr/bin/env node
/**
 * Public OSS hygiene scanner for Cutdesk v2.
 * Fails (exit 1) if local absolute home paths, private LAN IPs, or token-like strings appear.
 * Pass project-specific private terms via comma-separated CUTDESK_HYGIENE_BLOCKLIST env var.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.cutdesk', '.cutdesk-data', 'proof']);
const SKIP_FILES = new Set(['package-lock.json', 'CHECKPOINT.md', 'SHARED_CONTRACT.md']);
const TEXT_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.css', '.html', '.md', '.toml', '.svg', '.yaml', '.yml']);

const RULES = [
  { id: 'local-home-path', re: /(?:[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9._-]+|\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+)/i },
  { id: 'private-lan-ip', re: /\b(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/ },
  { id: 'tailnet-host', re: /\.ts\.net\b/i },
  { id: 'token-pattern', re: /\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/ },
  { id: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

if (process.env.CUTDESK_HYGIENE_BLOCKLIST) {
  for (const term of process.env.CUTDESK_HYGIENE_BLOCKLIST.split(',').map((s) => s.trim()).filter(Boolean)) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    RULES.push({ id: `blocklist:${term.slice(0, 3)}***`, re: new RegExp(escaped, 'i') });
  }
}

const findings = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    if (SKIP_FILES.has(entry.name)) continue;
    const rel = path.relative(ROOT, full).replace(/\\/g, '/');
    if (rel === 'scripts/check-hygiene.mjs' || rel === '.gitleaks.toml') continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!TEXT_EXTS.has(ext) && entry.name !== 'LICENSE') continue;
    const text = fs.readFileSync(full, 'utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const rule of RULES) {
        if (rule.re.test(lines[i])) {
          findings.push({ file: rel, line: i + 1, rule: rule.id });
        }
      }
    }
  }
}

walk(ROOT);

if (findings.length > 0) {
  console.error(`HYGIENE FAIL: ${findings.length} finding(s)`);
  for (const f of findings) {
    console.error(`  ${f.file}:${f.line} [${f.rule}]`);
  }
  process.exit(1);
}
console.log('HYGIENE PASS: 0 findings across repository');
