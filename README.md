# realtime-shim

Drop-in proxy for the OpenAI Realtime API v1 → v2 migration.

## Install

```bash
npm install -g realtime-shim
```

## Usage

```bash
npx realtime-shim --port 8765 --model gpt-realtime-2.1 --key $OPENAI_API_KEY
```

Point your legacy v1 client at `ws://localhost:8765`.

## CLI

| Flag       | Env var              | Default               |
|------------|----------------------|-----------------------|
| `--port`   | `PORT`               | `8765`                |
| `--model`  | `OPENAI_MODEL`       | `gpt-realtime-2.1`    |
| `--key`    | `OPENAI_API_KEY`     | —                     |
| `--secret` | `OPENAI_CLIENT_SECRET` | —                  |

## What it does

Accepts legacy v1 WebSocket sessions and translates to v2 event-stream + Opus audio automatically.

## License

MIT
