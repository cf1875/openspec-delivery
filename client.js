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
      retry: { enabled: true, maxRetries: 3, initialDelaySeconds: 10, backupOnInterrupt: false },
      notifications: {
        mode: 'builtin', inAppOnly: true, plannerDone: true, developerDone: true, reviewerDone: true, deliveryDone: true,
        failure: true, paused: true, retry: false, start: false, progress: false, backgroundOnly: true,
      },
      maxReviewRounds: 3,
      linkNodeModules: true,
      stateDir: '',
    }
    const RETRY_LIMITS = { maxRetries: [0, 5], initialDelaySeconds: [1, 60] }
    const NOTICE_MODES = ['builtin', 'pharos', 'off']
    const NOTICE_KEYS = Object.keys(DEFAULTS.notifications)

    // 设置页测试和常驻提醒使用同一套卡片。用主题的业务蓝而非接近黑白的 brand-primary。
    const TOAST_STYLE = `
      .openspec-toast-stack {
        position:fixed; inset:auto 0 0 auto; box-sizing:border-box; width:min(400px,100vw);
        max-height:calc(100vh - 36px); padding:18px; overflow:auto; pointer-events:none;
        display:flex; flex-direction:column-reverse; gap:10px;
      }
      :is(.openspec-toast, .openspec-settings .os-preview) {
        --os-blue:var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary));
        --os-accent:var(--os-blue); --os-tint:var(--os-accent); --os-weight:10%;
        --os-surface:var(--dsw-alias-bg-layer-1);
        --os-ink:color-mix(in srgb,var(--os-accent) 30%,var(--dsw-alias-label-primary));
        border:1px solid var(--dsw-alias-border-l2);
        border-color:color-mix(in srgb,var(--os-accent) 28%,var(--os-surface));
        background:var(--os-surface); background:color-mix(in srgb,var(--os-tint) var(--os-weight),var(--os-surface));
      }
      .openspec-toast {
        box-sizing:border-box; flex:none; margin:0; min-width:0; padding:13px 10px 13px 14px;
        display:grid; grid-template-columns:22px minmax(0,1fr) 26px; align-items:start; gap:10px;
        pointer-events:auto; border-radius:12px;
        box-shadow:0 4px 14px color-mix(in srgb,var(--dsw-alias-label-primary) 9%,transparent);
        color:var(--dsw-alias-label-secondary); font-size:13px; line-height:20px; overflow-wrap:anywhere;
      }
      :is(.openspec-toast, .openspec-settings .os-preview)[data-tone="error"] { --os-accent:var(--dsw-alias-state-error-primary); --os-weight:8%; }
      :is(.openspec-toast, .openspec-settings .os-preview)[data-tone="warning"] { --os-accent:var(--dsw-alias-state-warn-primary); --os-weight:15%; }
      @supports (color:hsl(from currentColor h s l)) {
        /* 只把底色从主题琥珀色调向浅黄，图标保留较深的琥珀色。 */
        :is(.openspec-toast, .openspec-settings .os-preview)[data-tone="warning"] { --os-tint:hsl(from var(--os-accent) calc(h + 10) s l); }
      }
      .openspec-toast:popover-open {
        position:fixed; inset:auto 18px 18px auto; width:min(364px,calc(100vw - 36px));
        max-height:calc(100vh - 36px); overflow:auto;
      }
      :is(.openspec-toast, .openspec-settings .os-preview) > svg {
        color:color-mix(in srgb,var(--os-accent) 60%,var(--dsw-alias-label-primary));
        fill:color-mix(in srgb,var(--os-accent) 12%,transparent);
      }
      .openspec-toast strong {
        display:block; margin-bottom:3px; font-size:14px; line-height:21px; font-weight:600;
        color:var(--os-ink);
      }
      .openspec-toast button {
        display:inline-flex; align-items:center; justify-content:center; gap:4px; cursor:pointer;
        font:inherit; border:0; border-radius:6px; background:transparent; padding:0; color:inherit;
      }
      .openspec-toast button.os-toast-close { margin-top:-2px; width:26px; height:26px; }
      .openspec-toast button.os-toast-open {
        margin:4px 0 -3px -5px; padding:2px 5px; font-size:12px; font-weight:600;
        color:color-mix(in srgb,var(--os-blue) 70%,var(--dsw-alias-label-primary));
      }
      .openspec-toast button:hover { background:color-mix(in srgb,currentColor 9%,transparent); }
      .openspec-toast button:focus-visible { outline:2px solid currentColor; outline-offset:1px; }
      .openspec-settings .os-channel { flex:1 1 200px; display:grid; justify-items:start; gap:4px; }
      .openspec-settings button.os-channel-switch {
        display:inline-flex; align-items:center; gap:8px; padding:2px 0; background:transparent;
        color:var(--dsw-alias-label-primary); font-weight:500; text-align:start;
      }
      .openspec-settings .os-switch-track {
        display:flex; flex:none; width:28px; padding:2px; box-sizing:content-box; border-radius:12px;
        background:var(--dsw-alias-label-secondary); outline:1px solid transparent;
      }
      .openspec-settings .os-switch-track::before {
        content:''; width:14px; height:14px; border-radius:50%; corner-shape:round;
        background:var(--dsw-alias-bg-layer-1); outline:1px solid transparent;
      }
      .openspec-settings .os-channel-switch[aria-checked="true"] .os-switch-track {
        justify-content:flex-end; background:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));
      }
      .openspec-settings .os-previews {
        display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding-bottom:12px;
        border-bottom:1px solid var(--dsw-alias-border-l1); font-size:12px; color:var(--dsw-alias-label-secondary);
      }
      .openspec-settings button.os-preview {
        display:inline-flex; align-items:center; justify-content:center; gap:5px; padding:6px 10px;
        color:var(--os-ink); line-height:18px; font-size:12px; font-weight:500; border-radius:7px;
      }
      .openspec-settings button.os-preview:hover:not(:disabled) { border-color:var(--os-accent); }
      @container (max-width:390px) {
        .openspec-settings .os-previews > span { flex-basis:100%; }
        .openspec-settings button.os-preview { flex:1 0 auto; padding-inline:6px; }
      }
      @media (prefers-reduced-motion:no-preference) {
        @keyframes openspec-toast-in { from { opacity:0; transform:translateY(5px); } }
        .openspec-toast { animation:openspec-toast-in 160ms ease-out; }
      }
    `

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
      '.openspec-settings .os-notices{gap:8px 16px}',
      '.openspec-settings .os-notice-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.openspec-settings .os-notice-row .os-secondary{font-size:12px;padding:5px 10px}',
      '.openspec-settings .os-test-feedback:empty{position:absolute}',
      '.openspec-settings .os-test-feedback:has(:popover-open){position:absolute}',
      '.openspec-settings .os-more{border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px}',
      '.openspec-settings .os-more[open] summary{margin-bottom:10px}',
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
    function noticePreferences(value) {
      const prefs = { ...DEFAULTS.notifications }
      if (value?.mode != null) prefs.mode = NOTICE_MODES.includes(value.mode) ? value.mode : 'off'
      for (const key of NOTICE_KEYS) if (key !== 'mode' && typeof value?.[key] === 'boolean') prefs[key] = value[key]
      return prefs
    }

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
        notifications: noticePreferences(source.notifications),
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
        ...NOTICE_KEYS.map((field) => ['notifications', field]),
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
      if (!NOTICE_MODES.includes(value.notifications?.mode) || NOTICE_KEYS.some(key => key !== 'mode' && typeof value.notifications[key] !== 'boolean')) {
        throw new Error(zh ? '通知方式或提醒选项无效。' : 'Invalid notification mode or preference.')
      }
      const ops = configOperations(value, normalizeValue(settings.value))
      // 通知可在模型目录调整期间独立保存，无需先修复旧模型的推理档位。
      if (ops.length && ops.every(op => op.path[0] === 'notifications')) {
        if (!await form.mutate(ops, revision)) throw new Error(conflict)
        return true
      }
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

    /** 仅复用 Pharos 已投递的同一个子代理结果；不能把通用「回合结束」当成审查通过。 */
    function alreadyNotified(win, event) {
      if (!event.childId || (event.warning && event.kind !== 'failure')) return false
      try {
        const kind = event.kind === 'failure' ? 'error' : 'done'
        const records = win.__dshPharos?.debug?.()?.recentNotifications
        return Array.isArray(records) && records.some(record => record.sessionId === event.childId && record.kind === kind
          && Date.now() - record.ts < 15_000 && (record.result === 'shown' || (record.result === 'requested' && record.nativeId)))
      } catch { return false }
    }

    // 预览只提供给当前设置页，不经过真实投递、权限申请、跨窗口去重或会话导航。
    function noticePreviews(zh) {
      return [
        { tone: 'info', label: zh ? '普通通知' : 'General', detail: zh ? '方案已完成，可以开始开发。' : 'The plan is ready for development.' },
        { tone: 'error', label: zh ? '失败通知' : 'Failure', detail: zh ? '编码实现失败，请查看会话中的错误信息。' : 'Development failed. Check the session for details.' },
        { tone: 'warning', label: zh ? '中断通知' : 'Interrupted', detail: zh ? '交付已中断，等待你处理后继续。' : 'Delivery was interrupted. Your attention is needed.' },
      ].map(sample => ({ ...sample, heading: zh ? `OpenSpec 交付 · ${sample.label}测试` : `OpenSpec delivery · Test: ${sample.label}` }))
    }

    /** 常驻监听，不以打开设置页为前提。仅保存最近的随机帧 ID，不写会话或通知内容。 */
    function createNoticeCenter(ctx, form, locale) {
      const win = typeof window === 'undefined' ? undefined : window
      const listeners = new Set(), pending = new Set(), native = new Map(), seen = new Set()
      const historyKey = 'dsh-openspec-delivery:seen'
      const permission = () => win?.Notification?.permission ?? 'unsupported'
      const focused = () => win?.document?.visibilityState !== 'hidden' && win?.document?.hasFocus?.() === true
      const settings = () => noticePreferences(form.getSnapshot().value?.notifications)
      const base = win?.document?.baseURI
      const endpoint = 'openspec-delivery/api/notifications/stream'
      const path = /^https?:\/\//i.test(base) ? new URL(endpoint, base).pathname : `/${endpoint}`
      // 远程浏览器的通知设置属于浏览器所在机器，不能拿远端 Host 的开关代替。
      const localWindows = /^Win/i.test(win?.navigator?.userAgentData?.platform || win?.navigator?.platform)
        && /^(?:dsh-app:\/\/app|https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?)(?:\/|$)/i.test(base)
      let snapshot = { items: [], connection: 'inactive', permission: permission(), windowsToastEnabled: null }
      let source, reconnect, probe, disposed = false, retryMs = 1000, generation = 0
      function update(patch) {
        if (disposed) return
        snapshot = { ...snapshot, ...patch }
        for (const fn of listeners) fn()
      }
      function dismiss(id) { update({ items: snapshot.items.filter(item => item.id !== id) }) }
      function checkWindows() {
        if (!localWindows || typeof win?.fetch !== 'function' || disposed || settings().inAppOnly) return null
        if (probe) return probe.result
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 1800)
        const result = Promise.resolve().then(async () => {
          if (controller.signal.aborted) return null
          const response = await win.fetch(path, {
            headers: { Accept: 'application/json' }, cache: 'no-store', signal: controller.signal,
          })
          if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
            controller.abort()
            return null
          }
          const { windowsToastEnabled } = await response.json()
          return typeof windowsToastEnabled === 'boolean' ? windowsToastEnabled : null
        }).catch(() => null).then(windowsToastEnabled => {
          clearTimeout(timer)
          if (probe?.controller === controller) {
            probe = undefined
            update({ windowsToastEnabled, permission: permission() })
          }
          return windowsToastEnabled
        })
        probe = { result, controller }
        return result
      }
      function open(item) {
        dismiss(item.id)
        if (!item.sessionId || disposed) return
        try { win.focus() } catch { /* 由系统决定能否恢复窗口 */ }
        try { ctx.get('uiWorkspace', false)?.openSession(item.sessionId) } catch { /* 会话可能已归档 */ }
      }
      function showInApp(item) {
        const items = snapshot.items.filter(previous => previous.id !== item.id)
        // failure 也带 warning 标记，需先区分真正的执行错误，再处理暂停和审查退回。
        const tone = item.kind === 'failure' ? 'error' : item.kind === 'paused' || item.warning ? 'warning' : 'info'
        items.push({ ...item, tone })
        if (items.length > 3) items.splice(items.indexOf(items.find(n => !n.warning) ?? items[0]), 1)
        update({ items, permission: permission() })
      }

      // new Notification() 成功只代表已发起请求。只有 show / 点击才算有回执；
      // 失败、无回执和关闭竞态只结算一次，不能在切换模式或卸载后补弹。
      function requestNative(item) {
        return new Promise(resolve => {
          let notice
          try { notice = new win.Notification(item.title, { body: item.body, tag: `os-${item.id}` }) }
          catch { resolve('failed'); return }
          const timer = setTimeout(() => finish('unconfirmed', true), 2000)
          function finish(result, close = false) {
            clearTimeout(timer)
            resolve(result)
            if (result === 'reported' && !close) return // 仍保留点击导航
            native.delete(notice)
            notice.onshow = notice.onerror = notice.onclick = notice.onclose = null
            if (close) { try { notice.close() } catch { /* 已关闭 */ } }
          }
          native.set(notice, (result = 'cancelled') => finish(result, true))
          if (native.size > 64) native.values().next().value()
          notice.onshow = () => finish('reported')
          notice.onclick = () => { finish('reported', true); open(item) }
          notice.onclose = () => finish('unconfirmed')
          notice.onerror = () => finish('failed')
        })
      }
      async function deliver(item) {
        const version = generation
        const allowed = () => {
          if (disposed || generation !== version) return false
          if (item.test) return true
          const prefs = settings()
          return prefs.mode === 'builtin' && prefs[item.kind] === true
        }
        // 发送端和本地任一方要求页内展示时都不调用系统通知；异步探测后再核对一次。
        const inAppOnly = () => item.inAppOnly || settings().inAppOnly
        const enabled = localWindows && !inAppOnly() ? await checkWindows() : null
        if (!allowed() || (item.backgroundOnly && focused())) return 'cancelled'
        if (inAppOnly()) {
          if (!item.test) showInApp(item)
          return 'in-app'
        }
        if (enabled !== false && alreadyNotified(win, item)) return 'cancelled'
        const result = enabled === false ? 'windows-off' : permission() !== 'granted' ? 'unavailable' : await requestNative(item)
        if (!allowed()) return 'cancelled'
        // 测试结果由设置弹窗自己展示，不再重复进入全局提醒队列。
        if (item.test && result === 'reported' && localWindows && enabled === null) return 'reported-unknown'
        if (!item.test && result !== 'reported' && result !== 'cancelled') showInApp(item)
        return result
      }
      function claim(id) {
        if (seen.has(id)) return false
        seen.add(id)
        if (seen.size > 96) seen.delete(seen.values().next().value)
        try {
          const ids = JSON.parse(win.localStorage.getItem(historyKey) || '[]')
          if (Array.isArray(ids) && ids.includes(id)) return false
          win.localStorage.setItem(historyKey, JSON.stringify([...(Array.isArray(ids) ? ids.slice(-95) : []), id]))
        } catch { /* 禁用持久化时仍有本窗口去重和相同的系统 tag */ }
        return true
      }
      function receive(raw, current) {
        let frame
        try { frame = JSON.parse(raw) } catch { return }
        if (!frame || typeof frame.id !== 'string' || !/^[\da-f-]{36}$/i.test(frame.id) || seen.has(frame.id)
          || typeof frame.changeId !== 'string' || !/^[a-z0-9-]{1,60}$/.test(frame.changeId)
          || typeof frame.zh !== 'string' || typeof frame.en !== 'string') return
        const handle = () => {
          if (disposed || source !== current) return
          const prefs = settings()
          // 配置未同步的窗口不能抢占其他窗口的事件；前台成功静默仍需要认领。
          if (prefs.mode !== 'builtin' || prefs[frame.kind] !== true || !claim(frame.id) || (frame.backgroundOnly && focused())) return
          const zh = isChinese(locale?.getSnapshot())
          void deliver({ id: frame.id, kind: frame.kind, childId: frame.childId, backgroundOnly: frame.backgroundOnly,
            inAppOnly: frame.inAppOnly === true || prefs.inAppOnly,
            sessionId: frame.sessionId, warning: frame.warning,
            title: `${zh ? 'OpenSpec 交付' : 'OpenSpec delivery'} · ${frame.changeId}`, body: zh ? frame.zh : frame.en })
        }
        const process = () => {
          // 获得焦点的标签优先处理（含主动静默），避免另一个隐藏标签再弹出。
          try {
            if (win.navigator?.locks?.request) {
              void win.navigator.locks.request(historyKey, handle).catch(handle)
              return
            }
          } catch { /* 在不支持 Web Locks 的环境下尽力去重 */ }
          handle()
        }
        if (focused()) process()
        else {
          const timer = setTimeout(() => { pending.delete(timer); process() }, 180)
          pending.add(timer)
        }
      }
      function stopSystem(result) {
        probe?.controller.abort()
        probe = undefined
        for (const cancel of native.values()) cancel(result)
        native.clear()
      }
      function disconnect() {
        generation++
        stopSystem('cancelled')
        clearTimeout(reconnect)
        const old = source
        source = undefined
        old?.close()
        for (const timer of pending) clearTimeout(timer)
        pending.clear()
      }
      function connect() {
        if (disposed) return
        const prefs = settings()
        if (prefs.mode !== 'builtin') {
          disconnect()
          update({ items: [], connection: 'inactive' })
          return
        }
        // 不重连事件流，不清空已有卡片；未收到系统回执的消息改走页内。
        if (prefs.inAppOnly) stopSystem('in-app')
        if (source) return
        clearTimeout(reconnect)
        try {
          const current = source = new win.EventSource(path)
          update({ connection: 'connecting' })
          current.onopen = () => {
            if (current !== source) return
            retryMs = 1000
            update({ connection: 'online' })
          }
          current.onmessage = e => { if (current === source) receive(e.data, current) }
          current.addEventListener('in-app', current.onmessage)
          current.onerror = () => {
            if (current !== source) return
            update({ connection: 'offline' })
            // 热重载时 Host 路由可能短暂消失。已彻底关闭的 EventSource 不会自行重连。
            if (current.readyState === 2) {
              source = undefined
              current.close()
              reconnect = setTimeout(connect, retryMs)
              retryMs = Math.min(retryMs * 2, 30_000)
            }
          }
        } catch { update({ connection: 'offline' }) }
      }
      const refresh = () => { update({ permission: permission() }); connect() }
      const unsubscribe = form.subscribe(connect)
      win?.addEventListener?.('focus', refresh)
      connect()
      return {
        getSnapshot: () => snapshot,
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
        dismiss, open, checkWindows, previews: noticePreviews,
        async test(zh) {
          if (settings().inAppOnly) return 'in-app'
          const version = generation
          // 只在用户点击时请求权限。演示不启动交付，也不写入偏好。
          if (permission() === 'default' && snapshot.windowsToastEnabled !== false) {
            try { await win.Notification.requestPermission() } catch { /* 权限不可用 */ }
          }
          if (disposed || generation !== version) return 'cancelled'
          update({ permission: permission() })
          return deliver({ id: 'test', test: true, title: zh ? 'OpenSpec 交付 · 测试' : 'OpenSpec delivery · Test',
            body: zh ? '这是内置通知示例，没有启动交付。' : 'This is a sample notification. No delivery was started.' })
        },
        dispose() {
          disposed = true
          unsubscribe()
          win?.removeEventListener?.('focus', refresh)
          listeners.clear()
          disconnect()
        },
      }
    }

    const TOAST_ICONS = {
      info: 'M6 9a6 6 0 0 1 12 0c0 3 1 5 2 6.4a1 1 0 0 1-.8 1.6H4.8a1 1 0 0 1-.8-1.6C5 14 6 12 6 9ZM10 20a2.5 2.5 0 0 0 4 0',
      error: 'M8 2.5h8l5.5 5.5v8L16 21.5H8L2.5 16V8ZM12 7v6m0 4h.01',
      warning: 'M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3ZM12 9v4m0 4h.01',
    }
    function toastIcon(d, size) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d }))
    }

    function NoticeToast({ zh, tone, heading, detail, open, dismiss, popoverRef }) {
      const closeLabel = popoverRef ? (zh ? '关闭测试通知' : 'Dismiss test notification') : (zh ? '关闭通知' : 'Dismiss notification')
      return h('div', { className: 'openspec-toast', 'data-tone': tone, ref: popoverRef, role: !popoverRef && tone !== 'info' ? 'alert' : undefined },
        toastIcon(TOAST_ICONS[tone], 22),
        h('div', null,
          h('strong', null, heading), h('div', null, detail),
          open && h('button', { type: 'button', className: 'os-toast-open', onClick: open },
            zh ? '查看会话' : 'View session', toastIcon('M4 12h16m-6-6 6 6-6 6', 14))),
        h('button', { type: 'button', className: 'os-toast-close', 'aria-label': closeLabel, onClick: dismiss },
          toastIcon('M6 6l12 12M18 6 6 18', 16)))
    }

    /** 系统通知不可用时的非阻塞后备。保留至用户回到页面；只占用卡片自身的点击区域。 */
    function NoticeStack({ notices, locale }) {
      const { items } = React.useSyncExternalStore(notices.subscribe, notices.getSnapshot)
      const zh = isChinese(locale?.getSnapshot())
      // 预先挂载播报区域。最新一张在 DOM 中排第一，配合列反向布局让矮窗口从底部开始滚动。
      return h('div', { className: 'openspec-toast-stack', 'aria-live': 'polite', 'aria-relevant': 'additions' },
        items.length > 0 && h('style', null, TOAST_STYLE),
        items.slice().reverse().map(item => h(NoticeToast, {
          key: item.id, zh, tone: item.tone, heading: item.body, detail: item.title,
          open: item.sessionId ? () => notices.open(item) : undefined, dismiss: () => notices.dismiss(item.id),
        })))
    }

    // 设置对话框可能高于 shell.overlay。以设置页自己的节点进入浏览器顶层，不抢焦点；
    // 不支持 Popover API 的客户端仍在按钮下显示同一张卡片。
    function TestNotice({ zh, feedback, dismiss, trigger }) {
      const ref = React.useRef(null)
      React.useLayoutEffect(() => {
        const node = ref.current
        if (!node) return
        if (node.showPopover) {
          try { node.popover = 'manual'; node.showPopover() }
          catch { node.removeAttribute('popover') }
        }
        let timer
        const pause = () => clearTimeout(timer)
        const resume = () => { pause(); timer = setTimeout(dismiss, 7000) }
        resume()
        node.addEventListener('focusin', pause)
        node.addEventListener('focusout', resume)
        return () => {
          pause()
          node.removeEventListener('focusin', pause)
          node.removeEventListener('focusout', resume)
          const restoreFocus = node.contains(node.ownerDocument.activeElement)
          node.removeAttribute('popover')
          if (restoreFocus) trigger.current?.focus({ preventScroll: true })
        }
      }, [dismiss, feedback, trigger])
      const { result } = feedback
      const reason = {
        'in-app': zh ? '当前仅使用 DSH 页内提醒。' : 'Only in-app alerts are enabled.',
        'windows-off': zh ? 'Windows 通知已关闭，已改为页内提醒。' : 'Windows notifications are off. Showing this alert in DSH.',
        'reported-unknown': zh ? '已收到显示回执，但无法确认 Windows 通知开关。这是页内测试示例。' : 'Display reported, but the Windows setting is unknown. This is the in-app preview.',
        unconfirmed: zh ? '未收到系统显示回执，已改为页内提醒。' : 'No display confirmation. Showing this alert in DSH.',
        failed: zh ? '系统通知发送失败，已改为页内提醒。' : 'The system notification failed. Showing this alert in DSH.',
      }[result] ?? (zh ? '系统通知不可用，已改为页内提醒。' : 'Desktop notifications unavailable. Showing this alert in DSH.')
      return h(NoticeToast, { zh, popoverRef: ref, dismiss,
        tone: feedback.tone ?? (result === 'failed' ? 'error' : 'info'),
        heading: feedback.heading ?? (zh ? 'OpenSpec 交付 · 测试通知' : 'OpenSpec delivery · Test notification'),
        detail: feedback.detail ?? reason })
    }

    function NotificationCard({ draft, setDraft, snapshot, disabled, notices }) {
      const { zh } = snapshot
      const prefs = draft.notifications
      const { permission, connection, windowsToastEnabled } = React.useSyncExternalStore(notices.subscribe, notices.getSnapshot)
      const [testing, setTesting] = React.useState(false)
      const [feedback, setFeedback] = React.useState(null)
      const trigger = React.useRef(null)
      const builtin = prefs.mode === 'builtin'
      const savedInAppOnly = snapshot.value.notifications.inAppOnly
      // 勾选后立即隐藏系统测试；取消勾选需等保存成功后才能重新使用系统渠道。
      const useSystem = builtin && !snapshot.loading && !prefs.inAppOnly && !savedInAppOnly
      const dismiss = React.useCallback(() => setFeedback(null), [])
      React.useEffect(() => {
        if (!useSystem) return
        const refresh = () => { void notices.checkWindows() }
        refresh()
        window.addEventListener('focus', refresh)
        return () => window.removeEventListener('focus', refresh)
      }, [useSystem, notices])
      const change = (key, value) => {
        dismiss()
        setDraft(old => ({ ...old, notifications: { ...old.notifications, [key]: value } }))
      }
      const toggle = (key, label) => h('label', { className: 'os-toggle' },
        h('input', { type: 'checkbox', checked: prefs[key], disabled, onChange: e => change(key, e.target.checked) }), label)
      const testSystem = async event => {
        trigger.current = event.currentTarget
        dismiss()
        setTesting(true)
        try {
          const result = await notices.test(zh)
          if (result !== 'cancelled') setFeedback({ result })
        } catch {
          setFeedback({ result: 'failed' })
        } finally { setTesting(false) }
      }
      const activeProgress = ['start', 'retry', 'progress'].filter(key => prefs[key]).length
      const permissionHint = {
        granted: zh ? '已获通知权限。发送失败或未收到显示回执时改用页内提醒。' : 'Permission granted. If delivery fails or is not confirmed, alerts appear in DSH.',
        default: zh ? '授权后可使用系统通知。授权前使用页内提醒。' : 'Allow desktop notifications to use them. Until then, alerts appear in DSH.',
        denied: zh ? '系统通知已被阻止，请在系统或浏览器设置中允许通知。当前使用页内提醒。' : 'Notifications blocked. Allow them in system or browser settings. In-app alerts are active.',
      }[permission] ?? (zh ? '当前环境不支持系统通知，使用页内提醒。' : 'This environment only supports in-app alerts.')
      const canTestSystem = useSystem && windowsToastEnabled !== false && ['granted', 'default'].includes(permission)
      let channelHint = windowsToastEnabled === false
        ? (zh ? 'Windows 通知总开关已关闭，当前使用 DSH 页内提醒。' : 'Windows notifications are off. Alerts will appear in DSH.')
        : permissionHint
      if (prefs.inAppOnly) {
        channelHint = savedInAppOnly
          ? (zh ? '提醒只在 DSH 右下角显示，不发送系统通知。' : 'Alerts appear only in the lower-right corner of DSH, not on the desktop.')
          : (zh ? '保存后只在 DSH 内提醒，即使系统通知已开启。' : 'Save to show alerts only in DSH, even when desktop notifications are enabled.')
      } else if (savedInAppOnly) {
        channelHint = zh ? '保存后优先使用系统通知，不可用时改为页内提醒。' : 'Save to try desktop notifications first, with in-app alerts as a fallback.'
      }
      return h('section', { className: 'os-card', 'aria-labelledby': 'os-notification-title' },
        h('h3', { id: 'os-notification-title' }, zh ? '消息通知' : 'Notifications'),
        h('div', { className: 'os-field' },
          h('label', { htmlFor: 'os-notification-mode' }, zh ? '通知方式' : 'Notification mode'),
          h('select', { id: 'os-notification-mode', value: prefs.mode, disabled: disabled || testing, onChange: e => change('mode', e.target.value) },
            h('option', { value: 'builtin' }, zh ? '内置通知（默认）' : 'Built-in (default)'),
            h('option', { value: 'pharos' }, 'dsh-pharos'),
            h('option', { value: 'off' }, zh ? '关闭' : 'Off'))),
        builtin ? h(React.Fragment, null,
          h('style', null, TOAST_STYLE),
          h('div', { className: 'os-notice-row' },
            h('div', { className: 'os-channel' },
              h('button', { type: 'button', role: 'switch', className: 'os-channel-switch', disabled: disabled || testing,
                'aria-checked': prefs.inAppOnly, 'aria-describedby': 'os-channel-hint', onClick: () => change('inAppOnly', !prefs.inAppOnly) },
                h('span', { className: 'os-switch-track', 'aria-hidden': true }),
                zh ? '仅使用 DSH 页内提醒' : 'Use in-app alerts only'),
              h('p', { id: 'os-channel-hint', className: 'os-hint' }, channelHint)),
            canTestSystem && h('button', { type: 'button', className: 'os-secondary', onClick: testSystem, disabled: testing || snapshot.loading },
              testing ? (zh ? '正在测试…' : 'Testing…') : permission === 'default'
                ? (zh ? '授权并测试系统通知' : 'Allow and test desktop alerts') : (zh ? '测试系统通知' : 'Test desktop alert'))),
          h('div', { className: 'os-previews', role: 'group', 'aria-labelledby': 'os-preview-label' },
            h('span', { id: 'os-preview-label' }, zh ? '测试页内提醒' : 'Test in-app alerts'),
            notices.previews(zh).map(sample => h('button', {
              key: sample.tone, type: 'button', className: 'os-preview', 'data-tone': sample.tone,
              disabled: testing, onClick: event => { trigger.current = event.currentTarget; setFeedback(sample) },
            }, toastIcon(TOAST_ICONS[sample.tone], 16), sample.label))),
          h('div', { className: 'os-test-feedback', role: 'status' },
            feedback?.result === 'reported' ? h('p', { className: 'os-hint' }, zh
              ? '已收到显示回执。若未看到横幅，请检查系统勿扰设置或应用通知权限。'
              : 'Display reported. If no banner appeared, check Do Not Disturb and app notification permissions.')
              : feedback && h(TestNotice, { zh, feedback, dismiss, trigger })),
          snapshot.value.notifications.mode === 'builtin' && connection === 'offline' && h('p', { className: 'os-error', role: 'status' }, zh ? '未连接交付通知服务。请检查 DSH 连接或重新加载页面。' : 'Delivery alerts disconnected. Check the DSH connection or reload the page.'),
          toggle('backgroundOnly', zh ? '仅在 DSH 位于后台时提醒成功结果' : 'Only notify about success when DSH is in the background'))
          : h('p', { className: 'os-hint' }, prefs.mode === 'off'
            ? (zh ? '关闭交付提醒并保留原有偏好。不影响会话结果、推送确认或其他插件的通知。' : 'Delivery alerts are off. Preferences are retained. Session results, push approval and other plugins are unaffected.')
            : (zh ? '请安装并启用 dsh-pharos，在「消息通知」中开启工作流提醒和工作流事件，首次开启后重启 DSH。此模式由 Pharos 控制提醒时机，不会再发内置通知。' : 'Enable dsh-pharos and its workflow alerts and workflow event switch, then restart DSH. Pharos controls timing. Built-in alerts are not sent.')),
        prefs.mode !== 'off' && h(React.Fragment, null,
          h('div', { className: 'os-grid os-notices' },
            toggle('plannerDone', zh ? '方案完成' : 'Plan complete'),
            toggle('developerDone', zh ? '开发或返工完成' : 'Development or rework complete'),
            toggle('reviewerDone', zh ? '审查通过或退回修复' : 'Review passed or changes requested'),
            toggle('deliveryDone', zh ? '提交或推送成功' : 'Commit or push succeeded'),
            toggle('failure', zh ? '执行失败' : 'Execution failed'),
            toggle('paused', zh ? '中断或需要人工处理' : 'Interrupted or needs attention')),
          h('details', { className: 'os-more' },
            h('summary', null, zh ? `过程提醒 · ${activeProgress ? `已开启 ${activeProgress} 项` : '全部关闭'}` : `Progress alerts · ${activeProgress ? `${activeProgress} enabled` : 'All off'}`),
            h('div', { className: 'os-grid os-notices' },
              toggle('retry', zh ? '自动重试时提醒' : 'Notify on retry'), toggle('start', zh ? '阶段开始' : 'Stage started'),
              toggle('progress', zh ? '子任务勾选进度' : 'Task checklist progress')))),
        h('p', { className: 'os-hint' }, zh ? '点击下方「保存配置」后，通知偏好对后续事件生效。' : 'Select Save settings below to apply notification preferences to future events.'))
    }

    /** 插件自己的设置页主体。 */
    function SettingsView({ editor, notices }) {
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
          setStatus(changed ? (zh ? '已保存。通知偏好即时生效，交付参数用于新建交付。' : 'Saved. Alert preferences apply now; delivery settings apply to new runs.')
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
          ? '配置各阶段的模型、推理级别、消息通知和异常恢复。续跑沿用原交付参数，通知使用最新偏好。'
          : 'Choose stage models, reasoning efforts, notifications and recovery settings. Resumed runs keep their parameters but use the latest alert preferences.'),
        !snapshot.writable && h('p', { className: 'os-hint', role: 'status' }, snapshot.loading
          ? (zh ? '正在加载配置和模型…' : 'Loading settings and models…')
          : (zh ? '当前配置只读或不可用。' : 'These settings are read-only or unavailable.')),
        h(ModelCard, { ...cardProps, role: 'planner', hint: zh ? '编写 OpenSpec proposal、design、tasks 和 specs。' : 'Writes the OpenSpec proposal, design, tasks and specs.' }),
        h(ModelCard, { ...cardProps, role: 'developer', hint: zh ? '按方案实现代码，审查未通过时沿用此配置返工。' : 'Implements the plan and handles review fixes with the same settings.' }),
        h(ModelCard, { ...cardProps, role: 'reviewer', hint: zh ? '只读审查实现、规格和验证结果。' : 'Reviews implementation, specifications and verification read-only.' }),
        h(NotificationCard, { ...cardProps, notices }),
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
        const notices = createNoticeCenter(ctx, form, locale)
        const register = () => slots.register({
          name: 'settings.section',
          id: SECTION_ID,
          order: 30,
          label: () => (isChinese(locale?.getSnapshot()) ? 'OpenSpec 交付' : 'OpenSpec delivery'),
          inject: () => ({ editor, notices }),
        }, SettingsView)
        const dispose = typeof slots.inject === 'function'
          ? slots.inject('settings.section', register)
          : register()
        const disposers = [notices.dispose]
        if (typeof dispose === 'function') disposers.push(dispose)
        if (typeof slots.inject === 'function') {
          const iconDispose = slots.inject('settings.section.icon', () => slots.register({
            name: 'settings.section.icon',
            id: SECTION_ID,
          }, SettingsIcon))
          if (typeof iconDispose === 'function') disposers.push(iconDispose)
          const overlayDispose = slots.inject('shell.overlay', () => slots.register({
            name: 'shell.overlay', id: 'openspec-delivery.notifications', inject: () => ({ notices, locale }),
          }, NoticeStack))
          if (typeof overlayDispose === 'function') disposers.push(overlayDispose)
        }
        return () => disposers.reverse().forEach((off) => { try { off() } catch {} })
      },
    }
  },
})
