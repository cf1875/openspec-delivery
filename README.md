# OpenSpec 交付插件

这是 `openspec-delivery` 用户级 skill 的 DSH 插件化原型。它保留已验证的 OpenSpec 交付脚本和 Git 门禁，同时把 planner、developer、reviewer 三个阶段的模型配置迁移到 DSH 插件 Config。

## 当前能力

- 配置 planner / developer / reviewer 的 `provider` 与 `model`；
- 复用独立 worktree、review 返工、tasks 门禁、人工确认 push；
- 内置 `openspec-delivery` skill，安装插件后仍可使用 `/openspec-delivery`；
- 提供 `openspec_delivery_config`、`openspec_delivery_prepare`、`openspec_delivery_status`、`openspec_delivery_finalize`、`openspec_delivery_push_args`、`openspec_delivery_push` 工具；
- 阶段通知只调用 DSH 原生 `workflow/phase` 事件，直接复用 `dsh-pharos`，不重复实现 Toast/Webhook；
- 没有安装 `dsh-pharos` 时流程仍可执行，只是没有桌面提醒。
- 安装后在 DSH **设置 → OpenSpec 交付** 中配置三个阶段的 provider/model，不需要手动编辑 `cordis.patch.yml`。

## 推荐使用入口

普通用户优先在**新的 DSH 会话**中输入 `/openspec-delivery <需求>`，或直接用自然语言提出需求；流程会自动完成方案、开发、独立审查和 commit，并在 push 前停下来等待明确确认。`openspec_delivery_*` Host tools 是给 agent/自动化流程使用的底层接口，不建议把 `prepare` 或 `finalize` 当作普通用户按钮直接操作。

## 原型状态

当前包已绑定 GitHub 仓库 `cf1875/openspec-delivery`，并已将 `private` 设为 `false`，可以继续进行 GitHub 推送和 npm 发布准备。npm 发布仍需要你在本机完成登录，不能把 npm token 发到对话中。

## 安装原型

在 DSH 的 **Plugins → Add plugin** 中选择本目录。安装后建议新建一个 Session 验证配置和工具；已有 Session 保留原来的 composition。

## 安全边界

- `push` 工具必须同时收到 `confirmed: true`，并再次通过 CLI 的确认门禁；skill 仍要求先得到用户明确同意；
- 直接调用 `push` 工具但未确认时，会先解析并提示 `remote/branch/commit` 目标摘要，然后拒绝执行；
- 插件不自动 merge、不推主分支、不归档 OpenSpec change；
- 插件不依赖 `dsh-pharos`，通知能力缺失时优雅降级；
- 当前版本仍保留原 CLI 的部分限制，详见 `PUBLISHING.md` 和内置 skill 文档。
