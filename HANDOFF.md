# feishu-cloud-agent 交接说明

> 本文件是给「新会话」看的。旧会话（工作目录已被移走，已失效）的全部结论都在这里。
> 最后核实时间：2026-12-21。

## 一、新会话怎么开（关键）

1. **工作目录**选：`/Users/lxq/some-interesting-proj/my-personal-agent`
   （不要选 `feishu-cloud-agent` 旧路径，那个目录已经不存在了）
2. **绑定已有项目**：`feishu-cloud-agent-uylagreg`
   不要新建项目，否则会部署出第二份应用、多一份计费。

   注意：新会话在完成绑定之前是「未绑定项目」状态，`sync_project_memory` 会直接报
   `session ... is not bound to a Project yet`。这是绑定没做，不是项目不存在。
   未绑定状态下若走 `deploy`，会**新建一个项目**，务必先绑定。

项目代码在 `my-personal-agent/feishu-cloud-agent/`，是本仓库的子目录。

## 二、云端现状（已核实）

| 项 | 值 |
|---|---|
| 区域 / 命名空间 | `bja.sealos.run` / `ns-3lhko1q0` |
| 项目 | `feishu-cloud-agent-uylagreg` |
| 应用 | `feishu-cloud-agent-uylagreg-agent`（StatefulSet） |
| 状态 | Running 1/1，0 次重启 |
| 运行中镜像 | `harbor.bja.sealos.run/ns-3lhko1q0/feishu-cloud-agent/agent:20261218-004500` |
| 公网地址 | https://agent-fcmakdnr.sealosbja.site （`/healthz` 健康检查） |
| 规格 | 上限 500m CPU / 1Gi 内存；请求 50m / 102Mi |
| 存储 | 5Gi 持久卷挂在 `/data`（`openebs-lvmpv`） |
| 镜像仓库 | `harbor.bja.sealos.run/ns-3lhko1q0`（工作空间自带，无需第三方） |

环境变量（全部是字面量，不在任何模板里）：
`FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`DEEPSEEK_API_KEY`、`DEEPSEEK_MODEL`、
`ANTHROPIC_BASE_URL`、`OPENAI_BASE_URL`、`DEFAULT_HARNESS`、`DATA_DIR`、`PORT`、
`HARNESS_TIMEOUT_MS`、`ASR_API_KEY`

## 三、代码与架构

Node.js + TypeScript，依赖 `@larksuiteoapi/node-sdk`。飞书自建应用走 **WebSocket 长连接**（不是 webhook），所以公网地址只用于 `/healthz`，不是事件入口。

- `src/index.ts` — 装配 + `/healthz`
- `src/feishu.ts` — 长连接、去重、分片回复；文本/图片/语音/富文本处理；外部 ASR（硅基流动）
- `src/dispatcher.ts` — 按 chatId 串行；指令 `/use` `/model` `/new` `/status` `/help`
- `src/store.ts` — `sessions.json` 持久化
- `src/harnesses/` — `claude.ts`（主用，对接 DeepSeek 的 Anthropic 兼容接口，支持 `--resume`）、`hermes.ts`（未装 CLI）、`dsh.ts`（预留，无公开安装方式）

部署文件：`.sealos/Dockerfile.agent`（+ `.dockerignore`）、`.sealos/template/index.yaml`

## 四、改代码后怎么上线

只走内置工具：`build_image` → `push_image` → 改模板/`ship_update`。
**不要用** docker build / sealos-cli / kubectl。

`ship_update` 参数（授权根是 `workspace`，即上面那个工作目录）：
- `app`: `feishu-cloud-agent-uylagreg-agent`
- `root`: `workspace`
- `path`: `feishu-cloud-agent`
- `dockerfile`: `feishu-cloud-agent/.sealos/Dockerfile.agent`

`dockerfile` 有两个可选文件，内容等价：
- `.sealos/Dockerfile.agent` —— 手写原版，不含国内镜像源
- `.sealos/Dockerfile.feishu-cloud-agent` —— 由工具生成的镜像源改写版（npm 走 npmmirror、
  apt 走 aliyun），标注「do not edit」

本机 `docker_hub` 直连不通，构建更稳的是后者。首次构建会比较慢。

## 五、必须注意的坑

1. ~~模板里的镜像 tag 是旧的~~ —— **已于 2026-12-21 修正**
   模板的 `image` 与 `originImageName` 都改成了 `agent:20261218-004500`，与线上一致。
   模板只是重部署时用的本地文件，改它不影响正在跑的应用。

2. ~~模板和 `.env.example` 都缺 ASR 三件套~~ —— **模板部分已于 2026-12-21 修正**
   模板新增 `ASR_API_KEY` 输入项并接进容器 env。`.env.example` 仍缺，但那只影响本地开发。
   `ASR_API_URL` / `ASR_MODEL` 代码里有默认值（硅基流动 + `FunAudioLLM/SenseVoiceSmall`），不用填。

3. **密钥值读不回来**
   平台只返回变量名，不返回值。`ASR_API_KEY`、`FEISHU_APP_SECRET`、`DEEPSEEK_API_KEY`
   的真正值只在应用变量面板里能看（或你自己留存）。新会话无法从云端导出。

4. **`ASR_API_KEY` 曾在旧会话被部分打印**
   旧会话有一次掩码命令写错，Key 的主体字符进了对话记录。介意的话去硅基流动吊销重发，
   在面板更新即可，代码不用动。

5. **`/data` 里是真实工作数据，不要删**
   卷内有：`sessions.json`（多会话与会话 ID）、`.claude/`（Claude Code 配置与历史）、
   `workspace/CLAUDE.md`、`workspace/SOUL.md`、`workspace/together-ledger/`（另一个项目的代码副本）、
   `workspace/uploads/`（9 个用户上传文件）。
   删卷 = 丢会话上下文和这些文件。

6. **本地与线上目前一致，没有待发布的改动**（2026-12-21 核实）
   `dist/**/*.js` 的校验和本地与容器内完全相同（`2d89d3c5…`），说明本地代码就是线上跑的版本。
   改代码之前不需要先「对齐」一次。

## 六、常做的排查

- 健康与连接：`curl https://agent-fcmakdnr.sealosbja.site/healthz`
  → `feishuConnected: true` 只代表长连接客户端已启动，不代表飞书握手成功。
  **真正的验收是在飞书里发消息收到回复。**
- 语音链路：`[feishu] external ASR failed HTTP 401/403` → Key/额度问题；
  只有 `speech_to_text failed` → 飞书 `im:resource` 权限问题。
  ASR 成功时**不打日志**，别把"没日志"当成失败。
- 消息是否进来：看 `[feishu] recv chat=... msg=... type=... len=...`

## 七、已知限制

- Hermes CLI 未安装（镜像里没有），`/status` 显示 `hermes=false`；要启用需在 Dockerfile 里加安装步骤重新构建。
- DSH 无公开安装方式，只有适配器接口。
- 目前只有 Claude Code 这条链路是完整可用的。