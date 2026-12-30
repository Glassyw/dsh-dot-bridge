// Native DSH transport capacity only, NOT the inference context of any Dot model.
// Adapter consumes a local envelope, transfers only selected visible text via bounded pages.
export const TRANSPORT_WINDOW=393216
export const HANDOFF_LIMIT=300000
const HEADROOM=16384
const DEFAULT_THRESHOLD_RATIO=0.9,DEFAULT_HEADROOM=32768
export function proposedHeader(header,provider,model){
 if(!header||!header.config)return header
 if(header.config.provider===provider&&header.config.model===model)return header
 const config={...header.config,provider,model}
 delete config.reasoningEffort
 if(header.adapterDefaults?.maxTokens===true)delete config.maxTokens
 const proposal={...header,config};delete proposal.adapterDefaults
 return proposal
}
// Mirror the native BasicCompactionEngine's exact pressure trigger for this route.
// Never modify compaction settings or skip its hooks. A guard admits only below
// the configured threshold with spare input headroom for the next real message.
export function handoffBudget(compaction,provider,model){
 if(!compaction||compaction.config?.auto===false)return HANDOFF_LIMIT
 const config=compaction.config
 if(!config||!Number.isFinite(config.thresholdRatio)||!Number.isInteger(config.headroomTokens)||!Array.isArray(config.modelPolicies))return 0
 const override=config.modelPolicies.find(x=>x.provider===provider&&x.model===model)
 const ratio=override?.thresholdRatio??config.thresholdRatio??DEFAULT_THRESHOLD_RATIO
 const headroom=override?.headroomTokens??config.headroomTokens??DEFAULT_HEADROOM
 if(!(ratio>0&&ratio<=1)||!Number.isSafeInteger(headroom)||headroom<0)return 0
 const threshold=Math.floor(Math.min(TRANSPORT_WINDOW*ratio,TRANSPORT_WINDOW-headroom))
 return Math.max(0,Math.min(HANDOFF_LIMIT,threshold-HEADROOM))
}
export function measureHandoff(meter,session,compaction,provider,model){
 const header=session.requestHeader?.(),limit=handoffBudget(compaction,provider,model)
 if(!header)return {tokens:0,limit}
 if(!meter)throw Error('Native token meter unavailable')
 // Native switch reprices the old envelope under the selected route: measure both so
 // cloud-usage anchors, local estimates, and model-switch pressure all remain bounded.
 const original=meter.measure(session),target=meter.measure(session,proposedHeader(header,provider,model))
 const counts=[original.totalTokens,target.totalTokens]
 if(counts.some(n=>!Number.isFinite(n)||n<0))throw Error('Native context measurement unavailable')
 return {tokens:Math.ceil(Math.max(...counts)),limit}
}
