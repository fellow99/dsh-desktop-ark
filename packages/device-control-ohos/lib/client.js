window.__ModuleLoader__.load({
  id: '@dsh-ohos/device-control',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'device-control'
    const NS = 'device-control.ohos'

    const zh = {
      sidebar: '设备与连接',
      title: '设备与连接',
      back: '返回',
      connected: '已连接',
      disconnected: '未连接',
      authorizing: '正在授权…',
      authorized: '已授权',
      authorize: '授权连接',
      statusConsentOn: '调试已授权，AI 操作已在当前对话开启',
      statusConsentOff: '调试已授权，可开启「授权操作」',
      statusHint: '点击「查找端口」或填写端口，再点「授权连接」',
      localDebug: '本机调试',
      portTitle: '本机调试端口',
      portDesc: '自动查找本机 HDC 调试端点，不是无线调试端口',
      port: '本机调试端口',
      portPlaceholder: '端口',
      portInvalid: '端口范围必须是 1-65535。',
      discover: '查找端口',
      discovering: '查找中…',
      discoverRequesting: '正在查找本机调试端点…',
      discoverOk: '已找到本机调试端口：{port}',
      discoverFailed: '查找端口失败：{error}',
      localActions: '本机操作',
      consentTitle: '授权操作',
      consentDesc: '允许 AI 在当前对话操作本机',
      consentNeedAuth: '请先完成「授权连接」',
      consentNeedSession: '请先打开一个对话，再授权操作。',
      consentFailed: '授权操作更新失败：{error}',
      autoReconnect: '自动重连',
      autoReconnectDesc: '启动时连接上次授权的设备',
      saveFailed: '连接设置保存失败，请重试。',
      authRequesting: '正在请求系统授权认证…',
      authOk: 'HDC 授权认证成功（已授权）。',
      authAlready: '已授权，无需重复操作。',
      authNeedPort: '请先查找或填写本机调试端口。',
      authFailed: '认证失败：{error}',
      connectionMode: '连接模式',
      connectionLocal: '本机 Host',
      connectionRemote: '远程 Host',
      connectionDescLocal: '本机使用应用自带的 DSH Host；远程连接 PC 上运行的 DSH。',
      connectionDescRemote: '连接后在 DSH 登录页输入登录令牌，或打开远程连接链接。',
      connectionUrl: '远程 DSH 地址',
      connectionUrlPlaceholder: 'http://192.168.1.13:6025',
      connectionSaveLocal: '保存（本机 Host）',
      connectionSaveRemote: '保存并连接',
      connectionSaving: '正在保存…',
      connectionLoadFailed: '读取连接设置失败：{error}',
      connectionSaveFailed: '保存连接设置失败：{error}',
      connectionSavedLocal: '已保存本机 Host 模式。',
      connectionSavedRemote: '已保存，正在连接远程 Host…',
      connectionUrlRequired: '请填写远程 DSH 地址。',
    }
    const en = {
      sidebar: 'Devices & connections',
      title: 'Devices & connections',
      back: 'Back',
      connected: 'Connected',
      disconnected: 'Not connected',
      authorizing: 'Authorizing…',
      authorized: 'Authorized',
      authorize: 'Authorize connection',
      statusConsentOn: 'Debugging is authorized; AI control is enabled for this conversation',
      statusConsentOff: 'Debugging is authorized; enable Authorize actions',
      statusHint: 'Tap Find port or enter a port, then tap Authorize connection',
      localDebug: 'Local debugging',
      portTitle: 'Local debugging port',
      portDesc: 'Finds the local HDC endpoint automatically; this is not the wireless debugging port',
      port: 'Local debugging port',
      portPlaceholder: 'Port',
      portInvalid: 'The port must be between 1 and 65535.',
      discover: 'Find port',
      discovering: 'Searching…',
      discoverRequesting: 'Looking for the local debugging endpoint…',
      discoverOk: 'Found the local debugging port: {port}',
      discoverFailed: 'Could not find a port: {error}',
      localActions: 'Local actions',
      consentTitle: 'Authorize actions',
      consentDesc: 'Allow AI to control this device in the current conversation',
      consentNeedAuth: 'Complete Authorize connection first',
      consentNeedSession: 'Open a conversation before authorizing actions.',
      consentFailed: 'Could not update action authorization: {error}',
      autoReconnect: 'Reconnect automatically',
      autoReconnectDesc: 'Connect to the last authorized device at startup',
      saveFailed: 'Could not save connection settings. Try again.',
      authRequesting: 'Requesting system authorization…',
      authOk: 'HDC authorization succeeded (authorized).',
      authAlready: 'Already authorized; no need to repeat.',
      authNeedPort: 'Find or enter the local debugging port first.',
      authFailed: 'Authorization failed: {error}',
      connectionMode: 'Connection mode',
      connectionLocal: 'Local Host',
      connectionRemote: 'Remote Host',
      connectionDescLocal: 'Local uses the DSH Host bundled with this app; Remote connects to DSH running on a PC.',
      connectionDescRemote: 'After connecting, enter the login token on the DSH login page or open the remote connection link.',
      connectionUrl: 'Remote DSH address',
      connectionUrlPlaceholder: 'http://192.168.1.13:6025',
      connectionSaveLocal: 'Save (Local Host)',
      connectionSaveRemote: 'Save and connect',
      connectionSaving: 'Saving…',
      connectionLoadFailed: 'Could not load connection settings: {error}',
      connectionSaveFailed: 'Could not save connection settings: {error}',
      connectionSavedLocal: 'Saved Local Host mode.',
      connectionSavedRemote: 'Saved; connecting to the Remote Host…',
      connectionUrlRequired: 'Enter the remote DSH address.',
    }

    const C = {
      text: 'var(--dsw-alias-label-primary, #0f1115)',
      sub: 'var(--dsw-alias-label-secondary, #61666b)',
      border: 'var(--dsw-alias-border-l1, #0000000a)',
      card: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, #fff))',
      input: 'var(--dsw-alias-bg-layer-1, #fff)',
      brand: 'var(--dsw-alias-button-primary-fill, #0f1115)',
      onBrand: 'var(--dsw-alias-label-primary-inverted, #fff)',
      success: 'var(--dsw-alias-state-success-label, #2da44e)',
      hint: 'var(--dsw-alias-label-caption, #9aa0a6)',
    }

    function validPort(value) {
      return Number.isInteger(value) && value >= 1 && value <= 65535
    }

    function msg(t, key, vars) {
      const text = t(key)
      if (!vars) return text
      return text.replace(/\{(\w+)\}/g, (_match, name) => (vars[name] === undefined ? '' : String(vars[name])))
    }

    function SidebarIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 18
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('rect', { x: 6, y: 3, width: 12, height: 18, rx: 2.5 }),
        h('line', { x1: 10.5, y1: 17.5, x2: 13.5, y2: 17.5 }))
    }

    function Toggle(props) {
      const width = 46
      const height = 28
      const knob = 22
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': props.checked,
        'aria-label': props.label,
        disabled: props.disabled,
        onClick: (event) => {
          event.stopPropagation()
          if (!props.disabled) props.onToggle(!props.checked)
        },
        style: {
          width, height, flex: 'none', padding: 3, border: 0, borderRadius: height / 2,
          background: props.checked ? C.brand : C.input,
          opacity: props.disabled ? 0.5 : 1,
          cursor: props.disabled ? 'default' : 'pointer',
          display: 'inline-flex', alignItems: 'center', justifyContent: props.checked ? 'flex-end' : 'flex-start',
          transition: 'background 0.15s ease',
        },
      }, h('span', {
        style: {
          width: knob, height: knob, borderRadius: knob / 2, background: props.checked ? C.onBrand : C.sub,
          display: 'block', transition: 'transform 0.15s ease',
        },
      }))
    }

    function Card(props) {
      return h('div', { style: { border: `1px solid ${C.border}`, borderRadius: 12, background: C.card, marginBottom: 12, overflow: 'hidden' } },
        props.title ? h('div', { style: { padding: '12px 16px 4px', fontSize: 13, lineHeight: '18px', color: C.sub } }, props.title) : null,
        props.children)
    }

    function Row(props) {
      return h('div', {
        onClick: props.disabled ? undefined : props.onClick,
        style: {
          display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px',
          cursor: props.onClick && !props.disabled ? 'pointer' : 'default',
        },
      },
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontSize: 15, lineHeight: '21px', color: C.text } }, props.title),
          props.desc ? h('div', { style: { marginTop: 2, fontSize: 12, lineHeight: '17px', color: C.sub } }, props.desc) : null),
        props.trailing || null)
    }

    function DeviceControlPanel(props) {
      const t = props.t
      const currentSessionId = props.useSessions((state) => {
        const current = Object.values(state.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)
        return current ? current.id : ''
      })
      const [portText, setPortText] = React.useState('')
      const [authenticated, setAuthenticated] = React.useState(false)
      const [reconnecting, setReconnecting] = React.useState(false)
      const [autoReconnect, setAutoReconnect] = React.useState(false)
      const [consent, setConsent] = React.useState(false)
      const [consentBusy, setConsentBusy] = React.useState(false)
      const [authBusy, setAuthBusy] = React.useState(false)
      const [scanning, setScanning] = React.useState(false)
      const [authText, setAuthText] = React.useState('')
      const [connectionMode, setConnectionMode] = React.useState('local')
      const [connectionUrl, setConnectionUrl] = React.useState('')
      const [connectionBusy, setConnectionBusy] = React.useState(false)
      const [connectionNote, setConnectionNote] = React.useState('')
      const editedPort = React.useRef(false)
      const settingsWrite = React.useRef(Promise.resolve())

      const writeSettings = async (patch) => {
        try {
          const response = await fetch('/device-control/state', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
          })
          let result = null
          try { result = await response.json() } catch (_error) { result = null }
          if (!response.ok || !result || !result.ok) {
            setAuthText((result && result.error) || t('saveFailed'))
            return false
          }
          setAutoReconnect(result.autoReconnect === true)
          return true
        } catch (_error) {
          setAuthText(t('saveFailed'))
          return false
        }
      }
      const saveSettings = (patch) => {
        settingsWrite.current = settingsWrite.current.then(() => writeSettings(patch))
        return settingsWrite.current
      }

      const flushPort = () => {
        if (portText.length === 0) {
          void saveSettings({ draftPort: 0 })
          return
        }
        const value = Number(portText)
        if (!validPort(value)) {
          setAuthText(t('portInvalid'))
          return
        }
        void saveSettings({ draftPort: value })
      }

      React.useEffect(() => {
        let active = true
        const loadConnection = async () => {
          try {
            const response = await fetch('/device-control/connection', { cache: 'no-store' })
            let result = null
            try { result = await response.json() } catch (_error) { result = null }
            if (!active) return
            if (response.ok && result && result.ok) {
              setConnectionMode(result.mode === 'remote' ? 'remote' : 'local')
              setConnectionUrl(typeof result.remoteUrl === 'string' ? result.remoteUrl : '')
            } else {
              const detail = result && (result.hint || result.error) ? (result.hint || result.error) : `HTTP ${response.status}`
              setConnectionNote(msg(t, 'connectionLoadFailed', { error: detail }))
            }
          } catch (error) {
            if (active) setConnectionNote(msg(t, 'connectionLoadFailed', { error: error instanceof Error ? error.message : String(error) }))
          }
        }
        void loadConnection()
        return () => { active = false }
      }, [])

      React.useEffect(() => {
        let active = true
        let timer = 0
        setConsent(false)
        const refresh = async () => {
          try {
            const query = currentSessionId ? `?sessionId=${encodeURIComponent(currentSessionId)}` : ''
            const response = await fetch(`/device-control/state${query}`, { cache: 'no-store' })
            const result = response.ok ? await response.json() : null
            if (active && result && result.ok) {
              if (!editedPort.current) {
                const port = validPort(result.draftPort) ? result.draftPort : result.port
                setPortText(validPort(port) ? String(port) : '')
              }
              setAuthenticated(result.authenticated === true)
              setReconnecting(result.reconnecting === true)
              setAutoReconnect(result.autoReconnect === true)
              setConsent(result.consent === true)
            }
          } catch (_error) {
            // 临时网络/宿主错误：保留现有状态，下一轮轮询重试。
          }
          if (active) timer = setTimeout(refresh, 2000)
        }
        void refresh()
        return () => {
          active = false
          clearTimeout(timer)
        }
      }, [currentSessionId])

      const authorize = async () => {
        if (authenticated) {
          setAuthText(t('authAlready'))
          return
        }
        const port = Number(portText)
        if (!validPort(port)) {
          setAuthText(t('authNeedPort'))
          return
        }
        setAuthBusy(true)
        setAuthText(t('authRequesting'))
        try {
          await settingsWrite.current
          const response = await fetch('/device-control/auth', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ port }),
          })
          let result = null
          try { result = await response.json() } catch (_error) { result = null }
          if (response.ok && result && result.ok) {
            setAuthenticated(true)
            setConsent(false)
            setAuthText(t('authOk'))
          } else {
            const detail = result && (result.error || result.stage) ? (result.error || `stage=${result.stage}`) : `HTTP ${response.status}`
            setAuthText(msg(t, 'authFailed', { error: detail }))
          }
        } catch (error) {
          setAuthText(msg(t, 'authFailed', { error: error instanceof Error ? error.message : String(error) }))
        } finally {
          setAuthBusy(false)
        }
      }

      const discover = async () => {
        if (scanning || authBusy || authenticated) return
        setScanning(true)
        setAuthText(t('discoverRequesting'))
        try {
          const response = await fetch('/device-control/discover', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
          })
          let result = null
          try { result = await response.json() } catch (_error) { result = null }
          if (response.ok && result && result.ok && validPort(result.port)) {
            editedPort.current = true
            setPortText(String(result.port))
            setAuthText(msg(t, 'discoverOk', { port: result.port }))
          } else {
            const detail = result && (result.error || result.stage) ? (result.error || `stage=${result.stage}`) : `HTTP ${response.status}`
            setAuthText(msg(t, 'discoverFailed', { error: detail }))
          }
        } catch (error) {
          setAuthText(msg(t, 'discoverFailed', { error: error instanceof Error ? error.message : String(error) }))
        } finally {
          setScanning(false)
        }
      }

      const toggleConsent = async () => {
        if (consentBusy) return
        if (!authenticated) {
          setAuthText(t('consentNeedAuth'))
          return
        }
        if (!currentSessionId) {
          setAuthText(t('consentNeedSession'))
          return
        }
        const enabled = !consent
        setConsentBusy(true)
        setAuthText('')
        try {
          const response = await fetch('/device-control/consent', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: currentSessionId, enabled }),
          })
          let result = null
          try { result = await response.json() } catch (_error) { result = null }
          if (response.ok && result && result.ok) {
            setConsent(result.consent === true)
          } else {
            setAuthText(msg(t, 'consentFailed', { error: (result && result.error) || `HTTP ${response.status}` }))
          }
        } catch (error) {
          setAuthText(msg(t, 'consentFailed', { error: error instanceof Error ? error.message : String(error) }))
        } finally {
          setConsentBusy(false)
        }
      }

      const toggleAutoReconnect = () => {
        void saveSettings({ autoReconnect: !autoReconnect })
      }

      const saveConnection = async () => {
        if (connectionBusy) return
        const mode = connectionMode === 'remote' ? 'remote' : 'local'
        const url = connectionUrl.trim()
        if (mode === 'remote' && url.length === 0) {
          setConnectionNote(t('connectionUrlRequired'))
          return
        }
        setConnectionBusy(true)
        setConnectionNote(t('connectionSaving'))
        try {
          const response = await fetch('/device-control/connection', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode, remoteUrl: url }),
          })
          let result = null
          try { result = await response.json() } catch (_error) { result = null }
          if (response.ok && result && result.ok) {
            const savedMode = result.mode === 'remote' ? 'remote' : 'local'
            setConnectionMode(savedMode)
            setConnectionUrl(typeof result.remoteUrl === 'string' ? result.remoteUrl : '')
            setConnectionNote(savedMode === 'remote' ? t('connectionSavedRemote') : t('connectionSavedLocal'))
          } else {
            const detail = result && (result.hint || result.error) ? (result.hint || result.error) : `HTTP ${response.status}`
            setConnectionNote(msg(t, 'connectionSaveFailed', { error: detail }))
          }
        } catch (error) {
          setConnectionNote(msg(t, 'connectionSaveFailed', { error: error instanceof Error ? error.message : String(error) }))
        } finally {
          setConnectionBusy(false)
        }
      }

      const pageStyle = {
        padding: 16, height: '100%', minHeight: '100%', boxSizing: 'border-box',
        background: 'transparent', color: C.text, overflowY: 'auto', WebkitOverflowScrolling: 'touch',
      }
      const containerStyle = { maxWidth: 720, margin: '0 auto', color: C.text }
      const headerStyle = { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0 12px' }
      const backStyle = {
        border: 0, background: 'transparent', color: C.sub, fontSize: 14, cursor: 'pointer',
        padding: '6px 8px', borderRadius: 8, display: 'inline-flex', alignItems: 'center', gap: 4,
      }
      const titleStyle = { margin: 0, fontSize: 22, lineHeight: '30px', fontWeight: 700, color: C.text }
      const inputStyle = {
        width: 100, height: 36, boxSizing: 'border-box', padding: '0 10px', border: 0, borderRadius: 10,
        background: C.input, color: C.text, fontSize: 15, textAlign: 'right', outline: 'none',
      }
      const discoverStyle = {
        height: 36, padding: '0 12px', boxSizing: 'border-box', border: `1px solid ${C.border}`, borderRadius: 10,
        background: 'transparent', color: C.text, fontSize: 14, whiteSpace: 'nowrap',
        cursor: scanning || authBusy || authenticated ? 'default' : 'pointer',
        opacity: scanning || authBusy || authenticated ? 0.55 : 1,
      }
      const authorizeStyle = {
        width: 'calc(100% - 32px)', height: 40, margin: '4px 16px 16px', border: 0, borderRadius: 20,
        background: C.brand, color: C.onBrand, fontSize: 15, fontWeight: 600,
        cursor: scanning || authBusy || authenticated ? 'default' : 'pointer',
        opacity: scanning || authBusy || authenticated ? 0.55 : 1,
      }

      const statusTitle = authenticated ? t('connected') : (scanning ? t('discovering') : (authBusy ? t('authorizing') : t('disconnected')))
      const statusSub = authenticated
        ? (consent ? t('statusConsentOn') : t('statusConsentOff'))
        : t('statusHint')
      const consentActive = authenticated && consent

      const modeChipStyle = (active) => ({
        flex: 1, height: 36, boxSizing: 'border-box',
        border: active ? 0 : `1px solid ${C.border}`, borderRadius: 10,
        background: active ? C.brand : 'transparent', color: active ? C.onBrand : C.text,
        fontSize: 14, fontWeight: active ? 600 : 400,
        cursor: connectionBusy ? 'default' : 'pointer', opacity: connectionBusy ? 0.55 : 1,
      })
      const chooseConnectionMode = (mode) => {
        setConnectionMode(mode)
        setConnectionNote('')
      }
      const remoteUrlField = h('input', {
        type: 'text', name: 'dsh-remote-url', autoComplete: 'off', spellCheck: false,
        'aria-label': t('connectionUrl'), placeholder: t('connectionUrlPlaceholder'),
        value: connectionUrl,
        onChange: (event) => {
          const raw = event && event.target ? event.target.value : ''
          setConnectionUrl(String(raw || ''))
          setConnectionNote('')
        },
        onKeyDown: (event) => {
          if (event && event.key === 'Enter') {
            event.preventDefault()
            void saveConnection()
          }
        },
        style: {
          width: '100%', height: 40, boxSizing: 'border-box', padding: '0 12px',
          border: `1px solid ${C.border}`, borderRadius: 10, background: C.input,
          color: C.text, fontSize: 14, outline: 'none',
        },
      })
      const connectionSection = h(Card, { title: t('connectionMode') },
        h('div', { style: { padding: '4px 16px 14px' } },
          h('div', { style: { display: 'flex', gap: 8, marginBottom: 10 } },
            h('button', {
              type: 'button', disabled: connectionBusy,
              'aria-pressed': connectionMode === 'local',
              onClick: () => chooseConnectionMode('local'),
              style: modeChipStyle(connectionMode === 'local'),
            }, t('connectionLocal')),
            h('button', {
              type: 'button', disabled: connectionBusy,
              'aria-pressed': connectionMode === 'remote',
              onClick: () => chooseConnectionMode('remote'),
              style: modeChipStyle(connectionMode === 'remote'),
            }, t('connectionRemote'))),
          h('div', {
            style: {
              fontSize: 12, lineHeight: '18px', color: C.sub,
              marginBottom: connectionMode === 'remote' ? 10 : 0,
            },
          }, connectionMode === 'remote' ? t('connectionDescRemote') : t('connectionDescLocal')),
          connectionMode === 'remote' ? remoteUrlField : null,
          h('button', {
            type: 'button', disabled: connectionBusy,
            onClick: () => { void saveConnection() },
            style: {
              width: '100%', height: 40, marginTop: 12, border: 0, borderRadius: 10,
              background: C.brand, color: C.onBrand, fontSize: 14, fontWeight: 600,
              cursor: connectionBusy ? 'default' : 'pointer', opacity: connectionBusy ? 0.55 : 1,
            },
          }, connectionBusy ? t('connectionSaving') : (connectionMode === 'remote' ? t('connectionSaveRemote') : t('connectionSaveLocal'))),
          connectionNote.length > 0 ? h('div', {
            role: 'status',
            style: { marginTop: 8, fontSize: 12, lineHeight: '18px', color: C.sub, whiteSpace: 'pre-line' },
          }, connectionNote) : null))

      const statusRow = h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '12px 16px' } },
        h('span', {
          style: {
            width: 8, height: 8, borderRadius: 4, flex: 'none', marginTop: 2,
            background: authenticated ? C.success : (reconnecting ? C.brand : C.hint),
          },
        }),
        h('span', { style: { flex: 1, minWidth: 0 } },
          h('span', { style: { display: 'block', fontSize: 15, lineHeight: '21px', color: C.text } }, statusTitle),
          h('span', { style: { display: 'block', marginTop: 2, fontSize: 12, lineHeight: '17px', color: C.sub } }, statusSub)))

      const portField = h('input', {
        type: 'text', name: 'dsh-device-port', inputMode: 'numeric', autoComplete: 'off',
        'aria-label': t('port'), value: portText, placeholder: t('portPlaceholder'),
        onChange: (event) => {
          editedPort.current = true
          const raw = event && event.target ? event.target.value : ''
          const value = String(raw || '').replace(/[^0-9]/g, '').slice(0, 5)
          setPortText(value)
          setAuthText('')
        },
        onBlur: flushPort,
        style: inputStyle,
      })
      const discoverButton = h('button', {
        type: 'button', disabled: scanning || authBusy || authenticated, onClick: () => { void discover() },
        'aria-label': t('discover'), style: discoverStyle,
      }, scanning ? t('discovering') : t('discover'))
      const portControls = h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flex: 'none' } },
        portField, discoverButton)

      const localSection = h(React.Fragment, null,
        h(Card, { title: t('localDebug') },
          statusRow,
          h('div', { style: { height: 1, background: C.border, margin: '0 16px' } }),
          h(Row, { title: t('portTitle'), desc: t('portDesc'), trailing: portControls }),
          h('button', {
            type: 'button', disabled: scanning || authBusy || authenticated, onClick: () => { void authorize() },
            style: authorizeStyle,
          }, authenticated ? t('authorized') : (authBusy ? t('authorizing') : t('authorize')))),
        h(Card, { title: t('localActions') },
          h(Row, {
            title: t('consentTitle'), desc: t('consentDesc'),
            disabled: !authenticated || !currentSessionId || consentBusy,
            onClick: () => { void toggleConsent() },
            trailing: h(Toggle, {
              checked: consentActive, disabled: !authenticated || !currentSessionId || consentBusy,
              label: t('consentTitle'), onToggle: () => { void toggleConsent() },
            }),
          }),
          h('div', { style: { height: 1, background: C.border, margin: '0 16px' } }),
          h(Row, {
            title: t('autoReconnect'), desc: t('autoReconnectDesc'),
            onClick: toggleAutoReconnect,
            trailing: h(Toggle, {
              checked: autoReconnect, disabled: false, label: t('autoReconnect'), onToggle: toggleAutoReconnect,
            }),
          })),
        authText.length > 0 ? h('div', {
          style: { padding: '4px 16px 0', fontSize: 12, lineHeight: '18px', color: C.sub, whiteSpace: 'pre-line' },
        }, authText) : null)

      return h('div', { style: pageStyle },
        h('div', { style: containerStyle },
          h('div', { style: headerStyle },
            h('button', { type: 'button', style: backStyle, onClick: props.close, 'aria-label': t('back') }, `← ${t('back')}`),
            h('h1', { style: titleStyle }, t('title'))),
          connectionSection,
          localSection))
    }

    const inject = ['slots', 'layout', 'locale']

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'device-control: dictionaries')
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: PANEL_ID, order: 2, label: () => t('sidebar'),
      }, SidebarIcon))
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main', key: PANEL_ID, locale: NS,
        inject: () => ({ close: () => ctx.layout.selectPanel(null) }),
      }, DeviceControlPanel))
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
