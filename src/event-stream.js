const https = require('https');
const { URL } = require('url');

const SSE_EVENT = Symbol('event');
const SSE_DATA = Symbol('data');
const SSE_RETRY = Symbol('retry');

function parseSSE(chunk) {
  const lines = chunk.toString().split(/\r?\n/);
  const events = [];
  let current = {};

  for (const line of lines) {
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();

    if (field === 'event') current[SSE_EVENT] = value;
    else if (field === 'data') {
      const prev = current[SSE_DATA] || '';
      current[SSE_DATA] = prev ? prev + '\n' + value : value;
    } else if (field === 'retry') current[SSE_RETRY] = parseInt(value, 10);
  }

  if (current[SSE_DATA]) {
    events.push({
      type: current[SSE_EVENT] || 'message',
      data: current[SSE_DATA],
    });
  }
  return events;
}

class EventStreamClient {
  constructor(url, headers, onEvent, onError) {
    this.url = url;
    this.headers = headers;
    this.onEvent = onEvent;
    this.onError = onError;
    this.buffer = '';
    this.aborted = false;
  }

  connect() {
    const parsed = new URL(this.url);
    const options = {
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: {
        ...this.headers,
        Accept: 'text/event-stream',
      },
    };

    this.req = https.request(options, (res) => {
      if (res.statusCode !== 200) {
        const body = [];
        res.on('data', (chunk) => body.push(chunk));
        res.on('end', () => {
          const err = new Error(`EventStream HTTP ${res.statusCode}: ${Buffer.concat(body).toString()}`);
          this.onError(err);
        });
        return;
      }

      res.on('data', (chunk) => {
        if (this.aborted) return;
        this.buffer += chunk.toString();
        const events = parseSSE(this.buffer);
        for (const evt of events) {
          try {
            const parsed = JSON.parse(evt.data);
            this.onEvent(parsed);
          } catch {
            this.onEvent({ type: 'raw', data: evt.data });
          }
        }
        this.buffer = '';
      });

      res.on('end', () => {
        if (!this.aborted) {
          this.onError(new Error('EventStream connection closed'));
        }
      });
    });

    this.req.on('error', (err) => {
      if (!this.aborted) this.onError(err);
    });

    this.req.end();
  }

  close() {
    this.aborted = true;
    if (this.req) this.req.destroy();
  }
}

module.exports = { EventStreamClient };
