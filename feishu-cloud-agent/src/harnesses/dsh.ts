import type { AppConfig } from '../config.js';
import { checkBinary, execCommand } from './exec.js';
import type { HarnessAdapter, HarnessRunOptions, HarnessRunResult } from './types.js';

export class DshAdapter implements HarnessAdapter {
  readonly name = 'dsh' as const;
  readonly displayName = 'DeepSeek Harness (DSH)';
  private readonly config: AppConfig;

  constructor(config: AppConfig) {
    this.config = config;
  }

  async isAvailable(): Promise<boolean> {
    return checkBinary(this.config.dshBin);
  }

  async run(opts: HarnessRunOptions): Promise<HarnessRunResult> {
    const available = await this.isAvailable();
    if (!available) {
      throw new Error(
        'DeepSeek Harness (dsh) 适配器接口已预留，但当前镜像未安装 dsh CLI。' +
          '待确认公网容器安装方式后即可无缝启用，当前请使用 `/use claude`。',
      );
    }

    const args = ['-p', opts.prompt];
    const res = await execCommand(this.config.dshBin, args, {
      cwd: opts.cwd,
      env: {
        ...process.env,
        DEEPSEEK_API_KEY: this.config.deepseekApiKey,
      },
      timeoutMs: opts.timeoutMs,
    });

    if (res.timedOut) {
      throw new Error(`DeepSeek Harness 执行超时（>${Math.round(opts.timeoutMs / 1000)}s）。`);
    }

    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout || `exit code ${res.code}`).trim().slice(0, 1500);
      throw new Error(`DeepSeek Harness 执行失败：${detail}`);
    }

    return {
      text: res.stdout.trim() || '（无输出）',
      sessionId: opts.sessionId,
    };
  }
}
