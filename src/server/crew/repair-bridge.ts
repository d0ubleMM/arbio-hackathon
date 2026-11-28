import { createHmac, timingSafeEqual } from 'node:crypto'
import { loginKeyForProxy } from '../pilot/login-proxy-key'

export const repairServicePath = '/internal/crew-repairs'
const lifetime = 20_000

export function repairProof(key:string, partner:string, ticket:string, at:number) {
  return createHmac('sha256',key).update(JSON.stringify(['crew-repair-v1',partner,ticket,at])).digest('base64url')
}
export function authorizedRepair(key:string | undefined, partner:string, ticket:string, at:number, proof:string) {
  if (!key || key.length<32 || !Number.isSafeInteger(at) || Math.abs(Date.now()-at)>lifetime || !/^[\w-]{43}$/.test(proof)) return false
  return timingSafeEqual(Buffer.from(proof),Buffer.from(repairProof(key,partner,ticket,at)))
}

type RepairLookup = {
  jobs?: {id:string;title:string;unit:string;status?:string;priority?:string}[]
  path?: string
  missing?: true
}

/** Only the service resolving the authenticated crew session can assert its assignee. */
export async function pilotRepairs(partner:string, ticket=''): Promise<RepairLookup | undefined> {
  const url = new URL(process.env.PILOT_URL || 'http://127.0.0.1:8801')
  if (!['127.0.0.1','localhost','[::1]'].includes(url.hostname)) return undefined
  const key=loginKeyForProxy(url.origin)
  if (!key) return undefined
  const at=Date.now()
  const response = await fetch(new URL(repairServicePath,url.origin), {method:'POST',redirect:'error',signal:AbortSignal.timeout(1800),
    headers:{'content-type':'application/json','x-crew-proof':repairProof(key,partner,ticket,at)},body:JSON.stringify({partner,ticket,at})})
  if (ticket && response.status === 404) return {missing:true}
  if (!response.ok) return undefined
  return response.json() as Promise<RepairLookup>
}
