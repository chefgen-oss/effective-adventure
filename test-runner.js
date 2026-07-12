import { spawn } from 'child_process';

const proc = spawn('node', [
  '--experimental-vm-modules',
  'node_modules/jest/bin/jest.js',
  '--verbose',
  '--no-coverage'
], {
  stdio: 'inherit',
  shell: false
});

proc.on('exit', (code) => {
  process.exit(code ?? 0);
});
