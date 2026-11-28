import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { afterEach, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { asId, type BuildingId, type ReservationId, type UnitId } from '../../core/contracts/ids'
import { createFsMediaStore } from '../store/fs-media-store'
import { createUploadValidator } from '../security/upload-validator'
import { createPilotMediaRoutes } from './media'
import { MediaPreparationError, sanitizePilotMedia } from './media-sanitize'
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

test('genuine PNG, JPEG and WebP create case-scoped evidence and staff can read and range-request the sanitized bytes', async () => {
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
    const sanitized = Buffer.from(await get.arrayBuffer())
    expect(sanitized.length).toBeGreaterThan(0)
    expect(sanitized).toEqual(Buffer.from((await f.media.read(asId(a.mediaId)))!))
    const part=await f.router.request(url,{headers:{...f.cookie,range:'bytes=-5'}})
    expect(part.status).toBe(206)
    expect(Buffer.from(await part.arrayBuffer())).toEqual(sanitized.subarray(-5))
    expect((await f.router.request(url,{headers:{...f.cookie,range:'bytes=999999999-'}})).status).toBe(416)
    expect((await f.router.request(url,{headers:{...f.cookie,origin:'https://other.example'}})).status).toBe(403)
  }
  const files = readdirSync(join(f.dir,'media'))
  expect(files).toContain('.attachment-writer.sqlite')
  expect(files.filter(name => name !== '.attachment-writer.sqlite')).toHaveLength(6)
  expect(f.store.engine.world().cases[f.caseId].media).toHaveLength(3)
  expect(f.store.engine.eventsOfCase(f.second).some(e=>e.payload.type==='guest.media_received')).toBe(false)
})

