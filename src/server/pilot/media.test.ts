import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { asId, type BuildingId, type ReservationId, type UnitId } from '../../core/contracts/ids'
import { createFsMediaStore } from '../store/fs-media-store'
import { createUploadValidator } from '../security/upload-validator'
import { createPilotMediaRoutes } from './media'
import { openPilotStore } from './store'

const origin = 'https://pilot.example'
const evidenceReceipt = z.strictObject({ mediaId: z.string().min(1), kind: z.enum(['photo','video']), mime: z.string() })
const photos: Record<string, string> = {
  "image/png": "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGM0SpnGwMDAxAAGAA3WATDPIOc+AAAAAElFTkSuQmCC",
  "image/jpeg": "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJoA6Ff/2Q==",
  "image/webp": "UklGRjgAAABXRUJQVlA4ICwAAADwAQCdASoCAAIAAUAmJaACdLoB+AAETAAA/vAb3/8btxhvwXf770BvAwAAAA=="
}
const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!(); vi.restoreAllMocks() })

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(),'pilot-media-test-'))
  const store = openPilotStore(':memory:')
  cleanups.push(() => { store.close(); rmSync(dir, {recursive:true,force:true}) })
  const media = createFsMediaStore({ dir: join(dir,'media'), ids: store.ids, clock: store.clock })
  const rateLimiter = { take: vi.fn(() => ({ ok:true })) }
  const router = createPilotMediaRoutes({ origin, store, media, rateLimiter, validator:createUploadValidator({ maxUploadBytes: 16 * 1024 * 1024 }) })
  const stay = { reservationId:asId<ReservationId>('res'), unitId:asId<UnitId>('unit'), buildingId:asId<BuildingId>('building'), language:'en' }
  const caseId = await store.openCase(stay)
  const second = await store.openCase({ ...stay, reservationId:asId('other') })
  const guest = store.tokens.issueGuestToken(stay.reservationId).token
  const staff = store.tokens.issueStaffSession(asId('staff')).sessionId
  const uploadUrl = (token=guest, id=caseId) => origin + '/api/g/'+token+'/cases/'+id+'/pilot/media'
  const readUrl = (id:string, which=caseId) => origin+'/api/pilot/cases/'+which+'/media/'+id
  function upload(bytes:Buffer, mime='image/png', opts:Record<string,string>={}, url=uploadUrl()) {
    return router.request(url,{method:'POST',headers:{origin,'content-type':mime,...opts},body:Uint8Array.from(bytes)})
  }
  const cookie = { cookie:'arbio_staff='+staff }
  return { dir, router, store, media, rateLimiter, guest, caseId, second, uploadUrl, readUrl, cookie, upload }
}

test('genuine PNG, JPEG and WebP create case-scoped evidence and staff can read the original bytes', async () => {
  const f = await fixture()
  for (const [mime, sample] of Object.entries(photos)) {
    const bytes = Buffer.from(sample,'base64')
    const responses = await Promise.all([f.upload(bytes,mime),f.upload(bytes,mime)])
    expect(responses.map(r => r.status)).toEqual([201,201])
    const [a,b] = await Promise.all(responses.map(async r => evidenceReceipt.parse(await r.json())))
    expect(a).toEqual(b)
    const url=f.readUrl(a.mediaId)
    expect((await f.router.request(url)).status).toBe(401)
    expect((await f.router.request(f.readUrl(a.mediaId,f.second),{headers:f.cookie})).status).toBe(404)
    const get=await f.router.request(url,{headers:f.cookie})
    expect(get.headers.get('content-type')).toBe(mime)
    expect(get.headers.get('x-content-type-options')).toBe('nosniff')
    expect(Buffer.from(await get.arrayBuffer())).toEqual(bytes)
    const part=await f.router.request(url,{headers:{...f.cookie,range:'bytes=-5'}})
    expect(part.status).toBe(206)
    expect(Buffer.from(await part.arrayBuffer())).toEqual(bytes.subarray(-5))
    expect((await f.router.request(url,{headers:{...f.cookie,range:'bytes=999999999-'}})).status).toBe(416)
    expect((await f.router.request(url,{headers:{...f.cookie,origin:'https://other.example'}})).status).toBe(403)
  }
  expect(readdirSync(join(f.dir,'media'))).toHaveLength(6)
  expect(f.store.engine.world().cases[f.caseId].media).toHaveLength(3)
  expect(f.store.engine.eventsOfCase(f.second).some(e=>e.payload.type==='guest.media_received')).toBe(false)
})

