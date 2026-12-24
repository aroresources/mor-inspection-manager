'use client'
import { useEffect, useRef, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { supabase } from '../../../lib/supabase'
import JSZip from 'jszip'
import { saveAs } from 'file-saver'
import { Document, Packer, Paragraph, TextRun, AlignmentType, BorderStyle } from 'docx'
import { useToast } from '../../components/ToastProvider'
import PropertyDocumentsTab from './PropertyDocumentsTab'
import { Card, CardBody, StatusBadge, MetaChip, Button, SectionCard, Drawer, SortableList, SortableRow, DragHandle, Icon, FileDrop, type Tone } from '../../components/ui'
import { parseDate, formatDate } from '../../../lib/dateUtils'
import { OCCUPANCY_OPTIONS, PROGRAM_OPTIONS } from '../../../lib/propertyProfile'
import {
  MorEvent, MorEventType, EVENT_LABELS, newEventId, synthesizeLog,
  mirrorColumnsFromLog, deriveWorkflow, isDueType, isSubmitType,
} from '../../../lib/morWorkflow'

// The submitted-event type that clears each open due-type event.
const SUBMIT_FOR: Record<string, MorEventType> = {
  response_due: 'response_submitted',
  follow_up_due: 'follow_up_submitted',
  extension_due: 'extension_submitted',
}

// File-attachment URLs are stored in a single text column as either a legacy
// plain URL string or a JSON-encoded array of URLs. These helpers bridge both
// so we can support multiple files without a schema change.
const parseAttachmentUrls = (val: any): string[] => {
  if (!val) return []
  if (Array.isArray(val)) return val
  try {
    const parsed = JSON.parse(val)
    return Array.isArray(parsed) ? parsed : [String(val)]
  } catch {
    return [String(val)]
  }
}

const serializeAttachmentUrls = (urls: string[]): string | null =>
  urls.length ? JSON.stringify(urls) : null

// Prep notes are a list of dated entries, stored as JSON in the task's `notes`
// text column. A plain (non-JSON) string is treated as one legacy note so
// anything saved before this feature still shows up.
type PrepNote = { id: string; date: string; text: string }
const parseTaskNotes = (raw: any): PrepNote[] => {
  if (!raw) return []
  if (Array.isArray(raw)) return raw as PrepNote[]
  const s = String(raw).trim()
  if (!s) return []
  if (s.startsWith('[')) { try { const a = JSON.parse(s); if (Array.isArray(a)) return a } catch {} }
  return [{ id: 'legacy', date: '', text: s }]
}
const serializeTaskNotes = (notes: PrepNote[]): string | null => {
  const clean = notes.filter(n => (n.text || '').trim() || n.date)
  return clean.length ? JSON.stringify(clean) : null
}
const newNoteId = (): string =>
  (typeof crypto !== 'undefined' && (crypto as any).randomUUID) ? (crypto as any).randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2)

// Normalized key for matching a binder card name to a company default.
const docKey = (name: string) => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '')

// An item can be assigned to more than one person — names are stored
// comma-separated in assigned_to, and the item matches when filtering by ANY of
// them. Shared by the MOR Binder, Prep, and Findings tabs.
const splitAssignees = (s: any): string[] => String(s || '').split(',').map((x: string) => x.trim()).filter(Boolean)

// Where a binder file came from, inferred from its storage path.
const fileOrigin = (url: string, docId?: string): 'default' | 'prior' | 'current' => {
  if (url.includes('/company-defaults/')) return 'default'
  if (docId && url.includes(`/${docId}/`)) return 'current'
  return 'prior'
}

const attachmentFileName = (url: string): string => {
  try {
    return decodeURIComponent((url.split('/').pop() || 'file').split('?')[0])
  } catch {
    return 'file'
  }
}

// ---------------------------------------------------------------------------
// Private-bucket file access.
// Stored values are Supabase "public" URLs, which double as a stable
// bucket+path reference. The bucket itself is private, so files are opened via
// a short-lived signed URL that Supabase only issues if the user's storage RLS
// policy allows reading that object.
// ---------------------------------------------------------------------------
const STORAGE_BUCKET = 'mor-documents'

const storagePathFromUrl = (url: string): string | null => {
  const marker = `/object/public/${STORAGE_BUCKET}/`
  const i = url.indexOf(marker)
  if (i !== -1) return decodeURIComponent(url.slice(i + marker.length).split('?')[0])
  // Already a bare storage path (no host), e.g. "propertyId/findings/…".
  return url.startsWith('http') ? null : url
}

// Opens a stored file in a new tab via a signed URL. Returns an error message,
// or null on success. The tab is opened synchronously so popup blockers don't
// reject it after the async signing step.
const openStoredFile = async (url: string): Promise<string | null> => {
  const win = typeof window !== 'undefined' ? window.open('', '_blank') : null
  const path = storagePathFromUrl(url)
  if (!path) { win?.close(); return 'Could not determine the file location.' }
  const { data, error } = await supabase.storage.from(STORAGE_BUCKET).createSignedUrl(path, 300)
  if (error || !data?.signedUrl) {
    win?.close()
    return error?.message || 'Could not open the file.'
  }
  if (win) win.location.href = data.signedUrl
  else window.open(data.signedUrl, '_blank', 'noopener')
  return null
}

