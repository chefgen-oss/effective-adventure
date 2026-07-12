import { execSync } from 'child_process';

try {
  const result = execSync(
    'node --experimental-vm-modules node_modules/jest/bin/jest.js --verbose --no-coverage',
    { encoding: 'utf8', stdio: 'inherit' }
  );
} catch (err) {
  console.error('Tests failed');
  process.exit(1);
}
