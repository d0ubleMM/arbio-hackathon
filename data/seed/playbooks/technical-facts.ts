import type { FactSpec } from '@core/contracts'

/** One fact key of the technical playbooks: its type and what it means, in one line. */
export interface FactKeyInfo {
  type: FactSpec['type']
  meaning: string
}

/**
 * Every fact key the technical playbooks (part A) use, with a one-line meaning. Keys follow
 * <category>.<aspect>; the same thing has the same key in every playbook (playbooks.test.ts checks that each
 * key a part A playbook declares is listed here with the same type, and that both parts agree).
 */
export const TECHNICAL_FACTS = {
  // Shared by several playbooks
  'household.small_child': { type: 'boolean', meaning: 'A baby or a child under about six stays in the apartment.' },
  'household.health_risk': { type: 'boolean', meaning: 'Someone in the apartment is ill or has a condition the problem makes worse (asthma, a cold).' },
  'household.urgent_medical_need': { type: 'boolean', meaning: 'Someone needs medical help or medicine now.' },
  'guest.wants_to_move': { type: 'boolean', meaning: 'The guest asks to move or will not stay another night in this apartment.' },
  'guest.booked_own_accommodation': { type: 'boolean', meaning: 'The guest booked a hotel themselves or asks us to book and pay for one.' },
  'guest.works_from_flat': { type: 'boolean', meaning: 'The guest works from the apartment (calls, remote work, business trip).' },
  'building.heating_notice': { type: 'text', meaning: 'Reference of the verified central heating and hot-water maintenance notice for this building.' },
  'building.heating_notice_overrun': { type: 'boolean', meaning: 'A continued outage was reported after the stated completion time.' },
  'building.others_affected': { type: 'boolean', meaning: 'Neighbours, the staircase or the flat above have the same problem, or a notice announces works.' },
  'repair.expected_fix': { type: 'enum', meaning: 'When the technician, building management or provider expects the fix: within_3_hours, later_today, not_today.' },
  'water.on_floor': { type: 'boolean', meaning: 'Water from the problem reaches the floor or comes from the ceiling.' },
  'problem.nights_affected': { type: 'number', meaning: 'Reserved (RESERVED_FACTS.nightsAffected): nights affected so far, input for compensation.' },

  // Heating and the gas boiler (also used by hot water and gas_or_fire)
  'heating.scope': { type: 'enum', meaning: 'Unit data: who runs the heating, the flat itself (unit) or the building (building).' },
  'heating.status': { type: 'enum', meaning: 'What the heating does: all_cold, some_cold, lukewarm, too_hot, noisy.' },
  'heating.restored': { type: 'boolean', meaning: 'The heating works again (false: still broken after what was tried).' },
  'heating.room_temperature_c': { type: 'number', meaning: 'Room temperature in degrees Celsius as the guest states it.' },
  'heating.boiler_display': { type: 'enum', meaning: 'What the display of the flat’s boiler or water heater shows: error_code, dark, normal.' },
  'heating.error_code': { type: 'text', meaning: 'Error code on the boiler display exactly as shown, e.g. F.28.' },
  'heating.reset_tried_today': { type: 'boolean', meaning: 'The boiler reset button was already pressed today.' },
  'heating.interim_heat_enough': { type: 'boolean', meaning: 'The electric heater or other interim heating keeps the guests warm enough.' },
  'heating.part_on_order': { type: 'boolean', meaning: 'Technician report: a spare part is ordered, a follow-up visit is needed.' },
  'heating.building_outage_at_arrival': { type: 'boolean', meaning: 'System: the guest arrives while a known heating problem of the building or flat is still open.' },

  // Hot water
  'hot_water.scope': { type: 'enum', meaning: 'Unit data: who runs the hot water, the flat itself (unit) or the building (building).' },
  'hot_water.status': { type: 'enum', meaning: 'What the hot water does: none, lukewarm, runs_out, fluctuates.' },
  'hot_water.where': { type: 'enum', meaning: 'Where hot water is missing: everywhere or one_fixture.' },
  'hot_water.restored': { type: 'boolean', meaning: 'Hot water works again.' },
  'hot_water.ran_long_enough': { type: 'boolean', meaning: 'The guest let the hot water run for at least a minute.' },

  // Tap
  'tap.location': { type: 'enum', meaning: 'Which fixture: kitchen, bathroom_sink, shower, bathtub, other.' },
  'tap.symptom': { type: 'enum', meaning: 'What the fixture does: drips, does_not_close, leaks_at_base, sprays.' },
  'tap.drips_after_closing': { type: 'boolean', meaning: 'The tap still drips or runs when fully closed.' },

  // Water leak
  'water.leak_source': { type: 'enum', meaning: 'Where leaking water comes from: ceiling, pipe_or_fitting, appliance, toilet, drain_overflow, not_sure.' },
  'water.still_running': { type: 'boolean', meaning: 'Water is still coming out right now.' },
  'water.stopped': { type: 'boolean', meaning: 'A valve was closed or the water stopped and no more comes.' },
  'water.near_electrics': { type: 'boolean', meaning: 'Water reaches sockets, lamps, the fuse box or devices.' },
  'water.main_valve_location': { type: 'text', meaning: 'Unit data water.main_valve_location: where the main water valve of the flat is.' },

  // Electricity
  'electricity.extent': { type: 'enum', meaning: 'How much is without power: whole_flat, some_rooms, one_socket.' },
  'electricity.restored': { type: 'boolean', meaning: 'Power is back where it was missing.' },
  'electricity.keeps_tripping': { type: 'boolean', meaning: 'A switch in the fuse box jumps down again after being pushed up.' },
  'electricity.burning_smell': { type: 'boolean', meaning: 'Burning smell, sparks, smoke or a hot socket.' },

  // Appliances
  'appliance.kind': { type: 'enum', meaning: 'Which appliance: washing_machine, dryer, dishwasher, oven_or_stove, fridge, coffee_machine, other.' },
  'appliance.symptom': { type: 'enum', meaning: 'What it does: does_not_start, shows_error, stops_midway, leaks, not_heating_or_cooling, noisy, marked_defect.' },
  'appliance.error_code': { type: 'text', meaning: 'Error code or message on the appliance display as shown.' },
  'appliance.restored': { type: 'boolean', meaning: 'The appliance works again.' },
  'appliance.promised_to_guest': { type: 'boolean', meaning: 'The guest was told (automatic reply, listing, colleague) that the appliance is there.' },
  'appliance.washing_machine_status': { type: 'enum', meaning: 'Unit data equipment.washing_machine.status (operational, out_of_order, ...).' },
  'appliance.dryer_status': { type: 'enum', meaning: 'Unit data equipment.dryer.status.' },
  'appliance.dishwasher_status': { type: 'enum', meaning: 'Unit data equipment.dishwasher.status.' },
  'appliance.broken_item_needed': { type: 'boolean', meaning: 'System: an appliance on record as out of order is one this guest relies on.' },

  // Wifi
  'wifi.status': { type: 'enum', meaning: 'What is wrong: cannot_join, no_internet, slow, drops.' },
  'wifi.router_light': { type: 'enum', meaning: 'Router lights: internet_light_off, internet_light_red, all_normal, no_lights.' },
  'wifi.router_restarted': { type: 'boolean', meaning: 'The guest already restarted the router.' },
  'wifi.restored': { type: 'boolean', meaning: 'The internet works properly again.' },
  'wifi.recovery_only': { type: 'boolean', meaning: 'The guest reports recovery without another problem or request in the same message.' },
  'wifi.router_model': { type: 'text', meaning: 'Unit data equipment.router.model: the router actually installed, never from an article.' },
  'wifi.info_mismatch': { type: 'boolean', meaning: 'The router, network name or instructions we gave do not match the apartment.' },
  'wifi.area_outage': { type: 'boolean', meaning: 'Provider status page, provider or back office reports an outage in the area.' },
  'reservation.nights': { type: 'number', meaning: 'Nights of the reservation, looked up from the booking.' },

  // Smoke detector
  'smoke_detector.sound': { type: 'enum', meaning: 'How it sounds: short_beep (battery or end of life) or continuous_alarm.' },
  'smoke_detector.room': { type: 'enum', meaning: 'Room of the beeping detector: hallway, bedroom, kids_room, living_room, kitchen, other.' },
  'smoke_detector.model_note': { type: 'text', meaning: 'Unit data equipment.smoke_detector.note: brand and battery type of the detectors.' },
  'smoke_detector.spare_on_site': { type: 'boolean', meaning: 'Cleaner or field ops report having a spare battery or detector with them.' },

  // Mould
  'mould.area': { type: 'enum', meaning: 'How much mould: small, medium, large.' },
  'mould.rooms': { type: 'text', meaning: 'Where the mould is, in the guest’s words.' },
  'mould.present_at_arrival': { type: 'boolean', meaning: 'The mould was already there when the guests arrived.' },
  'mould.history': { type: 'text', meaning: 'Earlier mould cases and treatments of the apartment (unit data or knowledge).' },
  'mould.owner_disputes_cause': { type: 'boolean', meaning: 'Staff report: the owner says guests caused it or refuses to pay.' },

  // Pests
  'pests.kind': { type: 'enum', meaning: 'Which pest: bed_bugs, cockroaches, mice_or_rats, ants, wasps, other.' },
  'pests.seen': { type: 'boolean', meaning: 'The guest saw the pests or a photo shows them.' },
  'pests.bites': { type: 'boolean', meaning: 'The guest has bites after sleeping in the apartment.' },
  'pests.owner_conditions': { type: 'text', meaning: 'Unit data or knowledge owner.entry_conditions: what the owner requires before anyone enters.' },

  // Gas or fire
  'gas_or_fire.kind': { type: 'enum', meaning: 'What is noticed: gas_smell, smoke, fire, co_alarm, burning_smell.' },
  'gas_or_fire.everyone_out': { type: 'boolean', meaning: 'Everyone is outside the apartment.' },
  'gas_or_fire.emergency_called': { type: 'boolean', meaning: 'The guest called 112 or the gas emergency service.' },
} as const satisfies Record<string, FactKeyInfo>

export type TechnicalFactKey = keyof typeof TECHNICAL_FACTS
