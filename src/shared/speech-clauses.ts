const reported = /\b(?:said|says|asked|told me|quoted|the example|for example|hat gesagt|hat geschrieben|meinte|sagte|sagt|zitat|zum beispiel)\b/
export const conditional = /\b(?:if|unless|suppose|assuming|whether|hypothetically|falls|wenn|sofern|ob|angenommen|hypothetisch)\b/
export const negation = /\b(?:not|never|no|without|(?:don|doesn|didn|isn|wasn|won|can|shouldn|wouldn)'?t|nicht|nie|kein(?:e[rmns]?)?|ohne)\b/
export const reportedOrQuoted = (text: string) => reported.test(text) || /["„“”«»]/.test(text) || /(?:^|\s)'[^']+'(?:\s|[.!?,]|$)/.test(text)
export const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()
