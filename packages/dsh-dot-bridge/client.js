window.__ModuleLoader__.load({
  id:"dsh-dot-bridge",
  factory:(require)=>{
    const React=require("react"),h=React.createElement
    const initial={configured:false,enabled:false,tunnelClientPath:"",bindingDuration:"continuous",state:"unconfigured"}
    const defaultClient=""
    const states={unconfigured:"尚未配置",stopped:"已停止",starting:"正在连接",running:"运行中",external:"已有外部桥接服务运行",error:"连接异常"}
    const local=()=>["localhost","127.0.0.1","[::1]"].includes(window.location.hostname)
    const field={width:"100%",boxSizing:"border-box",border:"1px solid currentColor",borderRadius:7,padding:"9px 10px",background:"transparent",color:"inherit",font:"inherit"}
    const btn={border:"1px solid currentColor",borderRadius:7,padding:"8px 13px",background:"transparent",color:"inherit",font:"inherit",cursor:"pointer"}
    function ModelsSection({rpc}){
      const [data,setData]=React.useState(null),[model,setModel]=React.useState('gpt-6.2-astra'),[effort,setEffort]=React.useState('high'),[busy,setBusy]=React.useState(false),[message,setMessage]=React.useState('')
      const live=React.useRef(true),initialized=React.useRef(false),inFlight=React.useRef(false)
      const call=React.useCallback(async(action,payload={})=>{
        const r=await rpc.call('/api','dsh-dot-bridge/models-'+action,payload)
        if(!r?.ok)throw Error('模型操作未完成，请检查连接或等待当前任务。')
        return r.value
      },[rpc])
      const accept=React.useCallback(v=>{
        if(!live.current)return
        setData(v)
        if(!initialized.current){initialized.current=true;const [m,e]=v.preference.split('/');setModel(m);setEffort(e)}
      },[])
      const refresh=React.useCallback(async()=>{
        if(!local()||inFlight.current)return
        try{accept(await call('status'))}catch{if(live.current&&!initialized.current)setMessage('模型设置暂不可用。')}
      },[accept,call])
      React.useEffect(()=>{
        live.current=true;void refresh()
        const timer=setInterval(()=>void refresh(),3000)
        return()=>{live.current=false;clearInterval(timer)}
      },[refresh])
      const current=data?.models.find(m=>m.id===model),efforts=current?.efforts||[]
      const preference=model+'/'+effort,valid=!!current&&current.efforts.includes(effort)
      async function act(action){
        if(inFlight.current)return
        inFlight.current=true;setBusy(true);setMessage('')
        try{
          const v=await call(action,['save','test'].includes(action)?{preference}:{})
          if(live.current){
            accept(v)
            setMessage(action==='save'?'子智能体模型已保存，下次新委派生效。':action==='cancel'?'已取消当前模型检查请求。':'请求已提交，等待 Dot 处理；不会自动再次提交。')
          }
        }catch(e){if(live.current)setMessage(String(e.message))}
        finally{inFlight.current=false;if(live.current){setBusy(false);void refresh()}}
      }
      const button=(title,action,disabled)=>h('button',{type:'button',style:{...btn,opacity:disabled?.5:1},disabled,onClick:()=>void act(action)},title)
      const resultText=state=>({passed:'通过',failed:'失败',cancelled:'已取消',unavailable:'该模型/强度未能启动', 'wrong-answer':'响应验证失败','invalid-result':'结果格式无效'}[state]||'未验证')
      const pending=data?.pending,locked=busy||!data
      return h('section',{style:{border:'1px solid currentColor',borderRadius:9,padding:14,display:'grid',gap:10}},
        h('strong',null,'Dot 子智能体模型与思考强度'),
        h('small',null,'仅适用于 subagent_dot；Dot Chat 直连自身模型由 Dot 平台决定。目录发现不代表账户实际可用，需单独测试。'),
        h('label',{style:{display:'grid',gap:4}},'模型',h('select',{style:field,value:model,disabled:locked,onChange:e=>{const m=data.models.find(x=>x.id===e.target.value);setModel(m.id);if(!m.efforts.includes(effort))setEffort(m.efforts.includes('high')?'high':m.efforts[0])}},
          ...(!current?[h('option',{key:model,value:model},model+'（不在当前目录）')]:[]),
          ...(data?.models||[]).map(m=>h('option',{key:m.id,value:m.id},m.id)))),
        h('label',{style:{display:'grid',gap:4}},'思考强度',h('select',{style:field,value:effort,disabled:locked||!current,onChange:e=>setEffort(e.target.value)},
          ...(!efforts.includes(effort)?[h('option',{key:effort,value:effort},effort+'（不可选）')]:[]),
          ...efforts.map(e=>h('option',{key:e,value:e},e)))),
        data&&h('small',null,'目录：'+(data.source==='dot'?'Dot 实时发现的缓存':'内置发现快照')+' · '+new Date(data.observedAt).toLocaleString()+' · '+data.models.length+' 个模型'),
        data&&!data.selectionAvailable&&h('small',{role:'alert'},'保存的组合不在最新目录，请重新选择；不会自动替换模型。'),
        h('div',{style:{display:'flex',gap:8,flexWrap:'wrap'}},
          button('保存模型与强度','save',locked||!valid||preference===data?.preference),
          button('刷新 Dot 模型目录','refresh',locked||!!pending||!data?.enabled),
          button('测试所选模型','test',locked||!valid||!!pending||!data?.enabled),
          pending&&button('取消检查','cancel',busy)),
        h('small',null,'刷新目录或测试会各提交一次显式请求，使用现有事件订阅（每小时最多 2 次自动运行），可能等待；不另开 Codex/Work 会话。测试只运行一次无文件的 19 + 23。'),
        pending&&h('small',{role:'status'},(pending.kind==='model-catalog-v1'?'模型目录刷新':'模型测试')+': '+({draft:'尚未授权',approved:'等待 Dot 接单（受事件限额）',claimed:'Dot 执行中'}[pending.state]||pending.state)),
        data?.lastRefresh&&h('small',null,'最近目录刷新：'+resultText(data.lastRefresh.state)+' · '+new Date(data.lastRefresh.at).toLocaleString()),
        data?.lastTest&&h('small',null,'最近模型测试 '+data.lastTest.preference+'：'+resultText(data.lastTest.state)+' · '+new Date(data.lastTest.at).toLocaleString()),
        message&&h('small',{role:'status'},message))
    }
    function Section({rpc}){
      const [status,setStatus]=React.useState(initial),[path,setPath]=React.useState(""),[id,setId]=React.useState(""),[key,setKey]=React.useState(""),[enabled,setEnabled]=React.useState(true),[duration,setDuration]=React.useState("continuous"),[busy,setBusy]=React.useState(false),[message,setMessage]=React.useState("")
      const active=React.useRef(true),inFlight=React.useRef(false)
      const call=React.useCallback(async(method,payload={})=>{
        const r=await rpc.call("/api","dsh-dot-bridge/"+method,payload)
        if(!r?.ok)throw Error("设置操作失败，请检查配置或旧服务。")
        return r.value
      },[rpc])
      const refresh=React.useCallback(async(initialLoad=false)=>{
        if(inFlight.current||!local())return
        try{
          const v=await call("status")
          if(!active.current)return
          setStatus(v)
          if(initialLoad){setPath(v.tunnelClientPath||defaultClient);setEnabled(v.configured?v.enabled:true);setDuration(v.bindingDuration||"continuous")}
        }catch{if(active.current&&initialLoad)setMessage("无法读取本地桥接设置。请确认当前 DSH 宿主已加载新版插件。")}
      },[call])
      React.useEffect(()=>{
        active.current=true;void refresh(true)
        const timer=setInterval(()=>void refresh(),2500)
        return()=>{active.current=false;clearInterval(timer)}
      },[refresh])
      async function act(method){
        if(inFlight.current)return
        inFlight.current=true;setBusy(true);setMessage("")
        // Input is used only in this request and never stored in localStorage or logs.
        const payload=method==="configure"?{enabled,bindingDuration:duration,tunnelClientPath:path.trim(),...(id.trim()?{tunnelId:id.trim()}:{}),...(key.trim()?{runtimeApiKey:key.trim()}:{})}:method==='binding-duration'?{bindingDuration:duration}:{}
        try{
          const v=await call(method,payload)
          if(!active.current)return
          setStatus(v)
          if(method==="configure"){setId("");setKey("");setPath(v.tunnelClientPath||path);setEnabled(v.enabled);setDuration(v.bindingDuration||"continuous");setMessage(v.state==="external"?"配置已保存。关闭旧 PowerShell 桥接服务后点击启动。":"配置已保存。")}
          else if(method==='binding-duration'){setDuration(v.bindingDuration||'continuous');setMessage('绑定时长已保存，下次绑定生效。')}
          else if(method==="stop"){setEnabled(v.enabled);setMessage(v.state==="external"?"该服务由旧终端启动，无法在此停止。请在原终端按 Ctrl+C。":"已请求停止。")}
          else {setEnabled(v.enabled);setMessage(v.state==="external"?"旧桥接服务仍在运行，不会重复启动。":"已请求启动。")}
        }catch{if(active.current)setMessage("操作未完成。请检查凭据、客户端路径和本地服务。")}
        finally {inFlight.current=false;if(active.current){setBusy(false);setKey("");void refresh()}}
      }
      const remote=!local()
      const label=(title,control,tip)=>h("label",{style:{display:"grid",gap:5}},h("span",{style:{fontWeight:600}},title),control,tip&&h("small",{style:{opacity:.7}},tip))
      const button=(name,method,disabled)=>h("button",{type:"button",style:{...btn,opacity:disabled ? .5 : 1},disabled,onClick:()=>void act(method)},name)
      return h("section",{style:{maxWidth:720,padding:"12px 4px",display:"grid",gap:16,color:"inherit"}},
        h("div",null,h("h2",{style:{fontSize:20,margin:"0 0 6px"}},"Dot Chat & Subagents"),h("p",{style:{opacity:.75,margin:0,lineHeight:1.5}},"配置专用 ChatGPT Secure MCP Tunnel。DSH 启动时可自动建立私有连接，所有本地项目共用。"),h("p",{style:{display:"flex",gap:12,fontSize:12}},h("a",{href:"https://platform.openai.com/settings/organization/tunnels",target:"_blank",rel:"noopener noreferrer",style:{color:"inherit",textDecoration:"underline"}},"管理隧道"),h("a",{href:"https://platform.openai.com/settings/organization/api-keys",target:"_blank",rel:"noopener noreferrer",style:{color:"inherit",textDecoration:"underline"}},"运行密钥"))),
        h("div",{style:{border:"1px solid currentColor",borderRadius:9,padding:14,display:"grid",gap:7}},
          h("strong",null,"连接状态：",states[status.state]||"未知"),
          h("small",null,status.configured?"凭据已使用 Windows DPAPI 加密保存，不会回显。":"未保存运行凭据。"),
          status.state==="external"&&h("small",null,"现有手动服务仍在线，迁移时请关闭它一次，再点击启动；不会重复开启服务。"),
          status.error&&h("small",{role:"alert"},status.error)),
        remote?h("p",{role:"alert"},"出于安全考虑，请使用 DSH 宿主的 localhost / 127.0.0.1 设置页面进行配置。"):
        h("div",{style:{display:"grid",gap:13}},
          label("Tunnel ID",h("input",{type:"password",autoComplete:"off",style:field,value:id,onChange:e=>setId(e.target.value),placeholder:status.configured?"已保存，留空保持不变":"tunnel_…",disabled:busy}),"在 ChatGPT 自定义 MCP 服务器的隧道设置中取得。"),
          label("Restricted Runtime API Key",h("input",{type:"password",autoComplete:"new-password",style:field,value:key,onChange:e=>setKey(e.target.value),placeholder:status.configured?"已保存，留空保持不变":"一次性填写运行密钥",disabled:busy}),"只输入到此设置页面，不要发到聊天或写入配置文件。"),
          label("已验证的 Tunnel Client 路径",h("input",{type:"text",style:field,value:path,onChange:e=>setPath(e.target.value),disabled:busy}),"目前支持 Windows x64 v0.0.23 官方客户端；启动前核验 SHA-256。"),
          label("Dot Chat 绑定时长",h("select",{style:field,value:duration,disabled:busy,onChange:e=>setDuration(e.target.value)},...[
            ["continuous","持续（默认）"],["30m","30 分钟"],["2h","2 小时"],["8h","8 小时"],["24h","24 小时"]
          ].map(([value,title])=>h("option",{key:value,value},title))),"保存后对下一次绑定生效。持续绑定不会因时间到期；解绑、关闭会话/插件或切换模型/权限时失效；每个绑定仍最多接受 256 个请求。"),
          button("仅保存绑定时长","binding-duration",busy||!status.configured||duration===status.bindingDuration),
          h("label",{style:{display:"flex",alignItems:"center",gap:8}},h("input",{type:"checkbox",checked:enabled,disabled:busy,onChange:e=>setEnabled(e.target.checked)}),"DSH 启动时自动连接（保存后生效）"),
          h("div",{style:{display:"flex",gap:9,flexWrap:"wrap"}},
            button(busy?"处理中…":"保存配置 / 连接","configure",busy||!path.trim()||(!status.configured&&(!id.trim()||!key.trim()))),
            button("启动","start",busy||!status.configured||status.state==="running"||status.state==="starting"),
            button("停止","stop",busy||(!["running","starting","external","error"].includes(status.state))),
            h("button",{type:"button",style:btn,disabled:busy,onClick:()=>void refresh(true)},"刷新状态")),
          h("p",{role:"status",style:{minHeight:18,margin:0,opacity:.85}},message),
          h(ModelsSection,{rpc}),
          h("small",{style:{opacity:.7,lineHeight:1.5}},"只负责本机桥接服务；ChatGPT 隧道和常驻委托订阅仍保留。停止当前连接不会改变自动启动选项；取消勾选并保存可关闭自动启动。关闭 DSH 不会删除任务或订阅记录。")
        ))
    }
    const phaseLabels={queued:"等待 Dot 接单",claimed:"Dot 已接单",plan:"任务规划",read:"检查资料",implement:"实施",test:"测试",verify:"验证",blocked:"遇到阻塞",summary:"执行摘要",succeeded:"任务完成",failed:"任务失败",cancelled:"任务取消"}
    function registerProgressClient(ctx){
      const rpc=ctx.get("connection").rpc
      function ProgressSection({sessionId}){
        const [data,setData]=React.useState({sessionId,rows:[],state:"loading"})
        React.useEffect(()=>{
          let alive=true,timer
          setData({sessionId,rows:[],state:"loading"})
          if(!local()||typeof sessionId!=="string"||!sessionId){setData({sessionId,rows:[],state:"unavailable"});return}
          async function refresh(){
            let delay=5000
            try{
              const r=await rpc.call("/api","dsh-dot-bridge/progress",{sessionId})
              if(!alive)return
              if(r?.ok&&Array.isArray(r.value)){
                setData({sessionId,rows:r.value,state:"ready"})
                if(r.value.some(j=>["approved","claimed"].includes(j.state)))delay=2000
              }else setData(prev=>({sessionId,rows:prev.sessionId===sessionId?prev.rows:[],state:"unavailable"}))
            }catch{if(alive)setData(prev=>({sessionId,rows:prev.sessionId===sessionId?prev.rows:[],state:"unavailable"}))}
            finally{if(alive)timer=setTimeout(refresh,delay)}
          }
          void refresh()
          return()=>{alive=false;clearTimeout(timer)}
        },[sessionId])
        // Never show a previous session's rows during a session switch.
        if(data.sessionId!==sessionId||data.state==="loading")return h("small",{style:{opacity:.65}},"读取 Dot 任务进度…")
        if(!data.rows.length)return h("small",{style:{opacity:.65}},data.state==="ready"?"当前会话没有 Dot 任务":"Dot 任务进度暂不可用，正在重试。")
        return h("div",{style:{display:"grid",gap:6,fontSize:12}},
          data.state==="unavailable"&&h("small",{role:"status"},"连接暂不可用，显示上次读取的进度。"),
          ...data.rows.map(job=>h("details",{key:job.id,style:{padding:"4px 6px",borderBottom:"1px solid rgba(127,127,127,.25)"}},
            h("summary",{style:{cursor:"pointer",overflowWrap:"anywhere"}},
              h("span",{style:{textTransform:"none",fontWeight:600}},phaseLabels[job.events.at(-1)?.phase]||job.state), " · ",job.title||job.id.slice(0,8)),
            h("div",{style:{display:"grid",gap:8,padding:"8px 5px",overflowWrap:"anywhere"}},
              h("small",{style:{opacity:.65}},"任务 "+job.id.slice(0,8)+" · 执行状态与工作摘要"),
              ...job.events.map((e,i)=>h("div",{key:i,style:{borderLeft:"2px solid currentColor",paddingLeft:8}},
                h("small",{style:{opacity:.65}},new Date(e.at).toLocaleTimeString()+" · "+(phaseLabels[e.phase]||e.phase)),
                h("div",{style:{whiteSpace:"pre-wrap"}},e.text))),
              job.state==="claimed"&&h("small",{style:{opacity:.65}},"每 2 秒刷新，等待下一条执行摘要。"),
              job.state==="succeeded"&&h("small",{style:{opacity:.65}},"最终结果已返回原 DSH 会话。")))))
      }
      ctx.slots.inject("conversation.session.panel.section",()=>ctx.slots.register({name:"conversation.session.panel.section",id:"dot-progress",order:205,label:"Dot 子智能体"},ProgressSection))
    }
    function registerDirectChatClient(ctx){
      const rpc=ctx.get("connection").rpc
      // Use the upstream row-slot API: the same actual dropdown for ... and right click.
      // Native primitives are preferred; the documented plain menuitem fallback works on older hosts.
      let primitives
      try{primitives=require('@deepseek-ai/dsh-client-ui-primitives')}catch{}
      const MenuItem=primitives?.MenuItemButton||(({children,onSelect,disabled,disabledReason})=>h("button",{type:"button",role:"menuitem",disabled,title:disabledReason,onClick:onSelect,style:{...btn,width:"100%",textAlign:"left",border:0}},children))
      const copyText=primitives?.writeClipboard|| (async text=>{try{await navigator.clipboard.writeText(text);return true}catch{return false}})
      const reasonLabels={
        'session-unavailable':'请先打开该会话',
        'subagent-session':'仅支持顶层会话',
        'local-scope':'仅支持本地项目',
        'full-access':'当前是完全权限，请手动切换为只读或工作区写入',
        'additional-roots':'含额外可写目录，不支持',
        'sandbox-unavailable':'请选择只读或工作区写入',
        'sandbox-scope':'原生沙箱与当前工作区不匹配',
        'configured-mode':'访问模式与插件设置不一致',
        'pending-inbox':'存在待发送消息，请先处理',
        'context-limit':'上下文超过安全交接上限',
        'context-unavailable':'无法测量上下文，已阻止自动压缩',
        'busy':'当前会话忙，请先结束任务',
        'other-bound':'另一个会话已绑定，请先解绑',
        'not-bound':'此会话未绑定',
        'session-changed':'会话、模型或权限已改变，请重新打开菜单',
        'unavailable':'绑定不可用，请检查插件及工作区'
      }
      function reasonText(v){
        let text=reasonLabels[v?.reason]||reasonLabels['unavailable']
        if(v?.reason==='context-limit'&&Number.isSafeInteger(v.contextTokens)&&Number.isSafeInteger(v.contextLimit))text+='（'+v.contextTokens.toLocaleString()+' / '+v.contextLimit.toLocaleString()+' tokens；不会自动调用模型压缩）'
        return text
      }
      function ChatBindingMenu({sessionId,useMenuOpenState}){
        const [,setMenuOpen]=useMenuOpenState()
        const [state,setState]=React.useState({sessionId,ready:false,loading:true}),[busy,setBusy]=React.useState(false),[error,setError]=React.useState("")
        const alive=React.useRef(false),current=React.useRef(sessionId),inFlight=React.useRef(false)
        current.current=sessionId
        const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
        const read=async action=>{
          const r=await rpc.call("/api","dsh-dot-bridge/chat-"+action,{sessionId})
          if(!r?.ok){const reason=r?.error?.details;const e=Error(reasonText(reason));e.reason=Object.hasOwn(reasonLabels,reason?.reason)?reason.reason:'unavailable';throw e}
          const v=r.value
          if(!v||typeof v.bound!=="boolean"||v.bound&&(v.session_id!==sessionId||!uuid.test(v.binding_id)))throw Error("绑定会话不匹配，未继续。")
          return {sessionId,ready:true,loading:false,...v}
        }
        React.useEffect(()=>{
          alive.current=true;setState({sessionId,ready:false,loading:true});setError("")
          let mounted=true
          if(local()&&sessionId)void read("status").then(v=>{if(mounted)setState(v)},()=>{if(mounted)setState({sessionId,ready:false,loading:false})})
          else setState({sessionId,ready:false,loading:false})
          return()=>{mounted=false;alive.current=false}
        },[sessionId])
        const valid=()=>alive.current&&current.current===sessionId
        async function copy(v){
          if(v.sessionId!==sessionId||v.session_id!==sessionId||!v.bound||!uuid.test(v.binding_id)||!valid())return
          if(await copyText(v.binding_id)){
            if(valid())setMenuOpen(false)
          }else if(valid())setError("无法自动复制；请再次点击复制，或手动选中下方绑定 ID。")
        }
        async function select(action){
          if(inFlight.current||!valid())return
          inFlight.current=true;setBusy(true);setError("")
          try{
            if(action==="copy"){await copy(state);return}
            const v=await read(action)
            if(!valid())return
            setState(v)
            if(action==="bind"&&v.bound)await copy(v)
            else if(action==="unbind"&&!v.bound)setMenuOpen(false)
          }catch(e){if(valid())setError(String(e.message))}
          finally{inFlight.current=false;if(valid())setBusy(false)}
        }
        if(!local()||!sessionId)return null
        const item=(label,action,disabled=false,reason=undefined,separatorBefore=false)=>h(MenuItem,{key:action,onSelect:()=>void select(action),disabled,disabledReason:reason,separatorBefore},label)
        // Never render another row's binding identity during a session switch.
        const ready=state.sessionId===sessionId&&state.ready
        if(!ready)return item(state.loading?"正在检查 Dot Chat 绑定…":"绑定会话到 Dot Chat","bind",true,state.loading?"正在读取当前会话状态":"请先打开此会话，确认插件已启用并处于本地工作区沙箱。",true)
        const other=state.otherBound===true,canBind=state.canBind!==false&&!other
        const disabledReason=state.reason?reasonText(state):other?reasonText({reason:'other-bound'}):reasonText({reason:'busy'})
        return h(React.Fragment,null,
          state.bound?h(React.Fragment,null,
            item(busy?"处理中…":"复制 Dot Chat 绑定 ID","copy",busy,undefined,true),
            item("取消 Dot Chat 绑定","unbind",busy||state.busy,state.busy?"请先结束当前 Dot Chat 轮次。":undefined),
            h("small",{style:{display:"block",opacity:.7,padding:"3px 10px",fontSize:11}},state.expiresAt===null?"已绑定 · 持续":"有效至 "+new Date(state.expiresAt).toLocaleString())
          ):h(React.Fragment,null,item(busy?"正在绑定…":canBind?"绑定会话到 Dot Chat（复制 ID）":"Dot Chat 暂不可绑定","bind",busy||!canBind,!canBind?disabledReason:undefined,true),!canBind&&h("small",{role:"status",style:{display:"block",padding:"3px 10px",fontSize:11,maxWidth:270,whiteSpace:"normal",overflowWrap:"anywhere"}},disabledReason),canBind&&state.archiveRequired===true&&h("small",{style:{display:"block",padding:"3px 10px",fontSize:11,opacity:.8}},"长会话：下一次接力将执行本地无模型历史检查点，完整原始轨迹保留。"),canBind&&Number.isSafeInteger(state.contextTokens)&&Number.isSafeInteger(state.contextLimit)&&h("small",{style:{display:"block",opacity:.7,padding:"3px 10px",fontSize:11}}, "可接力 · "+state.contextTokens.toLocaleString()+" / "+state.contextLimit.toLocaleString()+" 估计 tokens")),
          error&&h("div",{role:"status",style:{padding:"4px 10px",fontSize:11,maxWidth:270,whiteSpace:"normal",overflowWrap:"anywhere"}},error,
            state.bound&&h("code",{style:{display:"block",userSelect:"all",marginTop:4}},state.binding_id)))
      }
      ctx.slots.inject("sidebar.workspaces.session.menu.item",()=>ctx.slots.register({name:"sidebar.workspaces.session.menu.item",id:"dot-direct-chat-menu",order:510},ChatBindingMenu))
    }
    function apply(ctx){
      const props=()=>({rpc:ctx.get("connection").rpc})
      // Progress stays in the panel; binding is a native Session row menu contribution.
      registerProgressClient(ctx)
      registerDirectChatClient(ctx)
      ctx.slots.inject("settings.section",()=>ctx.slots.register({name:"settings.section",id:"dsh-dot-bridge",order:16,label:"Dot Chat & Subagents",inject:props},Section))
      ctx.slots.inject("plugins.bundle.config",()=>ctx.slots.register({name:"plugins.bundle.config",key:"dsh-dot-bridge",inject:props},Section))
    }
    return {name:"dsh-dot-bridge",inject:["slots","connection"],apply}
  }
})
