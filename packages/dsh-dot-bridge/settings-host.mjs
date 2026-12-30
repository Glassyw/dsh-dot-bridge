// Native DSH settings RPC. The carrier admits only authenticated owner peers.
import {bindingDuration} from './binding-duration.mjs'
const names=['status','configure','binding-duration','start','stop']
const prefix='dsh-dot-bridge/'
const validStates=new Set(['unconfigured','stopped','starting','running','external','error'])
export function localSettingsRequest(req){
  try {
    const u=new URL(req.url),origin=new URL(req.headers.get('origin'))
    const authority=req.headers.get('host')??u.host
    return ['http:','https:'].includes(origin.protocol)&&!origin.username&&!origin.password&&['localhost','127.0.0.1','[::1]'].includes(origin.hostname)&&authority===origin.host&&(!req.headers.has('sec-fetch-site')||['same-origin','none'].includes(req.headers.get('sec-fetch-site')))
  } catch{return false}
}
function project(value){
  // Write-only credentials. Whitelist returned fields, even if a backend ever adds another one.
  return {configured:value?.configured===true,enabled:value?.enabled===true,bindingDuration:bindingDuration(value?.bindingDuration),tunnelClientPath:typeof value?.tunnelClientPath==='string'?value.tunnelClientPath:'',state:validStates.has(value?.state)?value.state:'error',...(typeof value?.error==='string'?{error:value.error==='Tunnel is temporarily not ready; reconnecting.'?'隧道暂时不可用，正在自动重连。':'连接异常，请检查配置后重试。'}:{})}
}
const exact=(payload,allowed)=>payload!==null&&typeof payload==='object'&&!Array.isArray(payload)&&Object.keys(payload).every(k=>allowed.includes(k))
function input(p){
  if(!exact(p,['enabled','tunnelClientPath','tunnelId','runtimeApiKey','bindingDuration'])||typeof p.enabled!=='boolean'||typeof p.tunnelClientPath!=='string'||p.tunnelClientPath.length>2048)throw Error('invalid settings')
  if(p.tunnelId!==undefined&&(typeof p.tunnelId!=='string'||p.tunnelId.length>512))throw Error('invalid settings')
  if(p.runtimeApiKey!==undefined&&(typeof p.runtimeApiKey!=='string'||p.runtimeApiKey.length>8192))throw Error('invalid settings')
  return {enabled:p.enabled,tunnelClientPath:p.tunnelClientPath,...(p.bindingDuration!==undefined?{bindingDuration:bindingDuration(p.bindingDuration)}:{}),...(p.tunnelId?.trim()?{tunnelId:p.tunnelId.trim()}:{}),...(p.runtimeApiKey?.trim()?{runtimeApiKey:p.runtimeApiKey.trim()}:{})}
}
export function registerSettingsTransport(connection,manager,models){
  const disposers=[]
  try{
    for(const name of [...names,...(models?['models-status','models-save','models-refresh','models-test','models-cancel']:[])]){
      const method=prefix+name
      disposers.push(connection.fetch.register({path:'/api/'+method,methods:['POST'],requestBody:'buffered',
        async fetch(req){
          if(!localSettingsRequest(req))return new Response('Local owner settings only',{status:403})
          if(req.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return new Response('JSON required',{status:415})
          let body;try{const raw=await req.text();if(raw.length>16000)return new Response('Request too large',{status:413});body=JSON.parse(raw)}catch{return new Response('Invalid JSON',{status:400})}
          if(!exact(body,['type','rpcId','method','payload'])||body.type!=='client-request'||typeof body.rpcId!=='string'||body.rpcId.length>256||body.method!==method)return new Response('Invalid RPC envelope',{status:400})
          let result
          try{
            req.signal.throwIfAborted()
            let value
            if(name.startsWith('models-')){
              const action=name.slice(7),p=body.payload
              if(['save','test'].includes(action)){
                if(!exact(p,['preference'])||Object.keys(p).length!==1||typeof p.preference!=='string'||p.preference.length>100)throw Error('invalid model arguments')
                value=await models[action==='save'?'savePreference':'test'](p.preference)
              }else{
                if(!exact(p,[])||Object.keys(p).length)throw Error('invalid model arguments')
                value=await models[action]()
              }
            }
            else if(name==='configure')value=await manager.configure(input(body.payload))
            else if(name==='binding-duration'){if(!exact(body.payload,['bindingDuration'])||Object.keys(body.payload).length!==1)throw Error('invalid arguments');value=await manager.setBindingDuration(bindingDuration(body.payload.bindingDuration))}
            else {if(!exact(body.payload,[])||Object.keys(body.payload).length)throw Error('invalid arguments');value=await manager[name]()}
            result={ok:true,value:name.startsWith('models-')?value:project(value)}
          } catch {
            // Do not echo errors thrown by a process/library, payload fields, or credentials.
            result={ok:false,error:{code:'dsh-dot-bridge/settings',message:name.startsWith('models-')?'模型操作未完成。请检查连接、当前任务状态及模型选项。':'操作未完成。请检查隧道 ID、Runtime API Key 和已验证的客户端路径；如旧终端仍运行，先关闭它。',details:{}}}
          }
          return Response.json({type:'server-response',rpcId:body.rpcId,result},{headers:{'Cache-Control':'no-store'}})
        }}))
    }
  }catch(e){for(const d of disposers.reverse())void d();throw e}
  return async()=>{for(const d of disposers.reverse())await d()}
}

