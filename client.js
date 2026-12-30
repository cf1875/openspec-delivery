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
    const ROLES = ['planner', 'developer', 'reviewer']
    const stageTitle = (role, zh) => ({
      planner: zh ? '方案阶段' : 'Planning stage',
      developer: zh ? '开发阶段' : 'Development stage',
      reviewer: zh ? '独立审查阶段' : 'Independent review stage',
    })[role]
    /** 加载中或读取旧版配置时为缺失字段补上默认值。 */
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
      retry: { enabled: true, maxRetries: 2, initialDelaySeconds: 5, backupOnInterrupt: false },
      maxReviewRounds: 2,
      linkNodeModules: true,
      stateDir: '',
    }
    const RETRY_LIMITS = { maxRetries: [0, 5], initialDelaySeconds: [1, 60] }

    /** 设置页样式使用 DSH 主题 token，避免修改宿主 DOM 或引入 UI 组件包。 */
    const STYLE = [
      '.openspec-settings{width:100%;min-width:0;max-width:760px;container-type:inline-size;display:flex;flex-direction:column;gap:16px;color:var(--dsw-alias-label-primary)}',
      '.openspec-settings h2{margin:0;font-size:16px;font-weight:500;line-height:24px}',
      '.openspec-settings h3{margin:0;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-secondary)}',
      '.openspec-settings .os-intro{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}',
      '.openspec-settings .os-card{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:14px;display:flex;flex-direction:column;gap:12px}',
      '.openspec-settings .os-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}',
      '.openspec-settings .os-route{grid-template-columns:minmax(0,1fr) minmax(0,1.25fr) minmax(112px,.75fr)}',
      '.openspec-settings .os-field{display:flex;flex-direction:column;gap:5px;min-width:0}',
      '.openspec-settings label{font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.openspec-settings input,.openspec-settings select{width:100%;min-width:0;box-sizing:border-box;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:7px 9px;font:inherit;font-size:13px;text-overflow:ellipsis}',
      '.openspec-settings .os-toggle{display:flex;align-items:center;gap:8px;min-height:24px;width:fit-content;font-size:13px;color:var(--dsw-alias-label-primary)}',
      '.openspec-settings input[type=checkbox]{appearance:auto;accent-color:var(--dsw-alias-brand-primary);flex:none;width:16px;height:16px;margin:0;padding:0}',
      '.openspec-settings input:disabled,.openspec-settings select:disabled{color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}',
      '.openspec-settings input[aria-invalid=true]{border-color:var(--dsw-alias-state-error-primary)}',
      '.openspec-settings input:focus,.openspec-settings select:focus,.openspec-settings button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.openspec-settings .os-hint{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      '.openspec-settings .os-hint:has(code){line-height:24px}',
      '.openspec-settings .os-hint code{display:inline-block;box-sizing:border-box;max-width:100%;padding:1px 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);background:color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent);color:var(--dsw-alias-label-primary);font:1em/1.5 ui-monospace,Consolas,monospace;white-space:normal;overflow-wrap:anywhere}',
      '.openspec-settings .os-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.openspec-settings button{border:0;border-radius:6px;padding:7px 14px;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);font:inherit;font-size:13px;cursor:pointer}',
      '.openspec-settings button[disabled]{opacity:.55;cursor:default}',
      '.openspec-settings button.os-secondary{background:transparent;color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2)}',
      '.openspec-settings .os-status{font-size:12px;color:var(--dsw-alias-state-success-primary)}',
      '.openspec-settings .os-error{font-size:12px;color:var(--dsw-alias-state-error-primary);margin:0;overflow-wrap:anywhere}',
      '.openspec-settings .os-status:empty,.openspec-settings .os-error:empty{display:none}',
      '.openspec-settings details summary{cursor:pointer;color:var(--dsw-alias-label-secondary);font-size:13px}',
      '@container (max-width:480px){.openspec-settings .os-route{grid-template-columns:repeat(2,minmax(0,1fr))}.openspec-settings .os-route .os-field:last-child{grid-column:1/-1}}',
      '@container (max-width:360px){.openspec-settings .os-grid{grid-template-columns:minmax(0,1fr)}}',
    ].join('')

    /** 返回当前界面是否使用中文文案。 */
    function isChinese(locale) {
      try {
        const lang = String(locale?.active || document.documentElement?.lang || navigator.language || '')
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
      const retry = source.retry ?? {}
      const route = (role) => ({
        provider: typeof models[role]?.provider === 'string' ? models[role].provider : DEFAULTS.models[role].provider,
        model: typeof models[role]?.model === 'string' ? models[role].model : DEFAULTS.models[role].model,
        reasoningEffort: typeof models[role]?.reasoningEffort === 'string' ? models[role].reasoningEffort.trim() : '',
      })
      return {
        models: { planner: route('planner'), developer: route('developer'), reviewer: route('reviewer') },
        git: {
          remote: typeof git.remote === 'string' ? git.remote : DEFAULTS.git.remote,
          baseBranch: typeof git.baseBranch === 'string' ? git.baseBranch : DEFAULTS.git.baseBranch,
          branchPrefix: typeof git.branchPrefix === 'string' ? git.branchPrefix : DEFAULTS.git.branchPrefix,
          worktreeRoot: typeof git.worktreeRoot === 'string' ? git.worktreeRoot : DEFAULTS.git.worktreeRoot,
        },
        retry: {
          enabled: typeof retry.enabled === 'boolean' ? retry.enabled : DEFAULTS.retry.enabled,
          maxRetries: retry.maxRetries ?? DEFAULTS.retry.maxRetries,
          initialDelaySeconds: retry.initialDelaySeconds ?? DEFAULTS.retry.initialDelaySeconds,
          backupOnInterrupt: typeof retry.backupOnInterrupt === 'boolean' ? retry.backupOnInterrupt : DEFAULTS.retry.backupOnInterrupt,
        },
        maxReviewRounds: Number.isInteger(source.maxReviewRounds) ? source.maxReviewRounds : DEFAULTS.maxReviewRounds,
        linkNodeModules: source.linkNodeModules !== false,
        stateDir: typeof source.stateDir === 'string' ? source.stateDir : DEFAULTS.stateDir,
      }
    }

    /** 优先使用 DSH 解析后的目录（含继承的档位）；未就绪或缺凭据时保留「设置 → 模型」中的手填路由。 */
    function normalizeCatalog(value, groups) {
      const catalog = new Map()
      const addProvider = (id, name, rows, resolved) => {
        if (!id || !Array.isArray(rows)) return
        const models = new Map()
        for (const row of rows) {
          if (typeof row?.id !== 'string' || !row.id) continue
          // key 才是 DSH 档位，value 是适配器的 API 映射；off: null 也有效。
          const levels = row.reasoningEfforts
          const ids = resolved ? (row.reasoning?.efforts ?? []).map((effort) => effort.id)
            : levels && typeof levels === 'object' && !Array.isArray(levels) ? Object.keys(levels) : []
          const efforts = [...new Set(ids.filter((key) => typeof key === 'string' && key && key !== '__jsExpr'))]
          models.set(row.id, { id: row.id, name: row.name || row.id, efforts })
        }
        if (models.size) catalog.set(id, { id, name: name || id, models })
      }
      for (const [id, provider] of Object.entries(value?.providers ?? {})) {
        addProvider(id, provider?.displayName, provider?.models, false)
      }
      for (const group of groups) addProvider(group.id, group.name, group.models, true)
      return catalog
    }

    function routeOptions(catalog, current) {
      const provider = catalog.get(current.provider)
      const model = provider?.models.get(current.model)
      const efforts = model?.efforts ?? []
      return {
        providers: [...catalog.values()], models: provider ? [...provider.models.values()] : [], efforts,
        missingProvider: !provider, missingModel: !model,
        missingEffort: Boolean(current.reasoningEffort && !efforts.includes(current.reasoningEffort)),
      }
    }

    function changeRoute(catalog, current, field, selected) {
      if (field === 'reasoningEffort') return { ...current, reasoningEffort: selected }
      const provider = field === 'provider' ? selected : current.provider
      const model = field === 'provider' ? catalog.get(provider)?.models.keys().next().value ?? '' : selected
      return { provider, model, reasoningEffort: '' }
    }

    /** 只写用户修改过的叶子，避免把继承值固定成用户覆盖项。 */
    function configOperations(value, original) {
      const paths = [
        ...ROLES.flatMap((role) => ['provider', 'model', 'reasoningEffort'].map((field) => ['models', role, field])),
        ['git', 'remote'], ['git', 'baseBranch'], ['git', 'branchPrefix'], ['maxReviewRounds'],
        ...Object.keys(DEFAULTS.retry).map((field) => ['retry', field]),
      ]
      const read = (source, path) => path.reduce((current, key) => current?.[key], source)
      return paths.filter((path) => read(value, path) !== read(original, path))
        .map((path) => ({ op: 'set', path, value: read(value, path) }))
    }

    function retryNumberError(field, value, zh) {
      const [min, max] = RETRY_LIMITS[field]
      if (Number.isInteger(value) && value >= min && value <= max) return ''
      const label = field === 'maxRetries' ? (zh ? '最大重试次数' : 'Maximum retries') : (zh ? '初始等待秒数' : 'Initial delay in seconds')
      return zh ? `${label}必须是 ${min} 到 ${max} 的整数。` : `${label} must be an integer from ${min} to ${max}.`
    }

    /** 只通过宿主的原子写接口提交，拒绝/冲突的返回值不是异常。 */
    async function saveForm(form, value, revision, catalog, zh) {
      const settings = form.getSnapshot()
      const conflict = zh ? '未保存。配置可能已更新，请放弃修改后重试。' : 'Not saved. The settings may have changed. Discard changes and try again.'
      if (settings.status !== 'ready' || !settings.writable) {
        throw new Error(zh ? '当前配置只读或不可用。' : 'These settings are read-only or unavailable.')
      }
      if (settings.revision !== revision) throw new Error(conflict)
      for (const field of Object.keys(RETRY_LIMITS)) {
        const error = retryNumberError(field, value.retry[field], zh)
        if (error) throw new Error(error)
      }
      for (const role of ROLES) {
        const route = value.models[role]
        if (!route.provider.trim() || !route.model.trim()) {
          throw new Error(zh ? '三个阶段的模型提供方和模型都不能为空。' : 'Every stage needs a provider and model.')
        }
        const { missingModel, missingEffort } = routeOptions(catalog, route)
        if (!missingModel && missingEffort) {
          throw new Error(zh ? `${stageTitle(role, zh)}：请为 ${route.model} 重新选择推理级别。` : `${stageTitle(role, zh)}: Choose an available reasoning effort for ${route.model}.`)
        }
      }
      if (!Number.isInteger(value.maxReviewRounds) || value.maxReviewRounds < 0 || value.maxReviewRounds > 5) {
        throw new Error(zh ? '最大返工轮数必须是 0 到 5 的整数。' : 'Review rounds must be an integer from 0 to 5.')
      }
      const ops = configOperations(value, normalizeValue(settings.value))
      if (!ops.length) return false
      if (!await form.mutate(ops, revision)) throw new Error(conflict)
      return true
    }

    /** 合并两个只读目录与插件表单；宿主快照未变时保持引用稳定。 */
    function createEditor(form, catalogForm, directories, locale) {
      const sources = [form, catalogForm, directories?.catalogState, locale]
      let previous = []
      let snapshot
      function getSnapshot() {
        const next = sources.map((source) => source?.getSnapshot())
        if (next.every((entry, index) => entry === previous[index])) return snapshot
        const [settings, configured, live, language] = next
        const zh = isChinese(language)
        const groups = live?.value?.groups ?? []
        const catalog = normalizeCatalog(configured?.value, directories?.pickerGroups?.(groups) ?? groups)
        const loading = settings.status === 'loading' || live?.status === 'idle' || live?.status === 'loading'
          || (!live && configured?.status === 'loading')
        snapshot = {
          value: normalizeValue(settings.value), revision: settings.revision, zh,
          loading, writable: settings.status === 'ready' && settings.writable && !loading,
          options: (route) => routeOptions(catalog, route),
          change: (route, field, selected) => changeRoute(catalog, route, field, selected),
          save: (draft, revision) => saveForm(form, draft, revision, catalog, zh),
        }
        previous = next
        return snapshot
      }
      return {
        getSnapshot,
        subscribe(listener) {
          const offs = sources.filter(Boolean).map((source) => source.subscribe(listener))
          return () => offs.forEach((off) => off())
        },
      }
    }

    /** 从配置表单读取 planner/developer/reviewer 的模型路由，供 UI 复用。 */
    function ModelCard({ role, hint, draft, setDraft, snapshot, disabled }) {
      const { zh } = snapshot
      const current = draft.models[role]
      const { providers, models, efforts, missingProvider, missingModel, missingEffort } = snapshot.options(current)
      const noLevels = !efforts.length && !current.reasoningEffort
      const invalidEffort = !snapshot.loading && !missingModel && missingEffort
      const warningId = `os-${role}-effort-warning`
      const field = (key, label, choices, unavailable = false) => {
        const id = `os-${role}-${key}`
        return h('div', { className: 'os-field' },
          h('label', { htmlFor: id }, label),
          h('select', {
            id, value: current[key], disabled: disabled || unavailable,
            ...(key === 'reasoningEffort' && invalidEffort ? { 'aria-invalid': true, 'aria-describedby': warningId } : {}),
            onChange: (event) => {
              const selected = event.target.value
              setDraft((value) => ({ ...value, models: { ...value.models, [role]: snapshot.change(value.models[role], key, selected) } }))
            },
          }, choices),
        )
      }
      const option = ({ id, name }) => h('option', { key: id, value: id }, name && name !== id ? `${name} (${id})` : id)
      const stale = (id) => h('option', { key: id, value: id, disabled: true }, snapshot.loading ? id : `${id} (${zh ? '不可用' : 'unavailable'})`)
      return h('section', { className: 'os-card', 'aria-labelledby': `os-${role}-title` },
        h('h3', { id: `os-${role}-title` }, stageTitle(role, zh)),
        h('p', { className: 'os-hint' }, hint),
        h('div', { className: 'os-grid os-route' },
          field('provider', zh ? '模型提供方' : 'Provider', [missingProvider && stale(current.provider), ...providers.map(option)], !providers.length),
          field('model', zh ? '模型 ID' : 'Model ID', [missingModel && stale(current.model), ...models.map(option)], !models.length),
          field('reasoningEffort', zh ? '推理级别' : 'Reasoning effort', [
            h('option', { key: '', value: '' }, noLevels && !missingModel && !snapshot.loading ? (zh ? '无可选档位' : 'Not available') : (zh ? '模型默认' : 'Model default')),
            missingEffort && stale(current.reasoningEffort),
            ...efforts.map((id) => option({ id })),
          ], noLevels),
        ),
        !snapshot.loading && missingModel && h('p', { className: 'os-hint' }, zh ? '未找到此模型，请检查「设置 → 模型」。' : 'Model not found. Check Settings → Models.'),
        invalidEffort && h('p', { className: 'os-error', id: warningId }, zh ? '原推理级别已不可用，请重新选择或改用模型默认值。' : 'This level is no longer available. Choose another level or the model default.'),
      )
    }

    /** 备份和手动续跑独立于自动重试，不藏在高级配置里。 */
    function RecoveryCard({ draft, setDraft, snapshot, disabled }) {
      const { zh } = snapshot
      const { retry } = draft
      const prefix = React.useId()
      const change = (field, selected) => setDraft((current) => ({
        ...current, retry: { ...current.retry, [field]: selected },
      }))
      const toggle = (field, label, hint) => {
        const id = `${prefix}-${field}`
        return h('div', { className: 'os-field' },
          h('label', { className: 'os-toggle', htmlFor: id },
            h('input', {
              type: 'checkbox', id, checked: retry[field], disabled, 'aria-describedby': `${id}-hint`,
              onChange: (event) => change(field, event.currentTarget.checked),
            }), label),
          h('p', { className: 'os-hint', id: `${id}-hint` }, hint),
        )
      }
      const number = (field, label, hint) => {
        const id = `${prefix}-${field}`
        const [min, max] = RETRY_LIMITS[field]
        const error = retryNumberError(field, retry[field], zh)
        return h('div', { className: 'os-field' },
          h('label', { htmlFor: id }, `${label} (${min}–${max})`),
          h('input', {
            type: 'number', id, value: retry[field], disabled, min, max, step: 1, required: true,
            'aria-invalid': Boolean(error), 'aria-describedby': error ? `${id}-hint ${id}-error` : `${id}-hint`,
            onChange: ({ currentTarget }) => change(field, currentTarget.value === '' ? '' : currentTarget.valueAsNumber),
          }),
          h('p', { className: 'os-hint', id: `${id}-hint` }, hint),
          error && h('p', { className: 'os-error', id: `${id}-error` }, error),
        )
      }
      return h('section', { className: 'os-card', 'aria-labelledby': `${prefix}-title` },
        h('h3', { id: `${prefix}-title` }, zh ? '异常恢复' : 'Error recovery'),
        h('p', { className: 'os-hint' },
          zh ? '中断后保留原工作副本。先用 ' : 'Keep the original worktree. Check progress with ',
          h('code', null, '/openspec-delivery status'),
          zh ? ' 查进度，再用 ' : ', then continue with ',
          h('code', null, '/openspec-delivery resume <changeId>'),
          zh ? ' 让新子代理接管，关闭自动重试也可使用。' : ' using a new subagent, even with automatic retries off.'),
        h('p', { className: 'os-hint' },
          zh ? '只为中断阶段换模型，可在续跑命令后追加 ' : 'To switch models for the interrupted stage only, append ',
          h('code', null, '--provider <id> --model <id>'),
          zh ? '，不会修改默认设置。' : ' without changing your defaults.'),
        toggle('enabled', zh ? '自动重试' : 'Automatic retries', zh
          ? '原因不明的 HTTP 400 或上下文异常最多重试 1 次。用户取消或鉴权失败时不重试。'
          : 'Unclear HTTP 400 and context errors get at most one retry. Cancellation and authentication failures are never retried.'),
        !retry.enabled && h('p', { className: 'os-hint', role: 'status' }, zh
          ? '已关闭自动重试。下方次数和等待时间仅在开启后生效。'
          : 'Retries are off. The limits below apply only when you turn retries on.'),
        h('div', { className: 'os-grid' },
          number('maxRetries', zh ? '每阶段最大重试次数' : 'Maximum retries per stage', zh
            ? '不含首次尝试。每轮审查、返工单独计数。'
            : 'Excludes the first attempt. Each review and rework round counts separately.'),
          number('initialDelaySeconds', zh ? '初始等待时间（秒）' : 'Initial delay in seconds', zh
            ? '等待时间逐次翻倍，服务端可能要求等更久。'
            : 'The delay doubles each time. The server may require a longer wait.'),
        ),
        toggle('backupOnInterrupt', zh ? '中断时另存本地补丁' : 'Back up a local patch on interruption', zh
          ? '开发或返工中断时，将 Git 二进制差异补丁保存到本地插件状态目录。不含 Git 忽略项，不会自动应用。补丁可能包含源码或敏感数据。'
          : 'If development or rework is interrupted, save a Git binary diff in the local plugin state directory. Ignored files are excluded. The patch may contain source code or sensitive data and is never applied automatically.'),
      )
    }

    /** 插件自己的设置页主体。 */
    function SettingsView({ editor }) {
      const snapshot = React.useSyncExternalStore(editor.subscribe, editor.getSnapshot)
      const { zh } = snapshot
      const [edits, setEdits] = React.useState(null)
      const draft = edits?.value ?? snapshot.value
      const [saving, setSaving] = React.useState(false)
      const [status, setStatus] = React.useState('')
      const [error, setError] = React.useState('')
      const disabled = saving || !snapshot.writable
      const setDraft = (update) => {
        setStatus('')
        setError('')
        setEdits((prev) => ({ value: update(prev?.value ?? snapshot.value), revision: prev?.revision ?? snapshot.revision }))
      }
      const cardProps = { draft, setDraft, snapshot, disabled }

      const save = async () => {
        setSaving(true)
        setStatus('')
        setError('')
        try {
          const changed = await snapshot.save(draft, edits?.revision ?? snapshot.revision)
          setEdits(null)
          setStatus(changed ? (zh ? '已保存，新建交付时生效。' : 'Saved. Changes apply to new deliveries.')
            : (zh ? '没有需要保存的修改。' : 'No changes to save.'))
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
          ? '配置各阶段的模型、推理级别和异常恢复策略。可用档位来自「设置 → 模型」。保存后仅对新建交付生效，续跑沿用原配置。'
          : 'Choose stage models, reasoning efforts and error recovery settings. Levels come from Settings → Models. Changes apply only to new deliveries; resumed deliveries keep their original settings.'),
        !snapshot.writable && h('p', { className: 'os-hint', role: 'status' }, snapshot.loading
          ? (zh ? '正在加载配置和模型…' : 'Loading settings and models…')
          : (zh ? '当前配置只读或不可用。' : 'These settings are read-only or unavailable.')),
        h(ModelCard, { ...cardProps, role: 'planner', hint: zh ? '编写 OpenSpec proposal、design、tasks 和 specs。' : 'Writes the OpenSpec proposal, design, tasks and specs.' }),
        h(ModelCard, { ...cardProps, role: 'developer', hint: zh ? '按方案实现代码，审查未通过时沿用此配置返工。' : 'Implements the plan and handles review fixes with the same settings.' }),
        h(ModelCard, { ...cardProps, role: 'reviewer', hint: zh ? '只读审查实现、规格和验证结果。' : 'Reviews implementation, specifications and verification read-only.' }),
        h(RecoveryCard, cardProps),
        h('details', { className: 'os-card' },
          h('summary', null, zh ? '高级交付配置' : 'Advanced delivery settings'),
          h('div', { className: 'os-grid', style: { marginTop: '12px' } },
            h('div', { className: 'os-field' },
              h('label', { htmlFor: 'os-review-rounds' }, zh ? '最大 review 返工轮数（0-5）' : 'Maximum review fix rounds (0-5)'),
              h('input', { id: 'os-review-rounds', disabled, type: 'number', min: 0, max: 5, step: 1, value: draft.maxReviewRounds, onChange: (event) => setDraft((current) => ({ ...current, maxReviewRounds: Number(event.target.value) })) }),
            ),
            h('div', { className: 'os-field' },
              h('label', { htmlFor: 'os-remote' }, zh ? 'Git 远端' : 'Git remote'),
              h('input', { id: 'os-remote', disabled, value: draft.git.remote, onChange: (event) => setDraft((current) => ({ ...current, git: { ...current.git, remote: event.target.value } })) }),
            ),
            h('div', { className: 'os-field' },
              h('label', { htmlFor: 'os-base-branch' }, zh ? '基准分支（留空自动判断）' : 'Base branch (empty = automatic)'),
              h('input', { id: 'os-base-branch', disabled, value: draft.git.baseBranch, onChange: (event) => setDraft((current) => ({ ...current, git: { ...current.git, baseBranch: event.target.value } })) }),
            ),
            h('div', { className: 'os-field' },
              h('label', { htmlFor: 'os-branch-prefix' }, zh ? '功能分支前缀' : 'Feature branch prefix'),
              h('input', { id: 'os-branch-prefix', disabled, value: draft.git.branchPrefix, onChange: (event) => setDraft((current) => ({ ...current, git: { ...current.git, branchPrefix: event.target.value } })) }),
            ),
          ),
          h('p', { className: 'os-hint' }, zh ? '可在插件配置文件中调整 subagentProvider、worktreeRoot、stateDir 和 linkNodeModules。' : 'Configure subagentProvider, worktreeRoot, stateDir and linkNodeModules in the plugin configuration file.'),
        ),
        h('div', { className: 'os-actions' },
          h('button', { type: 'button', disabled, onClick: save }, saving ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存配置' : 'Save settings')),
          h('button', { type: 'button', className: 'os-secondary', disabled: saving, onClick: () => { setEdits(null); setError(''); setStatus('') } }, zh ? '放弃修改' : 'Discard changes'),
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
        stroke: 'var(--dsw-alias-label-primary)',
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
        const locale = ctx.get('locale', false)
        const editor = createEditor(form, catalogForm, ctx.get('modelDirectories', false), locale)
        const register = () => slots.register({
          name: 'settings.section',
          id: SECTION_ID,
          order: 30,
          label: () => (isChinese(locale?.getSnapshot()) ? 'OpenSpec 交付' : 'OpenSpec delivery'),
          inject: () => ({ editor }),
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
