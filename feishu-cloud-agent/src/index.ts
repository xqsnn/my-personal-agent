import http from 'node:http';
import { loadConfig } from './config.js';
import { AgentDispatcher } from './dispatcher.js';
import { FeishuBridge } from './feishu.js';
import { SessionStore } from './store.js';
import { EventJournal, handleBridgeRequest } from './bridge.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const store = new SessionStore({
    dataDir: config.dataDir,
    defaultHarness: config.defaultHarness,
    defaultModel: config.deepseekModel,
    defaultCwd: config.workspaceDir,
  });

  const dispatcher = new AgentDispatcher(config, store);
  const journal = new EventJournal(config.dataDir, Boolean(config.aomiBridgeToken));
  dispatcher.setJournal(journal);
  const availability = await dispatcher.getAvailability();
  console.log('[boot] harness availability:', availability);

  let feishuBridge: FeishuBridge | null = null;
  if (config.feishuAppId && config.feishuAppSecret) {
    feishuBridge = new FeishuBridge(config, dispatcher);
    feishuBridge.start();
  } else {
    console.warn(
      '[boot] FEISHU_APP_ID / FEISHU_APP_SECRET 未配置，飞书长连接暂未启动。请在环境变量中配置后重启容器。',
    );
  }

  journal.record({
    type: 'boot',
    meta: { bridgeEnabled: Boolean(config.aomiBridgeToken), availability },
  });

  const server = http.createServer((req, res) => {
    void handleBridgeRequest(req, res, {
      token: config.aomiBridgeToken,
      journal,
      dispatcher,
      createReply: feishuBridge ? (chatId) => feishuBridge!.createReply(chatId) : null,
    })
      .then((handled) => {
        if (handled) return;
        handleHealth(req, res);
      })
      .catch((err) => {
        console.error('[bridge] request handler error:', err);
        if (!res.headersSent) res.writeHead(500);
        res.end('Internal Server Error');
      });
  });

  function handleHealth(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.url === '/healthz' || req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          feishuConnected: feishuBridge?.isConnected() ?? false,
          defaultHarness: config.defaultHarness,
          defaultModel: config.deepseekModel,
          availability,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  }

  server.listen(config.port, '0.0.0.0', () => {
    console.log(`[boot] health server listening on http://0.0.0.0:${config.port}/healthz`);
  });

  const shutdown = (signal: string) => {
    console.log(`[boot] received ${signal}, shutting down...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[boot] fatal error:', err);
  process.exit(1);
});