test('guest playback uses only the matching reservation link and existing case receipt', async () => {
  const f = await fixture()
  const uploaded = await f.upload(Buffer.from(photos['image/png'], 'base64'))
  const { mediaId } = evidenceReceipt.parse(await uploaded.json())
  const path = (token: string, id = f.caseId) => f.uploadUrl(token, id) + '/' + mediaId
  expect((await f.router.request(path('missing'), { headers: f.cookie })).status).toBe(401)
  expect((await f.router.request(path(f.guest, f.second))).status).toBe(404)
  const range = await f.router.request(path(f.guest), { headers: { range: 'bytes=0-3' } })
  expect(range.status).toBe(206)
  expect(range.headers.get('cache-control')).toContain('no-store')
  expect([...new Uint8Array(await range.arrayBuffer())]).toEqual([137,80,78,71])
  const getMeta = f.media.getMeta.bind(f.media)
  vi.spyOn(f.media, 'getMeta').mockImplementationOnce(async id => {
    const result = await getMeta(id)
    f.store.tokens.revokeGuestToken(f.guest)
    return result
  })
  const revoked = await f.router.request(path(f.guest), { headers: { range: 'bytes=0-3' } })
  expect(revoked.status).toBe(401)
  for (const name of ['content-type', 'content-length', 'content-range']) expect(revoked.headers.get(name)).toBeNull()
  expect(revoked.headers.get('cache-control')).toContain('no-store')
  expect((await revoked.arrayBuffer()).byteLength).toBe(0)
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
  expect(readdirSync(join(f.dir,'media'))).toEqual(['.attachment-writer.sqlite'])
  const stop=new AbortController()
  const realPut=f.media.put.bind(f.media)
  vi.spyOn(f.media,'put').mockImplementationOnce(async input => { const saved=await realPut(input); stop.abort(); return saved })
  const cancelled=await f.router.request(f.uploadUrl(),{method:'POST',headers:{origin,'content-type':'image/png'},body:Uint8Array.from(png),signal:stop.signal})
  expect(cancelled.status).toBe(408)
  expect(readdirSync(join(f.dir,'media'))).toEqual(['.attachment-writer.sqlite'])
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
  const mic=['-f','lavfi','-i','sine=frequency=440:sample_rate=16000']
  for(const [filename,mime,inputs] of [
    ['camera.mp4','video/mp4',[...color,...mic,'-t','1','-c:v','libx264','-c:a','aac']],
    ['narrated.webm','video/webm',[...color,...mic,'-t','1','-c:v','libvpx-vp9','-c:a','libopus']],
  ] as const) {
    const file=render(filename,[...inputs,'-metadata','location=+52.297+008.055/','-metadata','comment=Synthetic private phone','-metadata:s:a:0','title=Private microphone'])
    expect(file.includes('Synthetic private phone')).toBe(true)
    const res=await f.upload(file,mime)
    expect(res.status).toBe(201)
    const receipt=evidenceReceipt.parse(await res.json())
    const meta=await f.media.getMeta(asId(receipt.mediaId))
    expect(meta).toMatchObject({kind:'video',caseId:f.caseId,capturedLive:false})
    expect(meta!.durationSeconds).toBeGreaterThan(0)
    expect(meta!.durationSeconds).toBeLessThan(1.2)
    const played = await f.router.request(f.uploadUrl() + '/' + receipt.mediaId)
    expect(played.status).toBe(200)
    const clean = Buffer.from(await played.arrayBuffer())
    for (const tag of ['+52.297', 'Synthetic private phone', 'Private microphone']) expect(clean.includes(tag)).toBe(false)
    const path = join(f.dir,'clean-'+filename)
    writeFileSync(path,clean)
    const sound = spawnSync('ffmpeg',['-v','error','-i',path,'-map','0:a:0','-f','s16le','pipe:1'])
    expect(sound.status).toBe(0)
    expect(sound.stdout.some(b => b !== 0)).toBe(true)
    const again = await f.upload(file,mime)
    expect(await again.json()).toMatchObject({ mediaId: receipt.mediaId })
  }
  const audio=render('sound.webm',[...mic,'-t','1','-c:a','libopus'])
  expect((await f.upload(audio,'video/webm')).status).toBe(415)
  const wide = render('camera-wide.mp4', ['-f','lavfi','-i','color=c=blue:s=1600x900:r=1','-frames:v','1','-c:v','libx264'])
  const preview = await sanitizePilotMedia(wide, 'video/mp4', new AbortController().signal)
  const dimensions = spawnSync('ffprobe', ['-v','error','-select_streams','v:0','-show_entries','stream=width,height','-of','csv=p=0','pipe:0'], { input: preview, encoding: 'utf8' })
  expect(dimensions.status).toBe(0)
  expect(dimensions.stdout.trim()).toBe('1280,720')
  const long=render('long.mp4',[...color,'-t','31','-c:v','libx264'])
  expect((await f.upload(long,'video/mp4')).status).toBe(415)
})

function pngChunk(tag: string, payload: Buffer) {
  const data = Buffer.concat([Buffer.from(tag), payload]), chunk = Buffer.alloc(data.length + 8)
  chunk.writeUInt32BE(data.length-4); data.copy(chunk,4); chunk.writeUInt32BE(crc32(data),chunk.length-4)
  return chunk
}

