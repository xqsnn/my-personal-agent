import fs from 'node:fs';
import path from 'node:path';
import type { HarnessName } from './harnesses/types.js';

export interface ChatSession {
  chatId: string;
  harness: HarnessName;
  model: string;
  cwd: string;
  harnessSessionIds: Partial<Record<HarnessName, string>>;
  updatedAt: string;
}

export class SessionStore {
  private readonly filePath: string;
  private readonly defaultHarness: HarnessName;
  private readonly defaultModel: string;
  private readonly defaultCwd: string;
  private sessions: Record<string, ChatSession> = {};

  constructor(opts: {
    dataDir: string;
    defaultHarness: HarnessName;
    defaultModel: string;
    defaultCwd: string;
  }) {
    this.filePath = path.join(opts.dataDir, 'sessions.json');
    this.defaultHarness = opts.defaultHarness;
    this.defaultModel = opts.defaultModel;
    this.defaultCwd = opts.defaultCwd;

    fs.mkdirSync(opts.dataDir, { recursive: true });
    fs.mkdirSync(opts.defaultCwd, { recursive: true });
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, ChatSession>;
      if (parsed && typeof parsed === 'object') {
        this.sessions = parsed;
      }
    } catch (err) {
      console.error('[store] failed to load sessions.json, starting fresh:', err);
      this.sessions = {};
    }
  }

  private save(): void {
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.sessions, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  getOrCreate(chatId: string): ChatSession {
    let session = this.sessions[chatId];
    if (!session) {
      session = {
        chatId,
        harness: this.defaultHarness,
        model: this.defaultModel,
        cwd: this.defaultCwd,
        harnessSessionIds: {},
        updatedAt: new Date().toISOString(),
      };
      this.sessions[chatId] = session;
      this.save();
    }
    return session;
  }

  update(chatId: string, patch: Partial<Omit<ChatSession, 'chatId'>>): ChatSession {
    const current = this.getOrCreate(chatId);
    const next: ChatSession = {
      ...current,
      ...patch,
      harnessSessionIds: {
        ...current.harnessSessionIds,
        ...(patch.harnessSessionIds ?? {}),
      },
      updatedAt: new Date().toISOString(),
    };
    this.sessions[chatId] = next;
    this.save();
    return next;
  }

  resetSession(chatId: string): ChatSession {
    const current = this.getOrCreate(chatId);
    const next: ChatSession = {
      ...current,
      harnessSessionIds: {},
      updatedAt: new Date().toISOString(),
    };
    this.sessions[chatId] = next;
    this.save();
    return next;
  }
}
