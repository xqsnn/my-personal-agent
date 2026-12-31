import path from 'node:path';
import type { HarnessName } from './harnesses/types.js';

function parseHarness(raw: string | undefined): HarnessName {
  if (raw === 'claude' || raw === 'hermes' || raw === 'dsh') {
    return raw;
  }
  return 'claude';
}

export interface AppConfig {
  feishuAppId: string;
  feishuAppSecret: string;
  deepseekApiKey: string;
  deepseekModel: string;
  anthropicBaseUrl: string;
  openaiBaseUrl: string;
  defaultHarness: HarnessName;
  dataDir: string;
  workspaceDir: string;
  port: number;
  harnessTimeoutMs: number;
  claudeBin: string;
  hermesBin: string;
  dshBin: string;
  asrApiUrl: string;
  asrApiKey: string;
  asrModel: string;
  /** Bearer token for the aomi bridge; empty disables it. */
  aomiBridgeToken: string;
}

export function loadConfig(): AppConfig {
  const dataDir = path.resolve(process.env.DATA_DIR || '/data');
  return {
    feishuAppId: (process.env.FEISHU_APP_ID || '').trim(),
    feishuAppSecret: (process.env.FEISHU_APP_SECRET || '').trim(),
    deepseekApiKey: (process.env.DEEPSEEK_API_KEY || '').trim(),
    deepseekModel: (process.env.DEEPSEEK_MODEL || 'deepseek-chat').trim(),
    anthropicBaseUrl: (process.env.ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic').trim(),
    openaiBaseUrl: (process.env.OPENAI_BASE_URL || 'https://api.deepseek.com/v1').trim(),
    defaultHarness: parseHarness(process.env.DEFAULT_HARNESS?.trim()),
    dataDir,
    workspaceDir: path.join(dataDir, 'workspace'),
    port: Number(process.env.PORT || 3000),
    harnessTimeoutMs: Number(process.env.HARNESS_TIMEOUT_MS || 300_000),
    claudeBin: (process.env.CLAUDE_BIN || 'claude').trim(),
    hermesBin: (process.env.HERMES_BIN || 'hermes').trim(),
    dshBin: (process.env.DSH_BIN || 'dsh').trim(),
    asrApiUrl: (
      process.env.ASR_API_URL || 'https://api.siliconflow.cn/v1/audio/transcriptions'
    ).trim(),
    asrApiKey: (process.env.ASR_API_KEY || '').trim(),
    asrModel: (process.env.ASR_MODEL || 'FunAudioLLM/SenseVoiceSmall').trim(),
    aomiBridgeToken: (process.env.AOMI_BRIDGE_TOKEN || '').trim(),
  };
}
