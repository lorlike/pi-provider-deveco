# Changelog

## [0.1.3]

- 修复 OIDC 发布：不要给 npm 传空的 `NODE_AUTH_TOKEN`（npm 会认为已配置 token 而不做 OIDC 交换）

## [0.1.2]

- 修复 OIDC 发布：`setup-node` 的 `registry-url` 会写入占位 `_authToken`，导致 npm 发送无效 token 并得到 404；改为不写 `.npmrc`，让 npm 只走 Trusted Publishing

## [0.1.1]

- 发布流程改用 npm Trusted Publishing (OIDC)，CI 不再需要长期 `NPM_TOKEN`
- 发布时附带 provenance 证明

## [0.1.0]

- 初始版本：`deveco` 供应商（华为 DevEco Code / CodeGenie）
- 三种登录方式（浏览器 OAuth / JWT 导入 / 读取本机登录态）与自动续期
- 动态模型目录（`/codeGenie/modelConfig`）与内置兜底模型
- DevEco 网关请求归一、视觉路由、队列/限流处理、上下文溢出归一
- 复用 pi-ai `openai-completions` 流式实现
