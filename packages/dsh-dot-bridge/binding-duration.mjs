export const DEFAULT_BINDING_DURATION='continuous'
export const BINDING_DURATIONS=Object.freeze({'continuous':null,'30m':30*60*1000,'2h':2*60*60*1000,'8h':8*60*60*1000,'24h':24*60*60*1000})
export function bindingDuration(value=DEFAULT_BINDING_DURATION){
  if(typeof value!=='string'||!Object.hasOwn(BINDING_DURATIONS,value))throw Error('Invalid binding duration')
  return value
}
export const bindingLease=value=>BINDING_DURATIONS[bindingDuration(value)]
export const bindingExpired=b=>b.expiresAt!==null&&b.expiresAt<=Date.now()
