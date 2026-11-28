import type { Playbook } from '@core/contracts'
import { appliancePlaybook } from './appliance'
import { electricityPlaybook } from './electricity'
import { gasOrFirePlaybook } from './gas-or-fire'
import { heatingPlaybook } from './heating'
import { hotWaterPlaybook } from './hot-water'
import { mouldPlaybook } from './mould'
import { pestsPlaybook } from './pests'
import { smokeDetectorPlaybook } from './smoke-detector'
import { tapPlaybook } from './tap'
import { waterLeakPlaybook } from './water-leak'
import { wifiPlaybook } from './wifi'

/** Part A of the seed playbooks: the technical cases, one playbook per category. */
export const partAPlaybooks: Playbook[] = [
  gasOrFirePlaybook,
  waterLeakPlaybook,
  heatingPlaybook,
  hotWaterPlaybook,
  electricityPlaybook,
  tapPlaybook,
  appliancePlaybook,
  wifiPlaybook,
  smokeDetectorPlaybook,
  mouldPlaybook,
  pestsPlaybook,
]
