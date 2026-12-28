/**
 * OpenSpec 交付插件的 Web Client 半。
 *
 * 通过 DSH 官方 settings.section 槽位注册插件自己的设置页面，配置持久化
 * 到 Host Config 对应的 profile entry，不创建独立的全局 personalized page。
 */
window.__ModuleLoader__.load({
  id: 'dsh-openspec-delivery',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 当前插件 Host Config 在 profile 中的 entry id。 */
    const ENTRY_ID = 'dsh-openspec-delivery'
    /** DSH pi-ai provider/model catalog 的 profile entry id。 */
    const MODEL_ENTRY_ID = 'llm-pi-ai'
    /** 设置页导航注册标识。 */
    const SECTION_ID = 'openspec-delivery'
    /** 默认配置，仅在 Host 配置尚未返回时用于显示初始表单。 */
    const DEFAULTS = {
      models: {
        planner: { provider: 'feishu', model: 'gpt-6-astra' },
        developer: { provider: 'feishu', model: 'deepseek-flash' },
        reviewer: { provider: 'feishu', model: 'gpt-6.3-astra' },
      },
      git: {
        remote: 'origin',
        baseBranch: '',
        branchPrefix: 'feat/',
        worktreeRoot: '',
      },
      maxReviewRounds: 2,
      linkNodeModules: true,
      stateDir: '',
    }

    /** 设置页样式使用 DSH 主题 token，避免修改宿主 DOM 或引入 UI 组件包。 */
    const STYLE = [
      '.openspec-settings{max-width:760px;display:flex;flex-direction:column;gap:16px;color:var(--dsw-alias-label-primary,#24292f)}',
      '.openspec-settings h2{margin:0;font-size:16px;font-weight:500;line-height:24px}',
      '.openspec-settings h3{margin:0;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-secondary,#57606a)}',
      '.openspec-settings .os-intro{margin:0;color:var(--dsw-alias-label-secondary,#57606a);font-size:13px;line-height:20px}',
      '.openspec-settings .os-card{border:1px solid var(--dsw-alias-border-l2,#d8dee4);border-radius:8px;padding:14px;display:flex;flex-direction:column;gap:12px}',
      '.openspec-settings .os-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}',
      '.openspec-settings .os-field{display:flex;flex-direction:column;gap:5px;min-width:0}',
      '.openspec-settings label{font-size:12px;color:var(--dsw-alias-label-secondary,#57606a)}',
      '.openspec-settings input,.openspec-settings select{width:100%;box-sizing:border-box;background:var(--dsw-alias-field-bg,#fff);color:var(--dsw-alias-label-primary,#24292f);border:1px solid var(--dsw-alias-border-l1,#d0d7de);border-radius:6px;padding:7px 9px;font:inherit;font-size:13px}',
      '.openspec-settings input:focus,.openspec-settings select:focus{outline:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#0969da) 35%,transparent);outline-offset:1px}',
      '.openspec-settings .os-hint{margin:0;color:var(--dsw-alias-label-tertiary,#8c959f);font-size:12px;line-height:18px}',
      '.openspec-settings .os-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.openspec-settings button{border:0;border-radius:6px;padding:7px 14px;background:var(--dsw-alias-button-primary-bg,var(--dsw-alias-state-business-primary,#0969da));color:#fff;font:inherit;font-size:13px;cursor:pointer}',
      '.openspec-settings button[disabled]{opacity:.55;cursor:default}',
      '.openspec-settings button.os-secondary{background:transparent;color:var(--dsw-alias-label-primary,#24292f);border:1px solid var(--dsw-alias-border-l2,#d8dee4)}',
      '.openspec-settings .os-status{font-size:12px;color:var(--dsw-alias-state-success,#1a7f37);min-height:18px}',
      '.openspec-settings .os-error{font-size:12px;color:var(--dsw-alias-state-danger,#cf222e);min-height:18px}',
      '.openspec-settings details summary{cursor:pointer;color:var(--dsw-alias-label-secondary,#57606a);font-size:13px}',
      '@media (max-width:600px){.openspec-settings .os-grid{grid-template-columns:1fr}}',
    ].join('')

    /** 返回当前界面是否使用中文文案。 */
    function isChinese() {
      try {
        const lang = String(document.documentElement?.lang || navigator.language || '')
        return lang.toLowerCase().startsWith('zh')
      } catch {
        return true
      }
    }

    /** 对 Host Config 快照做防御性归一化，避免旧配置缺字段导致页面崩溃。 */
    function normalizeValue(value) {
      const source = value && typeof value === 'object' ? value : {}
      const models = source.models && typeof source.models === 'object' ? source.models : {}
      const git = source.git && typeof source.git === 'object' ? source.git : {}
      const route = (role) => ({
        provider: typeof models[role]?.provider === 'string' ? models[role].provider : DEFAULTS.models[role].provider,
        model: typeof models[role]?.model === 'string' ? models[role].model : DEFAULTS.models[role].model,
      })
      return {
        models: { planner: route('planner'), developer: route('developer'), reviewer: route('reviewer') },
        git: {
          remote: typeof git.remote === 'string' ? git.remote : DEFAULTS.git.remote,
          baseBranch: typeof git.baseBranch === 'string' ? git.baseBranch : DEFAULTS.git.baseBranch,
          branchPrefix: typeof git.branchPrefix === 'string' ? git.branchPrefix : DEFAULTS.git.branchPrefix,
          worktreeRoot: typeof git.worktreeRoot === 'string' ? git.worktreeRoot : DEFAULTS.git.worktreeRoot,
        },
        maxReviewRounds: Number.isInteger(source.maxReviewRounds) ? source.maxReviewRounds : DEFAULTS.maxReviewRounds,
        linkNodeModules: source.linkNodeModules !== false,
        stateDir: typeof source.stateDir === 'string' ? source.stateDir : DEFAULTS.stateDir,
      }
    }

    /** 从 DSH 的 pi-ai ConfigForm 快照提取 provider/model 选项。 */
    function normalizeCatalog(value) {
      const providers = value && typeof value.providers === 'object' && value.providers !== null
        ? value.providers
        : {}
      return { providers }
    }

    /** 返回当前 provider 下的模型选项，并保留尚未出现在目录中的当前值。 */
    function modelOptionsFor(catalog, provider, selectedModel) {
      const models = Array.isArray(catalog.providers?.[provider]?.models)
        ? catalog.providers[provider].models
        : []
      const options = models
        .map((model) => ({ id: typeof model?.id === 'string' ? model.id : '', name: typeof model?.name === 'string' ? model.name : '' }))
        .filter((model) => model.id !== '')
      if (selectedModel && !options.some((model) => model.id === selectedModel)) options.unshift({ id: selectedModel, name: selectedModel })
      return options
    }

    /** 返回 provider 目录选项，并保留当前配置中的自定义 provider。 */
    function providerOptionsFor(catalog, selectedProvider) {
      const options = Object.entries(catalog.providers || {})
        .map(([id, value]) => ({ id, name: typeof value?.displayName === 'string' && value.displayName ? value.displayName : id }))
      if (selectedProvider && !options.some((provider) => provider.id === selectedProvider)) options.unshift({ id: selectedProvider, name: selectedProvider })
      return options
    }

    /** 读取 configForms 的当前快照，兼容宿主加载中的空状态。 */
    function readSnapshot(form) {
      try {
        if (form && typeof form.getSnapshot === 'function') return form.getSnapshot()
        if (form && form.snapshot && typeof form.snapshot === 'object') return form.snapshot
      } catch {
        // 页面会显示默认值和错误状态，不让设置页整体崩溃。
      }
      return { value: DEFAULTS, writable: false, revision: undefined }
    }

    /** 将配置对象转换为 DSH settings service 的原子 path 操作。 */
    function configOperations(value) {
      const paths = [
        ['models', 'planner', 'provider'], ['models', 'planner', 'model'],
        ['models', 'developer', 'provider'], ['models', 'developer', 'model'],
        ['models', 'reviewer', 'provider'], ['models', 'reviewer', 'model'],
        ['git', 'remote'], ['git', 'baseBranch'], ['git', 'branchPrefix'], ['git', 'worktreeRoot'],
        ['maxReviewRounds'], ['linkNodeModules'], ['stateDir'],
      ]
      return paths.map((path) => ({ op: 'set', path, value: path.reduce((current, key) => current?.[key], value) }))
    }

    /** 保存表单，并兼容宿主只暴露 set 而未暴露 mutate 的旧版本。 */
    async function saveForm(form, value, revision) {
      const operations = configOperations(value)
      if (form && typeof form.mutate === 'function') return form.mutate(operations, revision)
      if (form && typeof form.set === 'function') {
        for (const operation of operations) await form.set(operation.path, operation.value)
        return
      }
      throw new Error(isChinese() ? '当前 DSH 未提供设置保存接口。' : 'This DSH build does not expose a settings write API.')
    }

    /** 从配置表单读取 planner/developer/reviewer 的模型路由，供 UI 复用。 */
    function ModelCard({ role, title, hint, draft, setDraft, catalog }) {
      const labels = isChinese()
        ? { provider: '模型提供方', model: '模型 ID' }
        : { provider: 'Provider', model: 'Model ID' }
      const current = draft.models[role]
      const providers = providerOptionsFor(catalog, current.provider)
      const models = modelOptionsFor(catalog, current.provider, current.model)
      return h('section', { className: 'os-card' },
        h('h3', null, title),
        h('p', { className: 'os-hint' }, hint),
        h('div', { className: 'os-grid' },
          h('div', { className: 'os-field' },
            h('label', { htmlFor: `os-${role}-provider` }, labels.provider),
            h('select', {
              id: `os-${role}-provider`,
              value: current.provider,
              onChange: (event) => setDraft((value) => ({ ...value, models: { ...value.models, [role]: { ...value.models[role], provider: event.target.value } } })),
            }, providers.map((provider) => h('option', { key: provider.id, value: provider.id }, provider.name === provider.id ? provider.id : `${provider.name} (${provider.id})`))),
          ),
          h('div', { className: 'os-field' },
            h('label', { htmlFor: `os-${role}-model` }, labels.model),
            h('select', {
              id: `os-${role}-model`,
              value: current.model,
              onChange: (event) => setDraft((value) => ({ ...value, models: { ...value.models, [role]: { ...value.models[role], model: event.target.value } } })),
            }, models.map((model) => h('option', { key: model.id, value: model.id }, model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id))),
          ),
        ),
      )
    }

    /** 插件自己的设置页主体。 */
    function SettingsView({ form, catalogForm }) {
      const zh = isChinese()
      const initial = normalizeValue(readSnapshot(form).value)
      const initialCatalog = normalizeCatalog(readSnapshot(catalogForm).value)
      const [draft, setDraft] = React.useState(initial)
      const [catalog, setCatalog] = React.useState(initialCatalog)
      const [saving, setSaving] = React.useState(false)
      const [status, setStatus] = React.useState('')
      const [error, setError] = React.useState('')
      const [revision, setRevision] = React.useState(readSnapshot(form).revision)
      const [snapshotStatus, setSnapshotStatus] = React.useState(readSnapshot(form).status || 'ready')
      const [writable, setWritable] = React.useState(readSnapshot(form).writable !== false)

      React.useEffect(() => {
        if (!form || typeof form.subscribe !== 'function') return undefined
        return form.subscribe((next) => {
          const snapshot = next && next.value !== undefined ? next : readSnapshot(form)
          setRevision(snapshot.revision)
          setSnapshotStatus(snapshot.status || 'ready')
          setWritable(snapshot.writable !== false)
          setDraft(normalizeValue(snapshot.value))
        })
      }, [form])

      React.useEffect(() => {
        if (!catalogForm || typeof catalogForm.subscribe !== 'function') return undefined
        return catalogForm.subscribe((next) => {
          const snapshot = next && next.value !== undefined ? next : readSnapshot(catalogForm)
          setCatalog(normalizeCatalog(snapshot.value))
        })
      }, [catalogForm])

      const save = async () => {
        setSaving(true)
        setStatus('')
        setError('')
        try {
          const routes = ['planner', 'developer', 'reviewer']
          for (const role of routes) {
            if (!draft.models[role].provider.trim() || !draft.models[role].model.trim()) {
              throw new Error(zh ? '三个阶段的 provider 和 model 都不能为空。' : 'Every stage needs a provider and model.')
            }
          }
          if (!Number.isInteger(draft.maxReviewRounds) || draft.maxReviewRounds < 0 || draft.maxReviewRounds > 5) {
            throw new Error(zh ? '最大 review 返工轮数必须是 0 到 5 的整数。' : 'Review rounds must be an integer from 0 to 5.')
          }
          if (snapshotStatus !== 'ready') throw new Error(zh ? '配置仍在加载，暂时不能保存。' : 'The configuration is still loading.')
          if (!writable) throw new Error(zh ? '当前 profile 配置不可写。' : 'The current profile configuration is read-only.')
          await saveForm(form, draft, revision)
          setStatus(zh ? '已保存，下一次 OpenSpec 交付运行会读取最新配置。' : 'Saved. The next OpenSpec delivery run will use the latest configuration.')
        } catch (saveError) {
          setError(saveError?.message || String(saveError))
        } finally {
          setSaving(false)
        }
      }

      return h('div', { className: 'openspec-settings' },
        h('style', null, STYLE),
        h('h2', null, zh ? 'OpenSpec 交付' : 'OpenSpec delivery'),
        h('p', { className: 'os-intro' }, zh
          ? '配置方案、开发和独立 Code Review 阶段使用的模型。每个阶段会由插件启动独立的 DSH subagent 子代理执行；配置保存到当前 DSH profile，已开始的交付运行不会被中途切换。'
          : 'Configure the models used for planning, development and independent Code Review. Each stage runs in its own DSH subagent started by the plugin. Settings are saved to this DSH profile; a running delivery is not changed midway.'),
        h(ModelCard, { role: 'planner', title: zh ? '方案阶段' : 'Planning stage', hint: zh ? '负责编写 OpenSpec proposal、design、tasks 和 specs。' : 'Writes the OpenSpec proposal, design, tasks and specs.', draft, setDraft, catalog }),
        h(ModelCard, { role: 'developer', title: zh ? '开发阶段' : 'Development stage', hint: zh ? '负责按方案实现代码；review 失败时也使用该模型返工。' : 'Implements the plan and handles review fixes.', draft, setDraft, catalog }),
        h(ModelCard, { role: 'reviewer', title: zh ? '独立审查阶段' : 'Independent review stage', hint: zh ? '只读审查实现、规格和验证结果。' : 'Reviews implementation, specifications and verification read-only.', draft, setDraft, catalog }),
        h('details', { className: 'os-card' },
          h('summary', null, zh ? '高级交付配置' : 'Advanced delivery settings'),
          h('div', { className: 'os-grid', style: { marginTop: '12px' } },
            h('div', { className: 'os-field' },
              h('label', { htmlFor: 'os-review-rounds' }, zh ? '最大 review 返工轮数（0-5）' : 'Maximum review fix rounds (0-5)'),
              h('input', { id: 'os-review-rounds', type: 'number', min: 0, max: 5, step: 1, value: draft.maxReviewRounds, onChange: (event) => setDraft((current) => ({ ...current, maxReviewRounds: Number(event.target.value) })) }),
            ),
            h('div', { className: 'os-field' },
              h('label', { htmlFor: 'os-remote' }, zh ? 'Git 远端' : 'Git remote'),
              h('input', { id: 'os-remote', value: draft.git.remote, onChange: (event) => setDraft((current) => ({ ...current, git: { ...current.git, remote: event.target.value } })) }),
            ),
            h('div', { className: 'os-field' },
              h('label', { htmlFor: 'os-base-branch' }, zh ? '基准分支（留空自动判断）' : 'Base branch (empty = automatic)'),
              h('input', { id: 'os-base-branch', value: draft.git.baseBranch, onChange: (event) => setDraft((current) => ({ ...current, git: { ...current.git, baseBranch: event.target.value } })) }),
            ),
            h('div', { className: 'os-field' },
              h('label', { htmlFor: 'os-branch-prefix' }, zh ? '功能分支前缀' : 'Feature branch prefix'),
              h('input', { id: 'os-branch-prefix', value: draft.git.branchPrefix, onChange: (event) => setDraft((current) => ({ ...current, git: { ...current.git, branchPrefix: event.target.value } })) }),
            ),
          ),
          h('p', { className: 'os-hint' }, zh ? 'subagentProvider、worktreeRoot、stateDir 和 node_modules symlink 仍可通过插件配置文件调整；首次版本优先保证模型配置简单可靠。' : 'subagentProvider, worktreeRoot, stateDir and node_modules symlink remain available in the plugin configuration for advanced setups.'),
        ),
        h('div', { className: 'os-actions' },
          h('button', { type: 'button', disabled: saving || snapshotStatus !== 'ready' || !writable, onClick: save }, saving ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存配置' : 'Save settings')),
          h('button', { type: 'button', className: 'os-secondary', disabled: saving, onClick: () => { setDraft(normalizeValue(readSnapshot(form).value)); setError(''); setStatus('') } }, zh ? '放弃修改' : 'Discard changes'),
        ),
        h('div', { className: 'os-status', role: 'status' }, status),
        h('div', { className: 'os-error', role: 'alert' }, error),
      )
    }

    /** 设置导航中的 OpenSpec 线性图标。 */
    function SettingsIcon({ size = 16 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'var(--dsw-alias-label-primary,#303030)',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('path', { d: 'M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z' }),
      h('path', { d: 'M14 2v5a1 1 0 0 0 1 1h5' }),
      h('path', { d: 'm9 15 2 2 4-4' }),
      )
    }

    /** Host Loader entry for the browser half. */
    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        const slots = ctx.get('slots', false)
        const configForms = ctx.get('configForms', false)
        if (!slots || typeof slots.register !== 'function' || !configForms || typeof configForms.get !== 'function') return
        const form = configForms.get(ENTRY_ID)
        const catalogForm = configForms.get(MODEL_ENTRY_ID)
        if (!form) return
        const register = () => slots.register({
          name: 'settings.section',
          id: SECTION_ID,
          order: 30,
          label: () => (isChinese() ? 'OpenSpec 交付' : 'OpenSpec delivery'),
          inject: () => ({ form, catalogForm }),
        }, SettingsView)
        const dispose = typeof slots.inject === 'function'
          ? slots.inject('settings.section', register)
          : register()
        const disposers = []
        if (typeof dispose === 'function') disposers.push(dispose)
        if (typeof slots.inject === 'function') {
          const iconDispose = slots.inject('settings.section.icon', () => slots.register({
            name: 'settings.section.icon',
            id: SECTION_ID,
          }, SettingsIcon))
          if (typeof iconDispose === 'function') disposers.push(iconDispose)
        }
        return () => disposers.reverse().forEach((off) => { try { off() } catch {} })
      },
    }
  },
})
