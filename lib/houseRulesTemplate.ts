// HUD House Rules template — property-specific generator.
//
// The source is ARO2100 "House Rules" as redlined in HUD review. Every
// property-specific choice the reviewer flagged is a merge field or a
// setting here; the reviewer's suggested defaults are applied below.
//
// `composeHouseRules(settings, property)` returns the body as a flat list of
// sections, each with render blocks. The component turns that into Word / PDF
// and uses it to prefill the "edit section wording" overrides.

export type HrOccupancy = 'family' | 'elderly_disabled'
export type HrProgram = 'section8' | 'section202_8' | 'pac_prac' | 'section811_prac' | 'section236' | 'other'
export type HrSmoking = 'common_areas' | 'smoke_free_building' | 'smoke_free_property'
export type HrPetPolicy = 'allow' | 'no_pets'
export type HrReport18 = 'within_60' | 'next_recert'
export type HrPartial = 'not_accepted' | 'accepted'

export interface HouseRulesSettings {
  occupancy?: HrOccupancy
  program?: HrProgram
  state?: string
  merge?: Record<string, string>
  flags?: Record<string, boolean>
  choices?: {
    smokingPolicy?: HrSmoking
    petPolicy?: HrPetPolicy
    report18?: HrReport18
    partialPayments?: HrPartial
  }
  overrides?: Record<string, string>
  customItems?: { id: string; sectionId: string; text: string }[]
}

export interface HrSectionDef { id: string; title: string }
export interface HrBlock {
  k: 'p' | 'h' | 'ul'
  text?: string
  items?: string[]
}
export interface HrSection { id: string; title: string; blocks: HrBlock[] }

export const HR_SECTION_LIST: HrSectionDef[] = [
  { id: 'management_team', title: 'YOUR MANAGEMENT TEAM' },
  { id: 'office', title: 'OFFICE CONTACT & HOURS' },
  { id: 'maintenance', title: 'SUPER & MAINTENANCE' },
  { id: 'rent', title: 'PAYMENT OF RENT' },
  { id: 'certification', title: 'CERTIFICATION' },
  { id: 'resident_org', title: 'RESIDENT ORGANIZATION' },
  { id: 'grievance', title: 'RESIDENT COMPLAINT / GRIEVANCE PROCEDURES' },
  { id: 'insurance', title: 'RESIDENT INSURANCE' },
  { id: 'safety', title: 'RESIDENT SAFETY' },
  { id: 'keys', title: 'KEYS, LOCKS, & LOCKOUTS' },
  { id: 'parking', title: 'VEHICLES AND PARKING' },
  { id: 'occupancy', title: 'OCCUPANCY' },
  { id: 'vawa', title: 'VIOLENCE AGAINST WOMEN ACT (VAWA)' },
  { id: 'absence', title: 'EXTENDED ABSENCE' },
  { id: 'abandonment', title: 'ABANDONMENT' },
  { id: 'remaining_family', title: 'REMAINING FAMILY MEMBER' },
  { id: 'liability', title: 'RESIDENT LIABILITY' },
  { id: 'smoking', title: 'SMOKING' },
  { id: 'pets', title: 'PET POLICY' },
  { id: 'amenities', title: 'AMENITIES' },
  { id: 'community_appearance', title: 'COMMUNITY APPEARANCE' },
  { id: 'care_of_home', title: 'CARE OF YOUR HOME' },
  { id: 'pest', title: 'PEST CONTROL' },
  { id: 'utilities', title: 'UTILITIES' },
  { id: 'energy', title: 'ENERGY CONSERVATION' },
  { id: 'fire', title: 'FIRE PROTECTION' },
  { id: 'inspections', title: 'APARTMENT INSPECTIONS' },
  { id: 'mold', title: 'NOTICE TO REPORT PRESENCE OF MOLD' },
  { id: 'vacating', title: 'VACATING THE APARTMENT' },
  { id: 'accommodations', title: 'REASONABLE ACCOMMODATIONS & EQUAL OPPORTUNITY' },
  { id: 'changes', title: 'CHANGES TO HOUSE RULES' },
]

const NO_FEE_PROGRAMS: HrProgram[] = ['section202_8', 'pac_prac', 'section811_prac']

// Resolve all property-specific values + defaults from settings and the property.
export function resolveHr(s: HouseRulesSettings, property: any) {
  const P = property || {}
  const m = (k: string, d = '') => {
    const v = s.merge?.[k]
    return (v === undefined || v === null || v === '') ? d : v
  }
  const flag = (k: string, d = false) => (s.flags?.[k] === undefined ? d : !!s.flags![k])

  // Occupancy/program inherit from the shared Property Info unless overridden
  // here. The property profile may use "elderly"; House Rules treats elderly and
  // elderly/disabled the same (both must allow common household pets).
  const occRaw = s.occupancy || P.occupancy_type || 'family'
  const occupancy: HrOccupancy = occRaw === 'family' ? 'family' : 'elderly_disabled'
  const program: HrProgram = (s.program || P.program_type || 'section8') as HrProgram
  const state = m('state', '') || P.state || parseStateFromAddress(P.address) || ''
  const isCT = /connecticut|\bct\b/i.test(state)
  const noFee = NO_FEE_PROGRAMS.includes(program)

  // Pets — elderly/disabled must allow common household pets (24 CFR 5.309).
  const petPolicy: HrPetPolicy = occupancy === 'elderly_disabled'
    ? 'allow'
    : (s.choices?.petPolicy || 'allow')

  return {
    m, flag, occupancy, program, state, isCT, noFee, petPolicy,
    name: m('propertyName', P.name || 'the property'),
    address: m('propertyAddress', P.address || ''),
    managingAgent: m('managingAgent', P.managing_agent || P.companies?.name || 'the managing agent'),
    officePhone: m('officePhone', P.phone || ''),
    smoking: (s.choices?.smokingPolicy || 'common_areas') as HrSmoking,
    report18: (s.choices?.report18 || 'within_60') as HrReport18,
    partial: (s.choices?.partialPayments || 'not_accepted') as HrPartial,
  }
}

function parseStateFromAddress(addr?: string): string {
  if (!addr) return ''
  const mm = String(addr).match(/,\s*([A-Z]{2})\s+\d{5}/)
  return mm ? mm[1] : ''
}

const p = (text: string): HrBlock => ({ k: 'p', text })
const h = (text: string): HrBlock => ({ k: 'h', text })
const ul = (items: string[]): HrBlock => ({ k: 'ul', items })

