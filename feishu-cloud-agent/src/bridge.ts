import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import type { AgentDispatcher, ReplyHandle } from './dispatcher.js';

/**
 * aomi bridge: lets the "main" aomi (Muse) perceive this Feishu agent's
 * activity and hand it tasks, without taking over its voice in the group.
 *
 * - Every inbound prompt and outbound reply is appended to
 *   <dataDir>/host/events/YYYY-MM-DD.jsonl (append-only).
 * - GET  /aomi/events?since=<seq>&limit=<n>  reads events after a cursor.
 * - POST /aomi/tasks { chatId, instruction } enqueues a task on the normal
 *   dispatcher queue for that chat; the agent executes and replies in the
 *   chat through its usual streaming card.
 *
 * Both endpoints require `Authorization: Bearer <AOMI_BRIDGE_TOKEN>`.
 * When the token env var is unset the bridge is fully disabled (404),
 * so deploying this code changes nothing until the owner opts in.
 */

export interface BridgeEvent {
  seq: number;
  ts: string;
  type: 'inbound' | 'outbound' | 'task' | 'error' | 'boot';
  chatId?: string;
  text?: string;
  meta?: Record<string, unknown>;
}

const MAX_TEXT = 8000;
const MAX_LIMIT = 500;

function truncate(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…[truncated]` : text;
}

export class EventJournal {
  private readonly dir: string;
  private readonly enabled: boolean;
  private counter = 0;
  private lastSeq = 0;

  constructor(dataDir: string, enabled: boolean) {
    this.dir = path.join(dataDir, 'host', 'events');
    this.enabled = enabled;
  }

  record(event: Omit<BridgeEvent, 'seq' | 'ts'>): void {
    // No token configured: bridge fully off, including journaling.
    if (!this.enabled) return;
    const now = new Date();
    const entry: BridgeEvent = {
      seq: (this.lastSeq = Math.max(now.getTime() * 1000 + (this.counter++ % 1000), this.lastSeq + 1)),
      ts: now.toISOString(),
      ...event,
      text: event.text === undefined ? undefined : truncate(event.text),
    };
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = path.join(this.dir, `${now.toISOString().slice(0, 10)}.jsonl`);
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch (err) {
      // Journaling must never break the chat path.
      console.error('[bridge] failed to append event:', err);
    }
  }

  readSince(since: number, limit: number): { events: BridgeEvent[]; cursor: number } {
    const events: BridgeEvent[] = [];
    let files: string[] = [];
    try {
      files = fs
        .readdirSync(this.dir)
        .filter((f) => f.endsWith('.jsonl'))
        .sort()
        .slice(-7);
    } catch {
      return { events, cursor: since };
    }
    for (const file of files) {
      let lines: string[];
      try {
        lines = fs.readFileSync(path.join(this.dir, file), 'utf8').split('\n');
      } catch {
        continue;
      }
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as BridgeEvent;
          if (typeof entry.seq === 'number' && entry.seq > since) {
            events.push(entry);
          }
        } catch {
          // Skip a torn last line from a crash mid-append.
        }
      }
    }
    events.sort((a, b) => a.seq - b.seq);
    const page = events.slice(0, limit);
    return { events: page, cursor: page.length ? page[page.length - 1].seq : since };
  }
}

function authorized(req: http.IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? '';
  const presented = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!presented) return false;
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface BridgeDeps {
  token: string;
  journal: EventJournal;
  dispatcher: AgentDispatcher;
  /** Creates the agent's normal streaming reply in a chat; null if Feishu is off. */
  createReply: ((chatId: string) => Promise<ReplyHandle>) | null;
}

/** Returns true when the request was a bridge request (handled or rejected). */
export async function handleBridgeRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: BridgeDeps,
): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return true;
  }
  if (!url.pathname.startsWith('/aomi/')) return false;

  // Disabled or unauthenticated: indistinguishable from "no such route".
  if (!deps.token || !authorized(req, deps.token)) {
    res.writeHead(404);
    res.end('Not Found');
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/aomi/events') {
    const since = Number(url.searchParams.get('since') ?? 0) || 0;
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(url.searchParams.get('limit') ?? 100) || 100));
    sendJson(res, 200, deps.journal.readSince(since, limit));
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/aomi/tasks') {
    let payload: { chatId?: unknown; instruction?: unknown };
    try {
      payload = JSON.parse(await readBody(req)) as typeof payload;
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
      return true;
    }
    const chatId = typeof payload.chatId === 'string' ? payload.chatId.trim() : '';
    const instruction =
      typeof payload.instruction === 'string' ? payload.instruction.trim() : '';
    if (!chatId || !instruction) {
      sendJson(res, 400, { ok: false, error: 'chatId and instruction are required' });
      return true;
    }
    if (!deps.createReply) {
      sendJson(res, 503, { ok: false, error: 'feishu bridge is not running' });
      return true;
    }
    deps.journal.record({ type: 'task', chatId, text: instruction });
    const prompt = `[来自 aomi 本体的任务] ${instruction}`;
    deps.dispatcher.enqueue(chatId, prompt, () => deps.createReply!(chatId), 'bridge');
    sendJson(res, 202, { ok: true, queued: true, chatId });
    return true;
  }

  res.writeHead(404);
  res.end('Not Found');
  return true;
}
