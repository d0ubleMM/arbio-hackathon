import type { CoreModules } from '@core/contracts'
import { stateApi } from '@core/state'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { decisionApi } from '@core/decision'
import { reconcilerApi } from '@core/reconciler'
import { visibilityApi } from '@core/visibility'
import { signalsApi } from '@core/signals'
import { knowledgeApi } from '@core/knowledge'
import { proactiveApi } from '@core/proactive'

export function coreModules(): CoreModules {
  return {
    state: stateApi,
    playbook: playbookApi,
    policy: policyApi,
    decision: decisionApi,
    reconciler: reconcilerApi,
    visibility: visibilityApi,
    signals: signalsApi,
    knowledge: knowledgeApi,
    proactive: proactiveApi,
  }
}
