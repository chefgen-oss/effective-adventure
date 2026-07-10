const WebSocket = require('ws');
const https = require('https');
const { EventStreamClient } = require('./event-stream');
const protocol = require('./protocol');

class SessionBridge {
  constructor(options = {}) {
    this.apiKey = options.apiKey || process.env.OPENAI_API_KEY;
    this.model = options.model || 'gpt-realtime-2.1';
    this.v2BaseUrl = options.v2BaseUrl || 'https://api.openai.com';
    this.clientSecret = options.clientSecret || null;
    this.sessionId = null;
    this.eventStream = null;
    this.opened = false;
    this.clientWs = null;
    this.pendingQueue = [];
    this.audioAccumulator = Buffer.alloc(0);
    this.audioFrameSize = 960 * 2;
    this.maxPending = 1000;
  }

  attachClient(clientWs) {
    this.clientWs = clientWs;
    clientWs.on('message', (data) => this.handleV1Message(data));
    clientWs.on('close', () => this.cleanup());
    clientWs.on('error', () => this.cleanup());
    return this;
  }

  async initialize() {
    if (this.clientSecret) {
      await this.createSessionWithSecret();
    } else {
      await this.createSession();
    }
    this.connectV2EventStream();
  }

  createSession() {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({
        model: this.model,
        voice: 'alloy',
      });
      const options = {
        hostname: 'api.openai.com',
        port: 443,
        path: '/v1/realtime/sessions',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      };

      const req = https.request(options, (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw);
            if (res.statusCode === 200 || res.statusCode === 201) {
              this.sessionId = parsed.id || parsed.session?.id;
              this.clientSecret = parsed.client_secret?.value || parsed.client_secret;
              this.opened = true;
              this.flushPending();
              resolve(parsed);
            } else {
              reject(new Error(`Session creation failed: ${res.statusCode} ${raw}`));
            }
          } catch (err) {
            reject(err);
          }
        });
      });

      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }

  createSessionWithSecret() {
    this.sessionId = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this.opened = true;
    this.flushPending();
    return Promise.resolve({ id: this.sessionId, client_secret: this.clientSecret });
  }

  connectV2EventStream() {
    const url = `${this.v2BaseUrl}/v1/realtime/sessions/${this.sessionId}`;
    const headers = {
      Authorization: `Bearer ${this.clientSecret || this.apiKey}`,
    };

    this.eventStream = new EventStreamClient(
      url,
      headers,
      (evt) => this.handleV2Event(evt),
      (err) => this.handleStreamError(err)
    );
    this.eventStream.connect();
  }

  handleV1Message(data) {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (!this.opened) {
      if (this.pendingQueue.length < this.maxPending) {
        this.pendingQueue.push(message);
      }
      return;
    }

    const v2Messages = protocol.translateV1ToV2(message);
    for (const v2Msg of v2Messages) {
      this.sendV2(v2Msg);
    }
  }

  handleV2Event(message) {
    const v1Messages = protocol.translateV2ToV1(message);
    if (!v1Messages) return;
    if (!Array.isArray(v1Messages)) {
      this.sendV1(v1Messages);
      return;
    }
    for (const v1Msg of v1Messages) {
      this.sendV1(v1Msg);
    }
  }

  sendV1(message) {
    if (this.clientWs && this.clientWs.readyState === WebSocket.OPEN) {
      this.clientWs.send(JSON.stringify(message));
    }
  }

  sendV2(message) {
    if (!this.eventStream) return;
    this.eventStream.req.write(`data: ${JSON.stringify(message)}\n\n`);
  }

  flushPending() {
    while (this.pendingQueue.length > 0) {
      const msg = this.pendingQueue.shift();
      this.handleV1Message(JSON.stringify(msg));
    }
  }

  handleStreamError(err) {
    if (this.clientWs && this.clientWs.readyState === WebSocket.OPEN) {
      this.clientWs.send(JSON.stringify({ type: 'error', error: { message: err.message } }));
    }
  }

  cleanup() {
    if (this.eventStream) {
      this.eventStream.close();
      this.eventStream = null;
    }
    this.opened = false;
    this.pendingQueue = [];
  }
}

module.exports = { SessionBridge };
