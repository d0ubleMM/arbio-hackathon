export const callers = {
  S05: {
    opening: "Hi, this is Carlos. Your message said there was a washing machine, but there's a sign on it saying it's broken. There are five of us with football kits. What can we do?",
    deadline: "Our match is tomorrow at one. It's after the match that we need to wash the kits. Is there somewhere we can do that?",
    party: "Five of us, and five sets of kit. We're all staying at Kanalblick Loft. Do you need anything else from me?",
    evidence: "There's a paper on the washing machine saying 'defekt'. I didn't start it. Your message this morning said there was a washer and dryer.",
    retry: "I'd rather leave the machine alone with that sign on it. Is there another way to wash the kits?",
    promise: "Has someone actually confirmed that? I don't want us to turn up tomorrow and find it closed or still broken.",
    option: "A laundry nearby would work. Could you check that it takes sports kit and will be open after our Sunday match?",
    timing: "Okay, you'll check the laundry option. When should I expect to hear back from you?",
    channel: "Could you send the update in our booking chat so I can share it with the others?",
    details: "It's Carlos Medina, at Kanalblick Loft. The five of us arrived this afternoon.",
    clarify: "Sorry, I'm not sure what that means for us. What should we do about the washing machine after tomorrow's match?",
    fallback: "Could you talk me through the next step? We need a way to wash five kits after the game.",
    accepted: "Thanks. I'll watch for your update in the booking chat and let the others know you're checking the laundry.",
  },
  S09: {
    opening: "Hi, Henrik here. My internet has been down since half past eight. I restarted the router like your message said, but the internet light is still off. I've got a client call at eleven. Can you help?",
    deadline: "Eleven this morning. I need somewhere I can get online for the call. Have you got a fallback I can use?",
    device: "It's a FRITZ!Box, not the Vodafone Station from your message. The internet light is off even after the restart.",
    retry: "I've already restarted it once. The internet light stayed off. Can we try something different?",
    network: "I can see the Kanalblick network on my phone, but I can't join it. The internet light is still off on the router.",
    promise: "Has the provider confirmed that? I can't risk missing the client call on a guess.",
    option: "I can try mobile data, or a nearby place with Wi-Fi. Can you check which backup I can actually use before eleven?",
    timing: "Okay, while you check the connection and the backup, when will you get back to me?",
    channel: "Could you send that in the booking chat? My phone still has mobile data and I can read it there.",
    details: "Henrik Lund. I'm at Kanalblick Work and Stay, in apartment one point two.",
    clarify: "Sorry, what does that mean for the client call? I'm still without internet.",
    fallback: "What should I do next? I need a way to get online before eleven.",
    accepted: "Thanks. I'll keep an eye on the booking chat for the update about the connection and my backup for the call.",
  },
} as const
export type Scenario = keyof typeof callers
export function guestLine(scenario: Scenario, key: string): string {
  const lines: Readonly<Record<string,string>> = callers[scenario]
  return lines[key]!
}
export const initialProgress = () => ({ alternative:false, updateTime:false, bookingChat:false })
type Progress = ReturnType<typeof initialProgress>

export function reactToOperator(scenario: Scenario, answer: string, progress: Progress, previous: string) {
  const text = answer.toLowerCase().replace(/[’‘]/g, "'")
  const laundry = scenario === 'S05'
  const alternative = laundry ? /laundr(?:y|omat|ette)|launderette|wash(?:ing)? service|another (?:washer|machine)|(?:alternative|somewhere).{0,25}(?:wash|kits)/ :
    /hotspot|tether|mobile data|caf[eé]|co.?working|backup|(?:alternative|another) connection/
  const timed = /\b(?:in|within)\s+(?:the next\s+)?(?:\d+|one|two|five|ten|fifteen|twenty|thirty|a few)\s*(?:min(?:ute)?s?|hours?)\b|(?:by|before|at)\s+(?:\d{1,2}(?::\d{2})?|noon|ten|eleven|twelve|one)\b/
  const followUp = /update|back to you|message|text you|call you|let you know|follow[ -]?up|hear from me|reply|contact you/
  const booking = /booking (?:chat|app|thread|message)|(?:via|in|through|on) (?:the |your |our )?(?:chat|platform)|airbnb (?:chat|message)/
  const clauses = text.split(/[.!?;]|\b(?:but|however)\b/).map(c => c.trim()).filter(Boolean)
  const withdrawn = /\b(?:can't|cannot|won't|unable to|no (?:available |nearby )?(?:laundr|backup|alternative|update|hotspot)|(?:do not|don't) have|will not|not going to)/
  const guestAction = /\b(?:(?:can|could|would|will|should) you|you (?:can|could|should|need to)|please)\b.{0,20}(?:update (?:me|us)|call (?:me|us)|check|find|send (?:me|us)|let (?:me|us) know|message (?:me|us))/
  const promises: string[] = []
  const next = {...progress}
  for (const clause of clauses) {
    if (guestAction.test(clause)) continue
    if (withdrawn.test(clause)) {
      if (alternative.test(clause)) next.alternative = false
      if (followUp.test(clause)) {
        if (timed.test(clause) || !booking.test(clause)) next.updateTime = false
        if (booking.test(clause)) next.bookingChat = false
      }
      continue
    }
    promises.push(clause)
    if (alternative.test(clause) && /check|find|look|arrange|offer|use|try|confirm|contact|verify|recommend|nearby|can go/.test(clause)) next.alternative = true
    if (timed.test(clause) && (followUp.test(clause) || previous === 'timing')) next.updateTime = true
    if (booking.test(clause) || (previous === 'channel' && /^(?:yes|sure|of course|absolutely|okay|ok|certainly)\b/.test(clause))) next.bookingChat = true
  }
  let line: string
  if (promises.some(c => /\b(?:guarantee|definitely|for sure)\b|(?:will be|is already) (?:fixed|repaired|back online)|(?:it's|it is|laundr\w* is) open|provider (?:has )?confirmed/.test(c) && !/no guarantee|not (?:yet )?confirmed/.test(c))) return {line:'promise', progress}
  if (/what.{0,16}(?:name|apartment|unit)|(?:your|booking) name|where are you staying|which (?:apartment|unit)/.test(text)) line = 'details'
  else if (laundry && /how many|how much kit|number of (?:kits|people)/.test(text)) line = 'party'
  else if (/what time|what's the deadline|when (?:is|do you|does|are you)|what.{0,15}time do you need/.test(text)) line = 'deadline'
  else if (laundry && /what.{0,30}(?:sign|note|notice|happen)|what did.{0,20}(?:say|tell)|error (?:message|code)/.test(text)) line = 'evidence'
  else if (/restart|switch.{0,10}(?:off|on)|try.{0,18}(?:again|cycle)|unplug/.test(text) && !/already|thanks for|thank you for|don't|do not|won't|avoid|no need/.test(text)) line = 'retry'
  else if (!laundry && /which (?:router|model)|what.{0,20}(?:router|light|model)|fritz/.test(text) && !next.alternative) line = 'device'
  else if (!laundry && /network name|which network|ssid|what.{0,15}network/.test(text)) line = 'network'
  else if (next.alternative && next.updateTime && next.bookingChat) line = 'accepted'
  else if (next.alternative && next.updateTime) line = 'channel'
  else if (next.alternative && (progress.alternative || next.bookingChat)) line = 'timing'
  else if (next.alternative) line = 'option'
  else line = previous === 'clarify' ? 'fallback' : 'clarify'
  return {line, progress:next}
}