test('denies wrong audience, cross-origin upload, truncated or mislabeled files and oversized bodies', async () => {
  const f=await fixture(), png=Buffer.from(photos['image/png'],'base64')
  expect((await f.upload(png,'image/png',{},f.uploadUrl('unknown'))).status).toBe(401)
  expect((await f.upload(png,'image/png',{},f.uploadUrl(f.guest,f.second))).status).toBe(404)
  expect((await f.upload(png,'image/png',{origin:'https://other.example'})).status).toBe(403)
  expect((await f.upload(png,'image/jpeg')).status).toBe(415)
  expect((await f.upload(png.subarray(0,12))).status).toBe(415)
  expect((await f.upload(png,'image/png',{'content-length':String(9*1024*1024)})).status).toBe(413)
  expect((await f.upload(Buffer.alloc(8*1024*1024+1))).status).toBe(413)
  expect((await f.upload(png,'text/html')).status).toBe(415)
  f.rateLimiter.take.mockReturnValue({ok:false})
  expect((await f.upload(png)).status).toBe(429)
  expect(readdirSync(join(f.dir,'media'))).toEqual([])
})

test('revoked guests cannot attach media and failed or interrupted commits clean up staged files', async () => {
  const f=await fixture(), png=Buffer.from(photos['image/png'],'base64')
  vi.spyOn(f.store,'transact').mockRejectedValueOnce(new Error('unavailable'))
  expect((await f.upload(png)).status).toBe(503)
  expect(readdirSync(join(f.dir,'media'))).toEqual([])
  const stop=new AbortController()
  const realPut=f.media.put.bind(f.media)
  vi.spyOn(f.media,'put').mockImplementationOnce(async input => { const saved=await realPut(input); stop.abort(); return saved })
  const cancelled=await f.router.request(f.uploadUrl(),{method:'POST',headers:{origin,'content-type':'image/png'},body:Uint8Array.from(png),signal:stop.signal})
  expect(cancelled.status).toBe(408)
  expect(readdirSync(join(f.dir,'media'))).toEqual([])
  f.store.tokens.revokeGuestToken(f.guest)
  expect((await f.upload(png)).status).toBe(401)
})

const videoTools = ['ffmpeg','ffprobe'].every(bin => spawnSync(bin,['-version'],{stdio:'ignore'}).status===0)
test.skipIf(!videoTools)('locally validates MP4 and narrated WebM, rejects audio-only or long recordings', async () => {
  const f=await fixture()
  function render(filename:string, inputs:string[]) {
    const path=join(f.dir,filename)
    const run=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-y',...inputs,path],{timeout:10_000})
    if(run.status!==0)throw new Error('Synthetic clip creation failed')
    return readFileSync(path)
  }
  const color=['-f','lavfi','-i','color=c=blue:s=32x32:r=2']
  const mic=['-f','lavfi','-i','anullsrc=r=16000:cl=mono']
  for(const [filename,mime,inputs] of [
    ['camera.mp4','video/mp4',[...color,'-t','1','-c:v','libx264']],
    ['narrated.webm','video/webm',[...color,...mic,'-t','1','-c:v','libvpx-vp9','-c:a','libopus']],
  ] as const) {
    const file=render(filename,[...inputs])
    const res=await f.upload(file,mime)
    expect(res.status).toBe(201)
    const receipt=evidenceReceipt.parse(await res.json())
    const meta=await f.media.getMeta(asId(receipt.mediaId))
    expect(meta).toMatchObject({kind:'video',caseId:f.caseId,capturedLive:false})
    expect(meta!.durationSeconds).toBeGreaterThan(0)
    expect(meta!.durationSeconds).toBeLessThan(1.2)
  }
  const audio=render('sound.webm',[...mic,'-t','1','-c:a','libopus'])
  expect((await f.upload(audio,'video/webm')).status).toBe(415)
  const long=render('long.mp4',[...color,'-t','31','-c:v','libx264'])
  expect((await f.upload(long,'video/mp4')).status).toBe(415)
})