export function composeHouseRules(s: HouseRulesSettings, property: any): HrSection[] {
  const v = resolveHr(s, property)
  const m = v.m
  const sections: HrSection[] = []
  const add = (id: string, title: string, blocks: HrBlock[]) => sections.push({ id, title, blocks: blocks.filter(Boolean) as HrBlock[] })

  // ---- YOUR MANAGEMENT TEAM ----
  add('management_team', 'YOUR MANAGEMENT TEAM', [
    p(`${v.managingAgent} is the managing agent and the owner's representative for ${v.name}. We are dedicated to making sure you feel safe and comfortable in our community and hope to build a strong loyalty and relationship with all our residents.`),
    p(`As the managing agent, it is our responsibility to manage and maintain the community according to federal, state and local government regulations. Under these regulations, ${v.managingAgent} or its representative will be responsible for resident selection, monthly reports and establishment of sound management and maintenance policies.`),
  ])

  // ---- OFFICE CONTACT & HOURS ----
  const emergencyLine = v.m('emergencyPhone')
    ? `Emergency information and numbers are posted in the office. The after-hours emergency maintenance number is ${v.m('emergencyPhone')}.`
    : `Emergency information and numbers are posted in the office.`
  add('office', 'OFFICE CONTACT & HOURS', [
    p(`Our office is located ${m('officeLocation', 'on the first floor of the')} ${v.name} building${v.address ? `, ${v.address}` : ''}. Office hours are ${m('officeHours', '9:00 AM to 3:30 PM, Wednesday 10:00 AM to 2:00 PM. We are closed on Friday')}. The office phone number is ${v.officePhone || '[(___) ___-____]'}. Please use these hours to conduct your business with the management office.`),
    p(emergencyLine),
    p(`We request that you please be considerate of the management personnel who must answer your emergency call after hours. Please do not call after hours unless there is an emergency. Listed below are items we consider emergencies:`),
    ul([
      'Fire: Call 911 for the Fire Department right away. Please notify management immediately after calling the Fire Department.',
      'Criminal activity: Call 911 for the Police Department right away. Please notify management immediately after calling the Police Department.',
      'Flood: Natural flood, broken water pipe (interior and exterior), flooded apartment.',
      'Gas odor: Leave the apartment right away, call 911 or the gas company from outside, and then notify management.',
      'No heat in cold weather.',
      'Electric short or power outage.',
      'Sewer backup, no water, or an elevator that is stuck or out of service.',
      'Other events that may jeopardize the health or wellbeing of the residents.',
    ]),
    p(`When reporting the emergency, please give your name, apartment number, a phone number where you can be reached, and a description of the emergency.`),
  ])

  // ---- SUPER & MAINTENANCE ----
  add('maintenance', 'SUPER & MAINTENANCE', [
    p('For all maintenance requests please call the office. Please make sure you include your unit number and an accurate description of the problem.'),
    p(`Your request for service authorizes us to enter your apartment during normal working hours to make that repair, even if you are not home. Due to the complex scheduling involved, we generally cannot make appointments; however, if you need a scheduled time because of a disability, or do not want staff to enter when no adult is home, tell us when you call and we will try to arrange one. Normal service repairs are conducted during the business day, ${m('maintenanceHours', '9:00 AM to 3:30 PM, Monday through Friday')}.`),
    p('To help us provide you with good service, to keep costs and rents stable, and to make our community a good place to live, we request your help by sending in your requests promptly. For example, do not wait until a dripping faucet starts running. Repairs are less time-consuming and less costly when done promptly, resulting in better service for you.'),
    p(`As part of our ongoing maintenance program, we may need to do preventive maintenance to each apartment. To perform this maintenance, we must enter your apartment as the tasks are scheduled. Management will give you written notice at least ${m('entryNotice', '48 hours')} before entering for preventive maintenance, except in an emergency.`),
    p(`You will be billed for the actual, reasonable cost of repairing damage, beyond normal wear and tear, caused by the carelessness, misuse or neglect of you, your household or your guests. Any defective and/or inoperative conditions that may develop within the apartment are not a reason to withhold rent, except as state law allows. Please report problems right away so we can fix them. All damage charges must be paid within 30 days after you receive the bill. Charges will be based on the actual cost to repair; a list of those costs is in the property's Schedule of Charges, which is ${m('scheduleChargesLocation', 'available in the office')}.`),
  ])

  // ---- PAYMENT OF RENT ----
  const rentBlocks: HrBlock[] = []
  const graceDay = v.isCT ? m('lateGraceDay', 'tenth (10th)') : m('lateGraceDay', 'fifth (5th)')
  const evalDay = v.isCT ? m('lateEvalDay', '11th') : m('lateEvalDay', '6th')
  const feeInit = v.isCT ? m('lateFeeInitial', '$10.00') : m('lateFeeInitial', '$5.00')
  const perDay = m('lateFeePerDay', '$1.00')
  const feeMax = m('lateFeeMax', '$30.00')
  const chargesLateFees = !v.noFee && !v.flag('noLateFees')
  if (chargesLateFees) {
    rentBlocks.push(p(`Rent is due and payable on the first (1st) of each month. However, you have until the end of the ${graceDay} day of each month to pay rent without being assessed late charges; rent must be received by then (a postmark is not enough). If rent is not received by the end of the ${graceDay} day, a late charge of ${feeInit} will be charged on the ${evalDay} day, plus ${perDay} for each additional day the rent remains unpaid that month, up to a maximum of ${feeMax} per month. Late charges are not rent, and you will not be evicted for failing to pay late charges alone.`))
  } else {
    rentBlocks.push(p(`Rent is due and payable on the first (1st) of each month. However, you have until the end of the ${graceDay} day of each month to pay rent (a postmark is not enough). This property does not charge late fees.`))
  }
  rentBlocks.push(p(`If rent remains unpaid, Management may give you a written notice of lease termination for nonpayment as permitted by your lease, HUD regulations (including any required 30-day notice before an eviction is filed) and state law. Any delinquent notice required by law, HUD, the Contract Administrator, or deemed appropriate by the management agent will be delivered according to state and local law, HUD, or the Contract Administrator. ${v.partial === 'accepted' ? 'Partial payments may be accepted under a written repayment agreement; this is applied consistently to all residents.' : 'Partial payments will not be accepted.'}`))
  if (chargesLateFees) {
    rentBlocks.push(p(`A check returned by the bank will be treated as a delinquency; late charges will apply as if the rent had not been paid, up to the monthly maximum above. Beginning with the second (2nd) returned check, you will be charged a returned-check fee of ${m('nsfFee', '$25.00')} (or the amount our bank charges us for that check, if different). After two (2) checks have been returned, you will be required to pay by certified check or money order thereafter.`))
  } else {
    rentBlocks.push(p('A check returned by the bank will be treated as a delinquency. After two (2) checks have been returned, you will be required to pay by certified check or money order thereafter.'))
  }
  const onlinePortal = m('onlinePortal')
  rentBlocks.push(p(`Rent may be paid ${m('rentPaymentLocation', `at the management office or by mail to ${v.address || '[office address]'}`)} by personal check, money order or cashier's check${onlinePortal ? `, or online at ${onlinePortal}` : ''}. ${v.flag('cashAccepted') ? '' : 'Cash is not accepted. '}Please write your name and apartment number on every payment. A full rent collection policy is available in the office.`))
  add('rent', 'PAYMENT OF RENT', rentBlocks)

  // ---- CERTIFICATION ----
  const report18Text = v.report18 === 'next_recert'
    ? 'If a household member turns 18 years of age, he/she must report to management by the next recertification. The member must then sign forms HUD-9887 and HUD-9887-A.'
    : `If a household member turns 18 years of age, he/she must report to management within ${m('report18Days', '60')} days or by the next recertification, whichever is first. The member must then sign forms HUD-9887 and HUD-9887-A.`
  add('certification', 'CERTIFICATION', [
    p('Tenants receiving rental assistance are responsible for complying with HUD\u2019s certification requirements, which are included in your lease. Once a year, Management will send you written reminders, starting about 120 days before your recertification anniversary date, asking for information about your household\u2019s income, assets and members. You must provide the requested information by the date in the notice; if you do not, your assistance may end and you may be charged the HUD-approved market rent. Between annual recertifications, you must tell Management immediately if:'),
    ul([
      'A new household member moves in or a current household member moves out.',
      'A member of the household who was reported as unemployed on the most recent certification obtains employment.',
      'The household\u2019s income cumulatively increases by $200 or more a month.',
    ]),
    p('No one (including a live-in aide or foster child) may move into the apartment until Management has approved the addition in writing. The new member must first be screened and provide the required documents.'),
    p('You may also ask for an interim recertification at any time if your household\u2019s income goes down or your allowable expenses go up; if the change is expected to last at least one month, your rent will be recalculated.'),
    p('If you do not report a required change, your rent may be increased retroactively or to the HUD-approved market rent, as your lease provides.'),
    p(`${report18Text} Management will not use EIV income reports for that member until the forms are signed. Failure to sign within this timeframe will constitute lease non-compliance, and the household\u2019s assistance and/or tenancy may be terminated. Management will provide written notice of this requirement to each household with a 17-year-old member, to remind them to come into the office and sign.`),
  ])

  // ---- RESIDENT ORGANIZATION ----
  const roomName = m('meetingRoom', 'The community room')
  const meetingFee = m('meetingFee', 'at no charge')
  add('resident_org', 'RESIDENT ORGANIZATION', [
    p('Management encourages residents to become a part of the apartment community. Management recognizes that the strength of the community is enhanced by the residents\u2019 participation. This includes input for establishing recreational programs and social activities. Residents have the right to organize. Management will recognize a legitimate resident organization (one that is established by residents, meets regularly, operates democratically, represents all residents, and is independent of management) and will give reasonable consideration to its concerns.'),
    p(`Residents and resident organizers may distribute leaflets, post information on ${m('bulletinBoard', 'the community bulletin board')}, contact other residents, and hold meetings on site without management present and without asking Management\u2019s permission.${v.flag('hasCommunityRoom', true) ? ` ${roomName} is available for resident organization meetings on request ${meetingFee}.` : ''}`),
  ])

  // ---- GRIEVANCE ----
  add('grievance', 'RESIDENT COMPLAINT / GRIEVANCE PROCEDURES', [
    p(`We aim to have a friendly and pleasant community environment. If there is a problem with a neighbor, you are encouraged to try to resolve it by talking with the neighbor if you feel safe doing so, but you are not required to. If that does not work, or if the problem is with an employee or with the condition or operation of the property, please notify the property manager. A complaint should be in writing, signed and dated, and should describe the specific problem and what has happened so far; the office will help you write it if you need assistance. This gives us a record in case further action becomes necessary. The property manager will follow the Resident Complaint Protocol and respond within ${m('complaintDays', 'ten (10)')} business days. If the property manager cannot resolve the issue, you may contact the corporate office. You may also contact the Contract Administrator or HUD\u2019s Multifamily Housing Complaint Line. Management will not retaliate against anyone for making a complaint.`),
  ])

  // ---- RESIDENT INSURANCE ----
  add('insurance', 'RESIDENT INSURANCE', [
    p('Renter\u2019s insurance is optional and is not a condition of your tenancy. The Managing agent/Owner\u2019s coverage specifically excludes damage to your personal belongings. A detailed list of valuables with description, serial numbers, and any other information should be kept separate from other valuable papers. We strongly recommend that you obtain renter\u2019s insurance to protect your belongings and provide liability coverage. Renter\u2019s insurance may be obtained from any local insurance agent for a minimal price.'),
    p('All personal property placed in the premises shall be at the risk of the resident and owner of the personal property. Neither the management company nor the property is responsible for articles left with any employee(s) or contractor(s).'),
  ])

  // ---- RESIDENT SAFETY ----
  const safetyBlocks: HrBlock[] = [
    p('The safety of residents and their property is always a concern of Management. If any suspicious persons or activities are noticed in or around the community, promptly report it to the police and notify management. Residents should always lock windows and doors to ensure that \u201cuninvited\u201d persons cannot gain access. Management will not let anyone into your apartment without your prior written permission, except Management staff and contractors entering as your lease allows (for example, for a repair you requested, an inspection after notice, or an emergency). If solicitors appear on the premises, the office should be advised at once. Management may bar a person from the property, in writing and as state law allows, if that person has engaged in criminal activity on the premises or has seriously or repeatedly violated property rules. This will not be used to bar anyone because of a protected characteristic or to interfere with residents\u2019 right to organize.'),
    p('Residents and guests will not be penalized for calling the police or emergency services, for themselves or for someone else, or because they were the victim of a crime.'),
  ]
  if (v.flag('includeFirearms')) safetyBlocks.push(p(m('firearmsText', 'Firearms, BB guns, air rifles and paintball guns may not be displayed, carried or discharged in common areas or on the grounds, except as state law permits.')))
  safetyBlocks.push(p('Please give Management a current phone number (home, cell and/or work) where you can be reached in an emergency. This information will help us contact you as quickly as possible should the need occur. Please report any changes or corrections in these telephone numbers promptly. You will be given an opportunity to update this information at our Annual Recertification, but you can update it any time you want. Resident telephone numbers and apartment numbers are confidential, and company policy prohibits employees from disclosing that information to other persons.'))
  add('safety', 'RESIDENT SAFETY', safetyBlocks)

  // ---- KEYS, LOCKS, & LOCKOUTS ----
  add('keys', 'KEYS, LOCKS, & LOCKOUTS', [
    p('A key/combination to the front door, your apartment, and mailbox will be supplied to each head of household at move-in. All keys are to be returned to the office upon vacating the apartment. Residents are not permitted to alter locks, install new locks, knockers, or other attachments on any door without prior written consent from Management. If Management approves an added lock, you must give Management a key. If you lose your key and the lock needs to be replaced, you will be charged the fee listed in the Schedule of Charges.'),
    p('Make sure all members of your household have a key and keep the key with them always.'),
    p(`If a lock-out occurs during normal business hours, then, as a courtesy, there will be no charge to the tenant to get access to the unit. To get access to the unit, the resident must provide proof of identification. Members of the household who are under the age of 18 will not be provided access to the unit without the permission of the parent or legal guardian. Parents or guardians are encouraged to make alternative arrangements for their minor child(ren) in the event that they cannot be reached. Family members outside the resident household will be required to provide written permission and proof of identity before being admitted to a resident\u2019s unit. Management reserves the right to revoke this courtesy service if a resident abuses it, i.e., if a lock-out occurs more than ${m('lockoutLimit', 'once in a 7-day period')}. If the courtesy is revoked, the tenant will be charged the lock-out fee listed in the Schedule of Charges.`),
    p('If a lock-out occurs after normal business hours or on the weekend, the resident will be charged the lock-out fee listed in the Schedule of Charges. All lock fees must be paid to the management office by check or money order; no cash will be accepted. Be advised: at no time is it permitted for an employee to demand or accept a personal payment from a resident for unlocking their door. If an employee makes such a request, please report it to management right away.'),
    p('When an after-hours lock-out occurs, the resident will be required to sign a lock-out form before the staff will unlock the unit. This form will show the total amount due for the lock-out, and by signing the form the resident agrees to pay the total amount due within ten days. The resident, or member of the resident household, must provide proof of identification. Family members outside the resident household will be required to provide written permission and proof of identity before being admitted to a resident\u2019s unit.'),
  ])

  // ---- VEHICLES AND PARKING (optional whole section) ----
  if (v.flag('hasParking', true)) {
    const stickerText = v.flag('includeInspectionSticker', true)
      ? 'A vehicle is considered abandoned if its inspection sticker and/or registration is invalid or expired, or if it does not have a license plate.'
      : 'A vehicle is considered abandoned if its registration is invalid or expired, or if it does not have a license plate.'
    const parkingBlocks: HrBlock[] = [
      p(`Please observe speed limit signs on the property. Posted areas have been reserved for fire lanes, mobility-impaired parking, resident parking, etc. Vehicles parked in posted areas or considered abandoned will be towed away at the vehicle owner\u2019s expense, as state and local law allow. ${stickerText} Motorcycles and bicycles are not to be parked in breezeways, on sidewalks or near buildings. Park motorcycles in parking spaces only and bicycles in your apartment or secured in the bicycle rack, where available. Recreational, commercial, or work vehicles are not to be kept on the premises without prior written approval from Management. During the winter months, please remember to park your vehicle so that the bumper does not extend over the sidewalk. Washing of vehicles on the premises is not permitted. Minor maintenance of your vehicle is permitted (checking fluids, replacing a flat tire, replacing light bulbs and using jumper cables). Major maintenance (all items not listed) is prohibited. Vehicles that are inoperable (e.g., having flat tires) are considered immobilized and will be towed at the vehicle owner\u2019s expense after proper notice has been given.`),
      p(`Residents are required to register their vehicles at the office to receive an assigned parking spot if one is available. Residents will only be given a parking spot for ${m('vehiclesPerUnit', 'one (1)')} vehicle per apartment unit.${v.flag('parkingCharged') ? ' A parking charge applies as disclosed by Management and approved by HUD/the Contract Administrator.' : ''} Regular parking spots are limited to residents only, and all visitors are required to park in designated areas or on the street, or they may be towed at the vehicle owner\u2019s expense. A resident with a disability may request an accessible or assigned parking space as a reasonable accommodation.`),
    ]
    add('parking', 'VEHICLES AND PARKING', parkingBlocks)
  }

  // ---- OCCUPANCY ----
  const occBlocks: HrBlock[] = [
    p('Only the person(s) listed on the lease and your most recent HUD-50059 certification are considered members of the household and are allowed to live in the apartment. A household member who moves out must be reported to Management immediately, and no one may move in without Management\u2019s prior written approval (see Certification).'),
    p(`Any visit with an anticipated duration of more than ${m('guestDays', 'fourteen (14)')} days in a 12-month period must have prior written consent from Management. A guest who stays longer without approval may be considered an unauthorized occupant. Management will consider exceptions, including as a reasonable accommodation (for example, for a caregiver).`),
  ]
  if (v.flag('includeHomeBusiness', true)) occBlocks.push(p('Small home-based work that does not bring customer traffic, noise, signs or parking problems (for example, computer work or occasional babysitting) is permitted. Any other business use of the apartment requires Management\u2019s written approval.'))
  add('occupancy', 'OCCUPANCY', occBlocks)

  // ---- VAWA ----
  add('vawa', 'VIOLENCE AGAINST WOMEN ACT (VAWA)', [
    p('VAWA protections apply to applicants for and residents of this property. Management will support or assist victims of domestic violence, dating violence, sexual assault, or stalking, and will protect victims, as well as members of their family, from being denied housing or from losing their HUD-assisted housing as a consequence of domestic violence, dating violence, sexual assault, or stalking. Criminal activity directly related to that abuse, by a household member or guest, is not by itself grounds to terminate the victim\u2019s tenancy or assistance. Management may bifurcate a lease in order to evict, remove, or terminate the assistance of the offender while allowing the victim, who is a tenant or lawful occupant, to remain in the unit. The Notice of Occupancy Rights under the Violence Against Women Act (HUD-5380) and the certification form (HUD-5382) will be provided to you at move-in and with any notice of eviction or termination of assistance, and are available anytime in the office. Information you provide about the abuse will be kept confidential. This property also has an Emergency Transfer Plan, based on HUD\u2019s model plan (form HUD-5381), that is available in the office. VAWA does not prevent Management from evicting a tenant for lease violations that are not based on the abuse, as long as the victim is not held to a stricter standard than other tenants.'),
  ])

  // ---- EXTENDED ABSENCE ----
  add('absence', 'EXTENDED ABSENCE', [
    p(`It is the Tenant\u2019s responsibility to notify Management in writing of any absence from the unit expected to last longer than ${m('absenceNoticeDays', 'thirty (30)')} consecutive days. An Extended Absence is defined as being absent from the unit for longer than 60 consecutive days, or for longer than 180 consecutive days for medical reasons. During any absence, rent must continue to be paid on time. Management may approve a longer absence for extenuating circumstances, including as a reasonable accommodation for a person with a disability, if you ask in writing and provide verification. An Extended Absence that Management has not approved will be considered a violation of the Lease Agreement and may result in termination of tenancy, in accordance with the lease and state law.`),
  ])

  // ---- ABANDONMENT ----
  add('abandonment', 'ABANDONMENT', [
    p(`A unit will be considered abandoned when the tenant appears to have moved out, has not paid the rent due, and has not acknowledged or responded to Management\u2019s notices about the overdue rent. Before treating a unit as abandoned, Management will try to contact the tenant ${m('abandonmentContact', 'by phone, by mail to the unit, and through any emergency contact listed on form HUD-92006')}.`),
    p('In this case, legal action may be taken, as state law allows, to regain possession of the unit, in addition to collection of the overdue rental payment(s).'),
    p('A termination notice will be sent to the tenant in accordance with the requirements of the Lease Agreement and state and local laws.'),
    p('If judgment against the tenant is received and there has been no contact with the tenant, action will be taken to remove any possessions the tenant has left in the unit. These actions will be in accordance with state and local laws.'),
  ])

  // ---- REMAINING FAMILY MEMBER ----
  const rfmBullets = [
    'The individual must be a party to the Lease when the family member leaves the unit.',
    'The individual must be of legal contract age under state law.',
  ]
  if (NO_FEE_PROGRAMS.includes(v.program) || v.program === 'section202_8') {
    rfmBullets.push('The individual must be eligible for the specific program of the project occupied (Section 202/8, 202 PAC, 202 PRAC and 811 PRAC properties only).')
  }
  add('remaining_family', 'REMAINING FAMILY MEMBER', [
    p('To qualify as a \u201cremaining family member\u201d when the head of household leaves the unit (for reasons other than death), the following criteria must be met:'),
    ul(rfmBullets),
    p('If the family member who left the unit has died, the remaining member(s) must meet only the first two criteria. Subsidy, however, will be determined by the income of the remaining member.'),
    p('A live-in aide can never qualify as a remaining family member, even if they are related to the head of household.'),
  ])

  // ---- RESIDENT LIABILITY ----
  add('liability', 'RESIDENT LIABILITY', [
    p('Heads of household shall be responsible for the conduct and actions of household members and their guests and will be liable for their actions. To ensure their safety, we ask each household\u2019s help in explaining these guidelines to all members. Residents or their guests found damaging or vandalizing any part of the grounds, common areas, and/or apartments will be billed for the actual, reasonable cost of repair.'),
    p('For the safety of everyone, hallways, stairways, entrances, laundry rooms and parking lots may not be used for games, sports, or gatherings that block passage or create a hazard. Do not tamper with equipment on or near the building (for example, electrical boxes, gas meters or air-conditioning units).'),
    p(`Please keep noise from televisions, music, instruments and gatherings at a level that does not disturb your neighbors, especially between ${m('quietStart', '10:00 PM')} and ${m('quietEnd', '8:00 AM')}.`),
  ])

  // ---- SMOKING ----
  const smokingBlocks: HrBlock[] = []
  if (v.smoking === 'smoke_free_property') {
    smokingBlocks.push(p('This is a smoke-free property. Smoking is prohibited everywhere on the property, including inside all apartments, all common and enclosed areas, and anywhere on the grounds. \u201cSmoking\u201d includes cigarettes, cigars, pipes, hookahs, electronic cigarettes/vaping, and marijuana.'))
  } else if (v.smoking === 'smoke_free_building') {
    smokingBlocks.push(p(`This is a smoke-free building. Smoking is prohibited inside all apartments and in all common and enclosed areas. Smoking is permitted only in the posted outdoor smoking area${m('outdoorSmokingArea') ? ` (${m('outdoorSmokingArea')})` : ''}. \u201cSmoking\u201d includes cigarettes, cigars, pipes, hookahs, electronic cigarettes/vaping, and marijuana.`))
  } else {
    smokingBlocks.push(p('There is absolutely no smoking in any common areas of the building. This includes, but is not limited to, entrances, hallways and laundry rooms. \u201cSmoking\u201d includes cigarettes, cigars, pipes, hookahs, electronic cigarettes/vaping, and marijuana.'))
  }
  add('smoking', 'SMOKING', smokingBlocks)

  // ---- PET POLICY ----
  const petBlocks: HrBlock[] = []
  if (v.petPolicy === 'no_pets') {
    petBlocks.push(p('This is a no-pet property. Pets are not permitted. A resident who brings an unauthorized pet onto the property will be required to remove it, and continued violations may result in termination of tenancy, in accordance with the lease and state law.'))
  } else {
    const depUp = m('petDepositUpfront', '$50'), depMo = m('petDepositMonthly', '$10'), depMax = m('petDepositMax', '$300')
    petBlocks.push(p('We allow common household animals, including dogs and cats. We also allow small birds such as finches, parakeets and canaries; caged hamsters, gerbils and mice; and small turtles and tropical fish. If you choose to have one of these pets, we require that it be cared for in a responsible manner. A tenant must register the pet and sign the Pet Rules before bringing the pet onto the property.'))
    petBlocks.push(p(`For cats and dogs, a refundable pet deposit is required: ${depUp} when the pet is brought onto the property, then ${depMo} a month until the deposit reaches ${depMax}. You may pay the balance sooner if you wish. The unused portion of the deposit will be refunded after you move out or no longer keep the pet.${v.occupancy === 'family' ? ' (At this family property, confirm the pet deposit with your Contract Administrator; HUD lists pet deposits for elderly/disabled housing, so a family-property deposit is treated as an \u201cother charge\u201d needing HUD/CA approval.)' : ''}`))
    petBlocks.push(p('We do not allow exotic animals. This includes, but is not limited to, animals such as boa constrictors, ferrets and spiders.'))
    petBlocks.push(p('Pet rule violations will be handled under the Pet Rules, which provide written notice and an opportunity to correct the violation or meet with Management. An animal that is not permitted must be removed, and continued violations may result in termination of tenancy. Having an animal that is not permitted is unkind to the animal and unfair to your neighbors.'))
  }
  // Assistance-animal paragraph is always kept (even at no-pet properties).
  petBlocks.push(p('Assistance animals are not pets. A resident with a disability may request an assistance animal as a reasonable accommodation (see Reasonable Accommodations below). Pet rules on type, size and number, and pet deposits and fees, do not apply to an approved assistance animal, but the resident is responsible for the animal\u2019s care and for any damage it causes.'))
  if (v.petPolicy !== 'no_pets') petBlocks.push(p('The full Pet Rules are attached to your lease. Please read them carefully for our pet rules and registration.'))
  add('pets', 'PET POLICY', petBlocks)

  // ---- AMENITIES ----
  const amenityBlocks: HrBlock[] = [
    p('All facilities are provided for your pleasure and use. Management reserves the right to close these facilities for maintenance and cleaning. The use of all facilities is at your own risk.'),
    p('Laundry equipment is owned and operated by a commercial company who is responsible for repairs and maintenance of the laundry equipment. If a machine malfunctions, please contact the vendor listed on the machine. Please identify the machine and the problem you are having. Any additional problems should be reported to Management.'),
    p(`Use of the laundry machines is only for the residents of ${v.name}. The laundry room is open ${m('laundryHours', '24 hours a day, 7 days a week')}. No smoking is permitted in the laundry room.`),
    p('For your protection and operational convenience, refrain from placing plastic items in the dryers as they may ignite. Do not overload machines.'),
    p('Please follow posted operating instructions carefully. Never leave clothes unattended. Management is not liable for lost or stolen items. The laundry facilities are for your convenience; please treat them with care. Keep the laundry room clean. Wipe off machines after use and place empty containers in the trash receptacles.'),
  ]
  if (v.flag('includeChildFacilitySupervision')) amenityBlocks.push(p('For safety, children under 12 must be accompanied by an adult when using the laundry room, fitness room or playground.'))
  add('amenities', 'AMENITIES', amenityBlocks)

  // ---- COMMUNITY APPEARANCE ----
  add('community_appearance', 'COMMUNITY APPEARANCE', [
    p('Please help us ensure that the appearance of our community reflects only the best. We are proud of our community, and we encourage this pride of community in our residents. Clutter and debris are unsightly in the hallways, elevators, stairs, lawns and windows. Laundry may not be hung from balconies, patios or windows. Littering the grounds is forbidden and a violation of your lease. No yard sales or porch sales are allowed without prior written approval from Management.'),
  ])

  // ---- CARE OF YOUR HOME ----
  const careBlocks: HrBlock[] = [
    p('Management requires residents to maintain a safe, sanitary, damage-free apartment. Your apartment has been cleaned and maintenance has been performed prior to your occupancy. Management will perform a move-in inspection with the resident to ensure the apartment is in proper condition. You and Management will both sign the move-in inspection report, which notes any problems found; it is attached to your lease and you will receive a copy.'),
    p('When decorating, use removable damage-free hangers (e.g., 3M Command strips) or small nails for pictures; do not use large nails or make excessive holes in the walls. Mirror tile, contact paper, wallpaper, etc. with adhesive backings are not permitted to be applied to walls, ceilings, floor surfaces or cabinets. Interior painting can only be done by Management. Do not make any alterations in the apartment without prior written consent from Management. Requests for disability-related modifications will be handled under the Reasonable Accommodations section below.'),
    p('Keep walls and woodwork free from dirty handprints, ink, crayons, stickers and holes. Carpet, vinyl, tile and baseboards are to be kept clean at all times. Vacuum carpet frequently. Beverage and food spots can be removed with cold water and a mild soap. Clean vinyl or tile thoroughly before waxing. Keep floors free from clutter, toys, clothes, etc.'),
    p('The lavatory, vanity, tub, tub tile and surrounds, commode and fixtures are to be kept free from mildew, black rings, dirt, soap and grease buildup. Keep the shower curtain closed and inside the tub while the shower is in use. Do not allow excess water on the floor. If it leaks downstairs, you will be responsible for the water damage. Report any water leaks, running or hard-to-flush toilets to Management immediately.'),
    p(`Windows, window glass, blinds, drapes, screens and locks are to be kept clean and free from damage. Drapes, blinds or shades have been installed for your convenience. If you want to install your own, please obtain written consent from Management.${v.flag('curtainBackingsWhite', true) ? ' Curtain backings must be white.' : ''} Foil, signs, wires, aerials, stickers, etc. are not permitted. No articles of any description shall be hung from the windows or door or placed on the windowsills. Nothing shall be thrown from the window or swept/thrown out the doors of any apartment.`),
    p('Substances that may leave stains should be wiped up promptly from countertops; hot pads should be used to protect the surface from burns. Do not use a sharp knife to cut items directly on your countertops. Uncovered food or dirty dishes are not to be left on countertops. Do not abuse cabinets and drawers.'),
    p('Clean burned food and grease from under burners, oven and range top. All burners and the oven are to be in operating order at all times. If they are not working, notify the Management office. Keep the range hood and range hood filter clean and free from grease. Clean the floor under the range at least every six (6) months. When requested, maintenance will assist in moving the range.'),
    p('Keep refrigerator interiors and exteriors clean. Never cover your refrigerator shelves with waxed paper or foil, as this blocks air circulation. The interior should be free from spoiled food and odors. Clean the rubber door gasket weekly with mild soap and water. Clean the floor under the refrigerator every six (6) months.'),
    p('When ice accumulates beyond \u00bd inch thick, it is time to defrost your refrigerator. Do not use a sharp object or chop away at the ice. You can speed up defrosting a little by using pans of hot water.'),
    p('The back coils of the refrigerator should be cleaned monthly to be kept free of excessive dirt and dust. Dirty coils can cause the refrigerator to overheat and run continuously, causing the compressor to stop working and causing excessive electric bills. When requested, maintenance will assist in moving the refrigerator.'),
    p('Wipe sinks and fixtures each time they are used. Do not pour grease down the drain or anywhere else. Food and dirty dishes are not to be left in the sink, as this constitutes a possible health hazard and can cause pest problems.'),
    p('No washers, dryers or dishwashers are allowed unless the apartment is so equipped; portable washers, dryers or dishwashers are prohibited.'),
    p(`Remove trash from your apartment when the container is full. Do not leave discarded food in the trash as it can cause an odor and attract pests. Remove trash regularly and put it directly in the dumpster or garbage chute. ${m('trashArrangement', 'Trash containers are located in the parking lot. Chutes are located on each floor.')} If the dumpster is full or the chute backed up, do not put the garbage into it \u2014 please inform the super right away. Please do not send small children to the dumpster; they cannot reach the opening. It is your responsibility to take all cartons, packing materials, trash, etc. to the dumpster. Do not place furniture, mattresses or very large items in the dumpster area.${v.flag('includeRecyclables', true) ? ' Recyclables must be separated and placed in the recycling containers.' : ''}`),
    p('Make sure all air-conditioning/heating vents in each room are open. Do not leave doors or windows open when equipment is in use. Once you turn the unit off, wait at least fifteen (15) minutes before restarting. Keep furniture and other large items away from return air vents. Clean vents as needed.'),
  ]
  if (v.flag('includeWaterbeds', true)) careBlocks.push(p('Waterbeds are not permitted without approval and might require proof of insurance.'))
  careBlocks.push(p('All light bulbs are furnished when you move in. Replacements will be the resident\u2019s responsibility.'))
  if (v.flag('includeGrills', true)) careBlocks.push(p('No barbecue grills may be used anywhere on the property.'))
  add('care_of_home', 'CARE OF YOUR HOME', careBlocks)

  // ---- PEST CONTROL ----
  add('pest', 'PEST CONTROL', [
    p('Management provides pest control services. Each unit is inspected and treated according to a set schedule. Notice will be provided before your unit is inspected and treated. If you refuse access to your apartment for this service, you will receive a written infraction notice. Repeated refusals may be treated as material noncompliance with your lease and may lead to termination of tenancy, in accordance with the lease and state law.'),
    p('Pest control treatment is provided at no cost to you. You may be charged only if an infestation was caused by your household\u2019s carelessness or neglect, under the damages section of your lease. If you need help preparing your apartment for treatment because of age or disability, please tell the office.'),
    p('Any tenant who wants their apartment treated at a time other than their scheduled time should inform the office. There is no shame in having an apartment treated, as this is a routine part of living in an apartment building and does not reflect on the personal hygiene of the occupant. All exterminator requests will be kept confidential, and the exterminator visit will be kept as discreet as possible.'),
    p('We ask your cooperation in not leaving any open food, dirty dishes, or trash in your apartment to attract pests.'),
    p('Bed Bug Infestation: Please report any sign of bed bugs to the office right away. In the event of a bed bug infestation, extra care must be taken to follow all instructions from the office and exterminator (including all treatment prep) to treat the problem right away and prevent it from spreading to other rooms and apartments. Do not move infested furniture out of the apartment or spray for bed bugs on your own. Doing so will only spread the bed bugs; only a trained exterminator should deal with them.'),
  ])

  // ---- UTILITIES ----
  const utilBlocks: HrBlock[] = [
    p('Residents who pay for their own utilities are responsible for continuous service to the apartment. Written proof that utility arrangements have been made must be presented to Management before move-in. Utility service must not be interrupted at any time during your residency. Utility cutoff from a resident\u2019s apartment is a hazardous act and may result in termination of the Lease Agreement. If you receive a shutoff notice, contact the utility company and the office right away.'),
    p('In addition, Management must submit a utility analysis to HUD to determine the average cost of utilities, which is then used to set the utility allowance. Residents must supply proof of 12 months of utility costs (i.e., utility bills) to Management upon request. Alternatively, they may sign a waiver allowing the utility company to provide Management with the data.'),
  ]
  if (m('utilityAllowance')) utilBlocks.push(p(`${m('utilityAllowance')} (Any excess-utility or appliance charge must be HUD/Contract Administrator-approved and listed on the Schedule of Charges.)`))
  add('utilities', 'UTILITIES', utilBlocks)

  // ---- ENERGY CONSERVATION ----
  add('energy', 'ENERGY CONSERVATION', [
    p('Conserving energy saves dollars for you and the entire community. We ask you and your family to observe the following energy-saving guidelines:'),
    ul([
      'Report dripping faucets before they become big leaks.',
      'Report running toilets right away.',
      'Report broken, cracked, or fogged windows right away.',
      'Report broken refrigerator gaskets right away.',
      'Turn off lights and appliances when not in use.',
      'Use energy-efficient (LED) bulbs.',
      'Keep thermostats at 78 degrees or above in the summer and 68 degrees or below in the winter, if your health allows.',
      'Keep windows and doors closed when the air conditioning or heat is on.',
      'Keep vents clean.',
      'Clean/vacuum dust from your appliance\u2019s fans.',
      'Close drapes or shades to keep out sun or cold.',
      'Defrost the refrigerator/freezer as needed; keep the refrigerator/freezer closed as much as possible.',
      'Do not install additional appliances such as freezers or extra refrigerators without prior written approval from the office.',
      'Use cold water when possible (e.g., for washing clothes) and conserve hot water.',
      'Do not wash vehicles on premises.',
    ]),
  ])

  // ---- FIRE PROTECTION ----
  const fireDontItems = [
    'Smoke carelessly; be sure all smoking materials are completely extinguished and ashes are disposed of properly.',
    'Leave any cooking unattended or allow grease to accumulate in cooking areas.',
    'Allow matches or lighters to be played with.',
    'Leave an iron on unattended.',
    'Overload wall plugs or extension cords.',
    'Store or use fireworks.',
    'Store anything in boiler or furnace areas (heater closets).',
    'Use your oven as a heating source.',
    'Block exits, hallways, stairways or fire escapes, or prop open fire doors.',
  ]
  if (v.flag('includeFireRatedDoor', true)) fireDontItems.push('Alter or put holes in your apartment\u2019s fire-rated entry door, including nails, tacks, unauthorized locks or door sweeps.')
  if (v.flag('includeSpaceHeaters', true)) fireDontItems.push('Use portable space heaters, except UL-listed electric heaters approved by Management.')
  add('fire', 'FIRE PROTECTION', [
    p(`Smoke alarms, carbon monoxide alarms (where required)${v.flag('includeRangeHoodCanisters') ? ', and range hood fire-suppression canisters' : ''} are provided as a measure of safety and protection. Residents are responsible for notifying Management when a range hood extinguisher or fire extinguisher activates, or when a smoke or carbon monoxide alarm is not working. If reported, Management will replace the extinguisher or alarm. If Management discovers unreported discharges, or damage to fire-prevention equipment, a charge may be assessed against the resident for replacement. Never remove the batteries from, disconnect, or cover a smoke or carbon monoxide alarm. Do not remove or tamper with any fire-protection equipment! All removal or tampering charges will be assessed directly back to residents.`),
    p('Absolutely do not:'),
    ul(fireDontItems),
    p('Fire or fire-related damage to an apartment or building caused by a resident, resident\u2019s family, or a visitor is cause for immediate action up to and including lease termination. The resident will be responsible for all repairs to the Owner\u2019s property.'),
  ])

  // ---- APARTMENT INSPECTIONS ----
  add('inspections', 'APARTMENT INSPECTIONS', [
    p(`Management will perform apartment inspections ${m('inspectionFrequency', 'annually')} to identify needed maintenance, safety or fire hazards, and poor housekeeping. Written notice will be provided at least ${m('inspectionNotice', '48 hours')} before your unit is inspected.`),
    p('Maintenance staff will correct maintenance, safety and fire-hazard items as soon as possible. Resident damage will be corrected and billed to the resident in accordance with the Schedule of Charges.'),
    p('When unsanitary or unsafe conditions affecting the health and safety of the resident and their neighbors are discovered, an infraction notice will be issued to the resident, and a re-inspection date will be established. If the unsanitary or unsafe condition is not corrected, appropriate action will be taken, up to and including termination of the Lease.'),
    p('HUD conducts physical inspections of the property (NSPIRE inspections) every one to three years. Before this inspection, notice will be provided with the date of the inspection and that your unit might be chosen for inspection. If you are not home, staff will let the inspector into your apartment.'),
  ])

  // ---- MOLD ----
  add('mold', 'NOTICE TO REPORT PRESENCE OF MOLD', [
    p('Resident must use the resident\u2019s best efforts to prevent any conditions in their residence, such as excessive moisture, that could create an environment conducive to mold growth. If such conditions develop, or if you see mold or a water leak, you must notify Management within twenty-four (24) hours, regardless of the cause. A written report is preferred; the office will help if you need assistance.'),
    p('In the event Management provides notice to the resident of its intention to take action within the residence regarding any condition conducive to mold growth, potential mold growth or mold, the resident must provide access to the residence at the time stated in the notice to permit Management to take such action.'),
    p(`If Management determines that the resident should temporarily vacate the apartment during mold or moisture remediation, Management will relocate the resident, at Management\u2019s expense, to another unit within the community${v.flag('moldComparableHousing') ? ' or to comparable temporary housing' : ''} for the time needed to complete the remediation. The resident\u2019s lease and assistance will continue during the relocation. If no suitable temporary housing is available, the resident may choose to end the lease without penalty.`),
    p('In the event the resident (1) fails to prevent conditions conducive to mold growth, (2) fails to notify Management within twenty-four hours of such conditions or of any actual or potential mold problem, (3) refuses to allow Management access for mold or moisture remediation, (4) refuses to relocate in accordance with these rules, or (5) otherwise interferes with Management\u2019s remediation efforts, then Management shall not be responsible for the consequences of such conduct that leads to or exacerbates mold growth. Any such failure or refusal is a violation of the lease and may result in action up to and including termination of tenancy, in accordance with the lease and state law.'),
  ])

  // ---- VACATING ----
  add('vacating', 'VACATING THE APARTMENT', [
    p('Before vacating, please be aware of the following to assure the return of your security deposit:'),
    ul([
      `You must provide Management with a written thirty (30) day notice of intent to vacate. Rent must be paid through the thirty (30) days. ${m('noticeStart', 'The 30 days begin on the date Management receives your notice.')}`,
      'You must fulfill all terms and conditions of your Lease Agreement, and all charges must be paid in full.',
      'You must make sure that your certifications are up to date. You must complete your annual recertification if the move-out date is after your annual recertification date, even if only by one day. If you do not, you may be charged the HUD-approved market rent from your recertification date.',
      'The apartment must be left clean, unaltered, and free from damage beyond normal wear and tear.',
      `Give Management your forwarding address in writing. Management will inspect the apartment after you move out (you may ask to be present) and will refund your security deposit, minus any lawful charges and with an itemized list of those charges, within 30 days after you move out${v.flag('depositStateLaw') ? ' or sooner if state law requires' : ''}.`,
      'You are not considered officially vacated until all keys are returned to the office. You will be charged rent for each day you keep the keys in your possession as if the apartment were still occupied.',
    ]),
  ])

  // ---- REASONABLE ACCOMMODATIONS & EQUAL OPPORTUNITY ----
  add('accommodations', 'REASONABLE ACCOMMODATIONS & EQUAL OPPORTUNITY', [
    p(`Management does not discriminate on the basis of race, color, religion, sex, national origin, disability, familial status or age${v.flag('protectedStateLocal', true) ? ', or any other characteristic protected by state or local law' : ''}, and applies these House Rules equally to all residents.`),
    p(`If you or a member of your household has a disability, you may ask for a change in any of these rules, or in our policies, practices or services, or for a physical change to your apartment or the common areas, that you need because of the disability. You may make a request orally or in writing to the office or to our Section 504 Coordinator, ${m('coordinatorContact', '[name and phone number]')} (TTY: 711). We will respond in writing within ${m('accommodationResponseDays', '____')} days. These House Rules are available in large print or another accessible format on request.`),
  ])

  // ---- CHANGES TO HOUSE RULES ----
  add('changes', 'CHANGES TO HOUSE RULES', [
    p('Everyone is expected to follow these House Rules, as well as any additional published rules that Management may deem necessary to ensure the safety and wellbeing of all residents. Management may change these House Rules or adopt new rules that are reasonably related to the safety, care and cleanliness of the building or the safety, comfort and convenience of residents. You will receive written notice of any new or changed rule at least 30 days before it is enforced. A violation of these House Rules is a violation of your lease. Management will give you a written infraction notice for each violation. A serious violation, or repeated violations that disrupt the community, affect anyone\u2019s health or safety, interfere with management, or have an adverse financial effect on the property, may be grounds for termination of tenancy in accordance with your lease, HUD regulations (24 CFR part 247) and state law.'),
  ])

  // Apply overrides + append property-specific custom items.
  const overrides = s.overrides || {}
  const custom = s.customItems || []
  return sections.map(sec => {
    let blocks = sec.blocks
    const ov = overrides[sec.id]
    if (ov && ov.trim()) {
      blocks = ov.split(/\n{2,}/).map(t => t.trim()).filter(Boolean).map(t => p(t))
    }
    const extra = custom.filter(c => c.sectionId === sec.id && c.text?.trim()).map(c => p(c.text.trim()))
    return { ...sec, blocks: [...blocks, ...extra] }
  })
}

// Plain-text rendering of one section (used to prefill the override editor).
export function hrSectionText(sectionId: string, s: HouseRulesSettings, property: any): string {
  const withoutOverride: HouseRulesSettings = { ...s, overrides: { ...(s.overrides || {}), [sectionId]: '' } }
  const sec = composeHouseRules(withoutOverride, property).find(x => x.id === sectionId)
  if (!sec) return ''
  const lines: string[] = []
  for (const b of sec.blocks) {
    if (b.k === 'p' || b.k === 'h') lines.push(b.text || '')
    else if (b.k === 'ul') for (const it of b.items || []) lines.push('- ' + it)
  }
  return lines.join('\n\n')
}
