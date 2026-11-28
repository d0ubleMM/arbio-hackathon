/**
 * Stand-in pictures for fixture mode: flat drawings at 4:3 so that finding boxes point at something.
 * They are generated here (no external files) and only ever used with ?demo=.
 */

const W = 1200
const H = 900

function svg(body: string, tone = '#e9e4dc'): string {
  const doc = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="${tone}"/>${body}</svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(doc)}`
}

const kitchen = svg(`
  <rect y="560" width="1200" height="340" fill="#cdbfae"/>
  <rect x="0" y="470" width="1200" height="40" fill="#8f8172"/>
  <rect x="0" y="510" width="1200" height="60" fill="#b9ab99"/>
  <rect x="80" y="120" width="320" height="230" rx="6" fill="#f4f1ec" stroke="#b9b1a5" stroke-width="6"/>
  <rect x="470" y="120" width="320" height="230" rx="6" fill="#f4f1ec" stroke="#b9b1a5" stroke-width="6"/>
  <rect x="860" y="300" width="160" height="170" rx="10" fill="#d8d4ce"/>
  <circle cx="940" cy="350" r="26" fill="#9b958d"/>
  <path d="M640 470 C 600 380, 640 300, 720 290 C 790 280, 850 330, 840 400 C 860 430, 850 470, 820 470 Z" fill="#26262a"/>
  <path d="M700 300 C 715 270, 745 268, 760 292" stroke="#3b3b41" stroke-width="10" fill="none"/>
  <path d="M670 430 C 700 410, 760 420, 800 440" stroke="#45454c" stroke-width="6" fill="none"/>
  <rect x="300" y="420" width="110" height="50" rx="8" fill="#e0d6c6"/>
`)

const bedUnmade = svg(`
  <rect y="640" width="1200" height="260" fill="#bba893"/>
  <rect x="160" y="250" width="880" height="140" rx="16" fill="#8a7a69"/>
  <rect x="180" y="380" width="840" height="300" rx="20" fill="#efe9df"/>
  <path d="M200 420 C 320 380, 420 470, 540 420 S 760 380, 860 450 S 990 420, 1000 470 L 1000 660 L 200 660 Z" fill="#dcd3c5"/>
  <path d="M260 470 C 360 500, 420 560, 560 540 S 760 520, 900 590" stroke="#c4b9a8" stroke-width="10" fill="none"/>
  <rect x="230" y="330" width="230" height="90" rx="30" fill="#f8f5ef" transform="rotate(-8 345 375)"/>
  <rect x="640" y="520" width="300" height="110" rx="18" fill="#cfc4b3" transform="rotate(12 790 575)"/>
`, '#ece6dd')

const bedMade = svg(`
  <rect y="640" width="1200" height="260" fill="#bba893"/>
  <rect x="160" y="250" width="880" height="140" rx="16" fill="#8a7a69"/>
  <rect x="180" y="380" width="840" height="300" rx="20" fill="#f7f3ec"/>
  <rect x="180" y="470" width="840" height="210" rx="16" fill="#e5ddd0"/>
  <rect x="180" y="470" width="840" height="30" fill="#d6ccbc"/>
  <rect x="240" y="330" width="230" height="100" rx="30" fill="#fbf9f5"/>
  <rect x="730" y="330" width="230" height="100" rx="30" fill="#fbf9f5"/>
  <rect x="520" y="560" width="160" height="60" rx="10" fill="#f8f6f1"/>
`, '#ece6dd')

const towels = svg(`
  <rect y="700" width="1200" height="200" fill="#c9c2b7"/>
  <rect x="220" y="160" width="760" height="24" fill="#8f8172"/>
  <rect x="220" y="430" width="760" height="24" fill="#8f8172"/>
  <rect x="250" y="250" width="180" height="180" rx="12" fill="#f5f2ec"/>
  <rect x="450" y="270" width="180" height="160" rx="12" fill="#e9e2d6"/>
  <rect x="650" y="300" width="160" height="130" rx="12" fill="#f5f2ec"/>
  <rect x="830" y="380" width="120" height="50" rx="8" fill="#d7d0c4" opacity=".55"/>
