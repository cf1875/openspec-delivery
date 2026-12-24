# Changelog

## 0.2.0

- 增加插件自有的 DSH Settings 页面；
- 支持在 `设置 → OpenSpec 交付` 配置 planner、developer、reviewer 的 provider/model；
- 保存配置时复用 DSH 官方 settings service，并保留 review 轮数和 Git 基础选项。

## 0.1.0

- 创建 DSH OpenSpec 交付插件原型；
- 内置现有 `openspec-delivery` skill、workflow 和 CLI；
- 增加 planner/developer/reviewer 模型 Config 与 Host 工具入口；
- 复用 `workflow/phase`，不重复实现消息提醒。
