# 助理应用接管 AnySearch 工具调用

由助理应用通过 Pi SDK 显式注册搜索工具，不依赖 Pi CLI 的 MCP 配置，也不把 AnySearch 的全套工具直接开放给模型。主会话和旁聊共用同一适配层，由服务端在向 AnySearch 发请求前检查权限并扣减预算。首版不注册网页正文提取；后续按[正文读取决策](0012-read-search-result-pages.md)开放单独工具。
