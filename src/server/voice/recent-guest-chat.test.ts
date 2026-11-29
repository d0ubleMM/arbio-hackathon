import { expect, it } from 'vitest'
import { asId, isoTime, type TranscriptEntry } from '@core/contracts'
import { looksPersonal } from '../../../live/src/privacy'
import { recentGuestChat } from './recent-guest-chat'

it('keeps the issue around dates and removes private credentials and non-chat turns', () => {
  const message = (text: string, via: TranscriptEntry['via'] = 'chat'): TranscriptEntry =>
    ({id:asId('msg_fixture'), from:'guest', text, via, at:isoTime(new Date()), mediaIds:[]})
  const chat = recentGuestChat([
    message('Seit dem 29.11.2026 tropft der Wasserhahn. https://example.invalid/private'),
    message('Mein Passwort ist Blumenwiese.'), message('123456'), message('Nur aus der Aufnahme','voice'),
  ], text => text)
  expect(chat).toHaveLength(1)
  expect(chat[0]?.text).toContain('tropft der Wasserhahn')
  expect(chat[0]?.text).not.toContain('https')
  expect(looksPersonal(chat[0]!.text)).toBe(false)
})
