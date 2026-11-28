import type { StateApi } from '@core/contracts'
import { apply, replay } from './apply'
import { refsOf } from './refs'
import { casesOfReservation, compensationGranted, openQuestionsOfCase, ticketsOfCase } from './selectors'
import { emptyWorld } from './world'

/** The fold from the event log to the world. Pure: the same events always give the same world. */
export const stateApi: StateApi = {
  empty: emptyWorld,
  apply,
  replay,
  refsOf,
  ticketsOfCase,
  openQuestionsOfCase,
  casesOfReservation,
  compensationGranted,
}
