import { NarratedVideoCapture } from './NarratedVideoCapture'
import type { Text } from './api'

export function RepairVideo(props: { t: Text; busy: boolean; allowUpload?: boolean; upload: (blob: Blob) => void; selectionChanged?: () => void }) {
  return <NarratedVideoCapture {...props} />
}
