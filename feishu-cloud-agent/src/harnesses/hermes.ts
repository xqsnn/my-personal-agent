import type { AppConfig } from '../config.js';
import { checkBinary, execCommand } from './exec.js';
import type { HarnessAdapter, HarnessRunOptions, HarnessRunResult } from './types.js';

export class HermesAdapter implements HarnessAdapter {
  readonly name = 'hermes' as const;
  readonly displayName = 'Hermes Agent (NousResearch)';
  private readonly config: AppConfig;

  constructor(config: AppConfig) {
    this.config = config;
  }

  async isAvailable(): Promise<boolean> {
    return checkBinary(this.config.hermesBin);
  }

  async run(opts: HarnessRunOptions): Promise<HarnessRunResult> {
    const available = await this.isAvailable();
    if (!available) {
      throw new Error(
        '当前容器尚未安装 NousResearch hermes-agent CLI。' +
          '可在容器内执行 `curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash` 安装，或使用 `/use claude` 切换回 Claude Code。',
      );
    }

    if (!this.config.deepseekApiKey) {
      throw new Error('未配置 DEEPSEEK_API_KEY，无法调用 Hermes Agent。');
    }

    const args = ['chat', '-q', opts.prompt, '--model', opts.model];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      OPENAI_API_KEY: this.config.deepseekApiKey,
      OPENAI_BASE_URL: this.config.openaiBaseUrl,
      DEEPSEEK_API_KEY: this.config.deepseekApiKey,
    };

    const res = await execCommand(this.config.hermesBin, args, {
      cwd: opts.cwd,
      env,
      timeoutMs: opts.timeoutMs,
    });

    if (res.timedOut) {
      throw new Error(`Hermes Agent 执行超时（>${Math.round(opts.timeoutMs / 1000)}s）。`);
    }

    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout || `exit code ${res.code}`).trim().slice(0, 1500);
      throw new Error(`Hermes Agent 执行失败：${detail}`);
    }

    return {
      text: res.stdout.trim() || '（无输出）',
      sessionId: opts.sessionId,
    };
  }
}
