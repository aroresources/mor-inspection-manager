'use client'
import { useEffect, useState } from 'react'
import { supabase } from '../../../lib/supabase'
import { useToast } from '../../components/ToastProvider'
import { saveAs } from 'file-saver'
import { addGeneratedToBinder } from '../../../lib/binder'
import { Document, Packer, Paragraph, TextRun, AlignmentType, BorderStyle } from 'docx'
import { Button, Icon } from '../../components/ui'
import {
  composeHouseRules, hrSectionText, resolveHr, HR_SECTION_LIST,
  type HouseRulesSettings, type HrOccupancy, type HrProgram, type HrSmoking, type HrPetPolicy,
} from '../../../lib/houseRulesTemplate'
import { occupancyLabel, programLabel } from '../../../lib/propertyProfile'

const esc = (x: any) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const uid = () => { try { if (typeof crypto !== 'undefined' && (crypto as any).randomUUID) return (crypto as any).randomUUID() } catch {} return `${Date.now()}-${Math.random().toString(36).slice(2, 7)}` }

const OCCUPANCIES: { id: HrOccupancy; label: string }[] = [
  { id: 'family', label: 'Family' },
  { id: 'elderly_disabled', label: 'Elderly and/or disabled' },
]
const PROGRAMS: { id: HrProgram; label: string }[] = [
  { id: 'section8', label: 'Project-based Section 8' },
  { id: 'section202_8', label: 'Section 202/8' },
  { id: 'pac_prac', label: 'Section 202 PAC / 202 PRAC' },
  { id: 'section811_prac', label: 'Section 811 PRAC' },
  { id: 'section236', label: 'Section 236' },
  { id: 'other', label: 'Other' },
]
const SMOKING: { id: HrSmoking; label: string }[] = [
  { id: 'common_areas', label: 'No smoking in common areas only' },
  { id: 'smoke_free_building', label: 'Smoke-free building (outdoor area allowed)' },
  { id: 'smoke_free_property', label: 'Smoke-free property (everywhere)' },
]