test.skipIf(!videoTools)('applies every EXIF orientation exactly once to asymmetric pixels and bounds TIFF offsets', async () => {
  // Two grayscale rows (ABC, DEF). Exact pixel order distinguishes mirrored rotations from ordinary rotations.
  const header = Buffer.from('00000003000000020800000000','hex')
  const pixels = deflateSync(Buffer.from([0,65,66,67,0,68,69,70]))
  async function decoded(tiff: Buffer) {
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'), pngChunk('IHDR',header),
      pngChunk('eXIf',tiff), pngChunk('IDAT',pixels), pngChunk('IEND',Buffer.alloc(0))])
    const clean = await sanitizePilotMedia(png,'image/png',new AbortController().signal)
    expect(clean.includes(Buffer.from('eXIf'))).toBe(false)
    const result = spawnSync('ffmpeg',['-v','error','-noautorotate','-i','pipe:0','-f','rawvideo','-pix_fmt','gray','pipe:1'],{input:clean})
    expect(result.status).toBe(0)
    return result.stdout.toString('ascii')
  }
  const little = Buffer.from('49492a0008000000010012010300010000000000000000000000','hex')
  const big = Buffer.from('4d4d002a00000008000101120003000000010000000000000000','hex')
  const expected = ['ABCDEF','CBAFED','FEDCBA','DEFABC','ADBECF','DAEBFC','FCEBDA','CFBEAD']
  for (const [index, order] of expected.entries()) {
    const tiff = Buffer.from(index % 2 ? big : little)
    if (index % 2) tiff.writeUInt16BE(index + 1,18)
    else tiff.writeUInt16LE(index + 1,18)
    expect(await decoded(tiff)).toBe(order)
  }
  for (const [at,value] of [[4,0xff],[8,0xff],[12,4],[14,2],[18,9]]) {
    const tiff = Buffer.from(little)
    tiff.writeUInt16LE(6,18)
    tiff[at] = value
    // Some decoders reject a corrupt EXIF directory. A decoder that accepts it must leave the pixels upright.
    try { expect(await decoded(tiff)).toBe('ABCDEF') }
    catch (error) {
      if (!(error instanceof MediaPreparationError) || error.status !== 415) throw error
    }
  }
})

test.skipIf(!videoTools)('strips camera and location fields from JPEG, PNG and WebP and physically rotates an EXIF-oriented picture', async () => {
  const f = await fixture(), device = Buffer.from('Private device 01; GPS=52.297,8.055\0')
  const jpeg = spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=blue:s=16x8','-frames:v','1','-f','image2pipe','-c:v','mjpeg','pipe:1']).stdout
  const tiff = Buffer.concat([Buffer.from('49492a0008000000020012010300010000000600000010010200','hex'),
    Buffer.alloc(4), Buffer.from('2600000000000000','hex'), device])
  tiff.writeUInt32LE(device.length, 26)
  const exif = Buffer.concat([Buffer.from('Exif\0\0'), tiff])
  const header = Buffer.from('ffe10000','hex')
  header.writeUInt16BE(exif.length + 2,2)
  const photo = Buffer.concat([jpeg.subarray(0,2), header, exif, jpeg.subarray(2)])
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAFklEQVR4nGNkYPjPQApgIUn1qAYiAQCcCgEdQ89xQwAAAABJRU5ErkJggg==','base64')
  const webp = Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvD8ABAAcQ0f/+ByKi/wEA','base64')
  const vp8x = Buffer.from('565038580a0000000c0000000f0000070000','hex')
  const webpExif = Buffer.alloc(8 + tiff.length + tiff.length % 2)
  webpExif.write('EXIF'); webpExif.writeUInt32LE(tiff.length,4); tiff.copy(webpExif,8)
  const xmp = Buffer.alloc(8 + device.length + device.length % 2)
  xmp.write('XMP '); xmp.writeUInt32LE(device.length,4); device.copy(xmp,8)
  const markedWebp = Buffer.concat([webp.subarray(0,12), vp8x, webp.subarray(12), webpExif, xmp])
  markedWebp.writeUInt32LE(markedWebp.length-8,4)
  for (const [mime,input] of [
    ['image/jpeg',photo], ['image/png',Buffer.concat([png.subarray(0,33),pngChunk('tEXt',Buffer.concat([Buffer.from('Device\0'),device])),pngChunk('eXIf',tiff),png.subarray(33)])], ['image/webp',markedWebp],
  ] as const) {
    expect(input.includes(device)).toBe(true)
    const uploaded = await f.upload(input,mime)
    expect(uploaded.status).toBe(201)
    const receipt = evidenceReceipt.parse(await uploaded.json())
    const saved = Buffer.from((await f.media.read(asId(receipt.mediaId)))!)
    expect(saved.includes('Private device')).toBe(false)
    expect(saved.includes('52.297')).toBe(false)
    const probe = spawnSync('ffprobe',['-v','error','-show_entries','stream=width,height','-of','csv=p=0','pipe:0'], { input:saved })
    expect(probe.status).toBe(0)
    expect(String(probe.stdout).trim()).toBe('8,16')
    // An immutable guest receipt from the old release still authorizes its original case. Its response is sanitized.
    const legacy = await f.media.put({ bytes:input, mime, origin:'guest', kind:'photo', caseId:f.caseId, capturedLive:false })
    await f.store.engine.submit([{ actor:{kind:'guest',reservationId:asId('res')}, payload:{type:'guest.media_received',
      caseId:f.caseId, mediaId:legacy.id, origin:'guest', kind:'photo', mime, sha256:legacy.sha256, bytes:legacy.bytes, capturedLive:false} }])
    const prior = await f.router.request(f.readUrl(legacy.id),{headers:f.cookie})
    expect(prior.status).toBe(200)
    expect(Buffer.from(await prior.arrayBuffer())).toEqual(saved)
    const range = await f.router.request(f.readUrl(legacy.id), {headers:{...f.cookie,range:'bytes=0-9'}})
    expect(range.headers.get('content-range')).toBe('bytes 0-9/' + saved.length)
    expect(Buffer.from(await range.arrayBuffer())).toEqual(saved.subarray(0,10))
    expect((await f.media.getMeta(legacy.id))?.sha256).toBe(legacy.sha256)
  }
  expect((await f.upload(Buffer.alloc(0))).status).toBe(400)
})

