import type { Playbook } from '@core/contracts'
import { partAPlaybooks } from './playbooks/part-a'
import { partBPlaybooks } from './playbooks/part-b'

/** Seed playbooks: the technical cases (part A) and the stay, access and money cases (part B). */
export const seedPlaybooks: Playbook[] = [...partAPlaybooks, ...partBPlaybooks]

export { seedPolicyRules } from './policy'
export { seedReference } from './reference'
