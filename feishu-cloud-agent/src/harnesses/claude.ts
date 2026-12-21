import { spawn } from 'node:child_process';
import type { AppConfig } from '../config.js';
import { checkBinary } from './exec.js';
import type { HarnessAdapter, HarnessRunOptions, HarnessRunResult } from './types.js';

interface StreamLine {
  type?: string;
  result?: string;
  session_id?: string;
  event?: {
    type?: string;
    delta?: {
      type?: string;
      text?: string;
    };
  };
  message?: {
    content?: Array<{ type?: string; text?: string }>;
  };
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly name = 'claude' as const;
  readonly displayName = 'Claude Code';
  private readonly config: AppConfig;

  constructor(config: AppConfig) {
    this.config = config;
  }

  async isAvailable(): Promise<boolean> {
    return checkBinary(this.config.claudeBin);
  }

  async run(opts: HarnessRunOptions): Promise<HarnessRunResult> {
    if (!this.config.deepseekApiKey) {
      throw new Error('未配置 DEEPSEEK_API_KEY，无法调用 Claude Code。');
    }

    const args = [
      '-p',
      opts.prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--dangerously-skip-permissions',
      '--model',
      opts.model,
    ];

    if (opts.sessionId) {
      args.push('--resume', opts.sessionId);
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ANTHROPIC_BASE_URL: this.config.anthropicBaseUrl,
      ANTHROPIC_AUTH_TOKEN: this.config.deepseekApiKey,
      ANTHROPIC_API_KEY: this.config.deepseekApiKey,
      ANTHROPIC_MODEL: opts.model,
      ANTHROPIC_SMALL_FAST_MODEL: opts.model,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };

    return new Promise<HarnessRunResult>((resolve, reject) => {
      const child = spawn(this.config.claudeBin, args, {
        cwd: opts.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let buffer = '';
      let rawStdout = '';
      let stderr = '';
      let accumulated = '';
      let finalResult: string | undefined;
      let sessionId: string | undefined = opts.sessionId;
      let timedOut = false;

      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        let parsed: StreamLine;
        try {
          parsed = JSON.parse(trimmed) as StreamLine;
        } catch {
          return;
        }

        if (parsed.session_id) {
          sessionId = parsed.session_id;
        }

        if (
          parsed.type === 'stream_event' &&
          parsed.event?.type === 'content_block_delta' &&
          parsed.event.delta?.type === 'text_delta' &&
          parsed.event.delta.text
        ) {
          accumulated += parsed.event.delta.text;
          opts.onChunk?.(accumulated);
          return;
        }

        if (parsed.type === 'assistant' && Array.isArray(parsed.message?.content)) {
          const text = parsed.message.content
            .filter((b) => b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('');
          if (text && text.length > accumulated.length) {
            accumulated = text;
            opts.onChunk?.(accumulated);
          }
          return;
        }

        if (parsed.type === 'result' && typeof parsed.result === 'string') {
          finalResult = parsed.result;
        }
      };

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');

      child.stdout.on('data', (chunk: string) => {
        rawStdout += chunk;
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          processLine(line);
        }
      });

      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });

      let timer: NodeJS.Timeout | undefined;
      if (opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
        }, opts.timeoutMs);
      }

      child.on('error', (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });

      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        if (buffer.trim()) {
          processLine(buffer);
        }

        if (timedOut) {
          reject(new Error(`Claude Code 执行超时（>${Math.round(opts.timeoutMs / 1000)}s）。`));
          return;
        }

        const text = (finalResult ?? accumulated).trim();
        if (code !== 0 && !text) {
          const detail = (stderr || rawStdout || `exit code ${code}`).trim().slice(0, 1500);
          reject(new Error(`Claude Code 执行失败：${detail}`));
          return;
        }

        resolve({
          text: text || '（无输出）',
          sessionId,
        });
      });
    });
  }
}