test('accepts evidence during a safety handover and reuses it only within the current open case period', async () => {
  const f = await fixture(), bytes = Buffer.from(photos['image/png'],'base64'), caseId = f.caseId
  const actor = { kind: 'system', component: 'pilot-test' } as const
  await f.store.engine.submit([{ actor, payload: { type: 'case.handed_over', caseId, reason: 'safety', summary: [] } }])
  const initial = await f.upload(bytes)
  expect(initial.status).toBe(201)
  const first = evidenceReceipt.parse(await initial.json())
  await f.store.engine.submit([{ actor, payload: { type: 'case.resolved', caseId, confirmedBy: 'staff' } }])
  expect((await f.upload(bytes)).status).toBe(409)
  f.store.repairs.retireMedia(asId(first.mediaId))
  expect(await f.media.read(asId(first.mediaId))).toBeDefined()
  expect((await f.router.request(f.readUrl(first.mediaId),{headers:f.cookie})).status).toBe(404)
  await f.store.engine.submit([{ actor, payload: { type: 'case.reopened', caseId, reason: 'guest_reported_again' } }])
  const next = evidenceReceipt.parse(await (await f.upload(bytes)).json())
  expect(next.mediaId).not.toBe(first.mediaId)
  expect(await (await f.upload(bytes)).json()).toEqual(next)
})

test.skipIf(!videoTools)('retains orientation when an in-limit high-resolution image must be resized to meet the disk limit', async () => {
  const f = await fixture()
  const rendered = spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=gray:s=5200x3900:r=1,noise=alls=100:allf=u:all_seed=17',
    '-frames:v','1','-q:v','12','-c:v','mjpeg','-f','image2pipe','pipe:1'], { maxBuffer:8*1024*1024 })
  expect(rendered.status).toBe(0)
  const orientation = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000','hex')
  const photo = Buffer.concat([rendered.stdout.subarray(0,2), orientation, rendered.stdout.subarray(2)])
  const res = await f.upload(photo,'image/jpeg')
  expect(res.status).toBe(201)
  const receipt = evidenceReceipt.parse(await res.json()), content = await f.media.read(asId(receipt.mediaId))
  const dimensions = spawnSync('ffprobe',['-v','error','-show_entries','stream=width,height','-of','csv=p=0','pipe:0'],{input:content})
  expect(String(dimensions.stdout).trim()).toBe('960,1280')
}, 20_000)