export default function HouseRulesDocument({ propertyId, property, morId, onDirtyChange }: any) {
  const { toast } = useToast()
  const [binding, setBinding] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [s, setS] = useState<HouseRulesSettings>({})
  const [saved, setSaved] = useState<HouseRulesSettings>({})
  const [editSection, setEditSection] = useState('')
  const [overrideDraft, setOverrideDraft] = useState('')

  useEffect(() => { load() }, [propertyId])

  const load = async () => {
    setLoading(true)
    const { data } = await supabase.from('property_doc_settings')
      .select('*').eq('property_id', propertyId).eq('doc_type', 'house_rules').maybeSingle()
    // No occupancy/program here — leave them unset so a new document inherits
    // from the property's Document defaults until the user overrides.
    const loaded: HouseRulesSettings = (data?.settings as HouseRulesSettings) || {
      merge: {}, flags: {}, choices: {},
    }
    if (!loaded.merge) loaded.merge = {}
    setS(loaded); setSaved(loaded); setLoading(false)
  }

  const dirty = JSON.stringify(s) !== JSON.stringify(saved)
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty])
  useEffect(() => () => onDirtyChange?.(false), [])
  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => { if (dirty) { e.preventDefault(); e.returnValue = '' } }
    window.addEventListener('beforeunload', h)
    return () => window.removeEventListener('beforeunload', h)
  }, [dirty])

  const save = async () => {
    setSaving(true)
    const { error } = await supabase.from('property_doc_settings').upsert(
      { property_id: propertyId, doc_type: 'house_rules', settings: s, updated_at: new Date().toISOString() },
      { onConflict: 'property_id,doc_type' })
    setSaving(false)
    if (error) { toast('Could not save. (' + error.message + ')', 'error'); return }
    setSaved(s); toast('Saved.', 'success')
  }
  const discard = () => setS(saved)

  // mutators (synchronous local state — no network await, so typing never lags)
  const m = (k: string) => s.merge?.[k] || ''
  const setMerge = (k: string, v: string) => setS(p => ({ ...p, merge: { ...(p.merge || {}), [k]: v } }))
  const fl = (k: string, d = false) => (s.flags?.[k] === undefined ? d : !!s.flags![k])
  const setFlag = (k: string, v: boolean) => setS(p => ({ ...p, flags: { ...(p.flags || {}), [k]: v } }))
  const setChoice = (k: string, v: string) => setS(p => ({ ...p, choices: { ...(p.choices || {}), [k]: v } }))

  // section overrides
  const openEdit = (id: string) => { setEditSection(id); setOverrideDraft(s.overrides?.[id] ?? hrSectionText(id, s, property)) }
  const saveEdit = () => { setS(p => ({ ...p, overrides: { ...(p.overrides || {}), [editSection]: overrideDraft } })); setEditSection('') }
  const clearOverride = (id: string) => setS(p => { const n = { ...(p.overrides || {}) }; delete n[id]; return { ...p, overrides: n } })

  // property-specific items
  const customItems = s.customItems || []
  const setCustom = (next: any[]) => setS(p => ({ ...p, customItems: next }))
  const addCustom = () => setCustom([...customItems, { id: uid(), sectionId: HR_SECTION_LIST[0].id, text: '' }])
  const updateCustom = (id: string, patch: any) => setCustom(customItems.map(c => c.id === id ? { ...c, ...patch } : c))
  const removeCustom = (id: string) => setCustom(customItems.filter(c => c.id !== id))

  // ---- header content shared by Word + PDF --------------------------------
  const v = resolveHr(s, property)
  const sigCount = Math.max(1, parseInt(m('numAdultSignatures') || '2', 10) || 2)
  const effectiveDate = m('effectiveDate') || property?.doc_effective_date || '[__/__/____]'
  const programName = PROGRAMS.find(x => x.id === v.program)?.label || ''
  const incorporationText = `These house rules are incorporated into the lease executed or renewed this day between the managing agent and the resident. By signing below, each adult household member acknowledges receiving a copy of these House Rules. Effective date: ${effectiveDate}.`

  // ---- PDF (print window) -------------------------------------------------
  const generatePDF = () => {
    const secs = composeHouseRules(s, property)
    const w = window.open('', '_blank')
    if (!w) { toast('Please allow pop-ups to print.', 'warning'); return }
    let body = `<h1>House Rules</h1>`
    body += `<p class="sub">${esc(v.name)}</p>`
    if (v.address) body += `<p class="addr">${esc(v.address)}</p>`
    if (v.officePhone) body += `<p class="addr">${esc(v.officePhone)}</p>`
    body += `<hr>`
    body += `<p class="incorp">${esc(incorporationText)}</p>`
    body += `<table class="sig"><tbody>`
    for (let i = 0; i < sigCount; i++) body += `<tr><td class="line">&nbsp;</td><td class="lbl">Resident</td><td class="line short">&nbsp;</td><td class="lbl">Date</td></tr>`
    body += `<tr><td class="line">&nbsp;</td><td class="lbl">Management</td><td class="line short">&nbsp;</td><td class="lbl">Date</td></tr>`
    body += `</tbody></table>`
    body += `<p class="welcome">Welcome to ${esc(v.name)}${programName ? ` — a ${esc(programName)} property` : ''}.</p>`
    for (const sec of secs) {
      body += `<h2>${esc(sec.title)}</h2>`
      for (const b of sec.blocks) {
        if (b.k === 'h') body += `<h3>${esc(b.text)}</h3>`
        else if (b.k === 'p') body += `<p>${esc(b.text)}</p>`
        else if (b.k === 'ul') { body += `<ul>`; for (const it of b.items || []) body += `<li>${esc(it)}</li>`; body += `</ul>` }
      }
    }
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>House Rules${v.name ? ' — ' + esc(v.name) : ''}</title><style>
      *{box-sizing:border-box;}
      @page{margin:20mm;}
      body{font-family:'Georgia','Times New Roman',serif;color:#1e1b4b;line-height:1.5;font-size:12px;max-width:7.5in;margin:0 auto;padding:16px;}
      h1{font-size:26px;text-align:center;color:#1e1b4b;margin:0 0 2px;}
      .sub{text-align:center;color:#4338ca;font-weight:600;margin:0;font-family:ui-sans-serif,'Segoe UI',Arial,sans-serif;}
      .addr{text-align:center;color:#6b7280;margin:0;font-size:11px;font-family:ui-sans-serif,'Segoe UI',Arial,sans-serif;}
      hr{border:none;border-top:2px solid #312e81;margin:12px 0 14px;}
      .incorp{text-align:justify;}
      .welcome{font-style:italic;color:#4338ca;margin:14px 0;}
      table.sig{width:100%;border-collapse:collapse;margin:14px 0;font-family:ui-sans-serif,'Segoe UI',Arial,sans-serif;}
      table.sig td{padding:14px 6px 2px;vertical-align:bottom;}
      table.sig td.line{border-bottom:1px solid #111;width:34%;}
      table.sig td.line.short{width:16%;}
      table.sig td.lbl{font-size:10px;color:#6b7280;width:8%;}
      h2{font-size:15px;color:#1e1b4b;border-bottom:1px solid #c7c7dd;padding-bottom:3px;margin:20px 0 7px;font-family:ui-sans-serif,'Segoe UI',Arial,sans-serif;text-transform:uppercase;letter-spacing:.3px;}
      h3{font-size:13px;color:#312e81;margin:12px 0 4px;font-family:ui-sans-serif,'Segoe UI',Arial,sans-serif;}
      p{margin:0 0 8px;text-align:justify;}
      ul{margin:0 0 10px 18px;padding:0;} li{margin:0 0 4px;}
      @media print{h2,h3{page-break-after:avoid;} p,li,tr{page-break-inside:avoid;}}
    </style></head><body>${body}<script>window.onload=function(){setTimeout(function(){window.print()},300)}<\/script></body></html>`)
    w.document.close()
  }

  // ---- Word ---------------------------------------------------------------
  const BRAND = '312E81'
  const buildWordBlob = async () => {
    const secs = composeHouseRules(s, property)
    const children: any[] = []
    children.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 20 }, children: [new TextRun({ text: 'House Rules', bold: true, size: 40, color: BRAND })] }))
    children.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 10 }, children: [new TextRun({ text: v.name, bold: true, size: 24, color: '4338CA' })] }))
    if (v.address) children.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 10 }, children: [new TextRun({ text: v.address, size: 18, color: '6B7280' })] }))
    if (v.officePhone) children.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 10 }, children: [new TextRun({ text: v.officePhone, size: 18, color: '6B7280' })] }))
    children.push(new Paragraph({ border: { bottom: { color: BRAND, space: 1, style: BorderStyle.SINGLE, size: 12 } }, spacing: { after: 160 }, children: [] }))
    children.push(new Paragraph({ alignment: AlignmentType.JUSTIFIED, spacing: { after: 160 }, children: [new TextRun({ text: incorporationText, size: 20 })] }))
    const sigLine = (label: string) => new Paragraph({ spacing: { before: 260, after: 0 }, children: [
      new TextRun({ text: '______________________________', size: 20 }),
      new TextRun({ text: `   ${label}        `, size: 16, color: '6B7280' }),
      new TextRun({ text: '____________', size: 20 }),
      new TextRun({ text: '   Date', size: 16, color: '6B7280' }),
    ] })
    for (let i = 0; i < sigCount; i++) children.push(sigLine('Resident'))
    children.push(sigLine('Management'))
    children.push(new Paragraph({ spacing: { before: 200, after: 160 }, children: [new TextRun({ text: `Welcome to ${v.name}${programName ? ` — a ${programName} property` : ''}.`, italics: true, size: 20, color: '4338CA' })] }))

    for (const sec of secs) {
      children.push(new Paragraph({ spacing: { before: 240, after: 100 }, border: { bottom: { color: 'C7C7DD', space: 1, style: BorderStyle.SINGLE, size: 6 } }, children: [new TextRun({ text: sec.title, bold: true, size: 24, color: BRAND })] }))
      for (const b of sec.blocks) {
        if (b.k === 'h') children.push(new Paragraph({ spacing: { before: 120, after: 50 }, children: [new TextRun({ text: b.text || '', bold: true, size: 22, color: '312E81' })] }))
        else if (b.k === 'p') children.push(new Paragraph({ alignment: AlignmentType.JUSTIFIED, spacing: { after: 110 }, children: [new TextRun({ text: b.text || '', size: 20 })] }))
        else if (b.k === 'ul') for (const it of b.items || []) children.push(new Paragraph({ indent: { left: 360, hanging: 220 }, spacing: { after: 60 }, children: [new TextRun({ text: `\u2022  ${it}`, size: 20 })] }))
      }
    }
    const doc = new Document({ sections: [{ properties: { page: { margin: { top: 1080, bottom: 1080, left: 1080, right: 1080 } } }, children }] })
    return Packer.toBlob(doc)
  }
  const filename = `House Rules — ${property?.name || 'property'}.docx`
  const generateWord = async () => { saveAs(await buildWordBlob(), filename) }
  const addToBinder = async () => {
    if (!morId) { toast('No active MOR — open a MOR first.', 'warning'); return }
    setBinding(true)
    try {
      const r = await addGeneratedToBinder({ propertyId, morId, targetName: 'House Rules', key: 'houserules', filename, blob: await buildWordBlob() })
      toast(`Added to the “${r.cardName}” binder card.`, 'success')
    } catch (e: any) { toast('Could not add to binder. ' + (e?.message || ''), 'error') }
    setBinding(false)
  }

  if (loading) return <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 text-slate-500">Loading…</div>

  const elderly = v.occupancy === 'elderly_disabled'
  const noFee = v.noFee

  return (
    <div className="space-y-4">
      {/* Header / actions */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-lg font-semibold text-slate-800">House Rules</h3>
            <p className="text-sm text-slate-500">HUD-reviewed house rules (4350.3, Model Lease). Yellow-bracket items from the HUD review are editable below. HOTMA is excluded.</p>
          </div>
          <div className="flex gap-2 flex-wrap items-center">
            {dirty && <span className="text-xs text-amber-600 font-medium">Unsaved changes</span>}
            {dirty && <Button variant="ghost" onClick={discard}>Discard</Button>}
            <Button variant="primary" onClick={save} disabled={saving || !dirty}>{saving ? 'Saving…' : 'Save'}</Button>
            <Button variant="neutral" onClick={generatePDF}><Icon name="file" /> Print / PDF</Button>
            <Button variant="neutral" onClick={generateWord}><Icon name="file" /> Word</Button>
            {morId && <Button variant="neutral" onClick={addToBinder} disabled={binding}><Icon name="plus" /> {binding ? 'Adding…' : 'Add to MOR binder'}</Button>}
          </div>
        </div>
      </div>

      {/* Property & program */}
      <Card title="Property & program">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <InheritSelect label="Occupancy type" value={s.occupancy || ''} inheritLabel={occupancyLabel(property?.occupancy_type)} onChange={x => setS(p => ({ ...p, occupancy: (x || undefined) as HrOccupancy | undefined }))} options={OCCUPANCIES} />
          <InheritSelect label="Program" value={s.program || ''} inheritLabel={programLabel(property?.program_type)} onChange={x => setS(p => ({ ...p, program: (x || undefined) as HrProgram | undefined }))} options={PROGRAMS} />
          <Field label="State" value={m('state')} onChange={x => setMerge('state', x)} placeholder={v.state ? `${v.state} (inherited)` : 'e.g. PA'} />
          <Field label="Managing agent" value={m('managingAgent')} onChange={x => setMerge('managingAgent', x)} placeholder={`${v.managingAgent} (inherited)`} />
          <Field label="Office phone" value={m('officePhone')} onChange={x => setMerge('officePhone', x)} placeholder={v.officePhone ? `${v.officePhone} (inherited)` : '(___) ___-____'} />
          <Field label="Effective date" value={m('effectiveDate')} onChange={x => setMerge('effectiveDate', x)} placeholder={property?.doc_effective_date ? `${property.doc_effective_date} (inherited)` : '__/__/____'} />
          <Field label="# adult signature lines" value={m('numAdultSignatures')} onChange={x => setMerge('numAdultSignatures', x)} placeholder="2" />
        </div>
        <p className="text-xs text-slate-400 mt-2">Name and address come from the property record. Occupancy, program, state, phone, managing agent and effective date are inherited from the property’s Document defaults (Overview tab) — leave a field blank / on “Inherit” to use the shared value, or set it to override here. {noFee && <span className="text-amber-600">This program may not charge late or returned-check fees — those are omitted automatically.</span>}</p>
      </Card>

      {/* Office & maintenance */}
      <Card title="Office, emergencies & maintenance">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Office location phrase" value={m('officeLocation')} onChange={x => setMerge('officeLocation', x)} placeholder="on the first floor of the" />
          <Field label="Emergency after-hours number" value={m('emergencyPhone')} onChange={x => setMerge('emergencyPhone', x)} placeholder="(blank → posted in office only)" />
          <Field label="Entry notice (preventive maint.)" value={m('entryNotice')} onChange={x => setMerge('entryNotice', x)} placeholder="48 hours" />
          <Field label="Schedule of Charges location" value={m('scheduleChargesLocation')} onChange={x => setMerge('scheduleChargesLocation', x)} placeholder="available in the office" />
        </div>
        <TextField label="Office hours" value={m('officeHours')} onChange={x => setMerge('officeHours', x)} placeholder="9:00 AM to 3:30 PM, Wednesday 10:00 AM to 2:00 PM. We are closed on Friday" />
        <TextField label="Maintenance hours" value={m('maintenanceHours')} onChange={x => setMerge('maintenanceHours', x)} placeholder="9:00 AM to 3:30 PM, Monday through Friday" />
      </Card>

      {/* Rent */}
      <Card title="Payment of rent">
        <label className="flex items-start gap-2 mb-3">
          <input type="checkbox" className="mt-1" checked={fl('noLateFees')} onChange={e => setFlag('noLateFees', e.target.checked)} disabled={noFee} />
          <span className="text-sm text-slate-700">This property does not charge late fees{noFee && <span className="block text-xs text-amber-600">Forced on — this program cannot charge late fees.</span>}</span>
        </label>
        {!noFee && !fl('noLateFees') && (
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 mb-3">
            <Field label="Grace day" value={m('lateGraceDay')} onChange={x => setMerge('lateGraceDay', x)} placeholder={v.isCT ? 'tenth (10th)' : 'fifth (5th)'} />
            <Field label="Fee charged on" value={m('lateEvalDay')} onChange={x => setMerge('lateEvalDay', x)} placeholder={v.isCT ? '11th' : '6th'} />
            <Field label="Initial fee" value={m('lateFeeInitial')} onChange={x => setMerge('lateFeeInitial', x)} placeholder={v.isCT ? '$10.00' : '$5.00'} />
            <Field label="Per day after" value={m('lateFeePerDay')} onChange={x => setMerge('lateFeePerDay', x)} placeholder="$1.00" />
            <Field label="Monthly max" value={m('lateFeeMax')} onChange={x => setMerge('lateFeeMax', x)} placeholder="$30.00" />
          </div>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {!noFee && <Field label="Returned-check (NSF) fee" value={m('nsfFee')} onChange={x => setMerge('nsfFee', x)} placeholder="$25.00" />}
          <Select label="Partial payments" value={v.partial} onChange={x => setChoice('partialPayments', x)} options={[{ id: 'not_accepted', label: 'Not accepted' }, { id: 'accepted', label: 'Accepted (repayment agreement)' }]} />
          <Field label="Online payment portal" value={m('onlinePortal')} onChange={x => setMerge('onlinePortal', x)} placeholder="(blank → omitted)" />
          <Field label="Rent payment location" value={m('rentPaymentLocation')} onChange={x => setMerge('rentPaymentLocation', x)} placeholder={`at the management office or by mail to ${v.address || '[office address]'}`} />
        </div>
        <label className="flex items-center gap-2 mt-3">
          <input type="checkbox" checked={fl('cashAccepted')} onChange={e => setFlag('cashAccepted', e.target.checked)} />
          <span className="text-sm text-slate-700">Cash is accepted</span>
        </label>
      </Card>

      {/* Certification + community */}
      <Card title="Certification, organization & complaints">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Select label="Member turning 18 must report" value={v.report18} onChange={x => setChoice('report18', x)} options={[{ id: 'within_60', label: 'Within 60 days (or next recert)' }, { id: 'next_recert', label: 'By the next recertification' }]} />
          {v.report18 === 'within_60' && <Field label="Days to report (turning 18)" value={m('report18Days')} onChange={x => setMerge('report18Days', x)} placeholder="60" />}
          <Field label="Complaint response (business days)" value={m('complaintDays')} onChange={x => setMerge('complaintDays', x)} placeholder="ten (10)" />
          <Field label="Bulletin board phrase" value={m('bulletinBoard')} onChange={x => setMerge('bulletinBoard', x)} placeholder="the community bulletin board" />
        </div>
        <label className="flex items-center gap-2 mt-3">
          <input type="checkbox" checked={fl('hasCommunityRoom', true)} onChange={e => setFlag('hasCommunityRoom', e.target.checked)} />
          <span className="text-sm text-slate-700">Property has a meeting room for resident organizations</span>
        </label>
        {fl('hasCommunityRoom', true) && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-2">
            <Field label="Meeting room name" value={m('meetingRoom')} onChange={x => setMerge('meetingRoom', x)} placeholder="The community room" />
            <Field label="Meeting fee" value={m('meetingFee')} onChange={x => setMerge('meetingFee', x)} placeholder="at no charge" />
          </div>
        )}
      </Card>

      {/* Safety / parking / occupancy */}
      <Card title="Safety, parking & occupancy">
        <Check label="Include firearms rule in Resident Safety" checked={fl('includeFirearms')} onChange={x => setFlag('includeFirearms', x)} help="Optional. Some states limit lease rules on lawfully owned firearms — confirm with counsel." />
        {fl('includeFirearms') && <TextField label="Firearms wording" value={m('firearmsText')} onChange={x => setMerge('firearmsText', x)} placeholder="Firearms, BB guns, air rifles and paintball guns may not be displayed, carried or discharged in common areas or on the grounds, except as state law permits." />}
        <div className="mt-3"><Field label="Lock-out courtesy limit" value={m('lockoutLimit')} onChange={x => setMerge('lockoutLimit', x)} placeholder="once in a 7-day period" /></div>
        <hr className="my-3 border-slate-100" />
        <Check label="Property has a parking lot" checked={fl('hasParking', true)} onChange={x => setFlag('hasParking', x)} help="Turn off to remove the entire Vehicles and Parking section." />
        {fl('hasParking', true) && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-2">
            <Field label="Vehicles per unit" value={m('vehiclesPerUnit')} onChange={x => setMerge('vehiclesPerUnit', x)} placeholder="one (1)" />
            <div className="space-y-1">
              <Check label="Include inspection-sticker language" checked={fl('includeInspectionSticker', true)} onChange={x => setFlag('includeInspectionSticker', x)} help="Not every state uses inspection stickers." />
              <Check label="Parking is charged" checked={fl('parkingCharged')} onChange={x => setFlag('parkingCharged', x)} help="HUD allows parking charges only at unsubsidized projects with prior approval." />
            </div>
          </div>
        )}
        <hr className="my-3 border-slate-100" />
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Field label="Guest stay limit (days / 12 mo.)" value={m('guestDays')} onChange={x => setMerge('guestDays', x)} placeholder="fourteen (14)" />
          <Field label="Extended-absence notice" value={m('absenceNoticeDays')} onChange={x => setMerge('absenceNoticeDays', x)} placeholder="thirty (30)" />
          <Check label="Include home-based work rule" checked={fl('includeHomeBusiness', true)} onChange={x => setFlag('includeHomeBusiness', x)} />
        </div>
        <TextField label="Abandonment — how Management will try to contact the tenant" value={m('abandonmentContact')} onChange={x => setMerge('abandonmentContact', x)} placeholder="by phone, by mail to the unit, and through any emergency contact listed on form HUD-92006" />
      </Card>

      {/* Noise & smoking */}
      <Card title="Noise & smoking">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Quiet hours start" value={m('quietStart')} onChange={x => setMerge('quietStart', x)} placeholder="10:00 PM" />
          <Field label="Quiet hours end" value={m('quietEnd')} onChange={x => setMerge('quietEnd', x)} placeholder="8:00 AM" />
        </div>
        <div className="mt-3"><Select label="Smoking policy" value={v.smoking} onChange={x => setChoice('smokingPolicy', x)} options={SMOKING} /></div>
        {v.smoking === 'smoke_free_building' && <div className="mt-2"><Field label="Posted outdoor smoking area" value={m('outdoorSmokingArea')} onChange={x => setMerge('outdoorSmokingArea', x)} placeholder="e.g. the designated area behind the building" /></div>}
        <p className="text-xs text-slate-400 mt-2">For a smoke-free building or property, attach the no-smoking policy (ARO2340) and give applicable tenants 30/60-day notice.</p>
      </Card>

      {/* Pets */}
      <Card title="Pet policy">
        {elderly ? (
          <p className="text-xs text-slate-500 mb-2">Elderly/disabled properties must allow common household pets (24 CFR 5.309), so pets are enabled.</p>
        ) : (
          <Select label="Pet policy" value={v.petPolicy} onChange={x => setChoice('petPolicy', x)} options={[{ id: 'allow', label: 'Allow common household pets' }, { id: 'no_pets', label: 'No-pet property (assistance animals still allowed)' }]} />
        )}
        {v.petPolicy === 'allow' && (
          <div className="grid grid-cols-3 gap-2 mt-3">
            <Field label="Deposit — up front" value={m('petDepositUpfront')} onChange={x => setMerge('petDepositUpfront', x)} placeholder="$50" />
            <Field label="Deposit — per month" value={m('petDepositMonthly')} onChange={x => setMerge('petDepositMonthly', x)} placeholder="$10" />
            <Field label="Deposit — maximum" value={m('petDepositMax')} onChange={x => setMerge('petDepositMax', x)} placeholder="$300" />
          </div>
        )}
        {v.petPolicy === 'allow' && !elderly && <p className="text-xs text-amber-600 mt-2">Family property: confirm the pet deposit with your Contract Administrator (HUD lists pet deposits for elderly/disabled housing).</p>}
      </Card>

      {/* Facilities & care-of-home options */}
      <Card title="Facilities & care of home">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Laundry room hours" value={m('laundryHours')} onChange={x => setMerge('laundryHours', x)} placeholder="24 hours a day, 7 days a week" />
          <Field label="Inspection frequency" value={m('inspectionFrequency')} onChange={x => setMerge('inspectionFrequency', x)} placeholder="annually" />
          <Field label="Inspection notice" value={m('inspectionNotice')} onChange={x => setMerge('inspectionNotice', x)} placeholder="48 hours" />
        </div>
        <TextField label="Trash & recycling arrangement" value={m('trashArrangement')} onChange={x => setMerge('trashArrangement', x)} placeholder="Trash containers are located in the parking lot. Chutes are located on each floor." />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 mt-3">
          <Check label="Children under 12 must be supervised in facilities" checked={fl('includeChildFacilitySupervision')} onChange={x => setFlag('includeChildFacilitySupervision', x)} />
          <Check label="Curtain backings must be white" checked={fl('curtainBackingsWhite', true)} onChange={x => setFlag('curtainBackingsWhite', x)} />
          <Check label="Include recyclables rule" checked={fl('includeRecyclables', true)} onChange={x => setFlag('includeRecyclables', x)} />
          <Check label="Include waterbed rule" checked={fl('includeWaterbeds', true)} onChange={x => setFlag('includeWaterbeds', x)} />
          <Check label="No barbecue grills on property" checked={fl('includeGrills', true)} onChange={x => setFlag('includeGrills', x)} />
        </div>
      </Card>

      {/* Fire, mold, vacating, accommodations */}
      <Card title="Fire, mold, vacating & accommodations">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1">
          <Check label="Range-hood fire-suppression canisters present" checked={fl('includeRangeHoodCanisters')} onChange={x => setFlag('includeRangeHoodCanisters', x)} />
          <Check label="Include fire-rated entry door rule" checked={fl('includeFireRatedDoor', true)} onChange={x => setFlag('includeFireRatedDoor', x)} />
          <Check label="Include space-heater rule" checked={fl('includeSpaceHeaters', true)} onChange={x => setFlag('includeSpaceHeaters', x)} />
          <Check label="Mold: allow comparable temporary housing" checked={fl('moldComparableHousing')} onChange={x => setFlag('moldComparableHousing', x)} />
          <Check label="Deposit refunded sooner if state law requires" checked={fl('depositStateLaw')} onChange={x => setFlag('depositStateLaw', x)} />
          <Check label="Add “or other state/local-protected class” to EO" checked={fl('protectedStateLocal', true)} onChange={x => setFlag('protectedStateLocal', x)} />
        </div>
        <TextField label="Vacating — when the 30-day notice period begins" value={m('noticeStart')} onChange={x => setMerge('noticeStart', x)} placeholder="The 30 days begin on the date Management receives your notice." />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
          <Field label="Section 504 Coordinator (name & phone)" value={m('coordinatorContact')} onChange={x => setMerge('coordinatorContact', x)} placeholder="[name and phone number]" />
          <Field label="Accommodation response (days)" value={m('accommodationResponseDays')} onChange={x => setMerge('accommodationResponseDays', x)} placeholder="____" />
        </div>
        <TextField label="Utility allowance / excess-utility charge (optional)" value={m('utilityAllowance')} onChange={x => setMerge('utilityAllowance', x)} placeholder="(blank → omitted). Any excess-utility or appliance charge must be HUD/CA-approved." />
      </Card>

      {/* Edit section wording */}
      <Card title="Edit section wording">
        <p className="text-xs text-slate-500 mb-3">Replace the generated wording of any section with your own. Clear an override to return to the generated text.</p>
        <div className="divide-y divide-slate-100">
          {HR_SECTION_LIST.map(sec => {
            const overridden = !!s.overrides?.[sec.id]
            return (
              <div key={sec.id} className="flex items-center justify-between py-2 gap-2">
                <span className="text-sm text-slate-700">{sec.title}{overridden && <span className="ml-2 text-xs text-amber-600 font-medium">edited</span>}</span>
                <span className="flex gap-2 shrink-0">
                  {overridden && <button className="text-xs text-slate-500 hover:text-red-500" onClick={() => clearOverride(sec.id)}>Reset</button>}
                  <button className="text-xs text-indigo-600 font-medium" onClick={() => openEdit(sec.id)}>{overridden ? 'Edit' : 'Override'}</button>
                </span>
              </div>
            )
          })}
        </div>
      </Card>

      {/* Property-specific items */}
      <Card title="Property-specific items">
        <p className="text-xs text-slate-500 mb-3">Add extra paragraphs appended to the end of a section.</p>
        <div className="space-y-3">
          {customItems.map(c => (
            <div key={c.id} className="rounded-lg border border-slate-200 p-3 space-y-2">
              <div className="flex items-center gap-2">
                <select className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm bg-white" value={c.sectionId} onChange={e => updateCustom(c.id, { sectionId: e.target.value })}>
                  {HR_SECTION_LIST.map(sec => <option key={sec.id} value={sec.id}>{sec.title}</option>)}
                </select>
                <button className="ml-auto text-slate-400 hover:text-red-500 text-lg" onClick={() => removeCustom(c.id)} title="Remove">×</button>
              </div>
              <textarea className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" rows={3} placeholder="Item text…" value={c.text} onChange={e => updateCustom(c.id, { text: e.target.value })} />
            </div>
          ))}
          <button className="text-sm text-indigo-600 font-medium" onClick={addCustom}>+ Add property-specific item</button>
        </div>
      </Card>

      {editSection && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl p-6 w-full max-w-2xl max-h-[85vh] flex flex-col shadow-xl">
            <h3 className="text-lg font-semibold text-slate-800 mb-2">Edit: {HR_SECTION_LIST.find(x => x.id === editSection)?.title}</h3>
            <p className="text-xs text-slate-500 mb-2">This replaces the section’s wording. Separate paragraphs with a blank line.</p>
            <textarea value={overrideDraft} onChange={e => setOverrideDraft(e.target.value)} className="flex-1 min-h-[300px] border border-slate-300 rounded-lg px-3 py-2 text-sm font-mono focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
            <div className="flex gap-3 justify-end mt-3">
              <Button variant="ghost" onClick={() => setEditSection('')}>Cancel</Button>
              <Button variant="primary" onClick={saveEdit}>Save wording</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ---- small presentational components ---------------------------------------
function Card({ title, children }: any) {
  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
      <h4 className="text-sm font-semibold text-slate-700 mb-3">{title}</h4>
      {children}
    </div>
  )
}
function Field({ label, value, onChange, placeholder }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <label className="block">
      <span className="text-xs font-medium text-slate-500">{label}</span>
      <input className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm" value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} />
    </label>
  )
}
function TextField({ label, value, onChange, placeholder }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <label className="block mt-3">
      <span className="text-xs font-medium text-slate-500">{label}</span>
      <textarea className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" rows={2} value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} />
    </label>
  )
}
function Select({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: { id: string; label: string }[] }) {
  return (
    <label className="block">
      <span className="text-xs font-medium text-slate-500">{label}</span>
      <select className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm bg-white" value={value} onChange={e => onChange(e.target.value)}>
        {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
    </label>
  )
}
function InheritSelect({ label, value, onChange, options, inheritLabel }: { label: string; value: string; onChange: (v: string) => void; options: { id: string; label: string }[]; inheritLabel?: string }) {
  return (
    <label className="block">
      <span className="text-xs font-medium text-slate-500">{label}</span>
      <select className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm bg-white" value={value} onChange={e => onChange(e.target.value)}>
        <option value="">{inheritLabel ? `Inherit from property (${inheritLabel})` : 'Inherit from property'}</option>
        {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
    </label>
  )
}
function Check({ label, checked, onChange, help }: { label: string; checked: boolean; onChange: (v: boolean) => void; help?: string }) {
  return (
    <label className="flex items-start gap-2 py-1">
      <input type="checkbox" className="mt-1" checked={checked} onChange={e => onChange(e.target.checked)} />
      <span className="text-sm text-slate-700">{label}{help && <span className="block text-xs text-slate-400">{help}</span>}</span>
    </label>
  )
}
