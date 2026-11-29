import { isTicketArtworkMotif, type TicketArtworkMotif } from '../../shared/ticket-artwork'

// Only these dictionary keys can leave the desk. Matched fragments and surrounding text stay local.
const objects = {
  'balcony awning': /markise|awning|canopy/iu,
  'crank': /kurbel|crank/iu,
  'folding arm': /gelenkarm|klapparm|fold[- ]?(?:out|ing) arm/iu,
  'skylight': /dachfenster|oberlicht|skylight/iu,
  'motor': /motor/iu,
  'entry latch': /türriegel|türfalle|(?:door|entry) latch/iu,
  'window latch': /fensterriegel|fensterverschluss|window latch/iu,
  'strike plate': /schließblech|strike plate/iu,
  'hinge': /scharnier|hinge/iu,
  'oven door': /ofentür|backofentür|oven door/iu,
  'oven': /backofen|herd|\boven\b/iu,
  'refrigerator': /kühlschrank|fridge|refrigerator/iu,
  'dishwasher': /spülmaschine|geschirrspüler|dishwasher/iu,
  'washing machine': /waschmaschine|washing machine|\bwasher\b/iu,
  'dryer': /trockner|\bdryer\b/iu,
  'microwave': /mikrowelle|microwave/iu,
  'fuse': /sicherung|\bfuse\b/iu,
  'radiator': /heizung|heizkörper|radiator|heating/iu,
  'boiler': /therme|boiler|heizkessel/iu,
  'hot water': /warm[ -]?wasser|heißwasser|heisswasser|hot[ -]?water/iu,
  'tap': /wasserhahn|armatur|\btap\b|faucet/iu,
  'pipe': /wasserrohr|rohrbruch|\bpipe\b/iu,
  'shower': /dusche|shower/iu,
  'leak': /undicht|wasserschaden|\bleak(?:ing)?\b/iu,
  'router': /router|wlan|wi-?fi/iu,
  'lock': /türschloss|schlossbatterie|smart.?lock|\block\b/iu,
  'battery': /batterie|akku|battery/iu,
  'smoke alarm': /rauchmelder|smoke (?:alarm|detector)/iu,
  'linen': /bettwäsche|handtuch|\blinen\b|\btowels?\b/iu,
  'cleaning': /reinigung(?!spartner)|reinigen|reinigt|\bclean(?:ing)?\b(?! partner)/iu,
} as const

const vocabulary = {
  ...objects,
  'building management': /building[ _]management|hausverwaltung/iu,
  'on-call service': /on[ _-]call|bereitschaftsdienst/iu,
  'jammed': /klemmt|verklemmt|blockiert|jammed|stuck/iu,
  'torn': /gerissen|zerrissen|torn/iu,
  'broken': /defekt|kaputt|gebrochen|broken|snapped|failed/iu,
  'inspection': /prüf|kontrollier|\binspect(?:ion)?\b|\bcheck\b/iu,
  'replacement': /tausch|ersetzen|\breplac(?:e|ement)\b/iu,
  'repair quote': /kostenvoranschlag|kostenangebot|\bquot(?:e|ation)\b/iu,
  'repair': /reparatur|reparier|\brepair\b/iu,
  'appointment': /termin|appointment/iu,
} as const

type VisualTerm = keyof typeof vocabulary
export interface ArtworkBrief {
  category?: TicketArtworkMotif
  subject: VisualTerm[]
  work: VisualTerm[]
  action: VisualTerm[]
  stage?: TicketArtworkMotif
}
const terms = Object.keys(vocabulary) as VisualTerm[]
export function hasVisualSubject(values: VisualTerm[]): boolean {
  return values.some(term => Object.hasOwn(objects, term))
}

export function visualTerms(text: string | undefined): VisualTerm[] {
  return text ? terms.filter(term => vocabulary[term].test(text)).slice(0, 6) : []
}

/** Rebuild the wire representation from closed sets, including for untyped callers. */
export function artworkDescription(brief: ArtworkBrief): string {
  const allowed = (values: VisualTerm[]) => terms.filter(term => values.includes(term)).slice(0, 6)
  return JSON.stringify({
    category: isTicketArtworkMotif(brief.category) ? brief.category : undefined,
    subject: allowed(brief.subject), work: allowed(brief.work), action: allowed(brief.action),
    stage: isTicketArtworkMotif(brief.stage) ? brief.stage : undefined,
  })
}
