# aomi bridge：本体感知 + 指挥分身

让 Muse 里的 aomi 本体能感知这个飞书分身的举动，并给它派任务。
分身在群里的发言仍走它自己的链路（Claude Code + DeepSeek），本体不直接冒充它说话。

## 原理

- Host 把每条入站消息、出站回复、任务和错误追加写入
  `/data/host/events/YYYY-MM-DD.jsonl`（只追加，单条文本截断 8000 字）。
- 公网域名新增两个接口，都要求 `Authorization: Bearer <AOMI_BRIDGE_TOKEN>`：
  - `GET /aomi/events?since=<seq>&limit=<n>`：读游标之后的事件，返回 `{events, cursor}`。
  - `POST /aomi/tasks`，body `{"chatId": "...", "instruction": "..."}`：
    任务进入该会话的正常串行队列，分身执行后在群里用流式卡片回复，返回 202。
- 未配置 `AOMI_BRIDGE_TOKEN` 时桥完全关闭，`/aomi/*` 一律 404，
  无 token 或 token 错误同样 404，不暴露接口存在。

## 启用

1. 生成一个长随机 token（例如 `openssl rand -hex 32`），不要提交进仓库。
2. 在 Sealos 应用变量面板新增环境变量 `AOMI_BRIDGE_TOKEN=<token>`。
3. 按常规流程上线：`build_image` → `push_image` → `ship_update`。
4. 把 token 通过安全渠道给 aomi 本体（不要贴在群里）。

## 验证

```sh
# 无 token 应 404
curl -i https://agent-fcmakdnr.sealosbja.site/aomi/events

# 带 token 读事件
curl -H "Authorization: Bearer $AOMI_BRIDGE_TOKEN" \
  "https://agent-fcmakdnr.sealosbja.site/aomi/events?since=0&limit=20"

# 派一个任务（chatId 从事件的 inbound 记录里拿）
curl -X POST -H "Authorization: Bearer $AOMI_BRIDGE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"chatId":"oc_xxx","instruction":"在群里打个招呼"}' \
  https://agent-fcmakdnr.sealosbja.site/aomi/tasks
```

## 安全说明

- token 等同于「能指挥分身在群里说话」的钥匙，只给本体，泄露就换一个并重启。
- 事件日志包含群聊原文，落在 `/data` 持久卷，30 天清理策略待 v1 journal 一并做。
- 群成员应知情：分身的对话本体也能看到。
