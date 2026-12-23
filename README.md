# pi-provider-deveco

华为 **DevEco Code（CodeGenie）** 的 pi 供应商扩展：把华为账号与内置模型（`GLM-5.3`、`DeepSeek-V4.1-Flash-1017` 等）接入 [pi](https://pi.dev)，并处理 DevEco 网关的各种协议差异。

- **三种登录方式**：华为账号浏览器 OAuth、粘贴 JWT / `JWT.json`、读取本机 DevEco Code / opencode-deveco 登录态。
- **无感续期**：保存长期 JWT，30 分钟 `accessToken` 到期前自动续期；遇到 `401`（含 200 响应体里的 `errorCode 4016`）自动刷新并重试一次。
- **动态模型**：启动时从 `/codeGenie/modelConfig` 拉取账号真实可用模型、上下文窗口、输出上限、推理档位与多模态能力。
- **协议兼容**：自动去掉 `store` / `prompt_cache_key` 等 OpenAI 专有字段，`max_completion_tokens → max_tokens` 并按模型钳制，`developer → system`，`tool_choice` 只走枚举，GLM 走 `chat_template_kwargs.enable_thinking` 让推理进入 `reasoning_content`。
- **视觉路由**：纯文本模型遇到图片自动改投视觉模型；历史图片替换为 `[图片]` 占位。
- **队列/限流**：识别 `WaitingInLine` / `UserRateLimit` / 服务繁忙，复用 `Chat-Id`/`Session-Id` 亲和，必要时 `exitSessionQueue` 释放服务端并发槽位并重试一次。
- **上下文溢出**：把 `OverLimitRequestBody` / 中文“上下文容量上限”归一为 `context_length_exceeded`，让 pi 自动压缩上下文。

## 安装

作为 pi 包安装（推荐）：

```bash
# 从 GitHub 安装
pi install git:github.com/lorlike/pi-provider-deveco

# 从本地目录
pi install ./pi-provider-deveco

# 或仅本次运行加载
pi -e ./pi-provider-deveco
```

仓库结构本身就是一个 pi 包（`package.json` 的 `pi.extensions` 指向 `extensions/deveco.ts`）。

## 登录

```bash
pi auth login deveco
```

会提示选择登录方式：

1. **华为账号浏览器登录** —— 在 `127.0.0.1`（`10101` / `34567–34570`）起回调服务并拉起华为授权页；
2. **导入 JWT Token** —— 适合无头/远程环境，可粘贴 JWT 或 `JWT.json` 内容；
3. **读取本机 DevEco Code 登录态** —— 自动解密 `~/.config/deveco/token.enc` 或读取 `opencode-deveco` / `ts-login` 的明文凭据。

凭据写入 `~/.pi/agent/auth.json`（`type: "oauth"`，`refresh` 字段保存长期 JWT）。

> 需要**中国大陆华为账号**且完成**实名认证**；与官方客户端一致，欧洲时区发起请求会返回 HTTP `451`。

## 使用

```bash
pi --provider deveco --model DeepSeek-V4.1-Flash-1017
pi --provider deveco --model GLM-5.3 --thinking high -p "解释一下事件循环"
```

模型列表随账号动态刷新；`pi --list-models` 可查看当前可用模型。思考等级由 `--thinking`（`off`…`max`）控制，未支持的档位会就近映射到网关声明的 `reasoning_effort`。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `PI_DEVECO_TOOL_IMPROVEMENT=1` | 发送 `X-DevEco-Improvement-Enabled: true`（默认 `false`） |

## 实现概览

```
extensions/deveco.ts   # 注册 deveco 供应商，oauth / refreshModels / streamSimple
src/auth.ts            # 华为 JWT 校验/续期、本机登录导入、浏览器 OAuth、登录方式选择
src/transport.ts       # 自定义 fetch：身份头、请求归一、401 重试、队列/限流、空闲超时、exitSessionQueue
src/normalize.ts       # 请求改写、视觉路由、拒绝/限流/上下文溢出归一
src/models.ts          # 模型目录解析、compat 与 thinkingLevelMap 构造、内置兜底模型
src/session.ts         # Chat-Id / Session-Id / task / project 等亲和标识
```

流式转换与消息/工具处理复用 pi-ai 内置的 `openai-completions` 实现，扩展只负责 pi 无法表达的部分（身份头、网关兼容、队列管理与令牌续期），因此保留 pi 的 usage 统计、取消、重试与工具语义。

## 发布（维护者）

推 `v*` tag 会触发 `.github/workflows/publish.yml`，通过 **npm Trusted Publishing (OIDC)** 发布，不需要长期 npm token：

- GitHub Actions 用 `id-token: write` 换取短期凭据，`npm publish --provenance` 附带 provenance
- npm 包需要先配置 Trusted Publisher（npmjs.com → 该包 Settings → Trusted publishing）：
  - Provider：`GitHub Actions`
  - Organization/user：`lorlike`
  - Repository：`pi-provider-deveco`
  - Workflow filename：`publish.yml`
  - Environment：留空
- 等价的命令行方式（本机 `npm login` 后）：

  ```bash
  npm trust github pi-provider-deveco --repo lorlike/pi-provider-deveco --file publish.yml --allow-publish -y
  npm trust list pi-provider-deveco
  ```

tag 的版本必须与 `package.json` 的 `version` 一致，否则 workflow 会在发布前失败。

## 开发与测试

```bash
pnpm install
pnpm run typecheck
pnpm test          # node --test（Node ≥ 22，直接运行 TS）
```

`test/` 覆盖纯逻辑：请求归一、视觉路由、模型目录解析、溢出/限流映射、会话亲和标识解析。网络与登录流程需真实账号手工验证。

## 已知限制

- 仅面向中国大陆账号与网络；欧洲时区直接 `451`。
- 推理模型默认开启思考（与官方客户端一致），`off` 档对声明了档位的模型可能被就近映射。
- pi 目前没有供应商额度面板，本扩展不显示积分/额度。
- 浏览器登录与 DevEco Code CLI 同时登录会争抢回调端口。

## License

MIT