`, '#e6e1d9')

const boiler = svg(`
  <rect x="380" y="90" width="440" height="640" rx="28" fill="#f7f6f3" stroke="#cfcac2" stroke-width="6"/>
  <rect x="470" y="520" width="260" height="120" rx="12" fill="#2b2f33"/>
  <text x="600" y="602" font-family="Menlo, monospace" font-size="72" fill="#ff6a3d" text-anchor="middle">F.28</text>
  <circle cx="520" cy="690" r="18" fill="#cfcac2"/><circle cx="600" cy="690" r="18" fill="#cfcac2"/><circle cx="680" cy="690" r="18" fill="#cfcac2"/>
  <rect x="440" y="740" width="30" height="140" fill="#b8b2a8"/><rect x="560" y="740" width="30" height="140" fill="#b8b2a8"/><rect x="700" y="740" width="30" height="140" fill="#c9a24c"/>
`, '#e3ded5')

const router = svg(`
  <rect y="600" width="1200" height="300" fill="#b6a590"/>
  <rect x="330" y="300" width="540" height="300" rx="26" fill="#d9233b"/>
  <rect x="330" y="300" width="540" height="300" rx="26" fill="url(#g)" opacity=".2"/>
  <circle cx="420" cy="540" r="14" fill="#7fe07a"/><circle cx="480" cy="540" r="14" fill="#3b3b3b"/><circle cx="540" cy="540" r="14" fill="#7fe07a"/><circle cx="600" cy="540" r="14" fill="#3b3b3b"/>
  <text x="600" y="430" font-family="Helvetica, Arial" font-size="44" fill="#fff" text-anchor="middle" opacity=".85">ROUTER</text>
  <defs><linearGradient id="g" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#000"/></linearGradient></defs>
`, '#ebe5dc')

const mattressStain = svg(`
  <rect y="680" width="1200" height="220" fill="#b9a790"/>
  <rect x="160" y="300" width="880" height="400" rx="24" fill="#f1ede6" stroke="#ddd5c8" stroke-width="6"/>
  <path d="M160 360 H1040 M160 640 H1040" stroke="#e2dace" stroke-width="6"/>
  <ellipse cx="760" cy="500" rx="120" ry="70" fill="#c2a37a" opacity=".75"/>
  <ellipse cx="800" cy="520" rx="60" ry="34" fill="#a8865d" opacity=".6"/>
`, '#e8e2d9')

const mattressRef = svg(`
  <rect y="680" width="1200" height="220" fill="#b9a790"/>
  <rect x="160" y="300" width="880" height="400" rx="24" fill="#f1ede6" stroke="#ddd5c8" stroke-width="6"/>
  <path d="M160 360 H1040 M160 640 H1040" stroke="#e2dace" stroke-width="6"/>
`, '#e8e2d9')

const washer = svg(`
  <rect y="760" width="1200" height="140" fill="#c9c2b7"/>
  <rect x="380" y="120" width="440" height="650" rx="22" fill="#f6f5f2" stroke="#d3cec6" stroke-width="6"/>
  <rect x="380" y="120" width="440" height="120" rx="22" fill="#ecebe7"/>
  <rect x="610" y="160" width="160" height="50" rx="8" fill="#30353a"/>
  <circle cx="600" cy="490" r="170" fill="#d9dde0" stroke="#b9bec2" stroke-width="18"/>
  <circle cx="600" cy="490" r="120" fill="#9fb1bd" opacity=".55"/>
  <rect x="430" y="300" width="150" height="110" fill="#fff7b8" transform="rotate(-6 505 355)"/>
  <text x="505" y="370" font-family="Marker Felt, Comic Sans MS, sans-serif" font-size="38" fill="#333" text-anchor="middle" transform="rotate(-6 505 355)">defekt</text>
`, '#e4dfd7')

export const FIXTURE_MEDIA: Record<string, string> = {
  'med-washer': washer,
  'med-kitchen-trash': kitchen,
  'med-bed-unmade': bedUnmade,
  'med-bed-ref': bedMade,
  'med-towels': towels,
  'med-boiler-f28': boiler,
  'med-router': router,
  'med-mattress-stain': mattressStain,
  'med-mattress-ref': mattressRef,
}

export function fixtureMediaUrl(mediaId: string): string {
  return FIXTURE_MEDIA[mediaId] ?? svg('', '#d9d4cc')
}
