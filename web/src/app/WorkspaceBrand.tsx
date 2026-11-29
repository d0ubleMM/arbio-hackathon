import wordmark from '../assets/arbio-wordmark.svg'
import apartment from '../assets/apartment-entry.webp'

export function WorkspaceBrand() {
  return <img className="workspace-brand" src={wordmark} width="78" height="26" alt="Arbio" />
}

/** Decorative photograph used only on entry screens, never as a guest's apartment photo. */
export function EntryPhoto() {
  return <img className="entry-photo" src={apartment} width="850" height="1062" alt="" />
}
