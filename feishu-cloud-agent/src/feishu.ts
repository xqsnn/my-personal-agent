import fs from 'node:fs';
import path from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';
import type { AppConfig } from './config.js';
import type { AgentDispatcher, ReplyHandle } from './dispatcher.js';
import { execCommand } from './harnesses/exec.js';

const MAX_CHUNK_LEN = 3500;
const MAX_CARD_LEN = 8000;
const PATCH_INTERVAL_MS = 600;
const DEDUP_MAX_SIZE = 500;
const META_CACHE_TTL_MS = 10 * 60 * 1000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface MentionItem {
  key?: string;
  name?: string;
  id?: {
    open_id?: string;
    user_id?: string;
    union_id?: string;
  };
}

function resolveMentions(text: string, mentions?: MentionItem[]): string {
  let result = text;
  if (mentions && mentions.length > 0) {
    for (const m of mentions) {
      if (m.key && m.name) {
        result = result.split(m.key).join(`@${m.name}`);
      }
    }
  }
  return result.replace(/@_user_\d+\s*/g, '').trim();
}

function buildMarkdownCard(content: string): string {
  return JSON.stringify({
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    elements: [
      {
        tag: 'markdown',
        content: content || '…',
      },
    ],
  });
}

function splitText(text: string, maxLen = MAX_CHUNK_LEN): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let splitAt = remaining.lastIndexOf('\n', maxLen);
    if (splitAt < maxLen * 0.5) {
      splitAt = maxLen;
    }
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n/, '');
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

interface PostElement {
  tag?: string;
  text?: string;
  image_key?: string;
}

interface PostBody {
  title?: string;
  content?: PostElement[][];
}

function parsePostContent(
  rawContent: string,
  mentions?: MentionItem[],
): { text: string; imageKeys: string[] } {
  const parsed = JSON.parse(rawContent) as Record<string, unknown>;
  const body: PostBody =
    (parsed.zh_cn as PostBody) ||
    (parsed.en_us as PostBody) ||
    (parsed as unknown as PostBody);

  const lines: string[] = [];
  const imageKeys: string[] = [];

  if (body.title) {
    lines.push(body.title);
  }

  for (const row of body.content ?? []) {
    const rowTexts: string[] = [];
    for (const el of row) {
      if (el.tag === 'text' && el.text) {
        rowTexts.push(el.text);
      } else if (el.tag === 'img' && el.image_key) {
        imageKeys.push(el.image_key);
      }
    }
    if (rowTexts.length > 0) {
      lines.push(rowTexts.join(''));
    }
  }

  return {
    text: resolveMentions(lines.join('\n'), mentions),
    imageKeys,
  };
}

export class FeishuBridge {
  private readonly config: AppConfig;
  private readonly client: lark.Client;
  private readonly wsClient: lark.WSClient;
  private readonly dispatcher: AgentDispatcher;
  private readonly uploadsDir: string;
  private readonly seenMessageIds = new Set<string>();
  private readonly userNameCache = new Map<string, CacheEntry<string | null>>();
  private readonly chatNameCache = new Map<string, CacheEntry<string | null>>();
  private connected = false;

  constructor(config: AppConfig, dispatcher: AgentDispatcher) {
    this.config = config;
    this.dispatcher = dispatcher;
    this.uploadsDir = path.join(config.workspaceDir, 'uploads');
    fs.mkdirSync(this.uploadsDir, { recursive: true });

    this.client = new lark.Client({
      appId: config.feishuAppId,
      appSecret: config.feishuAppSecret,
      appType: lark.AppType.SelfBuild,
      domain: lark.Domain.Feishu,
    });
    this.wsClient = new lark.WSClient({
      appId: config.feishuAppId,
      appSecret: config.feishuAppSecret,
      domain: lark.Domain.Feishu,
      loggerLevel: lark.LoggerLevel.info,
    });
  }

  isConnected(): boolean {
    return this.connected;
  }

  private rememberMessage(messageId: string): boolean {
    if (this.seenMessageIds.has(messageId)) {
      return false;
    }
    this.seenMessageIds.add(messageId);
    if (this.seenMessageIds.size > DEDUP_MAX_SIZE) {
      const first = this.seenMessageIds.values().next().value;
      if (first) this.seenMessageIds.delete(first);
    }
    return true;
  }

