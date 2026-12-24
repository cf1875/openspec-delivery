# Changelog

## 0.3.0

- 将 planner、developer、reviewer 的 provider/model 配置改为基于 DSH `llm-pi-ai` 配置目录的下拉选择；
- 修复模型目录 namespace，确保页面显示当前 DSH profile 中真实配置的 provider 和 model；
- 保留未出现在目录中的现有配置值，避免历史配置丢失。

## 0.2.0

- 增加插件自有的 DSH Settings 页面；
- 支持在 `设置 → OpenSpec 交付` 配置 planner、developer、reviewer 的 provider/model；
- 保存配置时复用 DSH 官方 settings service，并保留 review 轮数和 Git 基础选项。

## 0.1.0

- 创建 DSH OpenSpec 交付插件原型；
- 内置现有 `openspec-delivery` skill、workflow 和 CLI；
- 增加 planner/developer/reviewer 模型 Config 与 Host 工具入口；
- 复用 `workflow/phase`，不重复实现消息提醒。
