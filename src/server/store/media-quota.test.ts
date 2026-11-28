import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { mediaQuotaFromEnv, withMediaQuota } from './media-quota'

it('charges existing media and concurrent writers across two service directories', async () => {
  const a=await mkdtemp(join(tmpdir(),'arbio-quota-a-')), b=await mkdtemp(join(tmpdir(),'arbio-quota-b-'))
  try {
    const settings={MEDIA_STORAGE_MAX_BYTES:'15', MEDIA_STORAGE_QUOTA_ROOTS:JSON.stringify([b,a])}
    const main=mediaQuotaFromEnv(a,settings)!,pilot=mediaQuotaFromEnv(b,settings)!
    await writeFile(join(a,'existing.bin'),Buffer.alloc(3))
    const writes=await Promise.allSettled([a,b].map((dir,i)=>withMediaQuota(i ? pilot : main,8,()=>writeFile(join(dir,'new.bin'),Buffer.alloc(8)))))
    expect(writes.map(w=>w.status).sort()).toEqual(['fulfilled','rejected'])
    await expect(withMediaQuota(main,5,async()=>{})).rejects.toThrow('limit')
    await expect(withMediaQuota(main,4,async()=>true)).resolves.toBe(true)
  } finally { await Promise.all([a,b].map(d=>rm(d,{recursive:true,force:true}))) }
})