  private async downloadResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    ext: string,
  ): Promise<string> {
    const safeKey = fileKey.replace(/[^a-zA-Z0-9_-]/g, '');
    const filePath = path.join(this.uploadsDir, `${Date.now()}-${safeKey}.${ext}`);
    const resp = await this.client.im.messageResource.get({
      path: {
        message_id: messageId,
        file_key: fileKey,
      },
      params: {
        type,
      },
    });
    await resp.writeFile(filePath);
    return filePath;
  }

  private async transcribeWithExternalAsr(audioPath: string): Promise<string | null> {
    const wavPath = `${audioPath}.wav`;
    try {
      const ff = await execCommand(
        'ffmpeg',
        ['-y', '-i', audioPath, '-ar', '16000', '-ac', '1', wavPath],
        { timeoutMs: 30_000 },
      );
      if (ff.code !== 0 || !fs.existsSync(wavPath)) {
        console.warn('[feishu] ffmpeg wav convert failed:', ff.stderr.slice(0, 300));
        return null;
      }

      const audioBuffer = fs.readFileSync(wavPath);
      const form = new FormData();
      form.append('file', new Blob([audioBuffer], { type: 'audio/wav' }), 'audio.wav');
      form.append('model', this.config.asrModel);

      const resp = await fetch(this.config.asrApiUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.asrApiKey}`,
        },
        body: form,
      });

      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        console.warn(`[feishu] external ASR failed HTTP ${resp.status}: ${errBody.slice(0, 300)}`);
        return null;
      }

      const data = (await resp.json()) as { text?: string };
      return data?.text?.trim() || null;
    } catch (err) {
      console.warn('[feishu] external ASR error:', err);
      return null;
    } finally {
      if (fs.existsSync(wavPath)) {
        fs.unlinkSync(wavPath);
      }
    }
  }

  private async transcribeAudio(audioPath: string, messageId: string): Promise<string | null> {
    if (this.config.asrApiKey) {
      const text = await this.transcribeWithExternalAsr(audioPath);
      if (text) return text;
    }

    const pcmPath = `${audioPath}.pcm`;
    try {
      const ff = await execCommand(
        'ffmpeg',
        ['-y', '-i', audioPath, '-ar', '16000', '-ac', '1', '-f', 's16le', pcmPath],
        { timeoutMs: 30_000 },
      );
      if (ff.code !== 0 || !fs.existsSync(pcmPath)) {
        console.warn('[feishu] ffmpeg convert failed:', ff.stderr.slice(0, 300));
        return null;
      }

      const speechBase64 = fs.readFileSync(pcmPath).toString('base64');
      const res = await this.client.speech_to_text.v1.speech.fileRecognize({
        data: {
          speech: { speech: speechBase64 },
          config: {
            file_id: messageId.slice(0, 16),
            format: 'pcm',
            engine_type: '16k_auto',
          },
        },
      });
      const text = res?.data?.recognition_text?.trim();
      return text || null;
    } catch (err) {
      console.warn('[feishu] speech_to_text failed, falling back to file path:', err);
      return null;
    } finally {
      if (fs.existsSync(pcmPath)) {
        fs.unlinkSync(pcmPath);
      }
    }
  }

  private async getUserName(openId: string): Promise<string | null> {
    const cached = this.userNameCache.get(openId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    try {
      const resp = await this.client.contact.user.get({
        path: { user_id: openId },
        params: { user_id_type: 'open_id' },
      });
      const name = resp?.data?.user?.name || resp?.data?.user?.en_name || null;
      this.userNameCache.set(openId, { value: name, expiresAt: Date.now() + META_CACHE_TTL_MS });
      return name;
    } catch (err) {
      console.warn(`[feishu] failed to fetch user name for ${openId}:`, err);
      this.userNameCache.set(openId, { value: null, expiresAt: Date.now() + META_CACHE_TTL_MS });
      return null;
    }
  }

  private async getChatName(chatId: string): Promise<string | null> {
    const cached = this.chatNameCache.get(chatId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    try {
      const resp = await this.client.im.chat.get({
        path: { chat_id: chatId },
      });
      const name = resp?.data?.name || null;
      this.chatNameCache.set(chatId, { value: name, expiresAt: Date.now() + META_CACHE_TTL_MS });
      return name;
    } catch (err) {
      console.warn(`[feishu] failed to fetch chat name for ${chatId}:`, err);
      this.chatNameCache.set(chatId, { value: null, expiresAt: Date.now() + META_CACHE_TTL_MS });
      return null;
    }
  }

  private async buildContextHeader(params: {
    chatId: string;
    chatType?: string;
    senderOpenId?: string;
    senderUserId?: string;
    senderType?: string;
  }): Promise<string> {
    const { chatId, chatType, senderOpenId, senderUserId, senderType } = params;
    const isGroup = chatType === 'group';

    const [chatName, userName] = await Promise.all([
      isGroup ? this.getChatName(chatId) : Promise.resolve(null),
      senderOpenId ? this.getUserName(senderOpenId) : Promise.resolve(null),
    ]);

    let sourcePart: string;
    if (isGroup) {
      sourcePart = chatName
        ? `群聊「${chatName}」(chat_id: ${chatId})`
        : `群聊 (chat_id: ${chatId})`;
    } else if (chatType === 'p2p') {
      sourcePart = `私聊 (chat_id: ${chatId})`;
    } else {
      sourcePart = `${chatType || '未知会话'} (chat_id: ${chatId})`;
    }

    const idParts: string[] = [];
    if (senderOpenId) idParts.push(`open_id: ${senderOpenId}`);
    if (senderUserId) idParts.push(`user_id: ${senderUserId}`);
    const idSuffix = idParts.length > 0 ? ` (${idParts.join(', ')})` : '';

    let senderPart: string;
    if (userName) {
      senderPart = `${userName}${idSuffix}`;
    } else if (idParts.length > 0) {
      senderPart = idParts.join(', ');
    } else {
      senderPart = senderType || 'unknown';
    }

    return `[消息来源: ${sourcePart} | 发送者: ${senderPart}]`;
  }

  private async buildPrompt(
    messageId: string,
    messageType: string | undefined,
    rawContent: string | undefined,
    mentions?: MentionItem[],
  ): Promise<string | null> {
    if (!rawContent) return null;

    if (messageType === 'text') {
      try {
        const parsed = JSON.parse(rawContent) as { text?: string };
        return resolveMentions(parsed.text ?? '', mentions) || null;
      } catch {
        return rawContent.trim() || null;
      }
    }

    if (messageType === 'image') {
      const parsed = JSON.parse(rawContent) as { image_key?: string };
      if (!parsed.image_key) return null;
      const filePath = await this.downloadResource(messageId, parsed.image_key, 'image', 'png');
      return `用户发送了一张图片，已保存到本地路径：${filePath}\n请直接读取并查看该图片后回复用户。`;
    }

    if (messageType === 'audio') {
      const parsed = JSON.parse(rawContent) as { file_key?: string };
      if (!parsed.file_key) return null;
      const audioPath = await this.downloadResource(messageId, parsed.file_key, 'file', 'opus');
      const transcript = await this.transcribeAudio(audioPath, messageId);
      if (transcript) {
        return `[语音转文字] ${transcript}`;
      }
      return `用户发送了一条语音消息，已保存到本地路径：${audioPath}（飞书语音转文字暂未开通或识别失败）。请尽量处理或提示用户开通飞书 speech_to_text 权限。`;
    }

    if (messageType === 'post') {
      const { text, imageKeys } = parsePostContent(rawContent, mentions);
      const savedPaths: string[] = [];
      for (const key of imageKeys) {
        savedPaths.push(await this.downloadResource(messageId, key, 'image', 'png'));
      }
      if (!text && savedPaths.length === 0) return null;
      const parts: string[] = [];
      if (text) parts.push(text);
      if (savedPaths.length > 0) {
        parts.push(
          `附带图片已保存到本地路径：\n${savedPaths.map((p) => `- ${p}`).join('\n')}\n请直接读取并查看这些图片后回复用户。`,
        );
      }
      return parts.join('\n\n');
    }

    return null;
  }

  private async sendText(chatId: string, text: string): Promise<void> {
    const chunks = splitText(text);
    for (const chunk of chunks) {
      await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'text',
          content: JSON.stringify({ text: chunk }),
        },
      });
    }
  }

  private async sendCard(chatId: string, markdown: string): Promise<string | null> {
    try {
      const resp = await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: buildMarkdownCard(markdown),
        },
      });
      return resp?.data?.message_id ?? null;
    } catch (err) {
      console.error(`[feishu] failed to create card for chat=${chatId}:`, err);
      return null;
    }
  }

  private async patchCard(messageId: string, markdown: string): Promise<void> {
    await this.client.im.message.patch({
      path: { message_id: messageId },
      data: { content: buildMarkdownCard(markdown) },
    });
  }

  /** Public wrapper so the aomi bridge can queue tasks with normal replies. */
  createReply(chatId: string): Promise<ReplyHandle> {
    return this.createStreamingReply(chatId);
  }

  private async createStreamingReply(chatId: string): Promise<ReplyHandle> {
    const cardMessageId = await this.sendCard(chatId, '✨ aomi 正在思考中...');
    let lastPatchedAt = 0;
    let lastText = '';
    let pendingText: string | null = null;
    let timer: NodeJS.Timeout | undefined;
    let inflight: Promise<void> = Promise.resolve();
    let finished = false;

    const flushPatch = (text: string, streaming: boolean) => {
      if (!cardMessageId) return;
      const display = streaming
        ? `${text.slice(0, MAX_CARD_LEN - 4)} ▌`
        : text.slice(0, MAX_CARD_LEN);
      if (display === lastText) return;
      lastText = display;
      lastPatchedAt = Date.now();
      inflight = inflight
        .then(() => this.patchCard(cardMessageId, display))
        .catch((err) => {
          console.warn(`[feishu] patchCard failed msg=${cardMessageId}:`, err);
        });
    };

    return {
      update: async (text: string) => {
        if (finished || !cardMessageId || !text.trim()) return;
        const elapsed = Date.now() - lastPatchedAt;
        if (elapsed >= PATCH_INTERVAL_MS) {
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          pendingText = null;
          flushPatch(text, true);
        } else {
          pendingText = text;
          if (!timer) {
            timer = setTimeout(() => {
              timer = undefined;
              if (!finished && pendingText) {
                const next = pendingText;
                pendingText = null;
                flushPatch(next, true);
              }
            }, PATCH_INTERVAL_MS - elapsed);
          }
        }
      },
      finish: async (text: string) => {
        finished = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        pendingText = null;

        if (!cardMessageId) {
          await this.sendText(chatId, text);
          return;
        }

        const chunks = splitText(text, MAX_CARD_LEN);
        flushPatch(chunks[0] || '（无输出）', false);
        await inflight;

        for (let i = 1; i < chunks.length; i++) {
          await this.sendCard(chatId, chunks[i]);
        }
      },
    };
  }

  start(): void {
    const eventDispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data) => {
        const msg = data?.message;
        const sender = data?.sender;
        const messageId = msg?.message_id;
        const chatId = msg?.chat_id;
        if (!messageId || !chatId) return;

        if (!this.rememberMessage(messageId)) {
          return;
        }

        let body: string | null = null;
        try {
          body = await this.buildPrompt(
            messageId,
            msg.message_type,
            msg.content,
            msg.mentions as MentionItem[] | undefined,
          );
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          console.error(`[feishu] failed to parse/download msg=${messageId}:`, err);
          await this.sendText(
            chatId,
            `下载媒体资源失败（请确认飞书应用已开通 im:resource 权限）：${detail}`,
          );
          return;
        }

        if (!body) {
          await this.sendText(
            chatId,
            `暂不支持该消息类型（${msg.message_type ?? 'unknown'}），目前支持文本、语音、图片和图文混排消息。`,
          );
          return;
        }

        const header = await this.buildContextHeader({
          chatId,
          chatType: msg.chat_type,
          senderOpenId: sender?.sender_id?.open_id,
          senderUserId: sender?.sender_id?.user_id,
          senderType: sender?.sender_type,
        });
        const prompt = `${header}\n${body}`;

        console.log(
          `[feishu] recv chat=${chatId} chatType=${msg.chat_type ?? 'unknown'} sender=${sender?.sender_id?.open_id ?? 'unknown'} msg=${messageId} type=${msg.message_type} len=${prompt.length}`,
        );
        this.dispatcher.enqueue(chatId, prompt, () => this.createStreamingReply(chatId));
      },
    });

    this.wsClient.start({ eventDispatcher });
    this.connected = true;
    console.log('[feishu] WebSocket long-connection client started.');
  }
}
