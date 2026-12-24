# 发布准备清单

当前源码已绑定公开 GitHub 仓库 `https://github.com/cf1875/openspec-delivery`，但 npm 账号尚未登录，且 GitHub 网络连接需要先恢复。npm 包名目前使用 `dsh-openspec-delivery`；正式发布前请确认这个包名可用且属于你的 npm 账号。

四步后续操作请以 [RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md) 为准；本文件保留发布规则和背景说明。

发布前必须完成：

1. 确认 GitHub 仓库 `cf1875/openspec-delivery` 可以正常访问；
2. 确认 npm 包名 `dsh-openspec-delivery` 可用，并执行 `npm login` / `npm whoami`；
3. 运行 `npm pack --dry-run`，确认 `index.js`、`client.js`、`cordis.patch.yml`、`skills/`、`locale/`、`docs/`、`icon.svg`、许可证和文档均在包内；
4. 在干净 DSH profile 做本地目录安装和新 Session 验证；
5. 发布 npm 包：`npm publish --access public`；
6. 在 GitHub 创建 Release：为真实模型下拉版本创建并推送 tag `v0.3.0`，标题可写 `dsh-openspec-delivery v0.3.0`，说明可直接复制 `CHANGELOG.md` 的内容；
7. 给公开 GitHub 仓库添加 `dsh-plugin` topic；
8. 复制仓库根目录的 `MARKET_SUBMISSION.yml` 到 `awesome-dsh-plugin/data/plugins/cf1875__openspec-delivery.yml`，提交 catalog PR，等待 dshmarket/Discover 同步。

## 你需要提供给我的信息

- **npm 包名确认**：默认使用 `dsh-openspec-delivery`；如果你想用带 scope 的名字，例如 `@cf1875/dsh-openspec-delivery`，请明确告诉我；
- **npm 发布授权**：不要把 token 发给我。请在本机终端执行 `npm login`，完成后告诉我“npm 已登录”；
- **GitHub 网络/认证**：如果 GitHub 在当前环境可访问，我可以继续执行 push；如果不能，请你在本机终端完成 `git push`，或提供可用的网络环境；
- **GitHub topic**：请在仓库 Settings → Topics 添加 `dsh-plugin`；也可以在网络恢复后由 GitHub CLI/API 完成；
- **GitHub Release**：仓库页面 → Releases → Draft a new release → 选择 `v0.3.0` → 填写标题和说明 → Publish release；
- **市场投稿**：需要你确认是否现在就创建 `awesome-dsh-plugin` 投稿文件并提交 PR。PR 合并前不会出现在 dshmarket；
- **兼容范围**：当前按 DSH `0.3.0-rc.5` 声明；如果你要支持更宽版本，需要先在对应版本验证。

当前兼容声明以 DSH `0.3.0-rc.5` 为基线，正式发布前应根据验证结果调整 `engines.dsh`。
