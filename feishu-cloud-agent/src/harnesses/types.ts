export type HarnessName = 'claude' | 'hermes' | 'dsh';

export interface HarnessRunOptions {
  prompt: string;
  sessionId?: string;
  model: string;
  cwd: string;
  timeoutMs: number;
  onChunk?: (accumulatedText: string) => void;
}

export interface HarnessRunResult {
  text: string;
  sessionId?: string;
}

export interface HarnessAdapter {
  readonly name: HarnessName;
  readonly displayName: string;
  isAvailable(): Promise<boolean>;
  run(opts: HarnessRunOptions): Promise<HarnessRunResult>;
}
