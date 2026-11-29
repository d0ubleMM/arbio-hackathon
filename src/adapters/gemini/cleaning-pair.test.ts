import { expect, it } from 'vitest'
import { asId, type MediaId } from '@core/contracts'
import { createGeminiPerception } from './index'
import { SAMPLE_JPEG, SAMPLE_PNG } from './media-samples'
import { answer, fakeApi, fakeDeps, TEST_CONFIG } from './testkit'

const reference = { mediaId: asId<MediaId>('staff-internal-id'), room: 'private-room-tag', mime: 'image/jpeg', bytes: SAMPLE_JPEG }
const current = { mediaId: asId<MediaId>('current-internal-id'), mime: 'image/png', bytes: SAMPLE_PNG }
const request = { reference, current, referencePurpose: 'before_work' as const, language: 'de', targetArea: 'kitchen' as const }
const dirty = { verdict: 'dirty', same_area: true, observation: 'Krümel am Rand der Spüle.', next_view: '',
  marked_dirt_in_target: true, dirt_observation: 'Größere Ansammlung von Krümeln am Spülbecken.' }

function adapter(reply: unknown) {
  const client = fakeApi({ interactions: [answer(reply)] })
  const compare = createGeminiPerception(TEST_CONFIG, fakeDeps(), { client }).compareCleaningPair!
  return { client, compare }
}

it('passes two distinct labeled raster images without EXIF, identifiers or provider storage', async () => {
  const { client, compare } = adapter(dirty)
  expect(await compare(request)).toMatchObject({ verdict: 'dirty', sameArea: true,
    currentDirt: { area: 'kitchen', observation: dirty.dirt_observation } })
  const [call] = client.interactions
  expect(call.store).toBe(false)
  expect(call.input.map(part => part.type)).toEqual(['text', 'text', 'image', 'text', 'image'])
  expect(call.input[1]).toMatchObject({ text: expect.stringContaining('BEFORE WORK') })
  expect(call.input[2]).toMatchObject({ mime_type: 'image/jpeg' })
  expect(call.input[4]).toMatchObject({ mime_type: 'image/png' })
  expect(JSON.stringify(call.input)).not.toMatch(/staff-internal-id|current-internal-id|private-room-tag/)
  expect(client.uploads).toEqual([])
})

it('keeps a missing or mismatching pair inconclusive and independently attributes current dirt only in the bound area', async () => {
  const { compare } = adapter({ ...dirty, same_area: false, next_view: 'Zeig die Kante der Spüle.' })
  expect(await compare(request)).toEqual({ verdict: 'unclear', sameArea: false,
    observation: expect.any(String), nextView: 'Zeig die Kante der Spüle.' })
  expect(await compare({ ...request, reference: undefined })).toMatchObject({ verdict: 'unclear', sameArea: false,
    currentDirt: { area: 'kitchen' } })
  expect(await compare({ ...request, reference: undefined, targetArea: undefined })).not.toHaveProperty('currentDirt')
})

it('asks for another view on contradictory evidence, and skips expired access or invalid media', async () => {
  const { compare, client } = adapter({ ...dirty, verdict: 'clean' })
  const result = await compare(request)
  expect(result.verdict).toBe('unclear')
  expect(result).not.toHaveProperty('currentDirt')
  await expect(compare({ ...request, active: () => false })).rejects.toThrow()
  await expect(compare({ ...request, current: { ...current, bytes: new Uint8Array([0,1]) } })).rejects.toThrow()
  expect(client.interactions).toHaveLength(1)
})
