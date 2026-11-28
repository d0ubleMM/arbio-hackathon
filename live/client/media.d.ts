export function cameraChange(before: Uint8ClampedArray | null, after: Uint8ClampedArray, width: number): {
  changed: boolean
  box?: { x: number; y: number; w: number; h: number }
}