function DocumentsTab({ propertyId, morId }: any) {
  const { toast } = useToast()
  const [documents, setDocuments] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [showAddCustom, setShowAddCustom] = useState(false)
  const [showPacket, setShowPacket] = useState(false)
  const [initializing, setInitializing] = useState(false)
  const [customDoc, setCustomDoc] = useState<any>({ name: '', assigned_to: '', due_date: '', notes: '' })
  const [filterStatus, setFilterStatus] = useState('all')
  const [filterAssignee, setFilterAssignee] = useState('all')
  const [showCrossedOff, setShowCrossedOff] = useState(false)
  const [openDocId, setOpenDocId] = useState<string | null>(null)
  const [zipping, setZipping] = useState(false)
  const [dragDocId, setDragDocId] = useState<string | null>(null)
  const [drawerDrag, setDrawerDrag] = useState(false)

  useEffect(() => {
    if (morId) fetchDocuments()
  }, [morId])

  // Download every uploaded file in the binder as a single ZIP, foldered by item.
  const downloadAllUploads = async () => {
    const withFiles = documents.filter((d: any) => parseAttachmentUrls(d.file_url).length > 0)
    if (!withFiles.length) { toast('No uploaded files in this binder yet.', 'warning'); return }
    setZipping(true)
    try {
      const zip = new JSZip()
      const used = new Set<string>()
      let ok = 0, failed = 0
      for (const d of withFiles) {
        const folder = (d.name || 'Document').replace(/[^a-zA-Z0-9 ._-]/g, '_').trim().slice(0, 80) || 'Document'
        for (const url of parseAttachmentUrls(d.file_url)) {
          try {
            const res = await fetch(url)
            if (!res.ok) throw new Error(String(res.status))
            const blob = await res.blob()
            const base = decodeURIComponent((url.split('/').pop() || 'file').split('?')[0])
            const name = `${folder} - ${base}`
            let path = name
            if (used.has(path)) { const dot = name.lastIndexOf('.'); let n = 2; while (used.has(path)) { path = dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`; n++ } }
            used.add(path)
            zip.file(path, blob)
            ok++
          } catch { failed++ }
        }
      }
      if (!ok) { toast('Could not download any files. Please try again.', 'error'); return }
      const out = await zip.generateAsync({ type: 'blob' })
      saveAs(out, 'MOR-Binder-Uploads.zip')
      toast(`Downloaded ${ok} file${ok > 1 ? 's' : ''}${failed ? ` (${failed} could not be fetched)` : ''}.`, failed ? 'warning' : 'success')
    } finally { setZipping(false) }
  }

   const fetchDocuments = async () => {
    setLoading(true)
    if (!morId) { setLoading(false); return }

    // Use server-side function to initialize documents (prevents duplicates)
    await supabase.rpc('initialize_mor_documents', {
      p_mor_id: morId,
      p_property_id: propertyId
    })

    // Now fetch the documents
    const { data } = await supabase
      .from('documents')
      .select('*')
      .eq('mor_id', morId)
      .order('sort_order')
    
    if (data) setDocuments(data)
    setLoading(false)
  }

  const loadFromTemplates = async (activeMorId: string) => {
    // Double-check no documents exist before inserting
    const { count } = await supabase
      .from('documents')
      .select('*', { count: 'exact', head: true })
      .eq('mor_id', activeMorId)
    
    if (count && count > 0) {
      // Documents already exist, just fetch them
      const { data } = await supabase
        .from('documents')
        .select('*')
        .eq('mor_id', activeMorId)
        .order('sort_order')
      if (data) setDocuments(data)
      return
    }

    const { data: tmpl } = await supabase
      .from('document_templates')
      .select('*')
      .order('sort_order')
    if (tmpl) {
      const docs = tmpl.map((t: any, i: number) => ({
        property_id: propertyId,
        mor_id: activeMorId,
        name: t.name,
        category: t.category,
        is_required: true,
        status: 'Not Started',
        is_custom: false,
        sort_order: i
      }))
      const { data: inserted } = await supabase.from('documents').insert(docs).select()
      if (inserted) setDocuments(inserted.sort((a: any, b: any) => a.sort_order - b.sort_order))
    }
  }

  const updateDoc = async (id: any, updates: any) => {
    // Apply locally first so controlled inputs track typing without waiting on
    // the network (otherwise fast typing drops characters / jumps the caret).
    setDocuments(docs => docs.map((d: any) => d.id === id ? { ...d, ...updates } : d))
    const { error } = await supabase.from('documents').update(updates).eq('id', id)
    if (error) { toast('Error saving document: ' + error.message, 'error'); return }
    if ('status' in updates) toast('Document status updated.', 'success')
  }

  // Upload one or more files for a checklist item, appending to any existing files.
  const uploadDocFiles = async (doc: any, fileList: FileList | null) => {
    const files = Array.from(fileList || [])
    if (!files.length) return
    const existing = parseAttachmentUrls(doc.file_url)
    const added: string[] = []
    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_')
      const filePath = `${propertyId}/${doc.id}/${Date.now()}-${i}/${safeName}`
      const { error } = await supabase.storage.from('mor-documents').upload(filePath, file, { upsert: true })
      if (error) { toast(`Error uploading ${file.name}: ${error.message}`, 'error'); continue }
      const { data: urlData } = supabase.storage.from('mor-documents').getPublicUrl(filePath)
      added.push(urlData.publicUrl)
    }
    if (added.length) await updateDoc(doc.id, { file_url: serializeAttachmentUrls([...existing, ...added]) })
  }

  const removeDocFile = async (doc: any, url: string) => {
    const remaining = parseAttachmentUrls(doc.file_url).filter((u: string) => u !== url)
    await updateDoc(doc.id, { file_url: serializeAttachmentUrls(remaining) })
  }

  const moveDoc = async (index: any, direction: any) => {
    const newDocs = [...documents]
    const swapIndex = index + direction
    if (swapIndex < 0 || swapIndex >= newDocs.length) return
    const temp = newDocs[index]
    newDocs[index] = newDocs[swapIndex]
    newDocs[swapIndex] = temp
    const updated = newDocs.map((d: any, i: number) => ({ ...d, sort_order: i }))
    setDocuments(updated)
    const { error: e1 } = await supabase.from('documents').update({ sort_order: updated[index].sort_order }).eq('id', updated[index].id)
    const { error: e2 } = await supabase.from('documents').update({ sort_order: updated[swapIndex].sort_order }).eq('id', updated[swapIndex].id)
    if (e1 || e2) toast('Error reordering documents: ' + (e1 || e2)!.message, 'error')
  }

  // Drag-to-reorder. newVisibleIds is the new order of the CURRENTLY VISIBLE
  // cards; any filtered/hidden items keep their existing slots.
  const reorderDocs = async (newVisibleIds: string[]) => {
    const byId = new Map(documents.map((d: any) => [d.id, d]))
    const visibleSet = new Set(newVisibleIds)
    let vi = 0
    const result = documents.map((d: any) => (visibleSet.has(d.id) ? byId.get(newVisibleIds[vi++]) : d))
    const updated = result.map((d: any, i: number) => ({ ...d, sort_order: i }))
    const prevById = new Map(documents.map((d: any) => [d.id, d]))
    setDocuments(updated)
    const changed = updated.filter((d: any) => prevById.get(d.id)?.sort_order !== d.sort_order)
    const results = await Promise.all(changed.map((d: any) => supabase.from('documents').update({ sort_order: d.sort_order }).eq('id', d.id)))
    const err = results.find((r: any) => r.error)
    if (err?.error) toast('Error reordering documents: ' + err.error.message, 'error')
  }

  const addCustomDoc = async (e: any) => {
    if (e) e.preventDefault()
    if (!customDoc.name) return
    const docData = {
      name: customDoc.name,
      assigned_to: customDoc.assigned_to || null,
      due_date: customDoc.due_date || null,
      notes: customDoc.notes || null,
      property_id: propertyId,
      mor_id: morId,
      status: 'Not Started',
      is_required: true,
      is_custom: true,
      sort_order: documents.length
    }
    const { data, error } = await supabase.from('documents').insert([docData]).select()
    if (error) { toast('Error adding document: ' + error.message, 'error'); return }
    if (data) {
      if (customDoc.addToTemplate) {
        await supabase.from('document_templates').insert([{ name: customDoc.name }])
      }
      setDocuments([...documents, ...data])
      setCustomDoc({ name: '', assigned_to: '', due_date: '', notes: '' })
      setShowAddCustom(false)
      toast('Document added.', 'success')
    }
  }

  const DOC_STATUSES = ['Not Started', 'In Progress', 'Uploaded', 'Submitted', 'Property', 'N/A']
  // Per-status tone, shared by the card accent strip and status badge.
  const docTone = (status: string, crossed: boolean): Tone =>
    crossed ? 'gray' :
    status === 'Submitted' ? 'green' :
    status === 'Uploaded' ? 'blue' :
    status === 'Property' ? 'purple' :
    status === 'In Progress' ? 'amber' :
    status === 'N/A' ? 'gray' :
    'slate'

  // Only items explicitly unchecked (is_required === false) count as crossed
  // off. A null/undefined is_required means "never set", so it stays visible.
  const isCrossedOff = (d: any) => d.is_required === false
  // "N/A" = requested but doesn't apply to us (reason goes in Notes). Kept in the
  // list, but excluded from the progress tally — neither outstanding nor a submission.
  const isNA = (d: any) => d.status === 'N/A'
  const crossedOffCount = documents.filter(isCrossedOff).length
  const requiredDocs = documents.filter((d: any) => !isCrossedOff(d))
  const countableDocs = requiredDocs.filter((d: any) => !isNA(d))
  // "Property" items are kept/printed at the property and intentionally not
  // uploaded to the portal, so they count as handled alongside "Submitted".
  const completed = countableDocs.filter((d: any) => d.status === 'Submitted' || d.status === 'Property').length
  const total = countableDocs.length
  const assignees = ['all', ...Array.from(new Set(documents.flatMap((d: any) => splitAssignees(d.assigned_to))))]

  const filteredDocs = documents.filter((d: any) => {
    if (isCrossedOff(d) && !showCrossedOff) return false
    const statusMatch = filterStatus === 'all' ? true : filterStatus === 'required' ? !isCrossedOff(d) : d.status === filterStatus
    const assigneeMatch = filterAssignee === 'all' ? true : splitAssignees(d.assigned_to).includes(filterAssignee)
    return statusMatch && assigneeMatch
  })

  // globalIndex must be the position in the full list, otherwise reordering
  // while filtered would swap the wrong rows.
  const indexedDocs = filteredDocs.map((doc: any) => ({
    ...doc,
    globalIndex: documents.findIndex((d: any) => d.id === doc.id),
  }))
  if (loading) return <div className="bg-white rounded-lg shadow p-6 text-gray-500">Loading documents...</div>

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
        <div className="flex flex-wrap justify-between items-center gap-2 mb-3">
          <span className="text-sm font-medium text-slate-700">Progress: <span className="text-slate-900 font-semibold">{completed} of {total}</span> handled <span className="text-slate-400 font-normal">(submitted or at property)</span></span>
          <div className="flex gap-2 flex-wrap">
            <Button variant="neutral" onClick={downloadAllUploads} disabled={zipping}><Icon name="download" /> {zipping ? 'Preparing ZIP…' : 'Download uploads (ZIP)'}</Button>
            <Button variant="neutral" onClick={() => setShowPacket(true)}><Icon name="file" /> Submission packet</Button>
            <Button variant="primary" onClick={() => setShowAddCustom(true)}><Icon name="plus" /> Add custom document</Button>
          </div>
        </div>
        <div className="w-full bg-slate-100 rounded-full h-2">
          <div className="bg-indigo-600 h-2 rounded-full transition-all" style={{ width: total > 0 ? `${(completed / total) * 100}%` : '0%' }} />
        </div>
        <p className="text-xs text-slate-400 mt-2">Tip: drag files from your computer onto any card to upload them to that item.</p>
      </div>

      {/* Filter Bar */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-3.5 space-y-2.5">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs text-slate-500 font-medium w-16">Status:</span>
          {['all', 'Not Started', 'In Progress', 'Uploaded', 'Submitted', 'Property', 'N/A', 'required'].map(status => (
            <button
              key={status}
              onClick={() => setFilterStatus(status)}
              className={`text-xs px-3 py-1 rounded-full border transition ${
                filterStatus === status
                  ? 'bg-indigo-600 text-white border-indigo-600'
                  : 'bg-white text-slate-600 border-slate-300 hover:border-indigo-400'
              }`}
            >
              {status === 'all' ? 'All' : status === 'required' ? 'Required only' : status}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs text-slate-500 font-medium w-16">Assigned:</span>
          {assignees.map((assignee: any) => (
            <button
              key={assignee}
              onClick={() => setFilterAssignee(assignee)}
              className={`text-xs px-3 py-1 rounded-full border transition ${
                filterAssignee === assignee
                  ? 'bg-indigo-600 text-white border-indigo-600'
                  : 'bg-white text-slate-600 border-slate-300 hover:border-indigo-400'
              }`}
            >
              {assignee === 'all' ? 'All' : assignee}
            </button>
          ))}
        </div>
        {crossedOffCount > 0 && (
          <div className="flex items-center gap-2 pt-1 border-t border-slate-100">
            <label className="flex items-center gap-2 text-xs text-slate-500 cursor-pointer">
              <input type="checkbox" className="accent-indigo-600" checked={showCrossedOff} onChange={(e: any) => setShowCrossedOff(e.target.checked)} />
              Show {crossedOffCount} crossed-off item{crossedOffCount === 1 ? '' : 's'}
            </label>
          </div>
        )}
      </div>

      <SortableList ids={indexedDocs.map((d: any) => d.id)} onReorder={reorderDocs} grid className="grid grid-cols-1 lg:grid-cols-2 gap-3 items-start">
        {indexedDocs.map((doc: any) => {
          const crossed = doc.is_required === false
          const files = parseAttachmentUrls(doc.file_url)
          return (
          <SortableRow key={doc.id} id={doc.id}>
            {(h) => (
            <div
              onDragOver={(e: any) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); if (dragDocId !== doc.id) setDragDocId(doc.id) } }}
              onDragLeave={(e: any) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragDocId((cur) => cur === doc.id ? null : cur) }}
              onDrop={(e: any) => { const f = e.dataTransfer?.files; if (f && f.length) { e.preventDefault(); setDragDocId(null); uploadDocFiles(doc, f); toast(`Uploading ${f.length} file${f.length > 1 ? 's' : ''} to “${doc.name}”…`, 'success') } }}
              className={`rounded-xl transition ${dragDocId === doc.id ? 'ring-2 ring-indigo-500 ring-offset-1' : ''}`}
            >
            <Card accent={docTone(doc.status || 'Not Started', crossed)} onClick={() => setOpenDocId(doc.id)}>
              <CardBody className="flex items-start gap-2.5">
                <DragHandle {...h} className="mt-0.5" />
                <input type="checkbox" onClick={(e: any) => e.stopPropagation()} checked={!crossed} onChange={(e: any) => updateDoc(doc.id, { is_required: e.target.checked })} title="Uncheck to cross this item off the list" className="mt-1 accent-indigo-600" />
                <div className="flex-1 min-w-0">
                  <div className="flex items-start justify-between gap-2">
                    <span className={`text-sm font-medium leading-snug ${crossed ? 'text-slate-400 line-through' : 'text-slate-800'}`}>
                      {doc.name}
                      {doc.is_custom && <span className="ml-1.5 align-middle"><StatusBadge tone="purple">Custom</StatusBadge></span>}
                    </span>
                    <StatusBadge tone={docTone(doc.status || 'Not Started', crossed)}>{doc.status || 'Not Started'}</StatusBadge>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {splitAssignees(doc.assigned_to).map((name: string) => <MetaChip key={name} icon={<Icon name="user" size={13} />}>{name}</MetaChip>)}
                    {doc.due_date && <MetaChip icon={<Icon name="calendar" size={13} />}>{formatDate(doc.due_date)}</MetaChip>}
                    {files.length > 0 && <MetaChip icon={<Icon name="paperclip" size={13} />}>{files.length}</MetaChip>}
                    {(() => { const n = parseTaskNotes(doc.notes).length; return n > 0 ? <MetaChip icon={<Icon name="message" size={13} />}>{n === 1 ? 'Note' : `${n} notes`}</MetaChip> : null })()}
                  </div>
                  {doc.status === 'N/A' && (() => {
                    const reason = parseTaskNotes(doc.notes).map((n: any) => n.text).filter(Boolean).join('; ')
                    return (
                      <p className="mt-1.5 text-xs text-slate-500 italic">
                        {reason ? `N/A — ${reason}` : 'N/A — add a reason in Notes'}
                      </p>
                    )
                  })()}
                </div>
              </CardBody>
            </Card>
            </div>
            )}
          </SortableRow>
          )
        })}
      </SortableList>

      {/* Binder item editor — opens in a side drawer when a card is clicked. */}
      {(() => {
        const doc = documents.find((d: any) => d.id === openDocId)
        if (!doc) return null
        const crossed = doc.is_required === false
        const files = parseAttachmentUrls(doc.file_url)
        return (
          <Drawer
            open={!!doc}
            onClose={() => setOpenDocId(null)}
            accent={docTone(doc.status || 'Not Started', crossed)}
            title={doc.name}
            subtitle={doc.status || 'Not Started'}
            footer={<Button variant="primary" onClick={() => setOpenDocId(null)}>Done</Button>}
          >
            <div className="space-y-4">
              <label className="flex items-center gap-2 text-sm text-slate-600">
                <input type="checkbox" className="accent-indigo-600" checked={!crossed} onChange={(e: any) => updateDoc(doc.id, { is_required: e.target.checked })} />
                Required for this MOR {crossed && <span className="text-slate-400">(crossed off)</span>}
              </label>
              <div>
                <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Status</label>
                <div className="mt-1">
                  <select value={doc.status || 'Not Started'} onChange={(e: any) => updateDoc(doc.id, { status: e.target.value })} className="text-sm px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-700 font-medium">
                    {DOC_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Assigned to</label>
                  <input type="text" placeholder="Name (separate two people with a comma)" value={doc.assigned_to || ''} onChange={(e: any) => updateDoc(doc.id, { assigned_to: e.target.value })} className="w-full mt-1 border border-slate-200 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                  <p className="text-[11px] text-slate-400 mt-1">Separate multiple people with a comma, e.g. “Alice, Bob.” The item shows for each when filtering by name.</p>
                </div>
                <div>
                  <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Due date</label>
                  <input type="date" value={doc.due_date || ''} onChange={(e: any) => updateDoc(doc.id, { due_date: e.target.value })} className="w-full mt-1 border border-slate-200 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                </div>
              </div>
              {(() => {
                const notes = parseTaskNotes(doc.notes)
                const saveNotes = (arr: PrepNote[]) => updateDoc(doc.id, { notes: serializeTaskNotes(arr.map(n => n.id === 'legacy' ? { ...n, id: newNoteId() } : n)) })
                const addNote = () => saveNotes([...notes, { id: newNoteId(), date: new Date().toISOString().slice(0, 10), text: '' }])
                const removeNote = (idx: number) => saveNotes(notes.filter((_, i) => i !== idx))
                const setDate = (idx: number, date: string) => saveNotes(notes.map((n, i) => i === idx ? { ...n, date } : n))
                const setText = (idx: number, text: string) => saveNotes(notes.map((n, i) => i === idx ? { ...n, text } : n))
                const isNA = doc.status === 'N/A'
                return (
                  <div>
                    <div className="flex items-center justify-between">
                      <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{isNA ? 'Notes / reason not applicable' : 'Notes'}</label>
                      <button onClick={addNote} className="text-xs font-medium text-indigo-600 hover:text-indigo-800"><Icon name="plus" size={12} /> Add note</button>
                    </div>
                    {isNA && <p className="mt-1 text-[11px] text-slate-400">Add the reason this item doesn’t apply as a note (e.g. waiting list closed, so no advertising required).</p>}
                    {notes.length === 0 ? (
                      <p className="mt-1 text-xs text-slate-400">No notes yet. Click “Add note” to start one.</p>
                    ) : (
                      <div className="mt-1 space-y-2">
                        {notes.map((note, idx) => (
                          <div key={note.id} className="rounded-lg border border-slate-200 p-2.5">
                            <div className="flex items-center justify-between gap-2 mb-1.5">
                              <input type="date" value={note.date || ''} onChange={(e: any) => setDate(idx, e.target.value)} className="border border-slate-200 rounded-md px-2 py-1 text-xs text-slate-600 focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                              <button onClick={() => removeNote(idx)} className="text-slate-300 hover:text-red-500" title="Remove note"><Icon name="trash" size={14} /></button>
                            </div>
                            <textarea key={note.id + '-text'} defaultValue={note.text || ''} onBlur={(e: any) => { if (e.target.value !== (note.text || '')) setText(idx, e.target.value) }} rows={2} placeholder="Write a note…" className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })()}
              <div>
                <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Files</label>
                <div
                  onDragOver={(e: any) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); if (!drawerDrag) setDrawerDrag(true) } }}
                  onDragLeave={(e: any) => { if (!e.currentTarget.contains(e.relatedTarget)) setDrawerDrag(false) }}
                  onDrop={(e: any) => { const f = e.dataTransfer?.files; if (f && f.length) { e.preventDefault(); setDrawerDrag(false); uploadDocFiles(doc, f); toast(`Uploading ${f.length} file${f.length > 1 ? 's' : ''}…`, 'success') } }}
                  className={`mt-2 rounded-lg border-2 border-dashed p-3 transition ${drawerDrag ? 'border-indigo-500 bg-indigo-50' : 'border-slate-200'}`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    {files.map((url: string, i: number) => {
                      const origin = fileOrigin(url, doc.id)
                      return (
                      <span key={i} className="inline-flex items-center gap-1.5 bg-slate-50 rounded-md pl-2.5 pr-1.5 py-1">
                        <button onClick={async () => { const err = await openStoredFile(url); if (err) toast(err, 'error') }} className="inline-flex items-center gap-1.5 text-xs text-indigo-600 hover:text-indigo-800"><Icon name="paperclip" size={14} />{attachmentFileName(url)}</button>
                        {origin === 'default' && <StatusBadge tone="indigo">Default</StatusBadge>}
                        {origin === 'prior' && <StatusBadge tone="amber">Last MOR</StatusBadge>}
                        <button onClick={() => removeDocFile(doc, url)} className="text-slate-300 hover:text-red-500" title="Remove file"><Icon name="x" size={13} /></button>
                      </span>
                      )
                    })}
                    <label className="cursor-pointer inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600 hover:text-indigo-800 border border-dashed border-slate-300 hover:border-indigo-400 rounded-md px-2.5 py-1">
                      <Icon name="upload" size={14} /> Upload file(s)
                      <input type="file" multiple className="hidden" onChange={async (e: any) => { await uploadDocFiles(doc, e.target.files); e.target.value = '' }} />
                    </label>
                  </div>
                  <p className="text-xs text-slate-400 mt-2">Drag files here, or use “Upload file(s).”</p>
                </div>
              </div>
            </div>
          </Drawer>
        )
      })()}

      {showPacket && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl p-6 w-full max-w-lg max-h-[80vh] overflow-y-auto shadow-xl">
            <h3 className="text-lg font-semibold text-slate-800 mb-1">Submission packet</h3>
            <p className="text-sm text-slate-500 mb-4">All uploaded documents for this property.</p>
            {documents.filter((d: any) => parseAttachmentUrls(d.file_url).length > 0).length === 0 ? (
              <p className="text-sm text-slate-500 text-center py-4">No files uploaded yet.</p>
            ) : (
              <div className="space-y-2">
                {documents.filter((d: any) => parseAttachmentUrls(d.file_url).length > 0).map((doc: any) => (
                  <div key={doc.id} className="flex items-start justify-between p-3 border border-slate-200 rounded-lg">
                    <div className="flex-1">
                      <p className="text-sm font-medium text-slate-800">{doc.name}</p>
                      <p className="text-xs text-slate-500">{doc.status}</p>
                    </div>
                    <div className="flex flex-col items-end gap-1 ml-3">
                      {parseAttachmentUrls(doc.file_url).map((url: string, i: number) => (
                        <button key={i} onClick={async () => { const err = await openStoredFile(url); if (err) toast(err, 'error') }} className="inline-flex items-center gap-1.5 text-xs text-indigo-600 hover:text-indigo-800 text-right"><Icon name="paperclip" size={14} /> {attachmentFileName(url)}</button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="mt-4 p-3 bg-slate-50 rounded-lg text-xs text-slate-500">
              To share this packet, right-click each file link and select "Save link as" to download.
            </div>
            <div className="flex justify-end mt-4">
              <Button variant="neutral" onClick={() => setShowPacket(false)}>Close</Button>
            </div>
          </div>
        </div>
      )}

      {showAddCustom && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl p-6 w-full max-w-md shadow-xl">
            <h3 className="text-lg font-semibold text-slate-800 mb-4">Add custom document</h3>
            <div className="space-y-3">
              <input type="text" placeholder="Document name *" value={customDoc.name} onChange={(e: any) => setCustomDoc({...customDoc, name: e.target.value})} className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
              <input type="text" placeholder="Assigned to" value={customDoc.assigned_to} onChange={(e: any) => setCustomDoc({...customDoc, assigned_to: e.target.value})} className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
              <input type="date" value={customDoc.due_date || ''} onChange={(e: any) => setCustomDoc({...customDoc, due_date: e.target.value || null})} className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
              <input type="text" placeholder="Notes" value={customDoc.notes} onChange={(e: any) => setCustomDoc({...customDoc, notes: e.target.value})} className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
              <label className="flex items-center gap-2 text-sm text-slate-600">
                <input type="checkbox" className="accent-indigo-600" checked={customDoc.addToTemplate || false} onChange={(e: any) => setCustomDoc({...customDoc, addToTemplate: e.target.checked})} />
                Add to template (include on all future properties)
              </label>
            </div>
            <div className="flex gap-3 justify-end mt-4">
              <Button variant="ghost" onClick={() => setShowAddCustom(false)}>Cancel</Button>
              <Button variant="primary" onClick={addCustomDoc}>Add document</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
function TasksTab({ propertyId, morId, mors, currentMor, onUpdateMor, property }: any) {
  const { toast, confirm } = useToast()
  const [tasks, setTasks] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [addModal, setAddModal] = useState<any>(null) // { category, title, description, addToTemplate, newCategory }
  const [openTaskId, setOpenTaskId] = useState<string | null>(null)
  const [filterAssignee, setFilterAssignee] = useState('all')
  const [prepSummary, setPrepSummary] = useState<string>(currentMor?.prep_summary || '')
  const [summaryBusy, setSummaryBusy] = useState(false)
  const [summaryMsg, setSummaryMsg] = useState('')

  useEffect(() => {
    fetchTasks()
  }, [propertyId, morId])

  // Keep the summary box in sync with the selected MOR.
  useEffect(() => { setPrepSummary(currentMor?.prep_summary || '') }, [morId, currentMor?.prep_summary])

  const saveSummary = async (text: string) => {
    if (!morId) return
    const { error } = await supabase.from('mors').update({ prep_summary: text || null }).eq('id', morId)
    if (error) { toast('Could not save summary — make sure the prep_summary migration has been run. (' + error.message + ')', 'error'); return }
    if (onUpdateMor) onUpdateMor()
  }

  const summarizeApi = async (body: any): Promise<string | null> => {
    const { data: { session } } = await supabase.auth.getSession()
    const r = await fetch('/api/summarize-mor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` },
      body: JSON.stringify(body),
    })
    const d = await r.json()
    if (d.error) throw new Error(d.error)
    return d.summary || null
  }

  // Summarize the most recent prior MOR's findings + responses.
  const generateFromLastMor = async () => {
    const closed = (mors || [])
      .filter((m: any) => m.id !== morId && (m.status === 'Completed' || (Array.isArray(m.activity_log) && m.activity_log.some((e: any) => e?.type === 'closed'))))
      .sort((a: any, b: any) => new Date(b.mor_date || 0).getTime() - new Date(a.mor_date || 0).getTime())
    const prior = closed[0] || (mors || []).filter((m: any) => m.id !== morId).sort((a: any, b: any) => new Date(b.mor_date || 0).getTime() - new Date(a.mor_date || 0).getTime())[0]
    if (!prior) { toast('No prior MOR found in the program. Upload the last MOR report to scan it instead.', 'warning'); return }
    setSummaryBusy(true); setSummaryMsg('Reading the last MOR’s findings…')
    try {
      const { data: findings } = await supabase.from('findings').select('finding, response, status').eq('mor_id', prior.id)
      if (!findings || findings.length === 0) { toast('The last MOR has no findings recorded. Upload the report to scan it instead.', 'warning'); return }
      setSummaryMsg('Summarizing…')
      const summary = await summarizeApi({ findings })
      if (summary) { setPrepSummary(summary); await saveSummary(summary); toast('Summary generated.', 'success') }
    } catch (err: any) {
      toast(err?.message ? `Could not summarize: ${err.message}` : 'Could not summarize. Please try again.', 'error')
    }
    setSummaryBusy(false); setSummaryMsg('')
  }

  // Scan an uploaded MOR PDF and summarize it (for properties with no prior MOR in the program).
  const uploadAndScanMor = async (fileList: FileList | null) => {
    const file = Array.from(fileList || [])[0]
    if (!file) return
    setSummaryBusy(true); setSummaryMsg('Reading the report…')
    try {
      const base64 = await new Promise<string>((resolve) => {
        const reader = new FileReader()
        reader.onload = () => resolve((reader.result as string).split(',')[1])
        reader.readAsDataURL(file)
      })
      setSummaryMsg('Scanning and summarizing…')
      const summary = await summarizeApi({ base64PDF: base64 })
      if (summary) { setPrepSummary(summary); await saveSummary(summary); toast('Summary generated from the uploaded report.', 'success') }
    } catch (err: any) {
      toast(err?.message ? `Could not summarize: ${err.message}` : 'Could not summarize. Please try again.', 'error')
    }
    setSummaryBusy(false); setSummaryMsg('')
  }

  // --- Tenant MOR inspection notice (from the "Send Notice to tenants" card) ---
  const noticeIsAvailable = (t: any) => /notice/i.test(t?.title || '') && /tenant/i.test(t?.title || '')
  const noticeDateStr = () => (currentMor?.mor_date ? formatDate(currentMor.mor_date) : '____________')
  const propName = () => property?.name || '____________'
  const todayStr = () => new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
  const noticeLines = () => [
    `Please be aware that on ${noticeDateStr()}, ${propName()} will have a Management Occupancy Review (MOR).`,
    'As part of this review, the inspector may need to enter your unit. The inspector will be accompanied by management/maintenance at all times.',
    'Please consider this your 48 hour notice.',
  ]
  const generateNoticeWord = async () => {
    const R = (text: string, opts: any = {}) => new TextRun({ text, size: 24, ...opts })
    const kids: any[] = [
      new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 120 }, children: [R('MOR Inspection Notice', { bold: true, size: 32 })] }),
      new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 320 }, children: [R(todayStr(), { size: 22 })] }),
      new Paragraph({ spacing: { after: 240 }, children: [R('ATTENTION ALL TENANTS:', { bold: true })] }),
      ...noticeLines().map(t => new Paragraph({ spacing: { after: 220 }, children: [R(t)] })),
      new Paragraph({ spacing: { before: 700 }, children: [new TextRun({ text: ' '.repeat(42), underline: {}, size: 24 }), R('      '), new TextRun({ text: ' '.repeat(20), underline: {}, size: 24 })] }),
      new Paragraph({ children: [R('Property Manager'), R(' '.repeat(40)), R('Date')] }),
    ]
    const doc = new Document({ sections: [{ properties: { page: { margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } }, children: kids }] })
    saveAs(await Packer.toBlob(doc), `MOR Inspection Notice — ${property?.name || 'property'}.docx`)
  }
  const generateNoticePDF = () => {
    const esc = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const w = window.open('', '_blank')
    if (!w) { toast('Please allow pop-ups to print.', 'warning'); return }
    const body = `<h1>MOR Inspection Notice</h1><p class="date">${esc(todayStr())}</p>`
      + `<p class="attn">ATTENTION ALL TENANTS:</p>`
      + noticeLines().map(t => `<p>${esc(t)}</p>`).join('')
      + `<div class="sig"><div><div class="line"></div>Property Manager</div><div><div class="line short"></div>Date</div></div>`
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>MOR Inspection Notice — ${esc(property?.name || '')}</title><style>
      *{box-sizing:border-box;} @page{margin:1in;}
      body{font-family:'Calibri','Segoe UI',Arial,sans-serif;color:#111;font-size:13pt;line-height:1.5;max-width:7in;margin:0 auto;padding:18px;}
      h1{text-align:center;font-size:20pt;margin:0 0 6px;}
      .date{text-align:center;margin:0 0 28px;}
      .attn{font-weight:bold;margin:0 0 16px;}
      p{margin:0 0 14px;}
      .sig{display:flex;gap:40px;margin-top:70px;}
      .sig .line{border-bottom:1px solid #000;height:1.4em;width:260px;margin-bottom:3px;}
      .sig .line.short{width:150px;}
    </style></head><body>${body}<script>window.onload=function(){setTimeout(function(){window.print()},300)}<\/script></body></html>`)
    w.document.close()
  }

  // Order by sort_order (falling back to created_at). Resilient to the
  // sort_order column not existing yet (treated as 0).
  const sortTasks = (arr: any[]) =>
    [...arr].sort((a, b) =>
      ((a.sort_order ?? 0) - (b.sort_order ?? 0)) ||
      (new Date(a.created_at).getTime() - new Date(b.created_at).getTime()))

  const fetchTasks = async () => {
    setLoading(true)
    if (!morId) { setLoading(false); return }
    const { data } = await supabase.from('tasks').select('*').eq('property_id', propertyId).eq('mor_id', morId).order('created_at')
    if (data && data.length > 0) {
      setTasks(sortTasks(data))
    } else {
      await loadFromTemplates()
    }
    setLoading(false)
  }

  // Seed a MOR's Prep list from the templates, copying the category, the default
  // description, and any template document so it appears on every new MOR.
  const loadFromTemplates = async () => {
    const { data: tmpl } = await supabase.from('task_templates').select('*').order('sort_order')
    if (tmpl && tmpl.length > 0) {
      const ordered = sortTasks(tmpl)
      const rows = ordered.map((t: any, i: number) => ({
        property_id: propertyId,
        mor_id: morId,
        category: t.category || 'Other',
        title: t.title,
        description: t.description || null,
        document_url: t.document_url || null,
        assigned_to: '',
        due_date: null,
        completed: false,
        is_custom: false,
        sort_order: t.sort_order ?? i,
      }))
      const { data: inserted } = await supabase.from('tasks').insert(rows).select()
      if (inserted) setTasks(sortTasks(inserted))
    } else {
      setTasks([])
    }
  }

  const updateTask = async (id: any, updates: any) => {
    // Apply locally first so controlled inputs track typing without waiting on
    // the network (otherwise fast typing drops characters / jumps the caret).
    setTasks(tasks => tasks.map((t: any) => t.id === id ? { ...t, ...updates } : t))
    const { error } = await supabase.from('tasks').update(updates).eq('id', id)
    if (error) { toast('Error saving task: ' + error.message, 'error'); return }
    if (updates.completed === true) toast('Task completed.', 'success')
  }

  const removeTask = async (id: any) => {
    const { error } = await supabase.from('tasks').delete().eq('id', id)
    if (error) { toast('Error removing item: ' + error.message, 'error'); return }
    setTasks(tasks => tasks.filter((t: any) => t.id !== id))
  }

  const removeCategory = async (category: string) => {
    const ids = tasks.filter((t: any) => (t.category || 'Other') === category).map((t: any) => t.id)
    if (!ids.length) return
    const ok = await confirm({ title: 'Remove category?', message: `Remove "${category}" and its ${ids.length} item${ids.length === 1 ? '' : 's'} from this MOR?`, confirmLabel: 'Remove', danger: true })
    if (!ok) return
    const { error } = await supabase.from('tasks').delete().in('id', ids)
    if (error) { toast('Error removing category: ' + error.message, 'error'); return }
    setTasks(tasks => tasks.filter((t: any) => !ids.includes(t.id)))
  }

  const resetToTemplate = async () => {
    const ok = await confirm({ title: 'Reset Prep list?', message: 'Delete this MOR’s current Prep items and reload them from the templates? Notes, dates, and uploads on the current items will be lost.', confirmLabel: 'Reset', danger: true })
    if (!ok) return
    await supabase.from('tasks').delete().eq('property_id', propertyId).eq('mor_id', morId)
    setTasks([])
    await loadFromTemplates()
    toast('Prep list reset from templates.', 'success')
  }

  // Upload one or more documents for a checklist task, appending to existing ones.
  const uploadTaskFiles = async (task: any, fileList: FileList | null) => {
    const files = Array.from(fileList || [])
    if (!files.length) return
    const existing = parseAttachmentUrls(task.document_url)
    const added: string[] = []
    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_')
      const filePath = `${propertyId}/tasks/${task.id}/${Date.now()}-${i}/${safeName}`
      const { error } = await supabase.storage.from('mor-documents').upload(filePath, file, { upsert: true })
      if (error) { toast(`Error uploading ${file.name}: ${error.message}`, 'error'); continue }
      const { data: urlData } = supabase.storage.from('mor-documents').getPublicUrl(filePath)
      added.push(urlData.publicUrl)
    }
    if (added.length) await updateTask(task.id, { document_url: serializeAttachmentUrls([...existing, ...added]) })
  }

  const removeTaskFile = async (task: any, url: string) => {
    const remaining = parseAttachmentUrls(task.document_url).filter((u: string) => u !== url)
    await updateTask(task.id, { document_url: serializeAttachmentUrls(remaining) })
  }

  const saveAddModal = async () => {
    const m = addModal
    if (!m) return
    const category = (m.newCategory ? m.category?.trim() : m.category) || 'Other'
    if (!m.title?.trim()) { toast('Enter an item name.', 'warning'); return }
    const taskData = {
      category,
      title: m.title.trim(),
      description: m.description?.trim() || null,
      assigned_to: null, due_date: null, completed: false,
      property_id: propertyId, mor_id: morId, is_custom: true,
      sort_order: tasks.length,
    }
    const { data, error } = await supabase.from('tasks').insert([taskData]).select()
    if (error) { toast('Error adding item: ' + error.message, 'error'); return }
    if (m.addToTemplate) {
      const { data: last } = await supabase.from('task_templates').select('sort_order').order('sort_order', { ascending: false }).limit(1)
      const nextOrder = (last && last[0]?.sort_order != null ? last[0].sort_order : tasks.length) + 1
      await supabase.from('task_templates').insert([{ category, title: taskData.title, description: taskData.description, sort_order: nextOrder }])
    }
    if (data) setTasks(sortTasks([...tasks, ...data]))
    setAddModal(null)
    toast('Item added.', 'success')
  }

  // Drag-to-reorder within a category; persists the full sort_order.
  const reorderTasks = async (category: string, newIds: string[]) => {
    const sortedNow = sortTasks(tasks)
    const cats: string[] = []
    for (const t of sortedNow) { const c = t.category || 'Other'; if (!cats.includes(c)) cats.push(c) }
    const byId = new Map(tasks.map((t: any) => [t.id, t]))
    const flat: any[] = []
    for (const c of cats) {
      if (c === category) { for (const id of newIds) { const t = byId.get(id); if (t) flat.push(t) } }
      else { for (const t of sortedNow.filter((x: any) => (x.category || 'Other') === c)) flat.push(t) }
    }
    const prevById = new Map(tasks.map((t: any) => [t.id, t]))
    const updated = flat.map((t: any, i: number) => ({ ...t, sort_order: i }))
    setTasks(updated)
    const changed = updated.filter((t: any) => prevById.get(t.id)?.sort_order !== t.sort_order)
    const results = await Promise.all(changed.map((t: any) => supabase.from('tasks').update({ sort_order: t.sort_order }).eq('id', t.id)))
    const err = results.find((r: any) => r.error)
    if (err?.error) toast('Error reordering prep items: ' + err.error.message, 'error')
  }

  const completed = tasks.filter((t: any) => t.completed).length
  const total = tasks.length

  // Group by category, preserving the order categories first appear in.
  const sorted = sortTasks(tasks)
  // Assignee filter: an item can be assigned to several people (comma-separated)
  // and shows when filtering by any of them.
  const assignees = ['all', ...Array.from(new Set(tasks.flatMap((t: any) => splitAssignees(t.assigned_to))))]
  // If the filtered-on person no longer exists (e.g. they were just unassigned),
  // fall back to "all" so the list can't get stuck empty with no way to reset.
  const effectiveAssignee = assignees.includes(filterAssignee) ? filterAssignee : 'all'
  const visibleTasks = effectiveAssignee === 'all' ? sorted : sorted.filter((t: any) => splitAssignees(t.assigned_to).includes(effectiveAssignee))
  const categories: string[] = []
  for (const t of sorted) { const c = t.category || 'Other'; if (!categories.includes(c)) categories.push(c) }

  if (loading) return <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 text-slate-500">Loading prep list…</div>

  return (
    <div className="space-y-4">
      {/* Previous MOR summary — issues to work on in prep for the next one. */}
      <FileDrop onFiles={(fl) => { if (!summaryBusy) uploadAndScanMor(fl) }} disabled={summaryBusy} className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
        <div className="flex flex-wrap items-start justify-between gap-2 mb-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-800">Last MOR summary</h3>
            <p className="text-xs text-slate-500">Major issues (and recurring ones) to work on before the next MOR. Drag a MOR PDF here to scan it.</p>
          </div>
          <div className="flex gap-2 flex-wrap items-center">
            <Button variant="neutral" size="sm" onClick={generateFromLastMor} disabled={summaryBusy}><Icon name="refresh" /> Generate from last MOR</Button>
            <label className={`inline-flex items-center gap-1.5 rounded-lg font-medium text-xs px-2.5 py-1 border transition cursor-pointer ${summaryBusy ? 'opacity-50 pointer-events-none border-slate-300 text-slate-400' : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'}`}>
              <Icon name="upload" size={14} /> Upload MOR to scan
              <input type="file" accept=".pdf" className="hidden" disabled={summaryBusy} onChange={async (e: any) => { await uploadAndScanMor(e.target.files); e.target.value = '' }} />
            </label>
          </div>
        </div>
        {summaryBusy && <p className="text-xs text-indigo-600 mb-2 inline-flex items-center gap-1.5"><Icon name="clock" size={13} /> {summaryMsg || 'Working…'}</p>}
        <textarea
          value={prepSummary}
          onChange={(e: any) => setPrepSummary(e.target.value)}
          onBlur={(e: any) => { if (e.target.value !== (currentMor?.prep_summary || '')) saveSummary(e.target.value) }}
          rows={prepSummary ? 10 : 3}
          placeholder="Generate a summary from the last MOR, or upload a MOR to scan…"
          className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm font-mono focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none"
        />
      </FileDrop>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
        <div className="flex flex-wrap justify-between items-center gap-2 mb-3">
          <span className="text-sm font-medium text-slate-700">Progress: <span className="text-slate-900 font-semibold">{completed} of {total}</span> completed</span>
          <div className="flex gap-2 flex-wrap">
            <Button variant="neutral" onClick={resetToTemplate}><Icon name="refresh" /> Reset to template</Button>
            <Button variant="primary" onClick={() => setAddModal({ category: categories[0] || '', title: '', description: '', addToTemplate: false, newCategory: !categories.length })}><Icon name="plus" /> Add prep item</Button>
          </div>
        </div>
        <div className="w-full bg-slate-100 rounded-full h-2">
          <div className="bg-indigo-600 h-2 rounded-full transition-all" style={{ width: total > 0 ? `${(completed / total) * 100}%` : '0%' }} />
        </div>
        {assignees.length > 1 && (
          <div className="flex items-center gap-2 flex-wrap mt-3 pt-3 border-t border-slate-100">
            <span className="text-xs text-slate-500 font-medium w-16">Assigned:</span>
            {assignees.map((assignee: any) => (
              <button
                key={assignee}
                onClick={() => setFilterAssignee(assignee)}
                className={`text-xs px-3 py-1 rounded-full border transition ${
                  effectiveAssignee === assignee ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-600 border-slate-300 hover:border-indigo-400'
                }`}
              >
                {assignee === 'all' ? 'All' : assignee}
              </button>
            ))}
          </div>
        )}
      </div>

      {total === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-8 text-center text-slate-500 text-sm">No prep items yet. Click “Add prep item”, or “Reset to template” to load the standard list.</div>
      ) : categories.map((cat) => {
        const items = visibleTasks.filter((t: any) => (t.category || 'Other') === cat)
        if (items.length === 0) return null
        return (
          <div key={cat} className="space-y-3 pt-5">
            <div className="flex items-center justify-between gap-2 border-b border-slate-200 pb-2">
              <h3 className="text-lg font-semibold text-slate-800">{cat}</h3>
              <div className="flex gap-3">
                <button onClick={() => setAddModal({ category: cat, title: '', description: '', addToTemplate: false, newCategory: false })} className="text-xs font-medium text-indigo-600 hover:text-indigo-800">+ Add item</button>
                <button onClick={() => removeCategory(cat)} className="text-xs text-slate-400 hover:text-red-500">Remove category</button>
              </div>
            </div>
            <SortableList ids={items.map((t: any) => t.id)} onReorder={(ids) => reorderTasks(cat, ids)} grid className="grid grid-cols-1 lg:grid-cols-2 gap-3 items-start">
              {items.map((task: any) => {
                const files = parseAttachmentUrls(task.document_url)
                return (
                <SortableRow key={task.id} id={task.id}>
                  {(h) => (
                  <Card accent={task.completed ? 'green' : 'slate'} onClick={() => setOpenTaskId(task.id)}>
                    <CardBody className="flex items-start gap-2.5">
                      <DragHandle {...h} className="mt-0.5" />
                      <input type="checkbox" onClick={(e: any) => e.stopPropagation()} checked={task.completed} onChange={(e: any) => updateTask(task.id, { completed: e.target.checked })} className="mt-1 accent-indigo-600" />
                      <div className="flex-1 min-w-0">
                        <span className={`text-sm font-medium leading-snug ${task.completed ? 'line-through text-slate-400' : 'text-slate-800'}`}>
                          {task.title}
                          {task.is_custom && <span className="ml-1.5 align-middle"><StatusBadge tone="purple">Custom</StatusBadge></span>}
                        </span>
                        {task.description && <p className="mt-1 text-xs text-slate-500 line-clamp-2">{task.description}</p>}
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          {splitAssignees(task.assigned_to).map((name: string) => <MetaChip key={name} icon={<Icon name="user" size={13} />}>{name}</MetaChip>)}
                          {task.due_date && <MetaChip icon={<Icon name="calendar" size={13} />}>{formatDate(task.due_date)}</MetaChip>}
                          {files.length > 0 && <MetaChip icon={<Icon name="paperclip" size={13} />}>{files.length}</MetaChip>}
                          {(() => { const n = parseTaskNotes(task.notes).length; return n > 0 ? <MetaChip icon={<Icon name="message" size={13} />}>{n === 1 ? 'Note' : `${n} notes`}</MetaChip> : null })()}
                        </div>
                      </div>
                    </CardBody>
                  </Card>
                  )}
                </SortableRow>
                )
              })}
            </SortableList>
          </div>
        )
      })}

      {/* Prep item editor — opens in a side drawer when a card is clicked. */}
      {(() => {
        const task = tasks.find((t: any) => t.id === openTaskId)
        if (!task) return null
        const files = parseAttachmentUrls(task.document_url)
        return (
          <Drawer
            open={!!task}
            onClose={() => setOpenTaskId(null)}
            accent={task.completed ? 'green' : 'slate'}
            title={task.title}
            subtitle={task.category || 'Other'}
            footer={
              <>
                <Button variant="danger" onClick={() => { removeTask(task.id); setOpenTaskId(null) }}><Icon name="trash" /> Remove</Button>
                <Button variant="primary" onClick={() => setOpenTaskId(null)}>Done</Button>
              </>
            }
          >
            <div className="space-y-4">
              {noticeIsAvailable(task) && (
                <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-3">
                  <div className="text-sm font-medium text-slate-700">Generate the 48-hour tenant notice</div>
                  <p className="text-xs text-slate-500 mt-0.5">Uses this property’s name{currentMor?.mor_date ? ` and the MOR date (${formatDate(currentMor.mor_date)})` : ' (set the MOR date to fill it in)'}.</p>
                  <div className="flex gap-2 mt-2">
                    <Button variant="neutral" onClick={generateNoticePDF}><Icon name="file" /> Print / PDF</Button>
                    <Button variant="neutral" onClick={generateNoticeWord}><Icon name="file" /> Word</Button>
                  </div>
                </div>
              )}
              <label className="flex items-center gap-2 text-sm text-slate-600">
                <input type="checkbox" className="accent-indigo-600" checked={task.completed} onChange={(e: any) => updateTask(task.id, { completed: e.target.checked })} />
                Completed
              </label>
              <div>
                <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Description / instructions</label>
                <textarea key={task.id + '-desc'} defaultValue={task.description || ''} onBlur={(e: any) => { if (e.target.value !== (task.description || '')) updateTask(task.id, { description: e.target.value || null }) }} rows={3} placeholder="Description / instructions…" className="w-full mt-1 border border-slate-200 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Assigned to</label>
                  <input type="text" placeholder="Name (separate two people with a comma)" value={task.assigned_to || ''} onChange={(e: any) => updateTask(task.id, { assigned_to: e.target.value })} className="w-full mt-1 border border-slate-200 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                </div>
                <div>
                  <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Due date</label>
                  <input type="date" value={task.due_date || ''} onChange={(e: any) => updateTask(task.id, { due_date: e.target.value })} className="w-full mt-1 border border-slate-200 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                </div>
              </div>
              {(() => {
                const notes = parseTaskNotes(task.notes)
                // Legacy single notes get a real id the first time they're saved.
                const normalize = (arr: PrepNote[]): PrepNote[] => arr.map(n => n.id === 'legacy' ? { ...n, id: newNoteId() } : n)
                const saveNotes = (arr: PrepNote[]) => updateTask(task.id, { notes: serializeTaskNotes(normalize(arr)) })
                const addNote = () => saveNotes([...notes, { id: newNoteId(), date: new Date().toISOString().slice(0, 10), text: '' }])
                const removeNote = (idx: number) => saveNotes(notes.filter((_, i) => i !== idx))
                const setDate = (idx: number, date: string) => saveNotes(notes.map((n, i) => i === idx ? { ...n, date } : n))
                const setText = (idx: number, text: string) => saveNotes(notes.map((n, i) => i === idx ? { ...n, text } : n))
                return (
                  <div onClick={(e: any) => e.stopPropagation()}>
                    <div className="flex items-center justify-between">
                      <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Notes</label>
                      <button onClick={addNote} className="text-xs font-medium text-indigo-600 hover:text-indigo-800"><Icon name="plus" size={12} /> Add note</button>
                    </div>
                    {notes.length === 0 ? (
                      <p className="mt-1 text-xs text-slate-400">No notes yet. Click “Add note” to start one.</p>
                    ) : (
                      <div className="mt-1 space-y-2">
                        {notes.map((note, idx) => (
                          <div key={note.id} className="rounded-lg border border-slate-200 p-2.5">
                            <div className="flex items-center justify-between gap-2 mb-1.5">
                              <input type="date" value={note.date || ''} onChange={(e: any) => setDate(idx, e.target.value)} className="border border-slate-200 rounded-md px-2 py-1 text-xs text-slate-600 focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                              <button onClick={() => removeNote(idx)} className="text-slate-300 hover:text-red-500" title="Remove note"><Icon name="trash" size={14} /></button>
                            </div>
                            <textarea key={note.id + '-text'} defaultValue={note.text || ''} onBlur={(e: any) => { if (e.target.value !== (note.text || '')) setText(idx, e.target.value) }} rows={2} placeholder="Write a note…" className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })()}
              <div>
                <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Documents</label>
                <FileDrop onFiles={(fl) => uploadTaskFiles(task, fl)} className="mt-2 border-2 border-dashed border-slate-200 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    {files.map((url: string, i: number) => (
                      <span key={i} className="inline-flex items-center gap-1.5 bg-slate-50 rounded-md pl-2.5 pr-1.5 py-1">
                        <button onClick={async () => { const err = await openStoredFile(url); if (err) toast(err, 'error') }} className="inline-flex items-center gap-1.5 text-xs text-indigo-600 hover:text-indigo-800"><Icon name="paperclip" size={14} />{attachmentFileName(url)}</button>
                        <button onClick={() => removeTaskFile(task, url)} className="text-slate-300 hover:text-red-500" title="Remove file"><Icon name="x" size={13} /></button>
                      </span>
                    ))}
                    <label className="cursor-pointer inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600 hover:text-indigo-800 border border-dashed border-slate-300 hover:border-indigo-400 rounded-md px-2.5 py-1">
                      <Icon name="upload" size={14} /> Upload document(s)
                      <input type="file" multiple className="hidden" onChange={async (e: any) => { await uploadTaskFiles(task, e.target.files); e.target.value = '' }} />
                    </label>
                  </div>
                  <p className="text-xs text-slate-400 mt-2">Drag files here, or use “Upload document(s).”</p>
                </FileDrop>
              </div>
            </div>
          </Drawer>
        )
      })()}

      {addModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl p-6 w-full max-w-md shadow-xl">
            <h3 className="text-lg font-semibold text-slate-800 mb-4">Add prep item</h3>
            <div className="space-y-3">
              <div>
                <label className="block text-xs text-slate-500 mb-1">Category</label>
                {addModal.newCategory ? (
                  <div className="flex gap-2">
                    <input type="text" autoFocus placeholder="New category name" value={addModal.category} onChange={(e: any) => setAddModal({ ...addModal, category: e.target.value })} className="flex-1 border border-slate-300 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                    {categories.length > 0 && <button onClick={() => setAddModal({ ...addModal, newCategory: false, category: categories[0] })} className="text-xs text-slate-500 px-2">Pick existing</button>}
                  </div>
                ) : (
                  <div className="flex gap-2">
                    <select value={addModal.category} onChange={(e: any) => setAddModal({ ...addModal, category: e.target.value })} className="flex-1 border border-slate-300 rounded-lg px-3 py-2 text-sm">
                      {categories.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                    <button onClick={() => setAddModal({ ...addModal, newCategory: true, category: '' })} className="text-xs text-indigo-600 px-2">+ New</button>
                  </div>
                )}
              </div>
              <input type="text" placeholder="Item name *" value={addModal.title} onChange={(e: any) => setAddModal({ ...addModal, title: e.target.value })} className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
              <textarea placeholder="Description (optional)" value={addModal.description} onChange={(e: any) => setAddModal({ ...addModal, description: e.target.value })} rows={2} className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
              <label className="flex items-center gap-2 text-sm text-slate-600">
                <input type="checkbox" className="accent-indigo-600" checked={addModal.addToTemplate} onChange={(e: any) => setAddModal({ ...addModal, addToTemplate: e.target.checked })} />
                Save to template (include on every new MOR)
              </label>
            </div>
            <div className="flex gap-3 justify-end mt-4">
              <Button variant="ghost" onClick={() => setAddModal(null)}>Cancel</Button>
              <Button variant="primary" onClick={saveAddModal}>Add item</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function MeetingsTab({ propertyId, morId }: any) {
  const { toast } = useToast()
  const [meetings, setMeetings] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [showAddMeeting, setShowAddMeeting] = useState(false)
  const [newMeeting, setNewMeeting] = useState<any>({ meeting_date: '', attendees: '', notes: '', action_items: '' })

  useEffect(() => {
    fetchMeetings()
  }, [propertyId, morId])

 const fetchMeetings = async () => {
    setLoading(true)
    if (!morId) { setLoading(false); return }
    const { data } = await supabase.from('meetings').select('*').eq('property_id', propertyId).eq('mor_id', morId).order('meeting_date', { ascending: false })
    if (data) setMeetings(data)
    setLoading(false)
  }

  const addMeeting = async (e: any) => {
    if (e) e.preventDefault()
    if (!newMeeting.notes) return
    const { data, error } = await supabase.from('meetings').insert([{
      property_id: propertyId,
      mor_id: morId,
      meeting_date: newMeeting.meeting_date || null,
      attendees: newMeeting.attendees || null,
      notes: newMeeting.notes,
      action_items: newMeeting.action_items || null
    }]).select()
    if (error) { toast('Error saving meeting: ' + error.message, 'error'); return }
    if (data) {
      setMeetings([...data, ...meetings])
      setNewMeeting({ meeting_date: '', attendees: '', notes: '', action_items: '' })
      setShowAddMeeting(false)
      toast('Meeting saved.', 'success')
    }
  }

  const deleteMeeting = async (id: any) => {
    const { error } = await supabase.from('meetings').delete().eq('id', id)
    if (error) { toast('Error deleting meeting: ' + error.message, 'error'); return }
    setMeetings(meetings.filter((m: any) => m.id !== id))
    toast('Meeting deleted.', 'success')
  }

  if (loading) return <div className="bg-white rounded-lg shadow p-6 text-gray-500">Loading meetings...</div>

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <h2 className="text-lg font-bold text-gray-800">Meeting Notes</h2>
        <button onClick={() => setShowAddMeeting(true)} className="bg-blue-600 text-white px-3 py-1 rounded text-sm hover:bg-blue-700">+ Log Meeting</button>
      </div>

      {meetings.length === 0 ? (
        <div className="bg-white rounded-lg shadow p-6 text-center text-gray-500 text-sm">No meetings logged yet. Click "+ Log Meeting" to add one.</div>
      ) : (
        <div className="space-y-3">
          {meetings.map((meeting: any) => (
            <div key={meeting.id} className="bg-white rounded-lg shadow p-5">
              <div className="flex justify-between items-start">
                <div>
                  <p className="text-sm font-medium text-gray-800">
                    {meeting.meeting_date ? formatDate(meeting.meeting_date) : 'No date'}
                  </p>
                  {meeting.attendees && <p className="text-xs text-gray-500 mt-1">Attendees: {meeting.attendees}</p>}
                </div>
                <button onClick={() => deleteMeeting(meeting.id)} className="text-red-400 hover:text-red-600 text-xs">Delete</button>
              </div>
              <div className="mt-3">
                <p className="text-xs text-gray-500 font-medium mb-1">Notes:</p>
                <p className="text-sm text-gray-700 whitespace-pre-wrap">{meeting.notes}</p>
              </div>
              {meeting.action_items && (
                <div className="mt-3">
                  <p className="text-xs text-gray-500 font-medium mb-1">Action Items:</p>
                  <p className="text-sm text-gray-700 whitespace-pre-wrap">{meeting.action_items}</p>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {showAddMeeting && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg p-6 w-full max-w-lg">
            <h3 className="text-lg font-bold mb-4">Log Meeting</h3>
            <div className="space-y-3">
              <input type="date" value={newMeeting.meeting_date} onChange={(e: any) => setNewMeeting({...newMeeting, meeting_date: e.target.value})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
              <input type="text" placeholder="Attendees" value={newMeeting.attendees} onChange={(e: any) => setNewMeeting({...newMeeting, attendees: e.target.value})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
              <textarea placeholder="Meeting notes *" value={newMeeting.notes} onChange={(e: any) => setNewMeeting({...newMeeting, notes: e.target.value})} rows={4} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
              <textarea placeholder="Action items" value={newMeeting.action_items} onChange={(e: any) => setNewMeeting({...newMeeting, action_items: e.target.value})} rows={3} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
            </div>
            <div className="flex gap-3 justify-end mt-4">
              <button onClick={() => setShowAddMeeting(false)} className="px-4 py-2 text-sm text-gray-600">Cancel</button>
              <button onClick={addMeeting} className="bg-blue-600 text-white px-4 py-2 rounded text-sm">Save Meeting</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
// Textarea with local state that only saves to the database onBlur.
// Keeps the cursor from jumping to the end while typing.
function FindingTextarea({ value, onSave, ...props }: any) {
  const [local, setLocal] = useState(value || '')
  const focused = useRef(false)
  // Only sync from props when the field isn't being edited, so an external
  // value change can't overwrite what the user is actively typing.
  useEffect(() => { if (!focused.current) setLocal(value || '') }, [value])
  return (
    <textarea
      {...props}
      value={local}
      onFocus={() => { focused.current = true }}
      onChange={(e: any) => setLocal(e.target.value)}
      onBlur={() => { focused.current = false; if (local !== (value || '')) onSave(local) }}
    />
  )
}

// Like FindingTextarea but saves on every keystroke (debounced) instead of on
// blur, so the parent's findings state stays current as the user types.
function DebouncedFindingTextarea({ value, onSave, onType, delay = 1000, ...props }: any) {
  const [local, setLocal] = useState(value || '')
  const timerRef = useRef<any>(null)
  const focused = useRef(false)
  // Only sync from props when the field isn't being edited. The debounced save
  // feeds the parent (and thus `value`) back while typing; without this guard
  // that round-trip can overwrite the most recent keystrokes.
  useEffect(() => { if (!focused.current) setLocal(value || '') }, [value])
  // Cancel any pending save when the component unmounts.
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current) }, [])
  return (
    <textarea
      {...props}
      value={local}
      onFocus={() => { focused.current = true }}
      onChange={(e: any) => {
        const v = e.target.value
        setLocal(v)
        if (onType) onType(v)
        if (timerRef.current) clearTimeout(timerRef.current)
        timerRef.current = setTimeout(() => onSave(v), delay)
      }}
      onBlur={() => { focused.current = false }}
    />
  )
}

function FindingsTab({ propertyId, morId, currentMor, property, onCompleteMor, onUpdateMor }: any) {
  const { toast, confirm } = useToast()
  const [findings, setFindings] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [statusFilter, setStatusFilter] = useState('all')
  const [assigneeFilter, setAssigneeFilter] = useState('all')
  const [openFindingId, setOpenFindingId] = useState<string | null>(null)
  const [selectedFindingIds, setSelectedFindingIds] = useState<string[]>([])
  const [bulkStatus, setBulkStatus] = useState('')
  const [showAddFinding, setShowAddFinding] = useState(false)
  const [newFinding, setNewFinding] = useState<any>({ finding: '', assigned_to: '', response: '' })
  const [introText, setIntroText] = useState('Below is our response to the Management and Occupancy Review above:')
  const [signatoryName, setSignatoryName] = useState('')
  const [showReportSettings, setShowReportSettings] = useState(false)
  const [extracting, setExtracting] = useState(false)
  const [extractProgress, setExtractProgress] = useState('')
  const [extractedFindings, setExtractedFindings] = useState<any[]>([])
  const [showExtracted, setShowExtracted] = useState(false)
  // CA follow-up reconciliation: proposed per-finding changes from a re-scan of
  // the updated report the CA returned after the response was submitted.
  const [reconcileRows, setReconcileRows] = useState<any[]>([])
  const [showReconcile, setShowReconcile] = useState(false)
  const [morRating, setMorRating] = useState(currentMor?.rating || '')
  const [log, setLog] = useState<MorEvent[]>([])
  const [dateModal, setDateModal] = useState<any>(null)
  const [historyEdit, setHistoryEdit] = useState(false)
  const [completing, setCompleting] = useState(false)
  // Tracks the latest typed response per finding id, including values not yet
  // persisted by the debounced save, so reports can use the most current text.
  const pendingResponses = useRef<{ [key: string]: string }>({})

  useEffect(() => {
    fetchFindings()
  }, [propertyId, morId])

  useEffect(() => {
    setMorRating(currentMor?.rating || '')
    // The activity log is the source of truth. If a MOR hasn't been seeded yet,
    // build the log from its legacy date columns; it is persisted on first edit.
    const raw = currentMor?.activity_log
    const arr: MorEvent[] = Array.isArray(raw) && raw.length ? raw : synthesizeLog(currentMor)
    setLog(arr)
  }, [currentMor])

  // Persist the activity log and keep the legacy date columns mirrored so other
  // readers (the reminder cron, the dashboard fallback) keep working.
  const saveLog = async (next: MorEvent[]) => {
    setLog(next)
    if (!morId) return
    const mirror = mirrorColumnsFromLog(next)
    const update: any = {
      activity_log: next,
      response_due_date: mirror.response_due_date,
      response_submitted_date: mirror.response_submitted_date,
      follow_up: mirror.follow_up,
      follow_up_response_due_date: mirror.follow_up_response_due_date,
      follow_up_response_submitted_date: mirror.follow_up_response_submitted_date,
    }
    // Never null out the canonical MOR date from the log; only sync it forward.
    if (mirror.mor_date) update.mor_date = mirror.mor_date
    const { error } = await supabase.from('mors').update(update).eq('id', morId)
    if (error) {
      toast('Could not save the activity log — make sure the mor_activity_log.sql migration has been run. (' + error.message + ')', 'error')
      return
    }
    if (onUpdateMor) onUpdateMor()
  }

  // --- Activity log mutators ---
  const upsertSingle = (type: MorEventType, date: string) => {
    const others = log.filter((e: MorEvent) => e.type !== type)
    saveLog(date ? [...others, { id: newEventId(), type, date }] : others)
  }
  const updateEvent = (id: string, patch: Partial<MorEvent>) =>
    saveLog(log.map((e: MorEvent) => (e.id === id ? { ...e, ...patch } : e)))
  const removeEvent = (id: string) => saveLog(log.filter((e: MorEvent) => e.id !== id))
  const addCustomEvent = () =>
    saveLog([...log, { id: newEventId(), type: 'custom', date: null, label: '' }])

  const byDateAsc = (a: MorEvent, b: MorEvent) => {
    const da = a.date || '9999-12-31'
    const db = b.date || '9999-12-31'
    return da < db ? -1 : da > db ? 1 : 0
  }
  const sortedLog = [...log].sort(byDateAsc)
  const responseDueDate = log.find((e: MorEvent) => e.type === 'response_due')?.date || ''

  // The earliest still-open due date (response / follow-up / extension): the
  // one after accounting for however many submissions have been logged. This is
  // the row that gets an inline "Date sent" field.
  const datedDues = log.filter((e: MorEvent) => isDueType(e.type) && e.date).sort(byDateAsc)
  const submitCount = log.filter((e: MorEvent) => isSubmitType(e.type) && e.date).length
  const openDueEvent: MorEvent | undefined = datedDues[submitCount]

  // Record the date a due item's response was actually sent, which clears the
  // open deadline (the due row stays in the log as history).
  const markSent = (dueEv: MorEvent, date: string) => {
    if (!date) return
    const type = SUBMIT_FOR[dueEv.type]
    if (!type) return
    saveLog([...log, { id: newEventId(), type, date }])
  }

  // Move the current round's due date and record the extension in the timeline.
  const extendDue = (dueEv: MorEvent, newDate: string) => {
    if (!newDate || newDate === dueEv.date) return
    const original = dueEv.original_date || dueEv.date
    const next = log.map((e: MorEvent) => e.id === dueEv.id ? { ...e, date: newDate, original_date: original } : e)
    next.push({ id: newEventId(), type: 'extension', date: new Date().toISOString().slice(0, 10), note: `Due extended from ${formatDate(original)} to ${formatDate(newDate)}` })
    saveLog(next)
  }

  // Open a follow-up round: CA rejected, a new response is due by newDate.
  const startFollowUp = (newDate: string) => {
    if (!newDate) return
    saveLog([...log, { id: newEventId(), type: 'follow_up_due', date: newDate }])
  }

  // The "Extension" action — set a new due date, whatever the current state:
  //   • a deadline is open      -> move that due date (logged as an extension)
  //   • a response was already due/sent -> open a new round at the new date
  //   • nothing due yet         -> set the first response due date
  const applyExtension = (newDate: string) => {
    if (!newDate) return
    if (openDueEvent) { extendDue(openDueEvent, newDate); return }
    if (log.some((e: MorEvent) => e.type === 'response_due')) startFollowUp(newDate)
    else upsertSingle('response_due', newDate)
  }

  const openDateModal = (cfg: any) => setDateModal({ value: '', ...cfg })
  const openExtensionModal = () =>
    openDateModal({ title: 'Extension', label: 'Enter the new due date', value: openDueEvent?.date || '', onSave: applyExtension })

  // --- Current-step state machine (drives the tracker card) ---
  // rounds are the due events in date order: index 0 = Response, 1+ = Follow-up #n.
  const roundLabel = (i: number) => (i <= 0 ? 'Response' : `Follow-up #${i}`)
  const lastSubmit = [...log].filter((e: MorEvent) => isSubmitType(e.type) && e.date).sort(byDateAsc).slice(-1)[0]
  const isClosed = currentMor?.status === 'Completed' || log.some((e: MorEvent) => e.type === 'closed')
  const morDateStr = currentMor?.mor_date ? String(currentMor.mor_date).slice(0, 10) : null
  const todayStr = new Date().toISOString().slice(0, 10)

  let tracker: any = { step: 'none' }
  if (isClosed) {
    tracker = { step: 'closed' }
  } else if (openDueEvent) {
    const idx = datedDues.findIndex((d: MorEvent) => d.id === openDueEvent.id)
    const d = parseDate(openDueEvent.date)
    tracker = {
      step: 'due',
      dueEvent: openDueEvent,
      label: roundLabel(idx),
      date: openDueEvent.date,
      originalDate: openDueEvent.original_date || null,
      daysLeft: d ? Math.ceil((d.getTime() - new Date().getTime()) / (1000 * 60 * 60 * 24)) : null,
    }
  } else if (lastSubmit) {
    tracker = { step: 'awaiting_ca', label: roundLabel(datedDues.length - 1), sentDate: lastSubmit.date }
  } else if (morDateStr) {
    tracker = { step: morDateStr >= todayStr ? 'scheduled' : 'awaiting_report', date: morDateStr }
  }

  const fetchFindings = async () => {
    setLoading(true)
    if (!morId) { setLoading(false); return }
    const { data } = await supabase.from('findings').select('*').eq('property_id', propertyId).eq('mor_id', morId).order('created_at')
    if (data) {
      // Initialize sort_order based on created_at order the first time (all defaults are 0)
      const needsInit = data.length > 0 && data.every((f: any) => !f.sort_order)
      if (needsInit) {
        const ordered = data.map((f: any, i: number) => ({ ...f, sort_order: i }))
        await Promise.all(ordered.map((f: any) => supabase.from('findings').update({ sort_order: f.sort_order }).eq('id', f.id)))
        setFindings(ordered)
      } else {
        setFindings([...data].sort((a: any, b: any) => a.sort_order - b.sort_order))
      }
    }
    setLoading(false)
  }

  const addFinding = async (e: any) => {
    if (e) e.preventDefault()
    if (!newFinding.finding) return
    const { data, error } = await supabase.from('findings').insert([{
      property_id: propertyId,
      mor_id: morId,
      finding: newFinding.finding,
      assigned_to: newFinding.assigned_to || null,
      response: newFinding.response || null,
      status: 'Open',
      sort_order: findings.length
    }]).select()
    if (error) { toast('Error saving finding: ' + error.message, 'error'); return }
    if (data) {
      setFindings([...findings, ...data])
      setNewFinding({ finding: '', assigned_to: '', response: '' })
      setShowAddFinding(false)
      toast('Finding saved.', 'success')
    }
  }

  const updateFinding = async (id: any, updates: any) => {
    // Apply locally first so controlled inputs track typing without waiting on
    // the network (otherwise fast typing drops characters / jumps the caret).
    setFindings(findings => findings.map((f: any) => f.id === id ? { ...f, ...updates } : f))
    const { error } = await supabase.from('findings').update(updates).eq('id', id)
    if (error) { toast('Error saving finding: ' + error.message, 'error'); return error }
    return null
  }

  // Upload one or more supporting documents for a finding, keeping existing ones.
  const uploadFindingFiles = async (finding: any, fileList: FileList | null) => {
    const files = Array.from(fileList || [])
    if (!files.length) return
    const existing = parseAttachmentUrls(finding.document_url)
    const added: string[] = []
    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_')
      const filePath = `${propertyId}/findings/${finding.id}/${Date.now()}-${i}/${safeName}`
      const { error: uploadError } = await supabase.storage.from('mor-documents').upload(filePath, file, { upsert: true })
      if (uploadError) {
        console.error('[finding upload] storage upload failed:', uploadError)
        toast(`Error uploading ${file.name}: ${uploadError.message}`, 'error')
        continue
      }
      const { data: urlData } = supabase.storage.from('mor-documents').getPublicUrl(filePath)
      added.push(urlData.publicUrl)
    }
    if (added.length) {
      const updateError = await updateFinding(finding.id, { document_url: serializeAttachmentUrls([...existing, ...added]) })
      if (!updateError) toast(`Uploaded ${added.length} document${added.length === 1 ? '' : 's'}.`, 'success')
    }
  }

  const removeFindingFile = async (finding: any, url: string) => {
    const remaining = parseAttachmentUrls(finding.document_url).filter((u: string) => u !== url)
    await updateFinding(finding.id, { document_url: serializeAttachmentUrls(remaining) })
  }

  // MOR-level documents (e.g. the closing letter), stored on the MOR itself.
  const uploadMorDocuments = async (fileList: FileList | null) => {
    if (!morId) return
    const files = Array.from(fileList || [])
    if (!files.length) return
    const existing = parseAttachmentUrls(currentMor?.mor_documents)
    const added: string[] = []
    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_')
      const filePath = `${propertyId}/mor-documents/${morId}/${Date.now()}-${i}/${safeName}`
      const { error: uploadError } = await supabase.storage.from('mor-documents').upload(filePath, file, { upsert: true })
      if (uploadError) { toast(`Error uploading ${file.name}: ${uploadError.message}`, 'error'); continue }
      const { data: urlData } = supabase.storage.from('mor-documents').getPublicUrl(filePath)
      added.push(urlData.publicUrl)
    }
    if (added.length) {
      const { error } = await supabase.from('mors').update({ mor_documents: serializeAttachmentUrls([...existing, ...added]) }).eq('id', morId)
      if (error) { toast('Could not save — make sure the mor_documents migration has been run. (' + error.message + ')', 'error'); return }
      if (onUpdateMor) onUpdateMor()
      toast(`Uploaded ${added.length} document${added.length === 1 ? '' : 's'}.`, 'success')
    }
  }

  const removeMorDocument = async (url: string) => {
    const remaining = parseAttachmentUrls(currentMor?.mor_documents).filter((u: string) => u !== url)
    const { error } = await supabase.from('mors').update({ mor_documents: serializeAttachmentUrls(remaining) }).eq('id', morId)
    if (error) { toast('Could not remove the document: ' + error.message, 'error'); return }
    if (onUpdateMor) onUpdateMor()
  }

  const moveFinding = async (index: any, direction: any) => {
    const newFindings = [...findings]
    const swapIndex = index + direction
    if (swapIndex < 0 || swapIndex >= newFindings.length) return
    const temp = newFindings[index]
    newFindings[index] = newFindings[swapIndex]
    newFindings[swapIndex] = temp
    const updated = newFindings.map((f: any, i: number) => ({ ...f, sort_order: i }))
    setFindings(updated)
    const { error: e1 } = await supabase.from('findings').update({ sort_order: updated[index].sort_order }).eq('id', updated[index].id)
    const { error: e2 } = await supabase.from('findings').update({ sort_order: updated[swapIndex].sort_order }).eq('id', updated[swapIndex].id)
    if (e1 || e2) toast('Error reordering findings: ' + (e1 || e2)!.message, 'error')
  }

  // Remove a saved scanned-report PDF from this MOR.
  const removeFindingsPdf = async (url: string) => {
    const next = parseAttachmentUrls(currentMor?.findings_pdf_files).filter((u: string) => u !== url)
    const { error } = await supabase.from('mors').update({ findings_pdf_files: serializeAttachmentUrls(next) }).eq('id', morId)
    if (error) { toast('Could not remove the report: ' + error.message, 'error'); return }
    if (onUpdateMor) onUpdateMor()
  }

  // Drag-to-reorder. newVisibleIds is the new order of the CURRENTLY VISIBLE
  // cards; any filtered-out findings keep their existing slots.
  const reorderFindings = async (newVisibleIds: string[]) => {
    const byId = new Map(findings.map((f: any) => [f.id, f]))
    const visibleSet = new Set(newVisibleIds)
    let vi = 0
    const result = findings.map((f: any) => (visibleSet.has(f.id) ? byId.get(newVisibleIds[vi++]) : f))
    const updated = result.map((f: any, i: number) => ({ ...f, sort_order: i }))
    const prevById = new Map(findings.map((f: any) => [f.id, f]))
    setFindings(updated)
    const changed = updated.filter((f: any) => prevById.get(f.id)?.sort_order !== f.sort_order)
    const results = await Promise.all(changed.map((f: any) => supabase.from('findings').update({ sort_order: f.sort_order }).eq('id', f.id)))
    const err = results.find((r: any) => r.error)
    if (err?.error) toast('Error reordering findings: ' + err.error.message, 'error')
  }

  const moveFindingTo = async (index: any, position: 'top' | 'bottom') => {
    if (index < 0 || index >= findings.length) return
    if ((position === 'top' && index === 0) || (position === 'bottom' && index === findings.length - 1)) return
    const newFindings = [...findings]
    const [moved] = newFindings.splice(index, 1)
    if (position === 'top') newFindings.unshift(moved)
    else newFindings.push(moved)
    const updated = newFindings.map((f: any, i: number) => ({ ...f, sort_order: i }))
    setFindings(updated)
    // Persist only the rows whose sort_order actually changed.
    const changed = updated.filter((f: any) => {
      const prev = findings.find((p: any) => p.id === f.id)
      return !prev || prev.sort_order !== f.sort_order
    })
    const results = await Promise.all(
      changed.map((f: any) => supabase.from('findings').update({ sort_order: f.sort_order }).eq('id', f.id))
    )
    const err = results.map((r: any) => r.error).find(Boolean)
    if (err) toast('Error reordering findings: ' + err.message, 'error')
  }

  const deleteFinding = async (id: any) => {
    const { error } = await supabase.from('findings').delete().eq('id', id)
    if (error) { toast('Error deleting finding: ' + error.message, 'error'); return }
    setFindings(findings.filter((f: any) => f.id !== id))
    toast('Finding deleted.', 'success')
  }

  const open = findings.filter((f: any) => f.status !== 'Submitted' && f.status !== 'Closed').length
  const total = findings.length
  const findingStatuses = ['Open', 'In Progress', 'Ready', 'Follow Up', 'Submitted', 'Closed']
  // Per-status tone, shared by the card accent strip and the status badge.
  const findingTone = (status: string): Tone =>
    status === 'Submitted' ? 'green' :
    status === 'Closed' ? 'gray' :
    status === 'Ready' ? 'blue' :
    status === 'Follow Up' ? 'amber' :
    status === 'In Progress' ? 'amber' :
    'red'
  // Assignee filter: a finding can be assigned to several people (comma-separated)
  // and shows when filtering by any of them.
  const findingAssignees = ['all', ...Array.from(new Set(findings.flatMap((f: any) => splitAssignees(f.assigned_to))))]
  // Fall back to "all" if the filtered-on person no longer exists, so the list
  // can't get stuck empty with the assignee bar hidden.
  const effectiveAssigneeFilter = findingAssignees.includes(assigneeFilter) ? assigneeFilter : 'all'
  const visibleFindings = findings.filter((f: any) =>
    (statusFilter === 'all' || f.status === statusFilter) &&
    (effectiveAssigneeFilter === 'all' || splitAssignees(f.assigned_to).includes(effectiveAssigneeFilter))
  )

  const toggleSelectFinding = (id: string) =>
    setSelectedFindingIds(ids => ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id])

  const bulkUpdateStatus = async (status: string) => {
    if (!status || selectedFindingIds.length === 0) return
    const { error } = await supabase.from('findings').update({ status }).in('id', selectedFindingIds)
    if (error) { toast('Error updating findings: ' + error.message, 'error'); return }
    setFindings(findings => findings.map((f: any) => selectedFindingIds.includes(f.id) ? { ...f, status } : f))
    toast(`Updated ${selectedFindingIds.length} finding${selectedFindingIds.length === 1 ? '' : 's'} to "${status}".`, 'success')
    setSelectedFindingIds([])
    setBulkStatus('')
  }

  const completeMor = async () => {
    if (!morRating) { toast('Please select an MOR rating before closing out.', 'warning'); return }
    if (!morId) { toast('No MOR is selected to close out.', 'error'); return }
    const ok = await confirm({
      title: 'Close out MOR?',
      message: 'Close out this MOR? This will update the Last MOR Date and Rating on the property and add a "MOR Closed Out" entry to the activity log.',
      confirmLabel: 'Close out MOR',
    })
    if (!ok) return
    setCompleting(true)

    const { data: propUpdated, error: propErr } = await supabase.from('properties').update({
      last_mor_date: currentMor?.mor_date || null,
      last_mor_rating: morRating
    }).eq('id', property.id).select()
    if (propErr) { setCompleting(false); toast('Error updating property: ' + propErr.message, 'error'); return }
    if (!propUpdated || propUpdated.length === 0) {
      setCompleting(false)
      toast('Could not update the property (0 rows — likely a permissions/RLS issue).', 'error')
      return
    }

    // Record the close-out in the activity log and mark the MOR Completed. The
    // MOR's scheduled date is kept so completed MORs still show their date in the
    // selector; the 'Completed' status excludes it from active-status logic.
    const today = new Date().toISOString().slice(0, 10)
    const nextLog: MorEvent[] = [...log, { id: newEventId(), type: 'closed', date: today }]
    const { data: updated, error: morErr } = await supabase
      .from('mors')
      .update({ status: 'Completed', activity_log: nextLog })
      .eq('id', morId)
      .select()
    setCompleting(false)
    if (morErr) { toast('Error closing out MOR: ' + morErr.message, 'error'); return }
    if (!updated || updated.length === 0) {
      toast('Could not close out the MOR — the update affected no rows (likely a permissions/RLS issue).', 'error')
      return
    }

    setLog(nextLog)
    toast('MOR closed out.', 'success')
    if (onCompleteMor) onCompleteMor()
  }


  const extractFindingsFromPDF = async (file: File) => {
    if (!file) return
    setExtracting(true)
    setExtractProgress('Reading the report…')

    try {
      // Convert PDF to base64
      const base64 = await new Promise<string>((resolve) => {
        const reader = new FileReader()
        reader.onload = () => {
          const result = reader.result as string
          resolve(result.split(',')[1])
        }
        reader.readAsDataURL(file)
      })

      // Keep the uploaded report on the MOR so it can be reopened later.
      if (morId) {
        try {
          const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_')
          const path = `${propertyId}/findings-source/${morId}/${Date.now()}-${safeName}`
          const { error: upErr } = await supabase.storage.from('mor-documents').upload(path, file, { upsert: true })
          if (!upErr) {
            const { data: urlData } = supabase.storage.from('mor-documents').getPublicUrl(path)
            // Read the current list fresh from the DB (not the possibly-stale
            // currentMor prop) so a new scan always keeps every prior report.
            const { data: moRow } = await supabase.from('mors').select('findings_pdf_files').eq('id', morId).maybeSingle()
            const existing = parseAttachmentUrls(moRow?.findings_pdf_files)
            const { error: updErr } = await supabase.from('mors').update({ findings_pdf_files: serializeAttachmentUrls([...existing, urlData.publicUrl]) }).eq('id', morId)
            if (!updErr && onUpdateMor) onUpdateMor()
          }
        } catch { /* non-fatal: extraction still proceeds */ }
      }

      const { data: { session } } = await supabase.auth.getSession()
      const authHeader = `Bearer ${session?.access_token || ''}`
      const callApi = async (body: any) => {
        const r = await fetch('/api/extract-findings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: authHeader },
          body: JSON.stringify(body)
        })
        const d = await r.json()
        if (d.error) throw new Error(d.error)
        return d
      }

      // Pass 1 — index every finding that requires a response (small, fast).
      setExtractProgress('Finding the items that need a response…')
      const { index } = await callApi({ base64PDF: base64, mode: 'index' })
      if (!index || index.length === 0) {
        toast('No findings requiring a response were found in this report.', 'warning')
        setExtracting(false); setExtractProgress(''); return
      }

      // Pass 2 — pull the full verbatim text in small batches, in parallel.
      // Each call's output is bounded so it stays well under the time limit.
      const BATCH = 5
      const batches: any[][] = []
      for (let i = 0; i < index.length; i += BATCH) batches.push(index.slice(i, i + BATCH))
      setExtractProgress(`Extracting ${index.length} ${index.length === 1 ? 'finding' : 'findings'}…`)
      const results = await Promise.all(
        batches.map((b) => callApi({ base64PDF: base64, mode: 'extract', targets: b }))
      )

      // Zip extracted text back onto the index entries (keeps order + due dates).
      const all: any[] = []
      results.forEach((res: any, bi: number) => {
        const got = res.findings || []
        batches[bi].forEach((t: any, j: number) => {
          all.push({ item: t.item, finding: got[j]?.finding || '', due_date: t.due_date || null })
        })
      })

      setExtractedFindings(all)
      setShowExtracted(true)
    } catch (err: any) {
      toast(err?.message ? `Error extracting findings: ${err.message}` : 'Error extracting findings. Please try again.', 'error')
      console.error(err)
    }
    setExtractProgress('')
    setExtracting(false)
  }
        

  // Scan the UPDATED MOR report the CA returned after the response was sent, and
  // reconcile it against the current findings: flag the ones the CA kicked back
  // as "Follow Up" (capturing any CA comment) and leave the rest untouched.
  const reconcileFromPDF = async (file: File) => {
    if (!file) return
    if (findings.length === 0) {
      toast('Add or extract the original findings first — there is nothing to reconcile against.', 'warning')
      return
    }
    setExtracting(true)
    setExtractProgress('Reading the updated report…')

    try {
      const base64 = await new Promise<string>((resolve) => {
        const reader = new FileReader()
        reader.onload = () => resolve((reader.result as string).split(',')[1])
        reader.readAsDataURL(file)
      })

      // Keep the updated report on the MOR alongside the original scanned report.
      if (morId) {
        try {
          const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_')
          const path = `${propertyId}/findings-source/${morId}/${Date.now()}-${safeName}`
          const { error: upErr } = await supabase.storage.from('mor-documents').upload(path, file, { upsert: true })
          if (!upErr) {
            const { data: urlData } = supabase.storage.from('mor-documents').getPublicUrl(path)
            // Read the current list fresh from the DB (not the possibly-stale
            // currentMor prop) so the follow-up is kept alongside the original.
            const { data: moRow } = await supabase.from('mors').select('findings_pdf_files').eq('id', morId).maybeSingle()
            const existing = parseAttachmentUrls(moRow?.findings_pdf_files)
            const { error: updErr } = await supabase.from('mors').update({ findings_pdf_files: serializeAttachmentUrls([...existing, urlData.publicUrl]) }).eq('id', morId)
            if (!updErr && onUpdateMor) onUpdateMor()
          }
        } catch { /* non-fatal */ }
      }

      const { data: { session } } = await supabase.auth.getSession()
      const authHeader = `Bearer ${session?.access_token || ''}`
      const callApi = async (body: any) => {
        const r = await fetch('/api/extract-findings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: authHeader },
          body: JSON.stringify(body),
        })
        const d = await r.json()
        if (d.error) throw new Error(d.error)
        return d
      }

      // Send the current findings in small batches (the full PDF is cached and
      // reused across batches), so no single call runs long.
      const targets = findings.map((f: any, i: number) => ({
        index: i,
        item: (f.finding || '').split('\n').find((l: string) => l.trim()) || `Finding ${i + 1}`,
        finding: f.finding || '',
        response: f.response || '',
      }))
      const BATCH = 6
      const batches: any[][] = []
      for (let i = 0; i < targets.length; i += BATCH) batches.push(targets.slice(i, i + BATCH))
      setExtractProgress(`Comparing ${findings.length} finding${findings.length === 1 ? '' : 's'} to the updated report…`)
      const results = await Promise.all(
        batches.map((b) => callApi({ base64PDF: base64, mode: 'reconcile', targets: b }))
      )

      // Map results back by index and build the editable proposal rows.
      const byIndex = new Map<number, any>()
      results.forEach((res: any) => (res.reconciled || []).forEach((r: any) => byIndex.set(r.index, r)))

      const rows = findings.map((f: any, i: number) => {
        const r = byIndex.get(i) || { action: 'none', ca_comment: null }
        const followUp = r.action === 'follow_up'
        const caComment = (r.ca_comment || '').trim()
        return {
          id: f.id,
          index: i,
          preview: (f.finding || '').replace(/\s+/g, ' ').trim().slice(0, 160),
          currentStatus: f.status,
          followUp,
          // When the CA kicked it back without a comment, note that explicitly.
          caComment: followUp && !caComment ? 'CA returned this item without a specific comment.' : caComment,
          apply: followUp, // default: only act on the ones the CA flagged
        }
      })

      setReconcileRows(rows)
      setShowReconcile(true)
      const flagged = rows.filter((r: any) => r.followUp).length
      if (flagged === 0) toast('No findings appear to have been kicked back by the CA. Review the proposed result.', 'warning')
    } catch (err: any) {
      toast(err?.message ? `Error scanning the follow-up: ${err.message}` : 'Error scanning the follow-up. Please try again.', 'error')
      console.error(err)
    }
    setExtractProgress('')
    setExtracting(false)
  }

  // Apply the reconciliation: set each checked finding to "Follow Up" and store
  // the (editable) CA comment. Unchecked rows are left exactly as they were.
  const applyReconcile = async () => {
    const toApply = reconcileRows.filter((r: any) => r.apply)
    if (toApply.length === 0) { setShowReconcile(false); return }
    let updated = 0
    for (const r of toApply) {
      const err = await updateFinding(r.id, { status: 'Follow Up', ca_comment: r.caComment || null })
      if (err) {
        toast('Could not save — make sure the findings_ca_followup.sql migration has been run. (' + err.message + ')', 'error')
        return
      }
      updated++
    }
    setShowReconcile(false)
    setReconcileRows([])
    if (updated > 0) {
      toast(`Updated ${updated} finding${updated === 1 ? '' : 's'} to "Follow Up". Use “CA rejected — start follow-up” above to set a new response due date.`, 'success')
    }
  }

  const importFindings = async () => {
    let order = findings.length
    let imported = 0
    for (const f of extractedFindings) {
      const findingText = [f.item, f.finding].filter(Boolean).join('\n\n')
      const { error } = await supabase.from('findings').insert([{
        property_id: propertyId,
        mor_id: morId,
        finding: findingText,
        status: 'Open',
        sort_order: order++
      }])
      if (error) { toast('Error importing a finding: ' + error.message, 'error'); break }
      imported++
    }
    setShowExtracted(false)
    setExtractedFindings([])
    fetchFindings()
    if (imported > 0) toast(`Imported ${imported} finding${imported === 1 ? '' : 's'}.`, 'success')
  }

  const readyCount = () => findings.filter((f: any) => f.status === 'Ready').length

  const generatePDF = async () => {
    if (readyCount() === 0) { toast('No findings are marked "Ready" to include in the report.', 'warning'); return }
    // Merge in any responses still pending the debounced save.
    // Only findings marked "Ready" are included in the submitted response report.
    const findingsWithPending = findings
      .filter((f: any) => f.status === 'Ready')
      .map((f: any) => ({
        ...f,
        response: pendingResponses.current[f.id] ?? f.response,
      }))

    const esc = (s: any) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')

    // Render finding text as HTML, bolding the first line (item code + title)
    // and any "Condition:" / "Corrective Action:" style labels.
    const renderFindingBody = (text: string) => {
      const labelRegex = /^(Condition|Corrective Action|Criteria|Cause|Effect):\s*([\s\S]*)$/
      let firstContentDone = false
      const parts: string[] = []
      for (const line of (text || '').split('\n')) {
        if (line.trim() === '') continue
        const m = line.match(labelRegex)
        if (m) {
          parts.push(`<p style="margin:0 0 6px 0;"><strong>${esc(m[1])}:</strong> ${esc(m[2])}</p>`)
          firstContentDone = true
        } else if (!firstContentDone) {
          parts.push(`<p style="margin:0 0 6px 0;"><strong>${esc(line)}</strong></p>`)
          firstContentDone = true
        } else {
          parts.push(`<p style="margin:0 0 6px 0;">${esc(line)}</p>`)
        }
      }
      return parts.join('')
    }

    const headerMeta: string[] = []
    headerMeta.push(`<p style="margin:0 0 4px 0;">Date Generated: ${esc(new Date().toLocaleDateString())}</p>`)
    if (property.section8_number) {
      headerMeta.push(`<p style="margin:0 0 4px 0;">Section 8 Project Number: ${esc(property.section8_number)}</p>`)
    }
    if (property.mor_date) {
      headerMeta.push(`<p style="margin:0 0 4px 0;">Date of MOR: ${esc(formatDate(property.mor_date))}</p>`)
    }

    const findingsHtml = findingsWithPending.map((finding: any, index: number) => {
      const assigned = finding.assigned_to
        ? `<p style="margin:0 0 6px 0; font-style:italic;">Assigned to: ${esc(finding.assigned_to)}</p>`
        : ''
      const responseLines = finding.response
        ? String(finding.response).split('\n').filter((l: string) => l.trim() !== '')
          .map((l: string) => `<p style="margin:0 0 6px 0;">${esc(l)}</p>`).join('')
        : ''
      const response = finding.response
        ? `<p style="margin:8px 0 4px 0;"><strong>Response:</strong></p>${responseLines}`
        : ''
      const attachment = parseAttachmentUrls(finding.document_url)
        .map((u: string) => `<p style="margin:6px 0 0 0; font-style:italic;">See attached: ${esc(attachmentFileName(u))}</p>`)
        .join('')
      return `
        <div style="page-break-inside: avoid; margin:0 0 16px 0; padding:0 0 10px 0; border-bottom:1px solid #ddd;">
          <p style="margin:0 0 6px 0; font-weight:bold; font-size:13px;">Finding ${index + 1}:</p>
          ${renderFindingBody(finding.finding || '')}
          ${assigned}
          ${response}
          ${attachment}
        </div>`
    }).join('')

    const signatureHtml = signatoryName
      ? `
        <div style="page-break-inside: avoid; margin-top:40px;">
          <p style="margin:0 0 24px 0;">${esc(signatoryName)}</p>
          <p style="margin:0; width:200px; border-top:1px solid #000; padding-top:4px;">Signature</p>
          <p style="margin:8px 0 0 0;">Date: ${esc(new Date().toLocaleDateString())}</p>
        </div>`
      : ''

    const html = `
      <div style="font-family: Helvetica, Arial, sans-serif; font-size:11px; line-height:1.5; color:#000;">
        <h1 style="text-align:center; font-size:18px; font-weight:bold; margin:0 0 12px 0;">${esc(property.name || 'Property Name')}</h1>
        ${headerMeta.join('')}
        <hr style="border:none; border-top:1px solid #999; margin:12px 0;" />
        <p style="margin:0 0 12px 0;">${esc(introText)}</p>
        <hr style="border:none; border-top:1px solid #999; margin:12px 0;" />
        ${findingsHtml}
        ${signatureHtml}
      </div>`

    // Render off-screen so html2canvas can measure the layout, then clean up.
    const container = document.createElement('div')
    container.style.position = 'fixed'
    container.style.left = '-10000px'
    container.style.top = '0'
    container.style.width = '180mm'
    container.innerHTML = html
    document.body.appendChild(container)

    try {
      const html2pdf = (await import('html2pdf.js')).default
      await html2pdf().set({
        margin: [15, 15, 15, 15],
        filename: 'MOR-Response-Report.pdf',
        html2canvas: { scale: 2 },
        jsPDF: { unit: 'mm', format: 'letter', orientation: 'portrait' },
      }).from(container).save()
    } finally {
      document.body.removeChild(container)
    }
  }

  // Build the Word report (shared by the standalone download and the ZIP package).
  const buildReportDocx = () => {
    // Merge in any responses still pending the debounced save (same as the PDF).
    // Only findings marked "Ready" are included in the submitted response report.
    const findingsWithPending = findings
      .filter((f: any) => f.status === 'Ready')
      .map((f: any) => ({
        ...f,
        response: pendingResponses.current[f.id] ?? f.response,
      }))

    // A full-width bottom border makes a horizontal rule.
    const hr = (color: string, size: number) =>
      new Paragraph({
        spacing: { before: 120, after: 120 },
        border: { bottom: { style: BorderStyle.SINGLE, size, color, space: 1 } },
        children: [],
      })

    // Render the finding text, bolding the first line (item code + title) and
    // any "Condition:" / "Corrective Action:" style labels.
    const renderFindingBody = (text: string): Paragraph[] => {
      const labelRegex = /^(Condition|Corrective Action|Criteria|Cause|Effect):\s*([\s\S]*)$/
      const paragraphs: Paragraph[] = []
      let firstContentDone = false
      for (const line of (text || '').split('\n')) {
        if (line.trim() === '') continue
        const m = line.match(labelRegex)
        if (m) {
          paragraphs.push(new Paragraph({ children: [
            new TextRun({ text: `${m[1]}: `, bold: true }),
            new TextRun(m[2]),
          ] }))
          firstContentDone = true
        } else if (!firstContentDone) {
          // First content line = item code + title.
          paragraphs.push(new Paragraph({ children: [new TextRun({ text: line, bold: true })] }))
          firstContentDone = true
        } else {
          paragraphs.push(new Paragraph({ children: [new TextRun(line)] }))
        }
      }
      return paragraphs
    }

    const children: Paragraph[] = []

    // Header
    children.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      children: [new TextRun({ text: property.name || 'Property Name', bold: true, size: 36 })],
    }))
    children.push(new Paragraph({ children: [new TextRun(`Date Generated: ${new Date().toLocaleDateString()}`)] }))
    if (property.section8_number) {
      children.push(new Paragraph({ children: [new TextRun(`Section 8 Project Number: ${property.section8_number}`)] }))
    }
    if (property.mor_date) {
      children.push(new Paragraph({ children: [new TextRun(`Date of MOR: ${formatDate(property.mor_date)}`)] }))
    }
    children.push(new Paragraph({ children: [] })) // blank line
    children.push(new Paragraph({ children: [new TextRun(introText)] }))
    children.push(hr('000000', 6))

    // Findings
    findingsWithPending.forEach((finding: any, index: number) => {
      children.push(new Paragraph({
        spacing: { before: 240 },
        children: [new TextRun({ text: `Finding ${index + 1}:`, bold: true })],
      }))
      children.push(...renderFindingBody(finding.finding || ''))
      if (finding.assigned_to) {
        children.push(new Paragraph({ children: [new TextRun({ text: `Assigned to: ${finding.assigned_to}`, italics: true })] }))
      }
      if (finding.response) {
        children.push(new Paragraph({ children: [new TextRun({ text: 'Response:', bold: true })] }))
        for (const line of String(finding.response).split('\n')) {
          children.push(new Paragraph({ children: [new TextRun(line)] }))
        }
      }
      for (const url of parseAttachmentUrls(finding.document_url)) {
        children.push(new Paragraph({ children: [new TextRun({ text: `See attached: ${attachmentFileName(url)}`, italics: true })] }))
      }
      children.push(hr('CCCCCC', 4))
    })

    // Signature block
    if (signatoryName) {
      children.push(new Paragraph({ spacing: { before: 480 }, children: [new TextRun(signatoryName)] }))
      children.push(new Paragraph({ children: [new TextRun('Signature')] }))
      children.push(new Paragraph({ children: [new TextRun(`Date: ${new Date().toLocaleDateString()}`)] }))
    }

    return new Document({ sections: [{ children }] })
  }

  const generateDOCX = async () => {
    if (readyCount() === 0) { toast('No findings are marked "Ready" to include in the report.', 'warning'); return }
    const blob = await Packer.toBlob(buildReportDocx())
    saveAs(blob, 'MOR-Response-Report.docx')
  }

  const downloadZip = async () => {
    if (readyCount() === 0) { toast('No findings are marked "Ready" to include in the report.', 'warning'); return }
    // Merge in any responses still pending the debounced save.
    // Only findings marked "Ready" are included in the submitted response report.
    const findingsWithPending = findings
      .filter((f: any) => f.status === 'Ready')
      .map((f: any) => ({
        ...f,
        response: pendingResponses.current[f.id] ?? f.response,
      }))
    const zip = new JSZip()

    // Word version of the response report (same content as the standalone download).
    const docxBlob = await Packer.toBlob(buildReportDocx())
    zip.file('MOR_Response_Report.docx', docxBlob)

    for (let i = 0; i < findingsWithPending.length; i++) {
      const finding = findingsWithPending[i]
      const urls = parseAttachmentUrls(finding.document_url)
      for (let j = 0; j < urls.length; j++) {
        const url = urls[j]
        try {
          // The bucket is private, so download through the authenticated client
          // rather than fetching a public URL.
          const path = storagePathFromUrl(url)
          if (!path) { console.error(`Could not resolve storage path for finding ${i + 1}`); continue }
          const { data: blob, error: dlErr } = await supabase.storage.from(STORAGE_BUCKET).download(path)
          if (dlErr || !blob) { console.error(`Failed to download attachment ${j + 1} for finding ${i + 1}`, dlErr); continue }
          const originalExt = (url.split('.').pop() || 'bin').split('?')[0]
          const shortDesc = finding.finding ? finding.finding.substring(0, 30).replace(/[^a-zA-Z0-9]/g, '_') : 'attachment'
          const suffix = urls.length > 1 ? `_${j + 1}` : ''
          const fileName = `Finding_${i + 1}${suffix}_${shortDesc}.${originalExt}`
          zip.file(fileName, blob)
        } catch (err) {
          console.error(`Failed to fetch attachment ${j + 1} for finding ${i + 1}`)
        }
      }
    }

    const zipBlob = await zip.generateAsync({ type: 'blob' })
    saveAs(zipBlob, `MOR_Response_${property.name || 'Package'}.zip`)
  }

  if (loading) return <div className="bg-white rounded-lg shadow p-6 text-gray-500">Loading findings...</div>

  return (
    <div className="space-y-4">
      {/* MOR-level findings notes — multiple dated entries, at the top of Findings. */}
      {(() => {
        const notes = parseTaskNotes(currentMor?.findings_notes)
        const save = async (arr: PrepNote[]) => {
          if (!morId) return
          const norm = arr.map(n => n.id === 'legacy' ? { ...n, id: newNoteId() } : n)
          const { error } = await supabase.from('mors').update({ findings_notes: serializeTaskNotes(norm) }).eq('id', morId)
          if (error) { toast('Could not save notes — make sure the findings_notes migration has been run. (' + error.message + ')', 'error'); return }
          if (onUpdateMor) onUpdateMor()
        }
        const addNote = () => save([...notes, { id: newNoteId(), date: new Date().toISOString().slice(0, 10), text: '' }])
        const removeNote = (idx: number) => save(notes.filter((_, i) => i !== idx))
        const setDate = (idx: number, date: string) => save(notes.map((n, i) => i === idx ? { ...n, date } : n))
        const setText = (idx: number, text: string) => save(notes.map((n, i) => i === idx ? { ...n, text } : n))
        return (
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
            <div className="flex items-start justify-between gap-2 mb-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-800">Notes</h3>
                <p className="text-xs text-slate-500">Dated notes for this MOR’s findings. Add as many as you need.</p>
              </div>
              <Button variant="neutral" size="sm" onClick={addNote}><Icon name="plus" /> Add note</Button>
            </div>
            {notes.length === 0 ? (
              <p className="text-xs text-slate-400">No notes yet. Click “Add note” to start one.</p>
            ) : (
              <div className="space-y-2">
                {notes.map((note, idx) => (
                  <div key={note.id} className="rounded-lg border border-slate-200 p-2.5">
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <input type="date" value={note.date || ''} onChange={(e: any) => setDate(idx, e.target.value)} className="border border-slate-200 rounded-md px-2 py-1 text-xs text-slate-600 focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                      <button onClick={() => removeNote(idx)} className="text-slate-300 hover:text-red-500" title="Remove note"><Icon name="trash" size={14} /></button>
                    </div>
                    <textarea key={note.id + '-text'} defaultValue={note.text || ''} onBlur={(e: any) => { if (e.target.value !== (note.text || '')) setText(idx, e.target.value) }} rows={2} placeholder="Write a note…" className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      })()}

      {/* Current step tracker */}
      {(() => {
        const dl = tracker.daysLeft
        const urgency = tracker.step !== 'due' ? 'none'
          : dl != null && dl < 0 ? 'over'
          : dl != null && dl <= 7 ? 'soon'
          : 'ok'
        const cardBorder = urgency === 'over' ? 'border-red-300' : urgency === 'soon' ? 'border-amber-300' : 'border-slate-200'
        const dueColor = urgency === 'over' ? 'text-red-700' : urgency === 'soon' ? 'text-amber-700' : 'text-slate-800'
        const daysText = dl == null ? '' : dl < 0 ? `overdue by ${Math.abs(dl)} days` : dl === 0 ? 'due today' : `in ${dl} days`
        return (
          <div className={`bg-white rounded-xl shadow-sm border ${cardBorder} p-5`}>
            <div className="flex items-start justify-between gap-3 mb-3">
              <span className="text-xs font-medium uppercase tracking-wide text-slate-400">
                MOR{currentMor?.mor_date ? ` · ${formatDate(currentMor.mor_date)}` : ''}
              </span>
              <div className="flex items-center gap-2">
                <label className="text-xs text-slate-500">Rating</label>
                <select
                  value={morRating}
                  onChange={async (e: any) => {
                    const value = e.target.value
                    setMorRating(value)
                    if (!morId) return
                    const { error } = await supabase.from('mors').update({ rating: value || null }).eq('id', morId)
                    if (error) { toast('Error saving rating: ' + error.message, 'error'); return }
                    if (onUpdateMor) onUpdateMor()
                    if (value) toast('MOR rating saved.', 'success')
                  }}
                  className="border border-slate-300 rounded-lg px-2 py-1 text-xs"
                >
                  <option value="">Select Rating</option>
                  <option value="Unsatisfactory">Unsatisfactory</option>
                  <option value="Below Average">Below Average</option>
                  <option value="Satisfactory">Satisfactory</option>
                  <option value="Above Average">Above Average</option>
                  <option value="Superior">Superior</option>
                </select>
              </div>
            </div>

            {tracker.step === 'closed' && (
              <p className="text-lg font-semibold text-emerald-700 inline-flex items-center gap-2"><Icon name="check" size={20} /> MOR closed out{currentMor?.rating ? ` — Rating: ${currentMor.rating}` : ''}</p>
            )}

            {tracker.step === 'due' && (
              <>
                <div className="flex items-baseline gap-2 flex-wrap">
                  <span className={`text-xl font-semibold inline-flex items-center gap-2 ${dueColor}`}><Icon name="clock" size={20} /> {tracker.label} due {formatDate(tracker.date)}</span>
                  <span className="text-sm text-slate-500">{daysText}</span>
                </div>
                {tracker.originalDate && (
                  <p className="text-xs text-slate-400 mt-1">Extended from {formatDate(tracker.originalDate)}</p>
                )}
                <div className="flex gap-2 flex-wrap mt-4">
                  <Button variant="success" onClick={() => openDateModal({ title: `${tracker.label} sent`, label: 'Date you sent the response to CA', value: todayStr, onSave: (d: string) => markSent(tracker.dueEvent, d) })}><Icon name="check" /> Mark sent</Button>
                  <Button variant="neutral" onClick={openExtensionModal}><Icon name="clock" /> Extension</Button>
                  <Button variant="neutral" onClick={completeMor} disabled={completing}><Icon name="flag" /> {completing ? 'Closing…' : 'Close out MOR'}</Button>
                </div>
              </>
            )}

            {tracker.step === 'awaiting_ca' && (
              <>
                <p className="text-xl font-semibold text-emerald-700 inline-flex items-center gap-2"><Icon name="check" size={20} /> {tracker.label} sent {formatDate(tracker.sentDate)}</p>
                <p className="text-sm text-slate-500 mt-1">Awaiting the contract administrator's decision.</p>
                <div className="flex gap-2 flex-wrap mt-4">
                  <Button variant="success" onClick={completeMor} disabled={completing}><Icon name="check" /> {completing ? 'Closing…' : 'CA accepted — close out'}</Button>
                  <Button variant="neutral" onClick={() => openDateModal({ title: 'Start a follow-up', label: 'Follow-up response due date', value: '', onSave: (d: string) => startFollowUp(d) })} className="text-amber-700 border-amber-200 hover:bg-amber-50"><Icon name="flag" /> CA rejected — start follow-up</Button>
                  <Button variant="neutral" onClick={openExtensionModal}><Icon name="clock" /> Extension</Button>
                </div>
              </>
            )}

            {(tracker.step === 'scheduled' || tracker.step === 'awaiting_report') && (
              <>
                <p className="text-xl font-semibold text-slate-800 inline-flex items-center gap-2">
                  <Icon name={tracker.step === 'scheduled' ? 'calendar' : 'clock'} size={20} />
                  {tracker.step === 'scheduled' ? `MOR scheduled ${formatDate(tracker.date)}` : `Awaiting report (MOR was ${formatDate(tracker.date)})`}
                </p>
                <div className="flex items-end gap-2 flex-wrap mt-3">
                  <div>
                    <label className="block text-xs text-slate-500 mb-1">Response due date (once the report arrives)</label>
                    <input type="date" value={responseDueDate} onChange={(e: any) => upsertSingle('response_due', e.target.value)} className="border border-slate-300 rounded-lg px-3 py-2 text-sm" />
                  </div>
                </div>
              </>
            )}

            {tracker.step === 'none' && (
              <p className="text-sm text-slate-500">Set the MOR date (✏️ next to the MOR selector above) to begin tracking.</p>
            )}
          </div>
        )
      })()}

      {/* MOR Documents — e.g. the closing letter. */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
        <label className="block text-[11px] font-medium uppercase tracking-wide text-slate-400 mb-2">Documents</label>
        <FileDrop onFiles={(fl) => uploadMorDocuments(fl)} className="border-2 border-dashed border-slate-200 p-3">
          <div className="flex flex-wrap items-center gap-2">
            {parseAttachmentUrls(currentMor?.mor_documents).map((url: string, i: number) => (
              <span key={i} className="inline-flex items-center gap-1.5 bg-slate-50 rounded-md pl-2.5 pr-1.5 py-1">
                <button onClick={async () => { const err = await openStoredFile(url); if (err) toast(err, 'error') }} className="inline-flex items-center gap-1.5 text-xs text-indigo-600 hover:text-indigo-800"><Icon name="paperclip" size={14} />{attachmentFileName(url)}</button>
                <button onClick={() => removeMorDocument(url)} className="text-slate-300 hover:text-red-500" title="Remove document"><Icon name="x" size={13} /></button>
              </span>
            ))}
            <label className="cursor-pointer inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600 hover:text-indigo-800 border border-dashed border-slate-300 hover:border-indigo-400 rounded-md px-2.5 py-1">
              <Icon name="upload" size={14} /> Upload document(s)
              <input type="file" multiple className="hidden" onChange={async (e: any) => { await uploadMorDocuments(e.target.files); e.target.value = '' }} />
            </label>
          </div>
          <p className="text-xs text-slate-400 mt-2">Drag files here, or use “Upload document(s).” Attach MOR-level documents such as the closing letter.</p>
        </FileDrop>
      </div>

      {/* History */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
        <div className="flex justify-between items-center mb-3">
          <h3 className="text-sm font-semibold text-slate-800">History</h3>
          <button onClick={() => setHistoryEdit(v => !v)} className="text-xs font-medium text-indigo-600 hover:text-indigo-800 inline-flex items-center gap-1">
            {historyEdit ? 'Done' : <><Icon name="edit" size={13} /> Edit history</>}
          </button>
        </div>
        {sortedLog.length === 0 ? (
          <p className="text-sm text-gray-500 py-2">No activity yet — the timeline fills in as you work the MOR above.</p>
        ) : historyEdit ? (
          <div className="divide-y">
            {sortedLog.map((ev: MorEvent) => (
              <div key={ev.id} className="flex items-center gap-2 py-2">
                <input
                  type="date"
                  value={ev.date || ''}
                  onChange={(e: any) => updateEvent(ev.id, { date: e.target.value || null })}
                  className="border border-gray-200 rounded px-2 py-1 text-xs w-36"
                />
                {ev.type === 'custom' ? (
                  <input
                    type="text"
                    value={ev.label || ''}
                    placeholder="Description"
                    onChange={(e: any) => updateEvent(ev.id, { label: e.target.value })}
                    className="border border-gray-200 rounded px-2 py-1 text-xs flex-1 min-w-0"
                  />
                ) : (
                  <span className="text-sm text-gray-800 flex-1 min-w-0">{EVENT_LABELS[ev.type]}</span>
                )}
                <input
                  type="text"
                  value={ev.note || ''}
                  placeholder="Note (optional)"
                  onChange={(e: any) => updateEvent(ev.id, { note: e.target.value })}
                  className="border border-gray-200 rounded px-2 py-1 text-xs w-40"
                />
                <button onClick={() => removeEvent(ev.id)} className="text-red-400 hover:text-red-600 text-xs" title="Delete entry">✕</button>
              </div>
            ))}
          </div>
        ) : (
          <div className="divide-y">
            {sortedLog.map((ev: MorEvent) => (
              <div key={ev.id} className="flex items-start justify-between gap-3 py-2">
                <div className="min-w-0">
                  <span className="text-sm text-gray-800">{ev.type === 'custom' ? (ev.label || 'Note') : EVENT_LABELS[ev.type]}</span>
                  {ev.note && <p className="text-xs text-gray-400">{ev.note}</p>}
                </div>
                <span className="text-sm text-gray-500 whitespace-nowrap">{ev.date ? formatDate(ev.date) : '—'}</span>
              </div>
            ))}
          </div>
        )}
        {historyEdit && (
          <button onClick={addCustomEvent} className="mt-3 text-xs font-medium text-indigo-600 hover:text-indigo-800">+ Add log entry</button>
        )}
      </div>

      <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-2">
        <h2 className="text-lg font-semibold text-slate-800">
          Findings &amp; Response
          {total > 0 && <span className="ml-2 text-sm font-normal text-slate-500">({open} open of {total})</span>}
        </h2>
        <div className="flex gap-2 flex-wrap">
          <FileDrop onFiles={(fl) => { if (fl[0]) extractFindingsFromPDF(fl[0]) }} className="inline-block">
            <label className="inline-flex items-center gap-1.5 rounded-lg font-medium text-sm px-3.5 py-2 bg-white text-slate-700 border border-slate-300 hover:bg-slate-50 cursor-pointer transition" title="Click to pick a PDF, or drag a PDF here">
              <Icon name="file" /> Extract from PDF
              <input type="file" accept=".pdf" className="hidden" onChange={async (e: any) => { const f = e.target.files?.[0]; if (f) await extractFindingsFromPDF(f); e.target.value = '' }} />
            </label>
          </FileDrop>

          {findings.length > 0 && (
            <FileDrop onFiles={(fl) => { if (fl[0]) reconcileFromPDF(fl[0]) }} className="inline-block">
              <label className="inline-flex items-center gap-1.5 rounded-lg font-medium text-sm px-3.5 py-2 bg-white text-amber-700 border border-amber-300 hover:bg-amber-50 cursor-pointer transition" title="Upload the updated MOR report the CA sent back after your response, to flag the findings they kicked back">
                <Icon name="flag" /> Scan CA follow-up
                <input type="file" accept=".pdf" className="hidden" onChange={async (e: any) => { const f = e.target.files?.[0]; if (f) await reconcileFromPDF(f); e.target.value = '' }} />
              </label>
            </FileDrop>
          )}

          {findings.length > 0 && (
            <>
              <Button variant="neutral" onClick={() => setShowReportSettings(true)}><Icon name="edit" /> Report settings</Button>
              <Button variant="neutral" onClick={generatePDF}><Icon name="download" /> PDF report</Button>
              <Button variant="neutral" onClick={generateDOCX}><Icon name="download" /> Word</Button>
              <Button variant="neutral" onClick={downloadZip}><Icon name="download" /> Package (ZIP)</Button>
            </>
          )}
          <Button variant="primary" onClick={() => setShowAddFinding(true)}><Icon name="plus" /> Add finding</Button>
        </div>
      </div>

      {/* Scanned source report(s) — uploaded for extraction, kept so they can be reopened. */}
      {parseAttachmentUrls(currentMor?.findings_pdf_files).length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-slate-500 font-medium">Scanned report{parseAttachmentUrls(currentMor?.findings_pdf_files).length > 1 ? 's' : ''}:</span>
          {parseAttachmentUrls(currentMor?.findings_pdf_files).map((url: string, i: number) => (
            <span key={i} className="inline-flex items-center gap-1.5 bg-white border border-slate-200 rounded-md pl-2.5 pr-1.5 py-1 shadow-sm">
              <button onClick={async () => { const err = await openStoredFile(url); if (err) toast(err, 'error') }} className="inline-flex items-center gap-1.5 text-xs text-indigo-600 hover:text-indigo-800"><Icon name="file" size={14} />{attachmentFileName(url)}</button>
              <button onClick={() => removeFindingsPdf(url)} className="text-slate-300 hover:text-red-500" title="Remove report"><Icon name="x" size={13} /></button>
            </span>
          ))}
        </div>
      )}

      {findings.length > 0 && (
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs text-slate-500 font-medium">Filter:</span>
          {['all', ...findingStatuses].map((s) => {
            const count = s === 'all' ? findings.length : findings.filter((f: any) => f.status === s).length
            return (
              <button
                key={s}
                onClick={() => setStatusFilter(s)}
                className={`text-xs px-3 py-1 rounded-full border transition ${statusFilter === s ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-600 border-slate-300 hover:border-indigo-400'}`}
              >
                {s === 'all' ? 'All' : s} ({count})
              </button>
            )
          })}
        </div>
      )}

      {findingAssignees.length > 1 && (
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs text-slate-500 font-medium">Assigned:</span>
          {findingAssignees.map((a: any) => (
            <button
              key={a}
              onClick={() => setAssigneeFilter(a)}
              className={`text-xs px-3 py-1 rounded-full border transition ${effectiveAssigneeFilter === a ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-600 border-slate-300 hover:border-indigo-400'}`}
            >
              {a === 'all' ? 'All' : a}
            </button>
          ))}
        </div>
      )}

      {findings.length > 0 && (
        <div className="flex items-center gap-3 flex-wrap bg-white rounded-xl border border-slate-200 shadow-sm px-3.5 py-2.5">
          <label className="flex items-center gap-1.5 text-xs text-slate-600">
            <input
              type="checkbox"
              className="accent-indigo-600"
              checked={visibleFindings.length > 0 && visibleFindings.every((f: any) => selectedFindingIds.includes(f.id))}
              onChange={(e: any) => {
                const visibleIds = visibleFindings.map((f: any) => f.id)
                setSelectedFindingIds(ids => e.target.checked
                  ? Array.from(new Set([...ids, ...visibleIds]))
                  : ids.filter(id => !visibleIds.includes(id)))
              }}
            />
            Select all shown
          </label>
          <span className="text-xs text-slate-500">{selectedFindingIds.length} selected</span>
          <select
            value={bulkStatus}
            onChange={(e: any) => setBulkStatus(e.target.value)}
            disabled={selectedFindingIds.length === 0}
            className="text-xs border border-slate-300 rounded-lg px-2 py-1.5 disabled:opacity-50"
          >
            <option value="">Set status to…</option>
            {findingStatuses.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          <Button variant="primary" size="sm" onClick={() => bulkUpdateStatus(bulkStatus)} disabled={!bulkStatus || selectedFindingIds.length === 0}>Apply</Button>
          {selectedFindingIds.length > 0 && (
            <button onClick={() => setSelectedFindingIds([])} className="text-xs text-slate-500 hover:text-slate-700 underline">Clear</button>
          )}
        </div>
      )}

      {findings.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-8 text-center text-slate-500 text-sm">No findings yet. Click “Add finding” to log findings from the MOR report.</div>
      ) : visibleFindings.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-8 text-center text-slate-500 text-sm">No findings with status &quot;{statusFilter}&quot;.</div>
      ) : (
        <SortableList ids={visibleFindings.map((f: any) => f.id)} onReorder={reorderFindings} className="space-y-3">
          {visibleFindings.map((finding: any) => {
            const index = findings.findIndex((f: any) => f.id === finding.id)
            const files = parseAttachmentUrls(finding.document_url)
            const preview = (finding.finding || '').replace(/\s+/g, ' ').trim()
            return (
            <SortableRow key={finding.id} id={finding.id}>
              {(h) => (
              <Card accent={findingTone(finding.status)} onClick={() => setOpenFindingId(finding.id)}>
                <CardBody className="flex items-start gap-2.5">
                  <DragHandle {...h} className="mt-0.5" />
                  <input type="checkbox" onClick={(e: any) => e.stopPropagation()} checked={selectedFindingIds.includes(finding.id)} onChange={() => toggleSelectFinding(finding.id)} title="Select for bulk status change" className="mt-1 accent-indigo-600" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-slate-800 whitespace-nowrap">Finding {index + 1}</span>
                      <StatusBadge tone={findingTone(finding.status)}>{finding.status}</StatusBadge>
                    </div>
                    <p className="mt-1 text-sm text-slate-600 line-clamp-2">{preview || <span className="text-slate-400 italic">No description yet</span>}</p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {splitAssignees(finding.assigned_to).map((name: string) => <MetaChip key={name} icon={<Icon name="user" size={13} />}>{name}</MetaChip>)}
                      {finding.response ? <MetaChip icon={<Icon name="check" size={13} />}>Response drafted</MetaChip> : <MetaChip icon={<Icon name="alert" size={13} />}>No response</MetaChip>}
                      {finding.ca_comment && <MetaChip icon={<Icon name="flag" size={13} />}>CA comment</MetaChip>}
                      {files.length > 0 && <MetaChip icon={<Icon name="paperclip" size={13} />}>{files.length}</MetaChip>}
                      {(() => { const n = parseTaskNotes(finding.notes).length; return n > 0 ? <MetaChip icon={<Icon name="message" size={13} />}>{n === 1 ? 'Note' : `${n} notes`}</MetaChip> : null })()}
                    </div>
                  </div>
                </CardBody>
              </Card>
              )}
            </SortableRow>
            )
          })}
        </SortableList>
      )}

      {/* Finding editor — opens in a side drawer when a card is clicked. */}
      {(() => {
        const f = findings.find((x: any) => x.id === openFindingId)
        if (!f) return null
        const index = findings.findIndex((x: any) => x.id === f.id)
        const files = parseAttachmentUrls(f.document_url)
        return (
          <Drawer
            open={!!f}
            onClose={() => setOpenFindingId(null)}
            accent={findingTone(f.status)}
            title={`Finding ${index + 1}`}
            subtitle={f.status}
            footer={
              <>
                <Button variant="danger" onClick={() => { deleteFinding(f.id); setOpenFindingId(null) }}><Icon name="trash" /> Delete</Button>
                <Button variant="primary" onClick={() => setOpenFindingId(null)}>Done</Button>
              </>
            }
          >
            <div className="space-y-4">
              <div>
                <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Status</label>
                <div className="mt-1">
                  <select value={f.status} onChange={(e: any) => updateFinding(f.id, { status: e.target.value })} className="text-sm px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-700 font-medium">
                    {findingStatuses.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </div>
              </div>
              <div>
                <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Finding</label>
                <FindingTextarea key={`fnd-${f.id}`} value={f.finding} onSave={(v: string) => updateFinding(f.id, { finding: v })} rows={10} className="w-full mt-1 border border-slate-200 rounded-lg px-3 py-2 text-sm resize-y focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
              </div>
              <div>
                <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Assigned To</label>
                <input type="text" placeholder="Name (separate two people with a comma)" value={f.assigned_to || ''} onChange={(e: any) => updateFinding(f.id, { assigned_to: e.target.value })} className="w-full mt-1 border border-slate-200 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
              </div>
              {(f.ca_comment || f.status === 'Follow Up') && (
                <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-3">
                  <label className="text-[11px] font-medium uppercase tracking-wide text-amber-700 inline-flex items-center gap-1"><Icon name="flag" size={12} /> CA Follow-up Comment</label>
                  <DebouncedFindingTextarea key={`ca-${f.id}`} value={f.ca_comment || ''} onType={() => {}} onSave={(v: string) => updateFinding(f.id, { ca_comment: v || null })} rows={3} placeholder="What the contract administrator said when they returned this finding…" className="w-full mt-1 border border-amber-200 rounded-lg px-3 py-2 text-sm bg-white focus:border-amber-400 focus:ring-1 focus:ring-amber-400 outline-none" />
                </div>
              )}
              <div>
                <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Written Response</label>
                <DebouncedFindingTextarea key={`resp-${f.id}`} value={f.response || ''} onType={(v: string) => { pendingResponses.current[f.id] = v }} onSave={(v: string) => updateFinding(f.id, { response: v || null })} rows={4} placeholder="Type your response to this finding here..." className="w-full mt-1 border border-slate-200 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
              </div>
              {(() => {
                const notes = parseTaskNotes(f.notes)
                const saveNotes = (arr: PrepNote[]) => updateFinding(f.id, { notes: serializeTaskNotes(arr.map(n => n.id === 'legacy' ? { ...n, id: newNoteId() } : n)) })
                const addNote = () => saveNotes([...notes, { id: newNoteId(), date: new Date().toISOString().slice(0, 10), text: '' }])
                const removeNote = (idx: number) => saveNotes(notes.filter((_, i) => i !== idx))
                const setDate = (idx: number, date: string) => saveNotes(notes.map((n, i) => i === idx ? { ...n, date } : n))
                const setText = (idx: number, text: string) => saveNotes(notes.map((n, i) => i === idx ? { ...n, text } : n))
                return (
                  <div>
                    <div className="flex items-center justify-between">
                      <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Notes</label>
                      <button onClick={addNote} className="text-xs font-medium text-indigo-600 hover:text-indigo-800"><Icon name="plus" size={12} /> Add note</button>
                    </div>
                    {notes.length === 0 ? (
                      <p className="mt-1 text-xs text-slate-400">No notes yet. Click “Add note” to start one.</p>
                    ) : (
                      <div className="mt-1 space-y-2">
                        {notes.map((note, idx) => (
                          <div key={note.id} className="rounded-lg border border-slate-200 p-2.5">
                            <div className="flex items-center justify-between gap-2 mb-1.5">
                              <input type="date" value={note.date || ''} onChange={(e: any) => setDate(idx, e.target.value)} className="border border-slate-200 rounded-md px-2 py-1 text-xs text-slate-600 focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                              <button onClick={() => removeNote(idx)} className="text-slate-300 hover:text-red-500" title="Remove note"><Icon name="trash" size={14} /></button>
                            </div>
                            <textarea key={note.id + '-text'} defaultValue={note.text || ''} onBlur={(e: any) => { if (e.target.value !== (note.text || '')) setText(idx, e.target.value) }} rows={2} placeholder="Write a note…" className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })()}
              <div>
                <label className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Supporting Documents</label>
                <FileDrop onFiles={(fl) => uploadFindingFiles(f, fl)} className="mt-2 border-2 border-dashed border-slate-200 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    {files.map((url: string, i: number) => (
                      <span key={i} className="inline-flex items-center gap-1.5 bg-slate-50 rounded-md pl-2.5 pr-1.5 py-1">
                        <button onClick={async () => { const err = await openStoredFile(url); if (err) toast(err, 'error') }} className="inline-flex items-center gap-1.5 text-xs text-indigo-600 hover:text-indigo-800"><Icon name="paperclip" size={14} />{attachmentFileName(url)}</button>
                        <button onClick={() => removeFindingFile(f, url)} className="text-slate-300 hover:text-red-500" title="Remove file"><Icon name="x" size={13} /></button>
                      </span>
                    ))}
                    <label className="cursor-pointer inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600 hover:text-indigo-800 border border-dashed border-slate-300 hover:border-indigo-400 rounded-md px-2.5 py-1">
                      <Icon name="upload" size={14} /> Upload document(s)
                      <input type="file" multiple className="hidden" onChange={async (e: any) => { await uploadFindingFiles(f, e.target.files); e.target.value = '' }} />
                    </label>
                  </div>
                  <p className="text-xs text-slate-400 mt-2">Drag files here, or use “Upload document(s).”</p>
                </FileDrop>
              </div>
            </div>
          </Drawer>
        )
      })()}

      {showAddFinding && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg p-6 w-full max-w-lg">
            <h3 className="text-lg font-bold mb-4">Add Finding</h3>
            <div className="space-y-3">
              <textarea placeholder="Finding description *" value={newFinding.finding} onChange={(e: any) => setNewFinding({...newFinding, finding: e.target.value})} rows={3} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
              <input type="text" placeholder="Assigned to" value={newFinding.assigned_to} onChange={(e: any) => setNewFinding({...newFinding, assigned_to: e.target.value})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
              <textarea placeholder="Initial response (optional)" value={newFinding.response} onChange={(e: any) => setNewFinding({...newFinding, response: e.target.value})} rows={3} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
            </div>
            <div className="flex gap-3 justify-end mt-4">
              <Button variant="ghost" onClick={() => setShowAddFinding(false)}>Cancel</Button>
              <Button variant="primary" onClick={addFinding}>Add finding</Button>
            </div>
          </div>
        </div>
      )}

      {/* Generic single-date prompt (mark sent / extend / start follow-up / set due) */}
      {dateModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg p-6 w-full max-w-md">
            <h3 className="text-lg font-bold mb-4">{dateModal.title}</h3>
            <div>
              <label className="block text-xs text-gray-500 mb-1">{dateModal.label}</label>
              <input
                type="date"
                value={dateModal.value}
                onChange={(e: any) => setDateModal({ ...dateModal, value: e.target.value })}
                className="w-full border border-gray-300 rounded px-3 py-2 text-sm"
              />
            </div>
            <div className="flex gap-3 justify-end mt-4">
              <Button variant="ghost" onClick={() => setDateModal(null)}>Cancel</Button>
              <Button
                variant="primary"
                onClick={() => {
                  if (!dateModal.value) { toast('Please pick a date.', 'warning'); return }
                  dateModal.onSave(dateModal.value)
                  setDateModal(null)
                }}
              >
                Save
              </Button>
            </div>
          </div>
        </div>
      )}

      {showReportSettings && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg p-6 w-full max-w-lg">
            <h3 className="text-lg font-bold mb-4">Report Settings</h3>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Intro Text</label>
                <textarea value={introText} onChange={(e: any) => setIntroText(e.target.value)} rows={4} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Signatory Name & Title</label>
                <input type="text" value={signatoryName} onChange={(e: any) => setSignatoryName(e.target.value)} placeholder="e.g. Ari Rubinfeld, Director of Compliance" className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
              </div>
            </div>
            <div className="flex gap-3 justify-end mt-4">
              <button onClick={() => setShowReportSettings(false)} className="px-4 py-2 text-sm text-gray-600">Cancel</button>
              <button onClick={() => setShowReportSettings(false)} className="bg-blue-600 text-white px-4 py-2 rounded text-sm">Save</button>
            </div>
          </div>
        </div>
      )}

      {/* Extracting indicator */}
      {extracting && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg p-6 text-center">
            <p className="text-lg font-medium">🤖 Working on your report…</p>
            <p className="text-sm text-gray-500 mt-2">{extractProgress || 'Claude is reading your MOR report'}</p>
            <p className="text-xs text-gray-400 mt-1">Large reports can take a minute or two — please keep this tab open.</p>
          </div>
        </div>
      )}

      {/* Extracted Findings Preview */}
      {showExtracted && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg p-6 w-full max-w-2xl max-h-[80vh] overflow-y-auto">
            <h3 className="text-lg font-bold mb-2">Extracted Findings</h3>
            <p className="text-sm text-gray-500 mb-4">{extractedFindings.length} {extractedFindings.length === 1 ? 'finding' : 'findings'} requiring a response. Review before importing.</p>
            <div className="space-y-3">
              {extractedFindings.map((f: any, i: number) => (
                <div key={i} className="p-3 border border-gray-200 rounded">
                  <p className="text-xs font-bold text-blue-600">
                    {f.item}
                  </p>
                  {f.finding && <p className="text-sm text-gray-800 mt-1 whitespace-pre-wrap">{f.finding}</p>}
                </div>
              ))}
            </div>
            <div className="flex gap-3 justify-end mt-4">
              <button onClick={() => setShowExtracted(false)} className="px-4 py-2 text-sm text-gray-600 border rounded">Cancel</button>
              <button onClick={importFindings} className="bg-blue-600 text-white px-4 py-2 rounded text-sm">Import All Findings</button>
            </div>
          </div>
        </div>
      )}

      {/* CA Follow-up Reconciliation review */}
      {showReconcile && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg p-6 w-full max-w-2xl max-h-[85vh] flex flex-col">
            <h3 className="text-lg font-bold mb-1">CA Follow-up</h3>
            <p className="text-sm text-gray-500 mb-4">
              {reconcileRows.filter((r: any) => r.followUp).length} of {reconcileRows.length} finding{reconcileRows.length === 1 ? '' : 's'} look like the CA kicked them back. Checked findings will be set to <strong>Follow Up</strong> with the comment below; unchecked findings stay as they are.
            </p>
            <div className="space-y-3 overflow-y-auto">
              {reconcileRows.map((r: any, i: number) => (
                <div key={r.id} className={`p-3 border rounded ${r.apply ? 'border-amber-300 bg-amber-50/40' : 'border-gray-200'}`}>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      className="mt-1 accent-amber-600"
                      checked={r.apply}
                      onChange={(e: any) => setReconcileRows((rows: any[]) => rows.map((x: any, j: number) => j === i ? { ...x, apply: e.target.checked } : x))}
                    />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-slate-800">Finding {r.index + 1}</span>
                        <span className="text-xs text-slate-500">
                          {r.currentStatus} → <span className="font-medium text-amber-700">{r.apply ? 'Follow Up' : r.currentStatus}</span>
                          {r.followUp ? '' : ' · CA raised no issue'}
                        </span>
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5 line-clamp-2">{r.preview || <span className="italic">No description</span>}</p>
                    </div>
                  </label>
                  {r.apply && (
                    <div className="mt-2 pl-6">
                      <label className="block text-[11px] font-medium uppercase tracking-wide text-slate-400 mb-1">CA comment</label>
                      <textarea
                        value={r.caComment}
                        onChange={(e: any) => setReconcileRows((rows: any[]) => rows.map((x: any, j: number) => j === i ? { ...x, caComment: e.target.value } : x))}
                        rows={2}
                        placeholder="The CA's comment on this finding (optional)"
                        className="w-full border border-slate-200 rounded-lg px-2.5 py-1.5 text-sm focus:border-amber-400 focus:ring-1 focus:ring-amber-400 outline-none"
                      />
                    </div>
                  )}
                </div>
              ))}
            </div>
            <div className="flex gap-3 justify-end mt-4 pt-2 border-t border-slate-100">
              <button onClick={() => { setShowReconcile(false); setReconcileRows([]) }} className="px-4 py-2 text-sm text-gray-600 border rounded">Cancel</button>
              <button onClick={applyReconcile} className="bg-amber-600 text-white px-4 py-2 rounded text-sm hover:bg-amber-700">
                Apply to {reconcileRows.filter((r: any) => r.apply).length} finding{reconcileRows.filter((r: any) => r.apply).length === 1 ? '' : 's'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
export default function PropertyPage() {
  const { toast, confirm } = useToast()
  const router = useRouter()
  const { id } = useParams()
  const [property, setProperty] = useState<any>(null)
  const [activeTab, setActiveTab] = useState('overview')
  const docsDirtyRef = useRef(false) // Property Documents tab has unsaved changes
  const guardedSetTab = (next: string) => {
    if (docsDirtyRef.current && !window.confirm('You have unsaved Property Documents changes. Leave this tab without saving?')) return
    docsDirtyRef.current = false
    setActiveTab(next)
  }
  const [editing, setEditing] = useState(false)
  const [form, setForm] = useState<any>({})
  const [saving, setSaving] = useState(false)
  const [mors, setMors] = useState<any[]>([])
  const [currentMorId, setCurrentMorId] = useState<any>(null)
  const [currentMor, setCurrentMor] = useState<any>(null)
  const [showNewMor, setShowNewMor] = useState(false)
  const [newMorDate, setNewMorDate] = useState('')
  const [showEditMorDate, setShowEditMorDate] = useState(false)
  const [editMorDate, setEditMorDate] = useState('')
  const [companies, setCompanies] = useState<any[]>([])
  const [userRole, setUserRole] = useState('')

  // Only super admins and asset managers may create or delete a MOR.
  const canManageMors = userRole === 'super_admin' || userRole === 'asset_manager'

  useEffect(() => {
    const getUser = async () => {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) { router.push('/'); return }
      const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
      if (profile) setUserRole(profile.role)
    }
    getUser()
    fetchProperty()
    fetchMors()
    fetchCompanies()
  }, [id])

  const fetchProperty = async () => {
    const { data } = await supabase
      .from('properties')
      .select('*, companies(name)')
      .eq('id', id)
      .single()
    if (data) {
      setProperty(data)
      setForm(data)
    }
  }

  const fetchCompanies = async () => {
    const { data } = await supabase.from('companies').select('*').order('name')
    if (data) setCompanies(data)
  }

const uploadSchedulingFiles = async (fileList: FileList | null) => {
    const files = Array.from(fileList || []) as File[]
    if (!files.length || !currentMorId) return
    const currentFiles = currentMor?.scheduling_email_files || []
    const added: any[] = []
    for (const file of files) {
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_')
      const filePath = `${id}/scheduling/${currentMorId}/${Date.now()}-${safeName}`
      const { error } = await supabase.storage.from('mor-documents').upload(filePath, file, { upsert: true })
      if (error) { toast(`Error uploading ${file.name}: ${error.message}`, 'error'); continue }
      const { data: urlData } = supabase.storage.from('mor-documents').getPublicUrl(filePath)
      added.push({ name: file.name, url: urlData.publicUrl })
    }
    if (added.length) {
      const { error } = await supabase.from('mors').update({ scheduling_email_files: [...currentFiles, ...added] }).eq('id', currentMorId)
      if (error) toast('Could not save — run the mor_scheduling_per_mor.sql migration. (' + error.message + ')', 'error')
      else fetchMors()
    }
  }

  // Attach default documents/text to a new MOR's matching cards (once, at creation).
  // Merges the "All companies" global defaults (company_id = null) with this
  // property's company defaults. Each card default is { files:[{url}], text }.
  const applyBinderDefaults = async (morId: string) => {
    const companyId = property?.company_id
    const q = supabase.from('company_doc_settings').select('company_id, settings').eq('doc_type', 'binder_defaults')
    const { data: rows } = await (companyId ? q.or(`company_id.is.null,company_id.eq.${companyId}`) : q.is('company_id', null))
    const normCard = (raw: any) => Array.isArray(raw) ? { files: raw, text: '' } : { files: raw?.files || [], text: raw?.text || '' }
    const globalCards = ((rows || []).find((r: any) => r.company_id === null)?.settings as any)?.cards || {}
    const compCards = companyId ? (((rows || []).find((r: any) => r.company_id === companyId)?.settings as any)?.cards || {}) : {}
    const keys = Array.from(new Set([...Object.keys(globalCards), ...Object.keys(compCards)]))
    if (!keys.length) return
    const merged: Record<string, { files: string[]; text: string }> = {}
    for (const k of keys) {
      const g = normCard(globalCards[k]), c = normCard(compCards[k])
      merged[k] = { files: Array.from(new Set([...g.files.map((f: any) => f.url), ...c.files.map((f: any) => f.url)])), text: c.text || g.text || '' }
    }
    const { data: docs } = await supabase.from('documents').select('id,name,file_url,notes').eq('mor_id', morId)
    for (const d of docs || []) {
      const m = merged[docKey(d.name)]
      if (!m) continue
      const patch: any = {}
      if (m.files.length) {
        const urls = parseAttachmentUrls(d.file_url)
        const toAdd = m.files.filter((u) => !urls.includes(u))
        if (toAdd.length) patch.file_url = serializeAttachmentUrls([...urls, ...toAdd])
      }
      if (m.text && !(d.notes && String(d.notes).trim())) patch.notes = m.text
      if (Object.keys(patch).length) await supabase.from('documents').update(patch).eq('id', d.id)
    }
  }

  const fetchMors = async () => {
    const { data } = await supabase
      .from('mors')
      .select('*')
      .eq('property_id', id)
      .order('created_at', { ascending: false })
    if (data) {
      setMors(data)
      if (data.length > 0) {
        const found = currentMorId ? data.find((m: any) => m.id === currentMorId) : null
        const selected = found || data[0]
        if (!currentMorId) setCurrentMorId(selected.id)
        setCurrentMor(selected)
      }
    }
  }

  const deleteMor = async (morIdToDelete: string) => {
    if (!morIdToDelete) return
    const ok = await confirm({
      title: 'Delete MOR?',
      message: 'Delete this MOR? This will permanently delete all documents, tasks, meetings, and findings associated with it. This cannot be undone.',
      confirmLabel: 'Delete',
      danger: true,
    })
    if (!ok) return

    await supabase.from('documents').delete().eq('mor_id', morIdToDelete)
    await supabase.from('tasks').delete().eq('mor_id', morIdToDelete)
    await supabase.from('meetings').delete().eq('mor_id', morIdToDelete)
    await supabase.from('findings').delete().eq('mor_id', morIdToDelete)
    await supabase.from('mors').delete().eq('id', morIdToDelete)

    const { data } = await supabase
      .from('mors')
      .select('*')
      .eq('property_id', id)
      .order('created_at', { ascending: false })
    const list = data || []
    setMors(list)
    if (currentMorId === morIdToDelete) {
      const next = list[0] || null
      setCurrentMorId(next?.id || null)
      setCurrentMor(next)
    }
  }

  // Single lifecycle status for the currently selected MOR, derived from its
  // activity log: scheduled -> awaiting report -> response due -> response sent
  // -> follow-up due -> follow-up sent -> extension due -> extension sent ->
  // closed. Returns null when there is nothing to show.
  const getCurrentMorStatus = () => {
    if (!currentMor) return null
    if (currentMor.status === 'Completed') {
      return { label: `✅ Closed Out${currentMor.mor_date ? ' - ' + formatDate(currentMor.mor_date) : ''}`, classes: 'bg-green-100 text-green-700' }
    }
    const wf = deriveWorkflow(currentMor)
    if (!wf.stage || !wf.dateStr) return null
    const d = formatDate(wf.dateStr)
    switch (wf.stage) {
      case 'scheduled': return { label: `📋 Scheduled - ${d}`, classes: 'bg-blue-100 text-blue-700' }
      case 'awaiting_report': return { label: `⏳ Awaiting Report - ${d}`, classes: 'bg-orange-100 text-orange-700' }
      case 'response_due': return { label: `📝 Response Due - ${d}`, classes: 'bg-orange-100 text-orange-700' }
      case 'follow_up_due': return { label: `📝 Follow-up Due - ${d}`, classes: 'bg-orange-100 text-orange-700' }
      case 'extension_due': return { label: `📝 Extension Due - ${d}`, classes: 'bg-orange-100 text-orange-700' }
      case 'response_sent': return { label: `✅ Response Sent - ${d}`, classes: 'bg-green-100 text-green-700' }
      case 'follow_up_sent': return { label: `✅ Follow-up Sent - ${d}`, classes: 'bg-green-100 text-green-700' }
      case 'extension_sent': return { label: `✅ Response Sent - ${d}`, classes: 'bg-green-100 text-green-700' }
      default: return null
    }
  }

  const saveMorDate = async () => {
    if (!currentMorId) return
    const { error } = await supabase.from('mors').update({ mor_date: editMorDate || null }).eq('id', currentMorId)
    if (error) {
      toast('Error updating MOR date: ' + error.message, 'error')
      return
    }
    setShowEditMorDate(false)
    await fetchMors()
    toast('MOR date updated.', 'success')
  }

  const saveProperty = async () => {
    setSaving(true)
    const { companies, created_at, ...updateData } = form
    const { error } = await supabase.from('properties').update(updateData).eq('id', id)
    if (error) {
      setSaving(false)
      toast('Error saving property: ' + error.message, 'error')
      return
    }
    await fetchProperty()
    setEditing(false)
    setSaving(false)
    toast('Property saved successfully.', 'success')
  }

  if (!property) return (
    <div className="min-h-screen bg-gray-100 flex items-center justify-center">
      <p className="text-gray-500">Loading...</p>
    </div>
  )

  const tabs = ['Overview', 'Property Documents', ...(mors.length > 0 ? ['MOR Binder', 'Prep', 'Meetings', 'Findings'] : [])]

  return (
    <div className="min-h-screen bg-gray-100">
      <nav className="bg-white shadow-sm px-4 sm:px-6 py-4 flex flex-wrap justify-between items-center gap-x-4 gap-y-2">
        <div className="flex items-center flex-wrap gap-x-4 gap-y-1 min-w-0">
          <button onClick={() => { if (docsDirtyRef.current && !window.confirm('You have unsaved Property Documents changes. Leave without saving?')) return; router.push('/dashboard') }} className="text-sm text-blue-600 hover:underline whitespace-nowrap">
            ← Back to Dashboard
          </button>
          <h1 className="text-lg sm:text-xl font-bold text-gray-800 truncate max-w-full">{property.name}</h1>
          <span className="text-sm text-gray-500">{property.companies?.name}</span>
        </div>
        <button onClick={async () => { await supabase.auth.signOut(); window.location.href = '/' }} className="text-sm text-gray-500 hover:text-gray-700">
          Sign Out
        </button>
      </nav>

      <div className="bg-white border-b px-4 sm:px-6">
        {/* MOR Selector */}
        <div className="flex flex-wrap items-center justify-between gap-2 py-3 border-b">
          <div className="flex items-center flex-wrap gap-2 sm:gap-3">
            <span className="text-sm font-medium text-gray-600">MOR:</span>
            <select
              value={currentMorId || ''}
              onChange={(e: any) => {
                setCurrentMorId(e.target.value)
                setCurrentMor(mors.find((m: any) => m.id === e.target.value) || null)
              }}
              className="border border-gray-300 rounded px-3 py-1 text-sm"
            >
              {mors.map((mor: any) => (
                <option key={mor.id} value={mor.id}>
                  {mor.mor_date ? parseDate(mor.mor_date)!.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }) : 'No date'} — {mor.status}
                </option>
              ))}
            </select>
            {currentMorId && (
              <button
                onClick={() => { setEditMorDate(currentMor?.mor_date || ''); setShowEditMorDate(true) }}
                title="Edit MOR date"
                className="text-gray-400 hover:text-blue-600 text-base"
              >
                ✏️
              </button>
            )}
            {(() => {
              const status = getCurrentMorStatus()
              return status ? (
                <span className={`text-xs px-2 py-1 rounded ${status.classes}`}>{status.label}</span>
              ) : null
            })()}
            {currentMorId && canManageMors && (
              <button
                onClick={() => deleteMor(currentMorId)}
                title="Delete this MOR and all its documents, tasks, meetings, and findings"
                className="text-red-400 hover:text-red-600 text-sm"
              >
                🗑️ Delete MOR
              </button>
            )}
          </div>
          {canManageMors && (
            <button
              onClick={() => setShowNewMor(true)}
              className="bg-blue-600 text-white px-3 py-1 rounded text-sm hover:bg-blue-700"
            >
              + New MOR
            </button>
          )}
        </div>

        {currentMor?.status === 'Completed' && (
          <div className="mt-3 rounded-lg bg-green-50 border border-green-200 px-4 py-2.5 flex items-center gap-2">
            <span className="text-lg">✅</span>
            <span className="text-sm font-medium text-green-800">
              This MOR is closed out
              {currentMor.mor_date ? ` (${formatDate(currentMor.mor_date)})` : ''}
              {currentMor.rating ? ` — Rating: ${currentMor.rating}` : ''}.
            </span>
          </div>
        )}

        <div className="flex gap-4 sm:gap-6 overflow-x-auto">
          {tabs.map(tab => (
            <button
              key={tab}
              onClick={() => guardedSetTab(tab.toLowerCase())}
              className={`py-4 text-sm font-medium border-b-2 transition whitespace-nowrap ${activeTab === tab.toLowerCase() ? 'border-blue-600 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'}`}
            >
              {tab}
            </button>
          ))}
        </div>
      </div>

      <main className="max-w-5xl mx-auto px-4 sm:px-6 py-8">
        {activeTab === 'overview' && (
          <div className="bg-white rounded-lg shadow p-6">
            <div className="flex justify-between items-center mb-6">
              <h2 className="text-lg font-bold text-gray-800">Property Overview</h2>
              {!editing ? (
                <button onClick={() => setEditing(true)} className="bg-blue-600 text-white px-4 py-2 rounded text-sm hover:bg-blue-700">Edit</button>
              ) : (
                <div className="flex gap-2">
                  <button onClick={() => setEditing(false)} className="px-4 py-2 text-sm text-gray-600 border rounded hover:bg-gray-50">Cancel</button>
                  <button onClick={saveProperty} className="bg-blue-600 text-white px-4 py-2 rounded text-sm hover:bg-blue-700">{saving ? 'Saving...' : 'Save'}</button>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {[
                { label: 'Property Name', field: 'name', type: 'text' },
                { label: 'Address', field: 'address', type: 'text' },
                { label: 'FHA Number', field: 'fha_number', type: 'text' },
                { label: 'Section 8 / PAC / PRAC #', field: 'section8_number', type: 'text' },
                { label: 'Contract Administrator', field: 'contract_administrator', type: 'text' },
                { label: 'Last MOR Date', field: 'last_mor_date', type: 'date' },
              ].map(({ label, field, type }) => (
                <div key={field}>
                  <label className="block text-xs text-gray-500 mb-1">{label}</label>
                  {editing ? (
                    <input type={type} value={form[field] || ''} onChange={(e: any) => setForm({...form, [field]: e.target.value})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
                  ) : (
                    <p className="text-sm font-medium text-gray-800">{property[field] || '—'}</p>
                  )}
                </div>
              ))}

              <div>
                <label className="block text-xs text-gray-500 mb-1">Management Company</label>
                {editing ? (
                  <select value={form.company_id || ''} onChange={(e: any) => setForm({...form, company_id: e.target.value || null})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm">
                    <option value="">Select Company</option>
                    {companies.map((c: any) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                ) : (
                  <p className="text-sm font-medium text-gray-800">{property.companies?.name || '—'}</p>
                )}
              </div>

              <div>
                <label className="block text-xs text-gray-500 mb-1">Last MOR Rating</label>
                {editing ? (
                  <select value={form.last_mor_rating || ''} onChange={(e: any) => setForm({...form, last_mor_rating: e.target.value})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm">
                    <option value="">Select Rating</option>
                    <option value="Unsatisfactory">Unsatisfactory</option>
                    <option value="Below Average">Below Average</option>
                    <option value="Satisfactory">Satisfactory</option>
                    <option value="Above Average">Above Average</option>
                    <option value="Superior">Superior</option>
                  </select>
                ) : (
                  <p className="text-sm font-medium text-gray-800">{property.last_mor_rating || '—'}</p>
                )}
              </div>

              <div>
                <label className="block text-xs text-gray-500 mb-1">Contract Type</label>
                {editing ? (
                  <select value={form.contract_type || ''} onChange={(e: any) => setForm({...form, contract_type: e.target.value})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm">
                    <option value="">Select Type</option>
                    <option value="Option 1">Option 1</option>
                    <option value="Option 2">Option 2</option>
                    <option value="Option 3">Option 3</option>
                  </select>
                ) : (
                  <p className="text-sm font-medium text-gray-800">{property.contract_type || '—'}</p>
                )}
              </div>

              <div>
                <label className="block text-xs text-gray-500 mb-1">Risk Classification</label>
                {editing ? (
                  <select value={form.risk_classification || ''} onChange={(e: any) => setForm({...form, risk_classification: e.target.value})} className="w-full border border-gray-300 rounded px-3 py-2 text-sm">
                    <option value="">Select Classification</option>
                    <option value="Unknown">Unknown</option>
                    <option value="Troubled">Troubled</option>
                    <option value="Potentially Troubled">Potentially Troubled</option>
                    <option value="Not Troubled">Not Troubled</option>
                  </select>
                ) : (
                  <p className="text-sm font-medium text-gray-800">{property.risk_classification || '—'}</p>
                )}
              </div>

              <div className="md:col-span-2 mt-2 pt-4 border-t border-gray-100">
                <h3 className="text-sm font-semibold text-gray-700">Document defaults</h3>
                <p className="text-xs text-gray-400">Entered once here and shared by the Tenant Selection Plan, House Rules and EIV generators. Each document can still override them.</p>
              </div>

              <div>
                <label className="block text-xs text-gray-500 mb-1">Occupancy type</label>
                {editing ? (
                  <select value={form.occupancy_type || ''} onChange={(e: any) => setForm({ ...form, occupancy_type: e.target.value || null })} className="w-full border border-gray-300 rounded px-3 py-2 text-sm">
                    <option value="">Select…</option>
                    {OCCUPANCY_OPTIONS.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
                  </select>
                ) : (
                  <p className="text-sm font-medium text-gray-800">{OCCUPANCY_OPTIONS.find(o => o.id === property.occupancy_type)?.label || '—'}</p>
                )}
              </div>

              <div>
                <label className="block text-xs text-gray-500 mb-1">Program</label>
                {editing ? (
                  <select value={form.program_type || ''} onChange={(e: any) => setForm({ ...form, program_type: e.target.value || null })} className="w-full border border-gray-300 rounded px-3 py-2 text-sm">
                    <option value="">Select…</option>
                    {PROGRAM_OPTIONS.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
                  </select>
                ) : (
                  <p className="text-sm font-medium text-gray-800">{PROGRAM_OPTIONS.find(o => o.id === property.program_type)?.label || '—'}</p>
                )}
              </div>

              {[
                { label: 'State', field: 'state', ph: 'e.g. PA' },
                { label: 'Property / office phone', field: 'phone', ph: 'e.g. 570-454-0833' },
                { label: 'HAP contract #', field: 'hap_contract_no', ph: '' },
                { label: 'Number of units', field: 'num_units', ph: '' },
                { label: 'Default effective date', field: 'doc_effective_date', ph: 'e.g. 1/1/2027' },
              ].map(({ label, field, ph }) => (
                <div key={field}>
                  <label className="block text-xs text-gray-500 mb-1">{label}</label>
                  {editing ? (
                    <input type="text" value={form[field] || ''} placeholder={ph} onChange={(e: any) => setForm({ ...form, [field]: e.target.value })} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
                  ) : (
                    <p className="text-sm font-medium text-gray-800">{property[field] || '—'}</p>
                  )}
                </div>
              ))}

              <div className="md:col-span-2 mt-2 pt-4 border-t border-gray-100" />

              <div>
                <label className="block text-xs text-gray-500 mb-1">Scheduled MOR Date</label>
                <p className="text-sm font-medium text-gray-800">
                  {currentMor?.mor_date ? formatDate(currentMor.mor_date) : '—'}
                </p>
              </div>

              <div>
                <label className="block text-xs text-gray-500 mb-1">Response Due Date</label>
                <p className="text-sm font-medium text-gray-800">
                  {currentMor?.response_due_date
                    ? formatDate(currentMor.response_due_date)
                    : '—'}
                </p>
              </div>

              <div>
                <label className="block text-xs text-gray-500 mb-1">Management/Ownership Change</label>
                {editing ? (
                  <label className="flex items-center gap-2 text-sm text-gray-800 mt-1">
                    <input
                      type="checkbox"
                      checked={!!form.management_change}
                      onChange={(e: any) => setForm({ ...form, management_change: e.target.checked, management_change_date: e.target.checked ? form.management_change_date : null })}
                    />
                    Yes
                  </label>
                ) : (
                  <p className="text-sm font-medium text-gray-800">{property.management_change ? 'Yes' : 'No'}</p>
                )}
              </div>

              {(editing ? form.management_change : property.management_change) && (
                <div>
                  <label className="block text-xs text-gray-500 mb-1">Change Date</label>
                  {editing ? (
                    <input
                      type="date"
                      value={form.management_change_date || ''}
                      onChange={(e: any) => setForm({ ...form, management_change_date: e.target.value || null })}
                      className="w-full border border-gray-300 rounded px-3 py-2 text-sm"
                    />
                  ) : (
                    <p className="text-sm font-medium text-gray-800">
                      {property.management_change_date ? formatDate(property.management_change_date) : '—'}
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className="mt-4">
              <label className="block text-xs text-gray-500 mb-1">HUD Communication Notes</label>
              {editing ? (
                <textarea value={form.hud_notes || ''} onChange={(e: any) => setForm({...form, hud_notes: e.target.value})} rows={3} className="w-full border border-gray-300 rounded px-3 py-2 text-sm" />
              ) : (
                <p className="text-sm text-gray-800">{property.hud_notes || '—'}</p>
              )}
            </div>
          </div>
        )}

        {activeTab === 'property documents' && (
          <PropertyDocumentsTab propertyId={id} property={property} morId={currentMorId} onSaved={fetchProperty} onDirtyChange={(d: boolean) => { docsDirtyRef.current = d }} />
        )}

        {activeTab === 'mor binder' && (
          <DocumentsTab propertyId={id} morId={currentMorId} />
        )}

        {activeTab === 'prep' && (
          <div className="space-y-4">
            {/* MOR-level notes — multiple dated entries, at the very top of Prep. */}
            {(() => {
              const notes = parseTaskNotes(currentMor?.prep_notes)
              const save = async (arr: PrepNote[]) => {
                if (!currentMorId) return
                const norm = arr.map(n => n.id === 'legacy' ? { ...n, id: newNoteId() } : n)
                const { error } = await supabase.from('mors').update({ prep_notes: serializeTaskNotes(norm) }).eq('id', currentMorId)
                if (error) { toast('Could not save notes — make sure the prep_notes migration has been run. (' + error.message + ')', 'error'); return }
                fetchMors()
              }
              const addNote = () => save([...notes, { id: newNoteId(), date: new Date().toISOString().slice(0, 10), text: '' }])
              const removeNote = (idx: number) => save(notes.filter((_, i) => i !== idx))
              const setDate = (idx: number, date: string) => save(notes.map((n, i) => i === idx ? { ...n, date } : n))
              const setText = (idx: number, text: string) => save(notes.map((n, i) => i === idx ? { ...n, text } : n))
              return (
                <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
                  <div className="flex items-start justify-between gap-2 mb-2">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-800">Notes</h3>
                      <p className="text-xs text-slate-500">Dated notes for this MOR’s prep. Add as many as you need.</p>
                    </div>
                    <Button variant="neutral" size="sm" onClick={addNote}><Icon name="plus" /> Add note</Button>
                  </div>
                  {notes.length === 0 ? (
                    <p className="text-xs text-slate-400">No notes yet. Click “Add note” to start one.</p>
                  ) : (
                    <div className="space-y-2">
                      {notes.map((note, idx) => (
                        <div key={note.id} className="rounded-lg border border-slate-200 p-2.5">
                          <div className="flex items-center justify-between gap-2 mb-1.5">
                            <input type="date" value={note.date || ''} onChange={(e: any) => setDate(idx, e.target.value)} className="border border-slate-200 rounded-md px-2 py-1 text-xs text-slate-600 focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                            <button onClick={() => removeNote(idx)} className="text-slate-300 hover:text-red-500" title="Remove note"><Icon name="trash" size={14} /></button>
                          </div>
                          <textarea key={note.id + '-text'} defaultValue={note.text || ''} onBlur={(e: any) => { if (e.target.value !== (note.text || '')) setText(idx, e.target.value) }} rows={2} placeholder="Write a note…" className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400 outline-none" />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )
            })()}
            {/* MOR Scheduling Email — per-MOR notes + documents. */}
            <div className="bg-white rounded-lg shadow p-4">
              <h3 className="text-sm font-medium text-gray-700 mb-3">MOR Scheduling Email</h3>
              <div className="mb-3">
                <label className="block text-xs text-gray-500 mb-1">Notes</label>
                <textarea
                  key={currentMorId}
                  defaultValue={currentMor?.scheduling_email_notes || ''}
                  onBlur={async (e: any) => {
                    if (!currentMorId || e.target.value === (currentMor?.scheduling_email_notes || '')) return
                    const { error } = await supabase.from('mors').update({ scheduling_email_notes: e.target.value || null }).eq('id', currentMorId)
                    if (error) { toast('Could not save notes — run the mor_scheduling_per_mor.sql migration. (' + error.message + ')', 'error'); return }
                    fetchMors()
                  }}
                  rows={3}
                  className="w-full border border-gray-200 rounded px-3 py-2 text-sm"
                  placeholder="Enter notes about the MOR scheduling email..."
                />
              </div>
              <FileDrop onFiles={(fl) => uploadSchedulingFiles(fl)} className="space-y-2 border-2 border-dashed border-gray-200 p-3">
                {(currentMor?.scheduling_email_files || []).map((file: any, i: number) => (
                  <div key={i} className="flex items-center justify-between p-2 border border-gray-200 rounded">
                    <button
                      onClick={async () => { const err = await openStoredFile(file.url); if (err) toast(err, 'error') }}
                      className="text-sm text-blue-600 hover:underline text-left"
                    >
                      📎 {file.name}
                    </button>
                    <button
                      onClick={async () => {
                        if (!currentMorId) return
                        const updated = (currentMor?.scheduling_email_files || []).filter((_: any, idx: number) => idx !== i)
                        await supabase.from('mors').update({ scheduling_email_files: updated }).eq('id', currentMorId)
                        fetchMors()
                      }}
                      className="text-xs text-red-400 hover:text-red-600"
                    >
                      Remove
                    </button>
                  </div>
                ))}
                <label className="cursor-pointer inline-flex items-center gap-2 bg-blue-600 text-white px-3 py-1.5 rounded text-sm hover:bg-blue-700">
                  📎 Upload Document(s)
                  <input type="file" multiple className="hidden" onChange={async (e: any) => { await uploadSchedulingFiles(e.target.files); e.target.value = '' }} />
                </label>
                <p className="text-xs text-gray-400">Drag files here, or use “Upload Document(s).”</p>
              </FileDrop>
            </div>
            <TasksTab propertyId={id} morId={currentMorId} mors={mors} currentMor={currentMor} onUpdateMor={fetchMors} property={property} />
          </div>
        )}

        {activeTab === 'meetings' && (
          <MeetingsTab propertyId={id} morId={currentMorId} />
        )}

        {activeTab === 'findings' && (
          <FindingsTab
            propertyId={id}
            morId={currentMorId}
            currentMor={currentMor}
            property={property}
            onCompleteMor={async () => { await fetchProperty(); await fetchMors() }}
            onUpdateMor={fetchMors}
          />
        )}
      {/* New MOR Modal */}
        {showNewMor && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg p-6 w-full max-w-md">
              <h3 className="text-lg font-bold mb-4">Create New MOR</h3>
              <div className="space-y-3">
                <div>
                  <label className="block text-xs text-gray-500 mb-1">Scheduled MOR Date</label>
                  <input
                    type="date"
                    value={newMorDate}
                    onChange={(e: any) => setNewMorDate(e.target.value)}
                    className="w-full border border-gray-300 rounded px-3 py-2 text-sm"
                  />
                </div>
              </div>
              <div className="flex gap-3 justify-end mt-4">
                <button onClick={() => setShowNewMor(false)} className="px-4 py-2 text-sm text-gray-600">Cancel</button>
                <button
                  onClick={async () => {
                    const { data } = await supabase.from('mors').insert([{
                      property_id: id,
                      mor_date: newMorDate || null,
                      status: 'Active',
                      documents_initialized: true
                    }]).select()

                    if (data && data[0]) {
                      const newMorData = data[0]

                      if (currentMorId) {
                        await supabase.rpc('copy_mor_documents', {
                          p_source_mor_id: currentMorId,
                          p_target_mor_id: newMorData.id,
                          p_property_id: id
                        })
                        // Reset every carried-over item to "Not Started" so the
                        // manager re-reviews each one, even if a file came across.
                        await supabase.from('documents').update({ status: 'Not Started' }).eq('mor_id', newMorData.id)
                      } else {
                        await supabase.rpc('initialize_mor_documents', { p_mor_id: newMorData.id, p_property_id: id })
                      }
                      await applyBinderDefaults(newMorData.id)

                      setNewMorDate('')
                      setShowNewMor(false)
                      await fetchMors()
                      setCurrentMorId(newMorData.id)
                      setCurrentMor(newMorData)
                    }
                  }}
                  className="bg-blue-600 text-white px-4 py-2 rounded text-sm"
                >
                  Create MOR
                </button>
              </div>
            </div>
          </div>
        )}

        {showEditMorDate && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg p-6 w-full max-w-md">
              <h3 className="text-lg font-bold mb-4">Edit MOR Date</h3>
              <div className="space-y-3">
                <div>
                  <label className="block text-xs text-gray-500 mb-1">Scheduled MOR Date</label>
                  <input
                    type="date"
                    value={editMorDate}
                    onChange={(e: any) => setEditMorDate(e.target.value)}
                    className="w-full border border-gray-300 rounded px-3 py-2 text-sm"
                  />
                </div>
              </div>
              <div className="flex gap-3 justify-end mt-4">
                <button onClick={() => setShowEditMorDate(false)} className="px-4 py-2 text-sm text-gray-600">Cancel</button>
                <button onClick={saveMorDate} className="bg-blue-600 text-white px-4 py-2 rounded text-sm">Save</button>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  )
}