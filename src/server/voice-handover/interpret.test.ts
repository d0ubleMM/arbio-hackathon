import { guestCallRequest } from '../../shared/human-call-entry'
import { onlyNonImmediateContact, requestsHumanCall } from '../../shared/human-call-intent'
import { describe, expect, it } from 'vitest'
import type { RedactedText } from '../../core/contracts/security'
import { classifyGuestTurn, interpretStaffSteps, interpretStaffTurn } from './interpret'

// All fixtures contain fictional, non-personal utterances.
const safe = (fixture: string) => fixture as RedactedText

describe('guest requests and emotion', () => {
  it.each(Object.values(guestCallRequest))('routes the localized button message from both web and pilot: %s', text => {
    expect(requestsHumanCall(text)).toBe(true)
  })
  it.each([
    'I want to speak to a real person please.',
    'Kann mich jemand vom Team bitte anrufen?',
    'Können wir kurz telefonieren?',
    'Ich würde gerne mit der Rezeption telefonieren.',
    'Kannst du mich kurz durchstellen?',
    'Ich will euch anrufen.', 'Bitte einen Rückruf.', 'Ich bitte um einen Rückruf.',
    'Could someone please give me a call?',
    'Please call me back.',
    'Can I call you?', 'Can I call you now?', 'My friend will call tomorrow. Could someone give me a call?',
    'I’d like to speak to someone from your team.',
    'Can I talk to a human?',
    'Please transfer me to a supervisor.',
    'I am not upset, but I want a human.',
    'There is no hot water and I want to speak to a human.',
    'Ich habe kein warmes Wasser und ich möchte mit einem Menschen sprechen.',
    'Ich möchte jetzt mit einem Menschen sprechen.',
    'Könnte ich bitte mit jemandem vom Team reden?',
    'Bitte verbinden Sie mich mit einem Mitarbeiter.',
  ])('recognizes a direct request: %s', text => {
    expect(classifyGuestTurn(safe(text))).toBe('human_requested')
  })
  it.each(["I'm absolutely furious!", 'I am extremely upset.', 'Ich bin stinksauer!', 'Ich bin richtig sauer!', 'Das ist völlig inakzeptabel.'])(
    'recognizes explicitly intense emotion: %s', text => expect(classifyGuestTurn(safe(text))).toBe('severe_upset'),
  )
  it.each([
    'Ich möchte den Vermieter anrufen.', 'Can I call my partner from this room?',
    'Can I call you tomorrow?', 'When can I call reception?', 'I need to make a call.', 'Can I call?',
    'Könnte ich kurz telefonieren?', 'Ich möchte mit meiner Familie telefonieren.',
    'Ich möchte mit einem Mitarbeiter morgen sprechen.', 'Please call me back later.',
    'Can I call you Helen?', 'Can I call you? Actually I do not want a call.',
    'Ich bin stinksauer, bitte nicht anrufen.', 'My phone cannot make calls.', 'Please call me Max.', 'Ich rufe morgen den Techniker an.',
    'Kannst du mich bitte nicht anrufen?', 'No need to call me back.',
    'If I start a call, does the microphone turn on?', 'Can I call you? Never mind.',
    'WLAN STILL DOWN!!!', 'Ich bin etwas genervt.', "I don't want a human.", 'Ich bin nicht wütend.',
    'Ich bin sauer.', 'I have no hot water and I do not want a human.',
    'Er sagte: Ich möchte mit einem Menschen sprechen.', 'My friend says she wants to talk to a human.',
    'She wants to talk to a human.', 'Do all guests talk to a human?', 'The handbook says “I am furious”.',
    "If I want to speak to a human, how does it work?", 'Can I talk to a human? Never mind.',
  ])('keeps the current conversation: %s', text => expect(classifyGuestTurn(safe(text))).toBeNull())

  it('distinguishes contact scheduling from an incidental appointment when acoustics indicate distress', () => {
    expect(classifyGuestTurn('Please call me back tomorrow.', true)).toBeNull()
    expect(classifyGuestTurn('The wifi is down and I have an important call at 11.', true)).toBe('severe_upset')
  })
  it.each([
    'Bitte rufen Sie mich nicht an.', 'Ich möchte nicht angerufen werden.',
    "I don't want to talk to anyone.", 'I do not want a callback.',
    'Bitte rufen Sie mich morgen zurück.', 'Können Sie mich später anrufen?',
    'Tomorrow please call me back.', 'Tomorrow, please call me back.',
    'Please call me back. No callback.', 'Please call me back. Not now, at 12:30.',
    'Please call me back, tomorrow.', 'Bitte rufen Sie mich zurück. Jetzt nicht.',
    'Please call me back. Never mind.',
  ])('preserves an explicit refusal or deferred request despite acoustic distress: %s', text => {
    expect(classifyGuestTurn(text)).toBeNull()
    expect(classifyGuestTurn(text, true)).toBeNull()
    expect(onlyNonImmediateContact(text)).toBe(true)
  })
  it.each(['Your team do not answer the phone!', "If this isn't fixed tonight I'm leaving."])(
    'retains independently measured distress for an unrelated clause: %s',
    text => expect(classifyGuestTurn(text, true)).toBe('severe_upset'),
  )
})

