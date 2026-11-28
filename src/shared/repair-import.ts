export const repairImportMaxBytes = 64 * 1024 * 1024
export const repairImportMaxSeconds = 180
export const repairImportAccept = 'video/mp4,video/webm,video/quicktime,.mp4,.m4v,.mov,.webm'

const repairSourceTypes = new Set(['', 'video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v', 'application/octet-stream', 'binary/octet-stream'])
export const acceptsRepairSourceType = (value: string) => repairSourceTypes.has(value.split(';')[0].trim().toLowerCase())
