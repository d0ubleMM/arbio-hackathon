import type { MediaInput, PerceptionModel } from '@core/contracts'
import { wifiPlaybook } from '../../../data/seed/playbooks/wifi'
import { explainRouterLight } from '../../core/wifi'

export type ReadRouterPhoto = (photo: MediaInput, language: string, options?: { retryOnUnavailable: boolean }) => Promise<string>

export function routerPhotoReader(model: Pick<PerceptionModel, 'analyzeMedia'>): ReadRouterPhoto {
  const specs = wifiPlaybook.facts.filter(f => f.key === 'wifi.router_light')
  return async (photo, language, options) => {
    try {
      const result = await model.analyzeMedia({ purpose:'device_error', submitted:[photo], reference:[], specs, language })
      if (!result.suspectedManipulation && result.verdict !== 'suspicious' && result.verdict !== 'unclear') {
        const light = result.facts.find(f => f.key === 'wifi.router_light' && f.confidence >= 0.65 && f.confidence <= 1)
        const text = explainRouterLight(light?.value, language)
        if (text) return text
      }
    } catch (error) {
      // A keyed upload can retry the analysis on the attachment that is already saved.
      if (options?.retryOnUnavailable) throw error
      return language.startsWith('de') ? 'Die Bildauswertung ist gerade nicht erreichbar. Du kannst ohne ein weiteres Foto fortfahren.'
        : 'Photo analysis is temporarily unavailable. You can continue without another photo.'
    }
    return language.startsWith('de') ? 'Ich kann die Routerleuchten auf diesem Foto nicht sicher beurteilen. Du kannst ohne ein weiteres Foto fortfahren.' :
      'I can’t reliably read the router lights in this photo. You can continue without another photo.'
  }
}
