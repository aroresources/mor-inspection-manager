// Shared "Property Info" that the document generators (TSP, House Rules, EIV)
// inherit from. Entered once on the Overview tab (properties table columns) and
// used as the default for each generator; a generator may still override.

export const OCCUPANCY_OPTIONS = [
  { id: 'family', label: 'Family' },
  { id: 'elderly', label: 'Elderly' },
  { id: 'elderly_disabled', label: 'Elderly and/or disabled' },
]
export const PROGRAM_OPTIONS = [
  { id: 'section8', label: 'Project-based Section 8' },
  { id: 'section202_8', label: 'Section 202/8' },
  { id: 'pac_prac', label: 'Section 202 PAC / 202 PRAC' },
  { id: 'section811_prac', label: 'Section 811 PRAC' },
  { id: 'section236', label: 'Section 236' },
  { id: 'other', label: 'Other' },
]

export const occupancyLabel = (id?: string) => OCCUPANCY_OPTIONS.find(o => o.id === id)?.label || ''
export const programLabel = (id?: string) => PROGRAM_OPTIONS.find(o => o.id === id)?.label || ''

export interface PropertyProfile {
  occupancy: string
  program: string
  state: string
  phone: string
  hapContractNo: string
  numUnits: string
  managingAgent: string
  effectiveDate: string
}

// Pull the shared profile off a property record (empty strings when unset).
export function propertyProfile(property: any): PropertyProfile {
  const P = property || {}
  return {
    occupancy: P.occupancy_type || '',
    program: P.program_type || '',
    state: P.state || '',
    phone: P.phone || '',
    hapContractNo: P.hap_contract_no || '',
    numUnits: P.num_units || '',
    managingAgent: P.managing_agent || '',
    effectiveDate: P.doc_effective_date || '',
  }
}

// TSP's program enum folds 811 PRAC into the PAC/PRAC bucket.
export function toTspProgram(program?: string): string {
  if (program === 'section811_prac') return 'pac_prac'
  return program || ''
}
