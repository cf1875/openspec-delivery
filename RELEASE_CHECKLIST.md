# 公开发布后续操作记录

这份清单记录 `dsh-openspec-delivery` 后续公开发布的 A/B/C/D 四步操作。当前不具备 npm 账号，因此暂不执行 npm 发布；以后从本清单继续即可。

## 当前状态

- [x] GitHub 仓库已创建并公开：<https://github.com/cf1875/openspec-delivery>
- [x] SHA-256 Git 仓库已初始化；`main` 已推送
- [x] `v0.1.0` tag 已推送（初版，未含设置页面）
- [x] `v0.2.0` tag 已推送（包含插件自有设置页面）
- [ ] `v0.3.0` tag 已推送（包含真实 provider/model 下拉目录修复）
- [x] 插件已从 `E:\MyRepository\dsh-openspec-delivery` 安装到当前 DSH profile
- [x] `npm pack --dry-run` 已通过
- [ ] npm 包已发布
- [ ] GitHub `dsh-plugin` topic 已添加
- [ ] GitHub Release 已发布
- [ ] `awesome-dsh-plugin` catalog PR 已提交并合并
- [ ] dshmarket / Discover 已同步并完成干净 profile 安装验证

## A. 发布 npm 包（当前阻塞：没有 npm 账号）

### 需要你准备

1. 注册或确认一个 npm 账号：<https://www.npmjs.com/signup>；
2. 确认包名继续使用 `dsh-openspec-delivery`，或提前告诉我改成 scoped 包名；
3. 在本机终端登录，不要把 token 发到对话：

```powershell
cd E:\MyRepository\dsh-openspec-delivery
npm login --registry https://registry.npmjs.org/
npm whoami
```

### 登录后执行

```powershell
cd E:\MyRepository\dsh-openspec-delivery
npm pack --dry-run
npm publish --access public
npm view dsh-openspec-delivery version
```

### 完成标准

- `npm whoami` 返回你的 npm 用户名；
- `npm publish --access public` 成功；
- `npm view dsh-openspec-delivery version` 返回 `0.3.0`；
- 用 npm 包在干净 DSH profile 安装一次并确认插件加载。

## B. 给 GitHub 仓库添加 `dsh-plugin` topic

### 手工操作

1. 打开 <https://github.com/cf1875/openspec-delivery/settings>；
2. 进入 **General**；
3. 找到 **Topics**；
4. 添加并保存：

```text
dsh-plugin
deepseek-harness
openspec
workflow
developer-tools
git-worktree
```

### 完成标准

仓库 API 或页面能看到至少 `dsh-plugin` topic。当前检查结果是 topic 为空，因此这一步尚未完成。

## C. 创建 GitHub Release

### 手工操作

1. 打开 <https://github.com/cf1875/openspec-delivery/releases>；
2. 点击 **Draft a new release**；
3. 选择已经推送的 tag：`v0.3.0`；
4. 标题填写：`dsh-openspec-delivery v0.3.0`；
5. 发布说明复制 [CHANGELOG.md](CHANGELOG.md) 的 `0.3.0` 内容；
6. 点击 **Publish release**。

### 完成标准

GitHub Releases 页面能看到公开的 `dsh-openspec-delivery v0.2.0` Release。

## D. 提交 `awesome-dsh-plugin` catalog PR

### 手工操作

1. Fork <https://github.com/awesome-dsh-plugin/awesome-dsh-plugin> 到你的 GitHub 账号；
2. 在 fork 中新增文件：

```text
data/plugins/cf1875__openspec-delivery.yml
```

3. 将 [MARKET_SUBMISSION.yml](MARKET_SUBMISSION.yml) 的内容复制进去；
4. 提交分支并创建 Pull Request 到 `awesome-dsh-plugin/awesome-dsh-plugin:main`；
5. 等待维护者 CI 和人工审核；
6. PR 合并后等待 dshmarket / Discover 索引同步。

### 可选命令行方式

```powershell
git clone https://github.com/<你的账号>/awesome-dsh-plugin.git
cd awesome-dsh-plugin
git remote add upstream https://github.com/awesome-dsh-plugin/awesome-dsh-plugin.git
Copy-Item E:\MyRepository\dsh-openspec-delivery\MARKET_SUBMISSION.yml data\plugins\cf1875__openspec-delivery.yml
git checkout -b catalog/cf1875-openspec-delivery
git add data\plugins\cf1875__openspec-delivery.yml
git commit -m "catalog: add cf1875/openspec-delivery"
git push -u origin catalog/cf1875-openspec-delivery
```

### 完成标准

- catalog PR 已创建；
- PR 已合并；
- dshmarket Discover 中能搜索到插件；
- 从 Discover 安装到干净 profile 成功。

## 后续回到本项目时怎么继续

你只需要告诉我以下任意一句：

- “npm 已注册并登录，继续 A”；
- “B 已经添加 topic，继续 C”；
- “GitHub Release 已完成，继续 D”；
- “catalog PR 已合并，帮我验证 dshmarket”。

我会先读取本清单和当前远端状态，再从未完成的步骤继续，不重复已经完成的 GitHub 推送和本地验证。