describe('draft follow-up instructions from staff speech', () => {
  it.each([
    ['Could you please send the plumber to the unit?', 'maintenance'],
    ['Ich schicke einen Techniker.', 'maintenance'],
    ['Bitte schick die Reinigungskraft vorbei.', 'cleaning'],
    ['We will contact the on-site team.', 'local_team'],
    ['Ich informiere den Gast.', 'guest_update'],
  ])('categorizes an affirmative instruction: %s', (text, task) => {
    expect(interpretStaffTurn(safe(text))).toEqual({ kind: 'task', task })
  })
  it.each([
    ['Book a new apartment', 'scope'],
    ['Send someone around.', 'team'],
    ['Send maintenance or cleaning.', 'scope'],
    ['If the guest agrees, send maintenance.', 'scope'],
    ['Let cleaning enter the apartment without me', 'none'],
    ['Please send the guest a new door PIN.', 'policy'], ['Send maintenance for 400 EUR.', 'policy'],
    ['Please send maintenance and reimburse the guest.', 'policy'],
    ['Bitte informiere die Reinigung, der Schlüssel liegt im Büro.', 'policy'],
    ['Please notify the local team about [SECRET].', 'policy'],
  ])('holds back unapproved or unclear work: %s', (text, reason) => {
    expect(interpretStaffTurn(safe(text))).toEqual(reason === 'none' ? { kind: 'none' } : { kind: 'clarify', reason })
  })
  it.each([
    'Do not call maintenance', 'Send no maintenance today.', 'The guest asked, call maintenance.', 'Bitte schick keine Reinigungskraft.', 'The plumber visited this morning.',
    'The guest said: call the plumber.', 'The cleaner says "contact maintenance".',
    'Call cleaning. Actually, cancel that.', 'If needed, do not call the local team.',
  ])('produces no task for denials, quotes or finished work: %s', text => {
    expect(interpretStaffSteps(safe(text))).toEqual([])
  })
  it('retains the original evidence and times for multiple affirmative instructions', () => {
    const text = safe('Bitte schicke die Reinigung um 15:30 Uhr und informiere den Gast bis 16 Uhr. Dann rufe die Haustechnik an.')
    const steps = interpretStaffSteps(text, safe)
    expect(steps.map(step => step.interpretation)).toEqual([
      { kind: 'task', task: 'cleaning' }, { kind: 'task', task: 'guest_update' }, { kind: 'task', task: 'maintenance' },
    ])
    expect(steps.map(step => step.excerpt)).toEqual([
      'Bitte schicke die Reinigung um 15:30 Uhr', 'informiere den Gast bis 16 Uhr', 'Dann rufe die Haustechnik an.',
    ])
    expect(interpretStaffSteps(text).every(step => step.excerpt === text)).toBe(true)
  })
  it('does not split off a trailing policy restriction or condition', () => {
    for (const [text, reason] of [
      ['Call maintenance and tell the guest if access is approved.', 'policy'],
      ['Call maintenance and contact the local team if the guests agree.', 'scope'],
    ]) {
      const steps = interpretStaffSteps(safe(text), safe)
      expect(steps).toEqual([{ clause: text, excerpt: text, interpretation: { kind: 'clarify', reason } }])
    }
  })
})
