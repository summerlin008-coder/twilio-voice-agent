import { spawn } from 'node:child_process';

const serverProc = spawn('npx', ['tsx', 'server/index.ts'], { stdio: 'inherit' });
const webProc = spawn('npx', ['vite'], { stdio: 'inherit' });

function shutdown() {
  serverProc.kill('SIGTERM');
  webProc.kill('SIGTERM');
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
