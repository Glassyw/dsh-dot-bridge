import {defineTool} from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import {ProjectQueue,defaultRoot} from './project-queue.mjs'
import {mountBridgeDelegation} from './delegation.mjs'
import {createLifecycleManager} from './lifecycle.mjs'
import {createModelSettings} from './model-settings.mjs'
import {registerSettingsTransport} from './settings-host.mjs'
import {registerProgressTransport} from './progress-host.mjs'
import {mountTurnDriverWhenAvailable} from './turn-driver.mjs'
export const name='dsh-dot-bridge'
export const inject=['tools','commands','agents','subagents']
export const Config=Schema.object({
  bridgeRoot:Schema.string().default(defaultRoot()),
  autoDelegate:Schema.boolean().default(true),
  dotChatPreview:Schema.boolean().default(true),
  nativeMode:Schema.union(['inherit','read-only','workspace-write']).default('inherit'),
  nativeTimeoutSeconds:Schema.number().min(1).max(86400).default(3600)
})
export function apply(ctx,config){
  const queue=new ProjectQueue(config.bridgeRoot)
  // Keep the original owner-managed supervisor/settings identity and storage.
  const manager=createLifecycleManager({root:queue.root})
  const models=createModelSettings({queue,connectionStatus:()=>manager.status(),enabled:config.autoDelegate!==false})
  mountBridgeDelegation(ctx,defineTool,queue,config,{getWorkerPreference:()=>models.getPreference()})
  mountTurnDriverWhenAvailable(ctx,queue,config,()=>manager.getBindingDuration())
  ctx.effect(()=>()=>manager.dispose(),'Stop managed Dot bridge')
  void manager.startConfigured().catch(()=>{})
  // Register both routes on the same existing connection service. A missing optional
  // persistence service must never delay the live progress route.
  let persisted
  ctx.inject(['sessionPersistence'],scope=>{
    persisted=scope.get('sessionPersistence')
    scope.effect(()=>()=>{persisted=undefined},'Optional history lookup')
  })
  ctx.inject(['connection'],scope=>{
    scope.effect(()=>registerSettingsTransport(scope.connection,manager,models),'Local owner Dot bridge settings')
    scope.effect(()=>registerProgressTransport(scope.connection,queue,id=>ctx.get('agents').get(id),async(id,signal)=>{
      const live=ctx.get('sessions')?.get(id)
      if(live?.header?.id===id)return live.header
      const persistence=persisted??ctx.get('sessionPersistence')
      return (await persistence?.stat(id,{signal}))?.header
    }),'Local session Dot task progress')
  })
}
