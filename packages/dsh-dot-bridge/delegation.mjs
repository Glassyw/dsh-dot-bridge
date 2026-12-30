import {createDotProvider} from './provider.mjs'
import {mountCompletion} from './completion.mjs'
import {mountUniversal} from './adapter.mjs'
export function mountBridgeDelegation(ctx,defineTool,queue,config={},options={}){
  const autoDelegate=config.autoDelegate!==false
  // Keep consuming durable legacy markers even when legacy launch is disabled.
  const completion=autoDelegate?mountCompletion(ctx,queue,options.completion):undefined
  mountUniversal(ctx,defineTool,queue,{autoDelegate})
  // Explicitly respect the old owner-controlled manual approval setting.
  if(autoDelegate)ctx.subagents.registerProvider(createDotProvider({
    queue,mode:config.nativeMode??'inherit',timeoutSeconds:config.nativeTimeoutSeconds??3600,
    ...(options.pollMs?{pollMs:options.pollMs}:{}),...(options.getWorkerPreference?{getWorkerPreference:options.getWorkerPreference}:{})
  }))
  return {completion}
}
