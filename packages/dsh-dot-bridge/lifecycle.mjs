// Windows-only managed, private Dot bridge. Never put credentials in argv, YAML, logs or DSH tool outputs.
import * as fs from 'node:fs/promises'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {createServer as createLockServer} from 'node:net'
import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {bindingDuration} from './binding-duration.mjs'
const here=path.dirname(fileURLToPath(import.meta.url))
const digest='c1a06b0ee0f6f5c50eef66069d97a1936188420717f20f9461e39d5f127932a4'
const pause=ms=>new Promise(r=>setTimeout(r,ms))
const configFile='managed-config.dpapi'
const publicError='Bridge startup failed. Check the restricted Runtime API key, tunnel ID and verified tunnel-client path.'
function okLoopback(url){return typeof url==='string'&&/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(url)}
async function probe(url,endpoint='/healthz'){
 if(!okLoopback(url))return false
 try{
  const r=await fetch(url+endpoint,{signal:AbortSignal.timeout(1500),redirect:'error'})
  if(endpoint==='/healthz'){if(!r.ok)return false;const j=await r.json();return j?.ready===true&&Number.isInteger(j?.subscriptions)}
  return r.ok
 }catch{return false}
}
async function readSafe(file,max=65536){
 const s=await fs.lstat(file);if(!s.isFile()||s.isSymbolicLink()||s.size>max)throw Error('Invalid bridge state file')
 return fs.readFile(file)
}
async function maybeRead(file,max){try{return await readSafe(file,max)}catch(e){if(e.code==='ENOENT')return null;throw e}}
async function atomic(file,bytes){
 const temp=file+'.'+randomUUID()+'.tmp'
 await fs.writeFile(temp,bytes,{flag:'wx',mode:0o600})
 try{await fs.rename(temp,file)}finally{await fs.unlink(temp).catch(()=>{})}
}
async function createOnce(file,bytes){
 const temp=file+'.'+randomUUID()+'.tmp'
 await fs.writeFile(temp,bytes,{flag:'wx',mode:0o600})
 try{await fs.link(temp,file);return true}catch(e){if(e.code==='EEXIST')return false;throw e}finally{await fs.unlink(temp).catch(()=>{})}
}
async function ensureRoot(root){
 if(!path.isAbsolute(root))throw Error('Bridge root must be absolute')
 await fs.mkdir(root,{recursive:true,mode:0o700})
 const s=await fs.lstat(root);if(!s.isDirectory()||s.isSymbolicLink())throw Error('Invalid bridge runtime directory')
}
function quietEnv(){
 // Avoid inheriting arbitrary flags, proxies, debugging or OPENAI_API_KEY.
 const keys=new Set(['systemroot','windir','path','pathext','comspec','temp','tmp','userprofile','home','appdata','localappdata','programdata','programfiles','programfiles(x86)','systemdrive'])
 return Object.fromEntries(Object.entries(process.env).filter(([k,v])=>keys.has(k.toLowerCase())&&typeof v==='string'))
}
function dpapi(mode,bytes){
 if(process.platform!=='win32')return Promise.reject(Error('Windows DPAPI required'))
 const exe=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
 return new Promise((resolve,reject)=>{
  const proc=spawn(exe,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(here,'lifecycle-dpapi.ps1'),mode],{windowsHide:true,stdio:['pipe','pipe','ignore'],env:quietEnv()})
  let chunks=[],n=0,done=false
  const fail=()=>{if(done)return;done=true;clearTimeout(timer);proc.kill();reject(Error('DPAPI operation failed'))}
  const timer=setTimeout(fail,15000)
  proc.on('error',fail);proc.stdin.on('error',fail)
  proc.stdout.on('data',c=>{n+=c.length;if(n>131072){fail();return}chunks.push(c)})
  proc.once('close',code=>{if(done)return;if(code!==0){fail();return}done=true;clearTimeout(timer);const out=Buffer.concat(chunks);try{resolve(Buffer.from(out.toString('ascii'),'base64'))}finally{out.fill(0);for(const c of chunks)c.fill(0);chunks=[]}})
  proc.stdin.end(bytes.toString('base64'))
 })
}
async function verifyExe(exe){
 if(typeof exe!=='string'||!path.isAbsolute(exe))throw Error('Choose an absolute tunnel-client.exe path')
 const real=await fs.realpath(exe)
 const s=await fs.stat(real);if(!s.isFile()||s.size>150*1024*1024)throw Error('Invalid tunnel-client executable')
 if(createHash('sha256').update(await fs.readFile(real)).digest('hex')!==digest)throw Error('Only verified tunnel-client v0.0.23 Windows x64 is supported')
 return real
}
function validate(c){
 if(!c||typeof c.enabled!=='boolean'||typeof c.tunnelClientPath!=='string'||!/^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/.test(c.tunnelId)||typeof c.runtimeApiKey!=='string'||!/^\S{8,2048}$/.test(c.runtimeApiKey))throw Error('Tunnel ID and restricted Runtime API key required')
 return {...c,bindingDuration:bindingDuration(c.bindingDuration)}
}
async function loadConfig(root,crypt){
 const encrypted=await maybeRead(path.join(root,configFile))
 if(!encrypted)return null
 const raw=await crypt('unprotect',encrypted)
 try{return validate(JSON.parse(raw.toString('utf8')))}finally{raw.fill(0)}
}
async function saveConfig(root,crypt,config){
 const bytes=Buffer.from(JSON.stringify(config),'utf8')
 try{await atomic(path.join(root,configFile),await crypt('protect',bytes))}finally{bytes.fill(0)}
}
async function key(root,name){
 const file=path.join(root,name)
 let encrypted=await maybeRead(file)
 if(!encrypted){
  const b=randomBytes(32)
  try{const enc=await dpapi('protect',b);await createOnce(file,enc)}finally{b.fill(0)}
  encrypted=await readSafe(file)
 }
 const plain=await dpapi('unprotect',encrypted)
 try{if(plain.length!==32)throw Error('Invalid bridge key');return plain.toString('base64')}finally{plain.fill(0)}
}
async function external(root){
 const b=await maybeRead(path.join(root,'service.url'),512)
 return b?probe(b.toString('utf8').trim()):false
}
function chooseNode(){
 // DSH is normally hosted by Node; fall back to its installed PATH binary on a packaged host.
 return /^node(?:\.exe)?$/i.test(path.basename(process.execPath))?process.execPath:'node.exe'
}
async function childEnd(c,ms=5000){
 if(!c||c.exitCode!==null||c.signalCode!==null)return
 await Promise.race([new Promise(r=>c.once('close',r)),pause(ms)])
}
async function startSupervisor(root,notify,manual=false){
 const child=spawn(chooseNode(),[fileURLToPath(import.meta.url),'--supervise',root,...(manual?['--manual']:[])],{windowsHide:true,stdio:['pipe','pipe','ignore'],env:quietEnv()})
 let text='',ended=false
 const done=()=>{if(ended)return;ended=true;notify('ended')}
 child.on('error',done);child.on('close',done);child.stdin.on('error',()=>{})
 child.stdout.on('data',c=>{
  text+=c.toString('utf8');if(text.length>4096){child.stdin.end();text='';return}
  let i;while((i=text.indexOf('\n'))>=0){const line=text.slice(0,i);text=text.slice(i+1);if(['ready','degraded','external','error'].includes(line))notify(line)}
 })
 return {stop:async()=>{child.stdin.end();await childEnd(child,10000);if(!ended){child.kill();await childEnd(child,1000)}}}
}
// Dependency injection for isolated tests; root/settings uses default real implementation.
export function createLifecycleManager({root,crypt=dpapi,verify=verifyExe,checkExternal=external,launch=startSupervisor}){
 let owned=null,current='stopped',err,disposed=false,chain=Promise.resolve(),generation=0
 const defaultExe=path.join(root,'tunnel-client.exe')
 let metaCache
 const serial=fn=>{const r=chain.then(fn,fn);chain=r.catch(()=>{});return r}
 async function conf(){await ensureRoot(root);return loadConfig(root,crypt)}
 async function publicConfig(){
  await ensureRoot(root)
  const file=path.join(root,configFile),st=await fs.lstat(file).catch(e=>{if(e.code==='ENOENT')return null;throw e})
  if(!st){metaCache=undefined;return null}
  if(!st.isFile()||st.isSymbolicLink())throw Error('Invalid configuration file')
  const fingerprint=st.mtimeMs+':'+st.ctimeMs+':'+st.size
  if(metaCache?.fingerprint===fingerprint)return metaCache.value
  const c=await loadConfig(root,crypt),value=c?{enabled:c.enabled,tunnelClientPath:c.tunnelClientPath,bindingDuration:c.bindingDuration}:null
  metaCache={fingerprint,value};return value
 }
 async function statusInner(){
  let c;try{c=await publicConfig()}catch{return {configured:false,enabled:false,tunnelClientPath:defaultExe,bindingDuration:'continuous',state:'error',error:'Cannot open Windows DPAPI configuration'}}
  let state=current
  if(!owned){
   try{if(await checkExternal(root))state='external';else if(state==='external')state='stopped'}catch{state='error'}
  }
  if(state==='stopped'&&!c)state='unconfigured'
  return {configured:!!c,enabled:c?.enabled??false,tunnelClientPath:c?.tunnelClientPath??defaultExe,bindingDuration:bindingDuration(c?.bindingDuration),state,...(state==='error'?{error:err??publicError}:{})}
 }
 async function stopInner(){
  generation++;const child=owned;owned=null;current='stopped';err=undefined
  if(child)await child.stop()
  return statusInner()
 }
 async function startInner(manual=false){
  if(disposed)throw Error('Bridge manager disposed')
  if(owned)return statusInner()
  const c=await conf()
  if(!c||(!c.enabled&&!manual))return statusInner()
  if(await checkExternal(root)){current='external';return statusInner()}
  try{
   await verify(c.tunnelClientPath)
   current='starting';err=undefined
   const epoch=++generation
   let pendingState
   const child=await launch(root,event=>{
    if(epoch!==generation)return
    if(event==='ready'){current='running';err=undefined}
    else if(event==='degraded'){current='error';err='Tunnel is temporarily not ready; reconnecting.'}
    else if(event==='external'){current='external';pendingState='external'}
    else if(event==='error'){current='error';err=publicError;pendingState='error'}
    else if(event==='ended'){owned=null;current=pendingState??'error';err=publicError;generation++}
   },manual)
   if(epoch===generation)owned=child;else await child.stop()
  }catch{current='error';err=publicError}
  return statusInner()
 }
 return {
  status:()=>serial(statusInner),
  getBindingDuration:()=>serial(async()=>bindingDuration((await publicConfig())?.bindingDuration)),
  setBindingDuration:value=>serial(async()=>{
   if(disposed)throw Error('Bridge manager disposed')
   const old=await conf()
   if(!old)throw Error('Configure bridge before saving binding duration')
   await saveConfig(root,crypt,{...old,bindingDuration:bindingDuration(value)})
   metaCache=undefined
   return statusInner()
  }),
  configure:input=>serial(async()=>{
   if(disposed)throw Error('Bridge manager disposed')
   const old=await conf(),enabled=input.enabled??old?.enabled??false
   if(typeof enabled!=='boolean')throw Error('enabled must be boolean')
   if(!old&&!enabled&&!input.tunnelId&&!input.runtimeApiKey&&!input.tunnelClientPath)return statusInner()
   const c=validate({enabled,tunnelId:input.tunnelId?.trim()||old?.tunnelId,runtimeApiKey:input.runtimeApiKey?.trim()||old?.runtimeApiKey,tunnelClientPath:input.tunnelClientPath?.trim()||old?.tunnelClientPath||defaultExe,bindingDuration:bindingDuration(input.bindingDuration??old?.bindingDuration)})
   c.tunnelClientPath=await verify(c.tunnelClientPath)
   await saveConfig(root,crypt,c);metaCache=undefined
   if(owned&&(!enabled||old?.tunnelClientPath!==c.tunnelClientPath||old?.tunnelId!==c.tunnelId||old?.runtimeApiKey!==c.runtimeApiKey))await stopInner()
   return enabled?startInner():stopInner()
  }),
  start:()=>serial(()=>startInner(true)),
  startConfigured:()=>serial(async()=>{try{return await startInner()}catch{current='error';return statusInner()}}),
  stop:()=>serial(stopInner),
  dispose:()=>serial(async()=>{disposed=true;return stopInner()})
 }
}
async function supervise(root,manual=false){
 let child,tunnel,lock,healthFile,stopped=false,stopping
 const emit=s=>process.stdout.write(s+'\n')
 const stop=()=>stopping??=(async()=>{
  stopped=true
  // Kill only child handles started by this supervisor. No global process enumeration or PID reuse.
  for(const proc of [tunnel,child])if(proc&&proc.exitCode===null&&proc.signalCode===null)proc.kill()
  await Promise.all([childEnd(tunnel,1500),childEnd(child,1500)])
  if(lock)lock.close()
 })()
 process.stdin.resume();process.stdin.on('end',()=>void stop());process.stdin.on('error',()=>void stop())
 for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>void stop())
 const alive=()=>{if(stopped||child?.exitCode!=null||child?.signalCode!=null||tunnel?.exitCode!=null||tunnel?.signalCode!=null)throw Error('Bridge process stopped')}
 const spawnChild=(file,args,env)=>{
  alive()
  const c=spawn(file,args,{cwd:here,env,windowsHide:true,stdio:'ignore'})
  c.on('error',()=>void stop())
  c.once('exit',()=>void stop())
  return c
 }
 try{
  await ensureRoot(root);const c=await loadConfig(root,dpapi)
  if(!c||(!c.enabled&&!manual))throw Error('Bridge disabled')
  const exe=await verifyExe(c.tunnelClientPath)
  // OS-owned exclusive loopback listener serializes managed startups and is
  // released automatically on crashes. Port collisions fail closed (no data plane).
  alive()
  const keyHash=createHash('sha256').update((await fs.realpath(root)).toLowerCase()).digest()
  const lockPort=49152+(keyHash.readUInt16BE(0)%16384),myToken=randomUUID()
  const listener=createLockServer(socket=>socket.destroy())
  try {await new Promise((resolve,reject)=>{listener.once('error',reject);listener.listen({host:'127.0.0.1',port:lockPort,exclusive:true},resolve)})}
  catch(e){if(e.code==='EADDRINUSE'){emit('external');return}throw e}
  lock=listener
  alive()
  if(await external(root)){emit('external');return}
  alive()
  const storageKey=await key(root,'subscription-key.dpapi'),localToken=await key(root,'local-auth-key.dpapi')
  const started=Date.now(),urlFile=path.join(root,'service.url')
  child=spawnChild(chooseNode(),[path.join(here,'service.mjs'),root,'0'],{...quietEnv(),DOT_BRIDGE_STORAGE_KEY:storageKey,DOT_BRIDGE_LOCAL_TOKEN:localToken})
  let base
  for(let i=0;i<50;i++){
   alive();await pause(250)
   const s=await fs.stat(urlFile).catch(()=>null)
   if(!s||s.mtimeMs<started-10)continue
   const b=await readSafe(urlFile,512),url=b.toString('utf8').trim()
   if(await probe(url)){base=url;break}
  }
  if(!base)throw Error('Local bridge failed to start')
  alive()
  const health=path.join(root,'managed-'+myToken+'.health.url'),yaml=path.join(root,'managed-tunnel.yaml');healthFile=health
  // Fixed, nonsecret config prevents implicit profile lookups. Key and ID are process-local env only.
  await atomic(yaml,Buffer.from('config_version: 1\nadmin_ui:\n  open_browser: false\n'))
  const h='X-DSH-Bridge-Key: env:DOT_BRIDGE_LOCAL_TOKEN'
  tunnel=spawnChild(exe,['run','--config',yaml,'--control-plane.api-key','env:CONTROL_PLANE_API_KEY','--mcp.server-url','url='+base+'/mcp,channel=main','--mcp.extra-headers',h,'--mcp.discovery-extra-headers',h,'--health.listen-addr','127.0.0.1:0','--health.url-file',health,'--admin-ui.enabled=false','--open-web-ui=false'],{...quietEnv(),CONTROL_PLANE_API_KEY:c.runtimeApiKey,CONTROL_PLANE_TUNNEL_ID:c.tunnelId,DOT_BRIDGE_LOCAL_TOKEN:localToken})
  let ready=false
  for(let i=0;i<80;i++){
   alive();await pause(1000)
   const b=await maybeRead(health,512)
   if(b&&await probe(b.toString('utf8').trim(),'/readyz')){ready=true;emit('ready');break}
  }
  if(!ready)throw Error('Tunnel readiness deadline exceeded')
  let lastReady=true
  while(!stopped){await pause(3000);alive();const b=await maybeRead(health,512);const isReady=!!b&&await probe(b.toString('utf8').trim(),'/readyz');if(isReady!==lastReady){emit(isReady?'ready':'degraded');lastReady=isReady}}
 }catch{if(!stopped)emit('error')}
 finally{await stop();if(lock)lock.close();if(healthFile)await fs.unlink(healthFile).catch(()=>{});process.stdin.pause();process.stdin.destroy()}
}
if(process.argv[1]&&path.resolve(process.argv[1])===path.resolve(fileURLToPath(import.meta.url))&&process.argv[2]==='--supervise')await supervise(process.argv[3],process.argv[4]==='--manual')

