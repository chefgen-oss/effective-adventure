const WebSocket = require('ws');
const { SessionBridge } = require('./bridge');

function listen(port, handler) {
  const wss = new WebSocket.Server({ port });

  wss.on('connection', (clientWs) => {
    const bridge = new SessionBridge({
      apiKey: handler.apiKey,
      model: handler.model,
      clientSecret: handler.clientSecret,
      v2BaseUrl: handler.v2BaseUrl,
    });

    bridge.attachClient(clientWs);
    bridge.initialize().catch((err) => {
      clientWs.send(JSON.stringify({ type: 'error', error: { message: err.message } }));
      clientWs.close();
    });
  });

  return wss;
}

module.exports = { SessionBridge, listen };
