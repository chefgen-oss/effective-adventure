#!/usr/bin/env node

const { listen } = require('../src/index');

const args = process.argv.slice(2);
const port = parseInt(args[args.indexOf('--port') + 1], 10) || parseInt(process.env.PORT, 10) || 8765;
const model = args[args.indexOf('--model') + 1] || process.env.OPENAI_MODEL || 'gpt-realtime-2.1';
const apiKey = args[args.indexOf('--key') + 1] || process.env.OPENAI_API_KEY;
const clientSecret = args[args.indexOf('--secret') + 1] || process.env.OPENAI_CLIENT_SECRET || null;

if (!apiKey && !clientSecret) {
  console.error('realtime-shim: missing OPENAI_API_KEY or --key / --secret');
  process.exit(1);
}

const server = listen(port, { apiKey, model, clientSecret });
console.log(`realtime-shim listening on ws://localhost:${port} (model: ${model})`);

process.on('SIGINT', () => {
  server.close();
  process.exit(0);
});
