// Only owner-local controls and advertised model IDs; never arbitrary model prompts.
export const CONTROL_SESSION='dsh-dot-model-settings-v1'
export const CONTROL_DIRECTORY='model-control'
export const CONTROL_CONSTRAINTS='Owner-local settings button; model catalog or one synthetic read-only model test only. No project files, tools, external actions, or other agents.'
export const CONTROL_OBJECTIVES=Object.freeze({'model-catalog-v1':'Discover advertised Dot subagent models and supported reasoning efforts','model-test-v1':'Test the exact selected Dot subagent model and reasoning effort with 19 + 23'})
export const EFFORTS=Object.freeze(['low','medium','high','xhigh','max','ultra','persistent'])
export const DEFAULT_PREFERENCE='gpt-6.2-astra/high'
const modelId=/^gpt-[a-z0-9][a-z0-9.-]{0,63}$/
export function parsePreference(value){
  if(typeof value!=='string')throw Error('Invalid model selection')
  const parts=value.split('/')
  if(parts.length!==2||!modelId.test(parts[0])||!EFFORTS.includes(parts[1]))throw Error('Invalid model selection')
  return {model:parts[0],effort:parts[1]}
}
export function catalog(value){
  if(!Array.isArray(value)||!value.length||value.length>40)throw Error('Invalid model catalog')
  const ids=new Set()
  return value.map(m=>{
    if(!m||Object.keys(m).sort().join(',')!=='efforts,id'||typeof m.id!=='string'||!modelId.test(m.id)||ids.has(m.id)||!Array.isArray(m.efforts)||!m.efforts.length||m.efforts.length>EFFORTS.length||new Set(m.efforts).size!==m.efforts.length||m.efforts.some(e=>!EFFORTS.includes(e)))throw Error('Invalid model catalog')
    ids.add(m.id);return {id:m.id,efforts:[...m.efforts]}
  })
}
export function allowedPreference(value,models){
  const {model,effort}=parsePreference(value)
  if(!models.some(m=>m.id===model&&m.efforts.includes(effort)))throw Error('Model/effort not in advertised catalog')
  return value
}
// Snapshot from the actual Dot list_agent_models response 2026-12-29 16:58 CST.
// Candidates are advertised, not an assertion of account entitlement or actual execution.
const standard=['low','medium','high','xhigh','max','ultra']
export const INITIAL_CATALOG=catalog([
 {id:'gpt-6.3-astra',efforts:[...standard,'persistent']},
 ...['gpt-6.2-astra','gpt-6.2-sol','gpt-6.1-terra','gpt-6.1-sol','gpt-6-astra','gpt-5.6-sol','gpt-6-sol','gpt-5.6-terra'].map(id=>({id,efforts:standard})),
 ...['gpt-6-luna','gpt-5.6-luna'].map(id=>({id,efforts:standard.slice(0,5)})),
 {id:'gpt-5.5',efforts:standard.slice(0,4)}
])
