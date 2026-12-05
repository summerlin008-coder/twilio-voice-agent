import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const ERRORS = [];

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walk(full));
    } else if (/\.(ts|tsx|js|mjs|json|html|css|md)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

// 1. Verify required governance documents exist
for (const required of ['DESIGN_SPEC.md', 'LICENSE', '.env.example']) {
  if (!fs.existsSync(path.join(ROOT, required))) {
    ERRORS.push(`Missing required repository file: ${required}`);
  }
}

// 2. Scan source files for leaked secrets, fabricated Twilio Call SIDs, or placeholder copy
const sourceFiles = [...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'server'))];

const FORBIDDEN_PATTERNS = [
  { label: 'Placeholder Lorem ipsum', regex: /\bLorem\s+ipsum\b/i },
  { label: 'Unresolved TBD placeholder', regex: /\bTBD\b/ },
  { label: 'Hardcoded OpenAI secret key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/ },
  { label: 'Hardcoded Twilio Account SID (AC + 32 hex)', regex: /\bAC[0-9a-fA-F]{32}\b/ },
  { label: 'Hardcoded fake Twilio Call SID (CA + 32 hex outside tests)', regex: /\bCA[0-9a-fA-F]{32}\b/ },
  { label: 'Fake signature / mock tx literal', regex: /\b(?:fake_tx|mock_signature|fake_call_sid)\b/i },
];

for (const file of sourceFiles) {
  const rel = path.relative(ROOT, file);
  const isTest = rel.includes('__tests__') || rel.endsWith('.test.ts') || rel.endsWith('.test.tsx');
  const content = fs.readFileSync(file, 'utf8');

  for (const rule of FORBIDDEN_PATTERNS) {
    if (isTest && rule.label.includes('outside tests')) continue;
    if (rule.regex.test(content)) {
      ERRORS.push(`[${rel}] matched forbidden pattern: ${rule.label}`);
    }
  }
}

// 3. Verify explicit provenance isolation strings exist in UI/types
const typesFile = path.join(ROOT, 'src/engine/types.ts');
if (fs.existsSync(typesFile)) {
  const typesText = fs.readFileSync(typesFile, 'utf8');
  for (const mode of [
    'LIVE_TWILIO_CONVERSATIONRELAY',
    'LOCAL_WEBSOCKET_HARNESS',
    'OFFLINE_PROTOCOL_REPLAY',
  ]) {
    if (!typesText.includes(mode)) {
      ERRORS.push(`Missing explicit provenance mode in src/engine/types.ts: ${mode}`);
    }
  }
} else {
  ERRORS.push('Missing src/engine/types.ts');
}

if (ERRORS.length > 0) {
  console.error('verify:truth FAILED:\n' + ERRORS.map((e) => `  - ${e}`).join('\n'));
  process.exit(1);
}

console.log(`verify:truth PASSED (${sourceFiles.length} source files scanned, 0 violations)`);
