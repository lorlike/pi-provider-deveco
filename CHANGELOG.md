# Changelog

## [0.1.1]

- 合并 DevEco Code（CLI）与 DevEco Studio（IDE）模型目录，新增 `glm-5.2`
- IDE 目录的 `context_window` 按千 token 换算；`thinking_mode: "configurable"` 识别为可开关思考
- 忽略 IDE 目录的 `outer_models`（本网关不提供，请求会静默回落到 DeepSeek）
- 兜底模型由不存在的 `GLM-5.3` 改为 `glm-5.2`
- 新增 `PI_DEVECO_CATALOG=cli\|ide\|both` 开关

## [0.1.0]

- 初始版本：`deveco` 供应商（华为 DevEco Code / CodeGenie）
- 三种登录方式（浏览器 OAuth / JWT 导入 / 读取本机登录态）与自动续期
- 动态模型目录（`/codeGenie/modelConfig`）与内置兜底模型
- DevEco 网关请求归一、视觉路由、队列/限流处理、上下文溢出归一
- 复用 pi-ai `openai-completions` 流式实现
