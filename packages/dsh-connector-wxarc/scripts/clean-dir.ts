import fs from 'node:fs';
import path from 'node:path';

const targetArg = process.argv[2];

if (!targetArg) {
  process.stderr.write('Usage: node scripts/clean-dir.ts <target-dir>\n');
  process.exit(1);
}

const targetDir = path.resolve(process.cwd(), targetArg);
fs.rmSync(targetDir, { recursive: true, force: true });
