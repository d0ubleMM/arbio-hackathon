import { describe, expect, it } from 'vitest'
import { baseMime, chooseAudioMime, chooseVideoMime, classifyMediaError, isInAppBrowser, secondsLeft } from './mime'

describe('chooseVideoMime', () => {
  it('prefers MP4 with H.264 and AAC (iOS Safari)', () => {
    const safari = (mime: string) => mime.startsWith('video/mp4')
    expect(chooseVideoMime(safari)).toBe('video/mp4;codecs=avc1,mp4a.40.2')
  })

  it('falls back to WebM with Opus (Chrome without platform AAC)', () => {
    const chrome = (mime: string) => mime.startsWith('video/webm')
    expect(chooseVideoMime(chrome)).toBe('video/webm;codecs=vp9,opus')
  })

  it('returns undefined when nothing is supported and survives throwing engines', () => {
    expect(chooseVideoMime(() => false)).toBeUndefined()
    expect(
      chooseVideoMime(() => {
        throw new Error('bad')
      }),
    ).toBeUndefined()
  })

  it('chooses an audio type', () => {
    expect(chooseAudioMime((mime) => mime === 'audio/webm;codecs=opus')).toBe('audio/webm;codecs=opus')
  })

  it('strips codecs', () => {
    expect(baseMime('video/mp4;codecs=avc1,mp4a.40.2')).toBe('video/mp4')
  })
})

describe('isInAppBrowser', () => {
  it('detects common in-app browsers', () => {
    expect(isInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 300.0')).toBe(true)
    expect(isInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 [FBAN/FBIOS;FBAV/450.0]')).toBe(true)
    expect(isInAppBrowser('Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36')).toBe(true)
  })

  it('leaves Safari and Chrome alone', () => {
    expect(isInAppBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1')).toBe(false)
    expect(isInAppBrowser('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36')).toBe(false)
  })
})

describe('capture helpers', () => {
  it('classifies getUserMedia errors', () => {
    expect(classifyMediaError({ name: 'NotAllowedError' })).toBe('denied')
    expect(classifyMediaError({ name: 'NotFoundError' })).toBe('not_found')
    expect(classifyMediaError({ name: 'NotReadableError' })).toBe('in_use')
    expect(classifyMediaError(new Error('x'))).toBe('other')
  })

  it('counts down the hard cap', () => {
    expect(secondsLeft(0, 45)).toBe(45)
    expect(secondsLeft(44_100, 45)).toBe(1)
    expect(secondsLeft(60_000, 45)).toBe(0)
  })
})
