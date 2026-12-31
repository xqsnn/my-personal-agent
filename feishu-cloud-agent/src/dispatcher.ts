import type { AppConfig } from './config.js';
import { ClaudeCodeAdapter } from './harnesses/claude.js';
import { DshAdapter } from './harnesses/dsh.js';
import { HermesAdapter } from './harnesses/hermes.js';
import type { HarnessAdapter, HarnessName } from './harnesses/types.js';
import type { SessionStore } from './store.js';
import type { EventJournal } from './bridge.js';

export interface ReplyHandle {
  update(text: string): Promise<void>;
  finish(text: string): Promise<void>;
}

export class AgentDispatcher {
  private readonly config: AppConfig;
  private readonly store: SessionStore;
  private readonly adapters: Record<HarnessName, HarnessAdapter>;
  private readonly activeQueues = new Map<string, Promise<void>>();
  private journal: EventJournal | null = null;

  setJournal(journal: EventJournal): void {
    this.journal = journal;
  }

  constructor(config: AppConfig, store: SessionStore) {
    this.config = config;
    this.store = store;
    this.adapters = {
      claude: new ClaudeCodeAdapter(config),
      hermes: new HermesAdapter(config),
      dsh: new DshAdapter(config),
    };
  }

  async getAvailability(): Promise<Record<HarnessName, boolean>> {
    const [claude, hermes, dsh] = await Promise.all([
      this.adapters.claude.isAvailable(),
      this.adapters.hermes.isAvailable(),
      this.adapters.dsh.isAvailable(),
    ]);
    return { claude, hermes, dsh };
  }

  enqueue(
    chatId: string,
    text: string,
    createReply: () => Promise<ReplyHandle>,
    origin: 'feishu' | 'bridge' = 'feishu',
  ): void {
    const prev = this.activeQueues.get(chatId) ?? Promise.resolve();
    const next = prev
      .then(() => this.handleMessage(chatId, text, createReply, origin))
      .catch((err) => {
        console.error(`[dispatcher] unhandled error for chat ${chatId}:`, err);
      })
      .finally(() => {
        if (this.activeQueues.get(chatId) === next) {
          this.activeQueues.delete(chatId);
        }
      });
    this.activeQueues.set(chatId, next);
  }

  private async handleMessage(
    chatId: string,
    rawText: string,
    createReply: () => Promise<ReplyHandle>,
    origin: 'feishu' | 'bridge' = 'feishu',
  ): Promise<void> {
    const text = rawText.trim();
    if (!text) return;

    if (origin === 'feishu') {
      this.journal?.record({ type: 'inbound', chatId, text });
    }
    let innerReply: ReplyHandle;
    try {
      innerReply = await createReply();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.journal?.record({ type: 'error', chatId, text: `createReply failed: ${message}` });
      throw err;
    }
    const reply: ReplyHandle = {
      update: (t) => innerReply.update(t),
      finish: async (t) => {
        this.journal?.record({ type: 'outbound', chatId, text: t });
        await innerReply.finish(t);
      },
    };

    if (text.startsWith('/')) {
      const cmdReply = await this.handleCommand(chatId, text);
      await reply.finish(cmdReply);
      return;
    }

    const session = this.store.getOrCreate(chatId);
    const adapter = this.adapters[session.harness];

    try {
      const result = await adapter.run({
        prompt: text,
        sessionId: session.harnessSessionIds[session.harness],
        model: session.model,
        cwd: session.cwd,
        timeoutMs: this.config.harnessTimeoutMs,
        onChunk: (partial) => {
          void reply.update(partial);
        },
      });

      if (result.sessionId) {
        this.store.update(chatId, {
          harnessSessionIds: { [session.harness]: result.sessionId },
        });
      }

      await reply.finish(result.text);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.journal?.record({ type: 'error', chatId, text: message });
      await reply.finish(`❌ [${adapter.displayName}] ${message}`);
    }
  }

  private async handleCommand(chatId: string, text: string): Promise<string> {
    const parts = text.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = parts[1]?.trim();

    if (cmd === '/help') {
      return [
        '🤖 云端个人助理指令列表：',
        '• `/use <claude|hermes|dsh>` — 切换底层 Harness',
        '• `/model <model_name>` — 切换模型（如 `deepseek-chat` / `deepseek-reasoner`）',
        '• `/new` — 重置当前对话上下文',
        '• `/status` — 查看当前 Harness、模型、会话与可用性状态',
        '• `/help` — 显示此帮助信息',
      ].join('\n');
    }

    if (cmd === '/use') {
      if (arg !== 'claude' && arg !== 'hermes' && arg !== 'dsh') {
        return '用法：`/use <claude|hermes|dsh>`';
      }
      const adapter = this.adapters[arg];
      const ok = await adapter.isAvailable();
      this.store.update(chatId, { harness: arg });
      return ok
        ? `✅ 已切换 Harness 为：**${adapter.displayName}** (\`${arg}\`)`
        : `⚠️ 已切换 Harness 为：**${adapter.displayName}** (\`${arg}\`)，但检测到该 CLI 尚未在容器中安装。`;
    }

    if (cmd === '/model') {
      if (!arg) {
        const session = this.store.getOrCreate(chatId);
        return `当前模型：\`${session.model}\`\n用法：\`/model <deepseek-chat|deepseek-reasoner|其他模型名>\``;
      }
      this.store.update(chatId, { model: arg });
      return `✅ 已切换模型为：\`${arg}\``;
    }

    if (cmd === '/new' || cmd === '/reset') {
      this.store.resetSession(chatId);
      return '🆕 已重置当前对话上下文，下一条消息将开启新会话。';
    }

    if (cmd === '/status') {
      const session = this.store.getOrCreate(chatId);
      const avail = await this.getAvailability();
      const sid = session.harnessSessionIds[session.harness] || '（新会话）';
      return [
        '📊 **当前状态**',
        `- Harness：\`${session.harness}\` (${this.adapters[session.harness].displayName})`,
        `- 模型：\`${session.model}\``,
        `- 会话 ID：\`${sid}\``,
        `- 工作目录：\`${session.cwd}\``,
        `- 可用性：claude=${avail.claude ? '✅' : '❌'} | hermes=${avail.hermes ? '✅' : '❌'} | dsh=${avail.dsh ? '✅' : '❌'}`,
      ].join('\n');
    }

    return `未知指令：\`${cmd}\`，发送 \`/help\` 查看可用指令。`;
  }
}
