import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties } from 'react'

// ---------- types (mirror server.py /api/bootstrap) ----------

type Discipline = { id: string; label: string; color: string; abbr: string }
type Task = { id: string; discipline: string; title: string; assignee: string; status: string; priority: string; due: string; progress: number }
type Expense = { id: string; discipline: string; description: string; category: string; amount: number; date: string; submitted_by: string; status: string }
type SheetRow = { name: string; discipline: string; days: Record<string, number>; total: number }
type ProjectRef = { id: string; name: string; code: string | null }
type Member = { name: string; hours: number }
type Payload = {
  project: ProjectRef & { phase: string | null; budget: number | null } // the selected project
  projects: ProjectRef[] // every project in project.json, for the switcher
  disciplines: Discipline[]
  tasks: Task[]
  expenses: Expense[]
  timesheet: { week: string | null; weeks: string[]; rows: SheetRow[] }
  project_hours: Record<string, number> // total hours logged to date, per discipline
  members: Record<string, Member[]> // team per discipline (roster order), hours to date
  sync: { synced_at: string; source: string; row_count: number } | null
}

const POLL_MS = 5000
const PROJECT_KEY = 'pmo.project' // last selected project, per browser

// Close a popover on outside click or Escape; returns the ref for the popover's wrapper element.
function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null)
  const closeRef = useRef(close)
  closeRef.current = close
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) closeRef.current() }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeRef.current() }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey) }
  }, [open])
  return ref
}

function storedProject() {
  try { return localStorage.getItem(PROJECT_KEY) } catch { return null }
}

function usePayload(project: string | null, week: string | null) {
  const [data, setData] = useState<Payload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0) // bumped after an edit so the change shows without waiting for the next poll
  const reload = useCallback(() => setTick(t => t + 1), [])

  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const qs = new URLSearchParams()
        if (project) qs.set('project', project)
        if (week) qs.set('week', week)
        const res = await fetch(`/api/bootstrap?${qs}`)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const json: Payload = await res.json()
        if (alive) { setData(json); setError(null) }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      }
    }
    load()
    const t = setInterval(load, POLL_MS)
    return () => { alive = false; clearInterval(t) }
  }, [project, week, tick])

  return { data, error, reload }
}

// ---------- constants / helpers ----------

const STATUS_COLORS: Record<string, string> = {
  active: '#3b82f6',
  review: '#f59e0b',
  done: '#10b981',
  blocked: '#ef4444',
  approved: '#10b981',
  pending: '#f59e0b',
  rejected: '#ef4444',
  submitted: '#3b82f6',
}

const STATUS_LABELS: Record<string, string> = {
  active: 'ACTIVE',
  review: 'IN REVIEW',
  done: 'DONE',
  blocked: 'BLOCKED',
  approved: 'APPROVED',
  pending: 'PENDING',
  rejected: 'REJECTED',
  submitted: 'SUBMITTED',
}

const PRIORITY_COLORS: Record<string, string> = {
  high: '#ef4444',
  medium: '#f59e0b',
  low: 'var(--pmo-muted)',
}

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const CARD = { background: 'var(--pmo-paper)', border: '1px solid var(--pmo-line)', boxShadow: 'var(--pmo-shadow)' }

function fmt(n: number) {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 0 })
}

function fmtHours(n: number) {
  return `${Math.round(n * 100) / 100}h` // 2 decimals so 0.25 / 0.75 h entries are not shown rounded (payment claims)
}

function avgProgress(tasks: Task[]) {
  return tasks.length ? Math.round(tasks.reduce((s, t) => s + t.progress, 0) / tasks.length) : null
}

function addDays(iso: string, n: number) {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

const weekdayIdx = (iso: string) => (new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7 // Mon = 0

// A "week" is Mon–Sun cut at month boundaries (mirrors week_span in server.py):
// 1–6 Sep, 7–13, 14–20, 21–27, 28–30 Sep, then 1–4 Oct starts a new month's week 1.
function weekSpan(iso: string) {
  const mon = addDays(iso, -weekdayIdx(iso))
  const monthStart = `${iso.slice(0, 8)}01`
  const nextMonthStart = new Date(`${monthStart}T00:00:00Z`)
  nextMonthStart.setUTCMonth(nextMonthStart.getUTCMonth() + 1)
  const monthEnd = addDays(nextMonthStart.toISOString().slice(0, 10), -1)
  const sun = addDays(mon, 6)
  return { start: mon > monthStart ? mon : monthStart, end: sun < monthEnd ? sun : monthEnd }
}

// Week number within its month, counting the partial first week: Sep 2026 = 1–6 (W1) … 28–30 (W5).
function weekOfMonth(iso: string) {
  const { start } = weekSpan(iso)
  const offset = weekdayIdx(`${start.slice(0, 8)}01`)
  return { n: Math.ceil((Number(start.slice(8, 10)) + offset) / 7), month: monthYear(start) }
}

function weekTag(iso: string) {
  const { n, month } = weekOfMonth(iso)
  return `W${n} ${month}`
}

function dayMonth(iso: string) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' }).toUpperCase()
}

function monthYear(iso: string) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }).toUpperCase()
}

const totalHours = (rows: SheetRow[]) => rows.reduce((s, r) => s + r.total, 0)

// ---------- shared components ----------

function Badge({ status }: { status: string }) {
  return (
    <span
      className="inline-flex items-center px-2 py-0.5 rounded text-xs font-golos font-medium tracking-wider"
      style={{
        color: STATUS_COLORS[status] ?? 'var(--pmo-muted)',
        background: `color-mix(in srgb, ${STATUS_COLORS[status] ?? 'var(--pmo-muted)'} 13%, transparent)`,
        border: `1px solid color-mix(in srgb, ${STATUS_COLORS[status] ?? 'var(--pmo-muted)'} 33%, transparent)`,
      }}
    >
      {STATUS_LABELS[status] ?? status.toUpperCase()}
    </span>
  )
}

function ProgressBar({ value, color }: { value: number; color: string }) {
  return (
    <div className="flex items-center gap-2">
      <div className="flex-1 h-1.5 rounded-full" style={{ background: 'var(--pmo-line)' }}>
        <div className="progress-fill h-1.5 rounded-full" style={{ width: `${value}%`, background: color }} />
      </div>
      <span className="font-golos text-xs" style={{ color: 'var(--pmo-muted)', minWidth: 28 }}>{value}%</span>
    </div>
  )
}

function ArrowIcon() {
  return (
    <svg className="workspace-arrow" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d="M5 12h14m-5-5 5 5-5 5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function Empty({ text }: { text: string }) {
  return <div className="px-4 py-8 text-center font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)', background: 'var(--pmo-paper)' }}>{text}</div>
}

function rowHover(bg: string) {
  return {
    onMouseEnter: (e: React.MouseEvent<HTMLTableRowElement>) => (e.currentTarget.style.background = 'var(--pmo-tint)'),
    onMouseLeave: (e: React.MouseEvent<HTMLTableRowElement>) => (e.currentTarget.style.background = bg),
  }
}

// ---------- editing: tasks and expenses are added and changed in the portal ----------

type EditEnv = { project: string; disciplines: Discipline[]; reload: () => void }
const EditCtx = createContext<EditEnv>({ project: '', disciplines: [], reload: () => {} })

async function send(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`)
  return json
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeRef.current() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])
  return (
    <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="modal-card" role="dialog" aria-modal="true" aria-label={title}>
        <div className="flex items-center justify-between px-5 py-4" style={{ borderBottom: '1px solid var(--pmo-line)' }}>
          <h2 className="text-base font-semibold" style={{ color: 'var(--pmo-ink)' }}>{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="px-2 text-xl leading-none" style={{ color: 'var(--pmo-muted)' }}>×</button>
        </div>
        {children}
      </div>
    </div>
  )
}

type FieldSpec = {
  key: string
  label: string
  type?: 'text' | 'number' | 'date' | 'select'
  options?: { value: string; label: string }[]
  suggestions?: string[]
  required?: boolean
  wide?: boolean
  min?: number
  max?: number
  step?: number | 'any'
}

function RecordModal({ title, fields, initial, onSave, onClose }: {
  title: string; fields: FieldSpec[]; initial: Record<string, string>
  onSave: (values: Record<string, string>) => Promise<void>; onClose: () => void
}) {
  const [vals, setVals] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setErr(null)
    try {
      await onSave(vals)
      onClose()
    } catch (x) {
      setErr(errText(x))
      setBusy(false)
    }
  }

  return (
    <Modal title={title} onClose={onClose}>
      <form onSubmit={submit} className="px-5 py-4">
        <div className="grid grid-cols-2 gap-x-3 gap-y-3">
          {fields.map(f => (
            <label key={f.key} className={`block ${f.wide ? 'col-span-2' : ''}`}>
              <span className="block font-golos text-xs tracking-widest mb-1" style={{ color: 'var(--pmo-muted)' }}>{f.label.toUpperCase()}</span>
              {f.type === 'select' ? (
                <select className="field" value={vals[f.key]} onChange={e => setVals({ ...vals, [f.key]: e.target.value })}>
                  {f.options?.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              ) : (
                <input
                  className="field"
                  type={f.type ?? 'text'}
                  value={vals[f.key]}
                  required={f.required}
                  min={f.min}
                  max={f.max}
                  step={f.step}
                  list={f.suggestions ? `suggest-${f.key}` : undefined}
                  maxLength={f.type === undefined || f.type === 'text' ? 200 : undefined}
                  onChange={e => setVals({ ...vals, [f.key]: e.target.value })}
                />
              )}
              {f.suggestions && <datalist id={`suggest-${f.key}`}>{f.suggestions.map(s => <option key={s} value={s} />)}</datalist>}
            </label>
          ))}
        </div>
        {err && <div role="alert" className="mt-3 text-sm" style={{ color: '#ef4444' }}>{err}</div>}
        <div className="flex justify-end gap-2 mt-5">
          <button type="button" onClick={onClose} className="btn">Cancel</button>
          <button type="submit" disabled={busy} className="btn btn-primary">{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </Modal>
  )
}

const optionsOf = (ids: string[]) => ids.map(v => ({ value: v, label: STATUS_LABELS[v] ?? v.toUpperCase() }))
const EXPENSE_STATUSES = ['pending', 'approved', 'rejected']
const TASK_STATUSES = ['active', 'review', 'done', 'blocked']

function ExpenseModal({ expense, defaultDiscipline, onClose }: { expense: Expense | null; defaultDiscipline?: string; onClose: () => void }) {
  const { project, disciplines, reload } = useContext(EditCtx)
  const fields: FieldSpec[] = [
    { key: 'description', label: 'Description', required: true, wide: true },
    { key: 'discipline', label: 'Discipline', type: 'select', options: disciplines.map(d => ({ value: d.id, label: d.label })) },
    { key: 'category', label: 'Category', suggestions: ['Flight', 'Per diem', 'Accommodation', 'Other'] },
    { key: 'submitted_by', label: 'Submitted by' },
    { key: 'date', label: 'Date', type: 'date' },
    { key: 'amount', label: 'Amount (₹)', type: 'number', required: true, min: 0, step: 'any' },
    { key: 'status', label: 'Status', type: 'select', options: optionsOf(EXPENSE_STATUSES) },
  ]
  const initial = {
    description: expense?.description ?? '',
    discipline: expense?.discipline ?? defaultDiscipline ?? disciplines[0]?.id ?? '',
    category: expense?.category ?? '',
    submitted_by: expense?.submitted_by ?? '',
    date: expense?.date ?? '',
    amount: expense ? String(expense.amount) : '',
    status: expense?.status ?? 'pending',
  }
  const save = async (v: Record<string, string>) => {
    const body = { ...v, amount: Number(v.amount) }
    if (expense) await send('PUT', `/api/expenses/${expense.id}`, body)
    else await send('POST', '/api/expenses', { ...body, project })
    reload()
  }
  return <RecordModal title={expense ? `Edit expense ${expense.id}` : 'Add expense'} fields={fields} initial={initial} onSave={save} onClose={onClose} />
}

function TaskModal({ task, defaultDiscipline, onClose }: { task: Task | null; defaultDiscipline?: string; onClose: () => void }) {
  const { project, disciplines, reload } = useContext(EditCtx)
  const fields: FieldSpec[] = [
    { key: 'title', label: 'Task', required: true, wide: true },
    { key: 'discipline', label: 'Discipline', type: 'select', options: disciplines.map(d => ({ value: d.id, label: d.label })) },
    { key: 'assignee', label: 'Assignee' },
    { key: 'priority', label: 'Priority', type: 'select', options: ['high', 'medium', 'low'].map(v => ({ value: v, label: v.toUpperCase() })) },
    { key: 'status', label: 'Status', type: 'select', options: optionsOf(TASK_STATUSES) },
    { key: 'due', label: 'Due', type: 'date' },
    { key: 'progress', label: 'Progress (%)', type: 'number', min: 0, max: 100, step: 1 },
  ]
  const initial = {
    title: task?.title ?? '',
    discipline: task?.discipline ?? defaultDiscipline ?? disciplines[0]?.id ?? '',
    assignee: task?.assignee ?? '',
    priority: task?.priority ?? 'medium',
    status: task?.status ?? 'active',
    due: task?.due ?? '',
    progress: String(task?.progress ?? 0),
  }
  const save = async (v: Record<string, string>) => {
    const body = { ...v, progress: Number(v.progress) }
    if (task) await send('PUT', `/api/tasks/${task.id}`, body)
    else await send('POST', '/api/tasks', { ...body, project })
    reload()
  }
  return <RecordModal title={task ? `Edit task ${task.id}` : 'Add task'} fields={fields} initial={initial} onSave={save} onClose={onClose} />
}

function AddButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <div className="flex justify-end mb-3">
      <button onClick={onClick} className="btn btn-primary font-golos tracking-wider">+ {label.toUpperCase()}</button>
    </div>
  )
}

// Edit / Delete cell at the end of a table row.
function RowActions({ what, path, onEdit }: { what: string; path: string; onEdit: () => void }) {
  const { reload } = useContext(EditCtx)
  const remove = async () => {
    if (!window.confirm(`Delete ${what}? This cannot be undone.`)) return
    try { await send('DELETE', path); reload() } catch (e) { window.alert(`Could not delete: ${errText(e)}`) }
  }
  return (
    <td className="px-4 py-3 whitespace-nowrap text-right">
      <button onClick={onEdit} aria-label={`Edit ${what}`} className="row-action">EDIT</button>
      <button onClick={remove} aria-label={`Delete ${what}`} className="row-action danger">DELETE</button>
    </td>
  )
}

// Status badge that is also a dropdown: change it in place (saves immediately).
function StatusSelect({ status, options, path }: { status: string; options: string[]; path: string }) {
  const { reload } = useContext(EditCtx)
  const color = STATUS_COLORS[status] ?? 'var(--pmo-muted)'
  const change = async (e: React.ChangeEvent<HTMLSelectElement>) => {
    try { await send('PUT', path, { status: e.target.value }); reload() } catch (x) { window.alert(`Could not update status: ${errText(x)}`) }
  }
  return (
    <select
      className="status-select"
      value={status}
      onChange={change}
      aria-label="Status"
      style={{ color, background: `color-mix(in srgb, ${color} 13%, transparent)`, border: `1px solid color-mix(in srgb, ${color} 33%, transparent)` }}
    >
      {(options.includes(status) ? options : [status, ...options]).map(o => <option key={o} value={o}>{STATUS_LABELS[o] ?? o.toUpperCase()}</option>)}
    </select>
  )
}

function ChevronIcon() {
  return (
    <svg className="project-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="m7 10 5 5 5-5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function projectTitle(name: string) {
  const [first, ...rest] = name.split(' ')
  return <>{first}{rest.length > 0 && <><br />{rest.join(' ')}</>}</>
}

// Sidebar header: current project name; opens a menu to switch when more than one project is configured.
function ProjectSwitcher({ projects, current, onSelect }: { projects: ProjectRef[]; current: ProjectRef; onSelect: (id: string) => void }) {
  const [open, setOpen] = useState(false)
  const ref = useDismiss(open, () => setOpen(false))

  const title = <div className="text-base font-semibold leading-tight" style={{ color: 'var(--pmo-ink)' }}>{projectTitle(current.name)}</div>
  if (projects.length < 2) return title

  return (
    <div ref={ref}>
      <button
        onClick={() => setOpen(o => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Switch project"
        className="project-switch text-left flex items-center justify-between gap-1 rounded-md"
      >
        {title}
        <ChevronIcon />
      </button>
      {open && (
        <div role="menu" className="project-menu">
          <div className="font-mono text-xs tracking-widest px-3 pt-2 pb-1" style={{ color: 'var(--pmo-muted)' }}>PROJECTS</div>
          {projects.map(p => (
            <button
              key={p.id}
              role="menuitemradio"
              aria-checked={p.id === current.id}
              onClick={() => { setOpen(false); if (p.id !== current.id) onSelect(p.id) }}
              className="project-option w-full text-left px-3 py-2 rounded-md text-sm flex items-center gap-2"
            >
              <span className="project-dot w-1.5 h-1.5 rounded-full shrink-0" />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              {p.code && <span className="font-mono text-xs" style={{ color: 'var(--pmo-muted)' }}>{p.code}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// ---------- discipline page ----------

function DisciplineOverview({ disc, tasks, expenses, hours, memberCount }: { disc: Discipline; tasks: Task[]; expenses: Expense[]; hours: number; memberCount: number }) {
  const totalExp = expenses.reduce((s, e) => s + e.amount, 0)
  const approvedExp = expenses.filter(e => e.status === 'approved').reduce((s, e) => s + e.amount, 0)
  const avg = avgProgress(tasks)

  return (
    <div className="grid grid-cols-4 gap-3">
      {[
        { label: 'Total Tasks', value: tasks.length, sub: `${tasks.filter(t => t.status === 'active').length} active` },
        { label: 'Total Expenses', value: `₹${fmt(totalExp)}`, sub: `₹${fmt(approvedExp)} approved` },
        { label: 'Total Team Hours', value: fmtHours(hours), sub: `${memberCount} members · to date` },
        { label: 'Completion', value: avg === null ? '—' : `${avg}%`, sub: 'avg progress' },
      ].map(card => (
        <div key={card.label} className="metric-card rounded-lg p-4" style={CARD}>
          <div className="font-golos text-xs tracking-widest mb-2" style={{ color: 'var(--pmo-muted)' }}>{card.label.toUpperCase()}</div>
          <div className="text-2xl font-semibold mb-1" style={{ color: disc.color, fontFamily: 'Golos Text, sans-serif' }}>{card.value}</div>
          <div className="font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>{card.sub}</div>
        </div>
      ))}
    </div>
  )
}

function PeopleIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <path d="M16 19v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 10a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm11.5 9v-1a4 4 0 0 0-3-3.87M15.5 3.13a3.5 3.5 0 0 1 0 6.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// Discipline roster from disciplinary_members.xlsx: always lists everyone, even in weeks with no timesheet entries.
function TeamPopover({ disc, members, projectName }: { disc: Discipline; members: Member[]; projectName: string }) {
  const [open, setOpen] = useState(false)
  const ref = useDismiss(open, () => setOpen(false))
  const total = members.reduce((s, m) => s + m.hours, 0)

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        onClick={() => setOpen(o => !o)}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="team-trigger px-3 py-2 rounded-lg text-sm font-medium flex items-center gap-2"
      >
        <PeopleIcon />
        Team
        <span className="filter-count font-golos text-xs">{members.length}</span>
      </button>
      {open && (
        <div role="dialog" aria-label={`${disc.label} team`} className="team-popover">
          <div className="px-4 pt-4 pb-3" style={{ borderBottom: '1px solid var(--pmo-line)' }}>
            <div className="flex items-baseline justify-between gap-3">
              <span className="font-golos text-xs tracking-widest font-semibold" style={{ color: disc.color }}>{disc.abbr} TEAM</span>
              <span className="font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>{members.length} {members.length === 1 ? 'MEMBER' : 'MEMBERS'}</span>
            </div>
            <div className="text-xs mt-1 truncate" style={{ color: 'var(--pmo-muted)' }}>{projectName}</div>
          </div>
          {members.length === 0 ? (
            <Empty text="NO MEMBERS ASSIGNED" />
          ) : (
            <ul className="team-list">
              {members.map(m => (
                <li key={m.name} className="team-row px-4 py-2.5 flex items-center justify-between gap-3">
                  <span className="text-sm font-medium truncate min-w-0" style={{ color: 'var(--pmo-ink)' }}>{m.name}</span>
                  <span className="text-right shrink-0">
                    <span className="block font-golos text-sm font-semibold" style={{ color: m.hours ? disc.color : 'var(--pmo-muted)' }}>{m.hours ? fmtHours(m.hours) : '–'}</span>
                    <span className="block font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>to date</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="px-4 py-3 flex items-center justify-end font-golos text-xs" style={{ background: 'var(--pmo-tint)', borderTop: '1px solid var(--pmo-line)', color: 'var(--pmo-muted)' }}>
            <span>TOTAL <span className="font-semibold" style={{ color: disc.color }}>{fmtHours(total)}</span></span>
          </div>
        </div>
      )}
    </div>
  )
}

// Same popover as TeamPopover, but project-wide: every discipline's roster in one list, each row
// tagged with its discipline (there's no single "disc" to color the header with here).
function ProjectTeamPopover({ disciplines, members, projectName }: { disciplines: Discipline[]; members: Record<string, Member[]>; projectName: string }) {
  const [open, setOpen] = useState(false)
  const ref = useDismiss(open, () => setOpen(false))
  const rows = disciplines.flatMap(d => (members[d.id] ?? []).map(m => ({ ...m, disc: d })))
  const total = rows.reduce((s, m) => s + m.hours, 0)

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        onClick={() => setOpen(o => !o)}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="team-trigger px-3 py-2 rounded-lg text-sm font-medium flex items-center gap-2"
      >
        <PeopleIcon />
        Team
        <span className="filter-count font-golos text-xs">{rows.length}</span>
      </button>
      {open && (
        <div role="dialog" aria-label="Project team" className="team-popover">
          <div className="px-4 pt-4 pb-3" style={{ borderBottom: '1px solid var(--pmo-line)' }}>
            <div className="flex items-baseline justify-between gap-3">
              <span className="font-golos text-xs tracking-widest font-semibold" style={{ color: 'var(--pmo-accent)' }}>PROJECT TEAM</span>
              <span className="font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>{rows.length} {rows.length === 1 ? 'MEMBER' : 'MEMBERS'}</span>
            </div>
            <div className="text-xs mt-1 truncate" style={{ color: 'var(--pmo-muted)' }}>{projectName}</div>
          </div>
          {rows.length === 0 ? (
            <Empty text="NO MEMBERS ASSIGNED" />
          ) : (
            <ul className="team-list">
              {rows.map(m => (
                <li key={`${m.disc.id}:${m.name}`} className="team-row px-4 py-2.5 flex items-center justify-between gap-3">
                  <span className="flex items-center gap-2 min-w-0">
                    <span className="font-golos text-xs px-1.5 py-0.5 rounded shrink-0" style={{ color: m.disc.color, background: `${m.disc.color}18`, border: `1px solid ${m.disc.color}30` }}>{m.disc.abbr}</span>
                    <span className="text-sm font-medium truncate min-w-0" style={{ color: 'var(--pmo-ink)' }}>{m.name}</span>
                  </span>
                  <span className="text-right shrink-0">
                    <span className="block font-golos text-sm font-semibold" style={{ color: m.hours ? m.disc.color : 'var(--pmo-muted)' }}>{m.hours ? fmtHours(m.hours) : '–'}</span>
                    <span className="block font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>to date</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="px-4 py-3 flex items-center justify-end font-golos text-xs" style={{ background: 'var(--pmo-tint)', borderTop: '1px solid var(--pmo-line)', color: 'var(--pmo-muted)' }}>
            <span>TOTAL <span className="font-semibold" style={{ color: 'var(--pmo-accent)' }}>{fmtHours(total)}</span></span>
          </div>
        </div>
      )}
    </div>
  )
}

function TasksTab({ disc, tasks }: { disc: Discipline; tasks: Task[] }) {
  const [filter, setFilter] = useState<string>('all')
  const [editing, setEditing] = useState<Task | 'new' | null>(null)
  const filtered = filter === 'all' ? tasks : tasks.filter(t => t.status === filter)

  return (
    <div>
      <AddButton label="Add task" onClick={() => setEditing('new')} />
      {editing && <TaskModal task={editing === 'new' ? null : editing} defaultDiscipline={disc.id} onClose={() => setEditing(null)} />}
      <div className="flex flex-wrap gap-2 mb-4">
        {['all', 'active', 'review', 'blocked', 'done'].map(f => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            aria-pressed={filter === f}
            className="filter-button px-3 py-1.5 rounded text-xs font-golos tracking-wider"
            style={{ '--discipline': disc.color } as CSSProperties}
          >
            {f.toUpperCase()}
            <span className="filter-count">{f === 'all' ? tasks.length : tasks.filter(t => t.status === f).length}</span>
          </button>
        ))}
      </div>
      <div className="rounded-lg overflow-hidden" style={{ border: '1px solid var(--pmo-line)', boxShadow: 'var(--pmo-shadow)' }}>
        <table className="w-full text-sm">
          <thead>
            <tr style={{ background: 'var(--pmo-tint)', borderBottom: '1px solid var(--pmo-line)' }}>
              {['ID', 'Task', 'Assignee', 'Priority', 'Status', 'Due', 'Progress', ''].map(h => (
                <th key={h} className="px-4 py-3 text-left font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map((t, i) => (
              <tr key={t.id} className="transition-colors" style={{ borderBottom: i < filtered.length - 1 ? '1px solid var(--pmo-hover)' : 'none', background: 'var(--pmo-paper)' }} {...rowHover('var(--pmo-paper)')}>
                <td className="px-4 py-3 font-golos text-xs" style={{ color: disc.color }}>{t.id}</td>
                <td className="px-4 py-3 font-medium" style={{ color: 'var(--pmo-ink)', maxWidth: 260 }}>{t.title}</td>
                <td className="px-4 py-3 text-sm" style={{ color: 'var(--pmo-muted)' }}>{t.assignee}</td>
                <td className="px-4 py-3">
                  <span className="font-golos text-xs font-medium" style={{ color: PRIORITY_COLORS[t.priority] }}>{t.priority.toUpperCase()}</span>
                </td>
                <td className="px-4 py-3"><StatusSelect status={t.status} options={TASK_STATUSES} path={`/api/tasks/${t.id}`} /></td>
                <td className="px-4 py-3 font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>{t.due}</td>
                <td className="px-4 py-3 min-w-[120px]"><ProgressBar value={t.progress} color={disc.color} /></td>
                <RowActions what={`task ${t.id}`} path={`/api/tasks/${t.id}`} onEdit={() => setEditing(t)} />
              </tr>
            ))}
          </tbody>
        </table>
        {filtered.length === 0 && <Empty text="NO TASKS" />}
      </div>
    </div>
  )
}

// Prev/next/date-picker control for stepping through the workbook's weeks; shared by the discipline
// Timesheets tab and the project-wide Team popover so both browse the same week axis.
function WeekSwitcher({ week, weeks, onWeek }: { week: string; weeks: string[]; onWeek: (w: string) => void }) {
  const { start, end } = weekSpan(week)
  const first = weeks[0]
  const todayWeekStart = weekSpan(new Date().toLocaleDateString('en-CA')).start
  const lastAvailable = weeks[weeks.length - 1]
  const last = lastAvailable < todayWeekStart ? lastAvailable : todayWeekStart

  return (
    <div className="flex items-center gap-3">
      <button
        aria-label="Previous week"
        disabled={week <= first}
        onClick={() => onWeek(weekSpan(addDays(start, -1)).start)}
        className="week-button px-2 py-1 rounded text-xs font-golos disabled:opacity-30"
        style={{ background: 'var(--pmo-paper)', border: '1px solid var(--pmo-line)', color: 'var(--pmo-muted)' }}
      >
        ‹
      </button>
      <div className="font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>
        WEEK {weekOfMonth(week).n} {weekOfMonth(week).month} — {dayMonth(start)} TO {dayMonth(end)}
      </div>
      <button
        aria-label="Next week"
        disabled={week >= last}
        onClick={() => onWeek(addDays(end, 1))}
        className="week-button px-2 py-1 rounded text-xs font-golos disabled:opacity-30"
        style={{ background: 'var(--pmo-paper)', border: '1px solid var(--pmo-line)', color: 'var(--pmo-muted)' }}
      >
        ›
      </button>
      <input
        type="date"
        title="Pick any date to jump to its week"
        value={week}
        min={first}
        max={weekSpan(last).end}
        onChange={e => e.target.value && onWeek(weekSpan(e.target.value).start)}
        className="px-2 py-1 rounded text-xs font-golos"
        style={{ background: 'var(--pmo-paper)', border: '1px solid var(--pmo-line)', color: 'var(--pmo-muted)' }}
      />
    </div>
  )
}

function TimesheetTab({ disc, sheets, week, weeks, onWeek }: { disc: Discipline; sheets: SheetRow[]; week: string | null; weeks: string[]; onWeek: (w: string) => void }) {
  if (!week) return <Empty text="NO TIMESHEET DATA YET" />

  const { start, end } = weekSpan(week)
  const span = Array.from({ length: (Date.parse(end) - Date.parse(start)) / 86400000 + 1 }, (_, i) => addDays(start, i))
  // Mon–Sat are working days and always shown; Sunday only when someone logged hours that day
  const dates = span.filter(d => weekdayIdx(d) < 6 || sheets.some(r => (r.days[d] ?? 0) > 0))

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <WeekSwitcher week={week} weeks={weeks} onWeek={onWeek} />
        <div className="font-golos text-xs" style={{ color: 'var(--pmo-secondary)' }}>
          TOTAL TEAM HRS: <span style={{ color: disc.color }}>{fmtHours(totalHours(sheets))}</span>
        </div>
      </div>
      <div className="rounded-lg overflow-hidden" style={{ border: '1px solid var(--pmo-line)', boxShadow: 'var(--pmo-shadow)' }}>
        <table className="w-full text-sm">
          <thead>
            <tr style={{ background: 'var(--pmo-tint)', borderBottom: '1px solid var(--pmo-line)' }}>
              <th className="px-4 py-3 text-left font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>TEAM MEMBER</th>
              {dates.map((d, i) => (
                <th key={d} className="px-4 py-3 text-center font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>{DAY_NAMES[weekdayIdx(d)].toUpperCase()}</th>
              ))}
              <th className="px-4 py-3 text-center font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>TOTAL</th>
            </tr>
          </thead>
          <tbody>
            {sheets.map((row, i) => (
              <tr key={row.name} style={{ borderBottom: i < sheets.length - 1 ? '1px solid var(--pmo-hover)' : 'none', background: 'var(--pmo-paper)' }} {...rowHover('var(--pmo-paper)')}>
                <td className="px-4 py-3 font-medium" style={{ color: 'var(--pmo-ink)' }}>{row.name}</td>
                {dates.map(d => (
                  <td key={d} className="px-4 py-3 text-center font-golos text-xs" style={{ color: row.days[d] ? 'var(--pmo-secondary)' : 'var(--pmo-muted)' }}>
                    {row.days[d] ? `${row.days[d]}h` : '–'}
                  </td>
                ))}
                <td className="px-4 py-3 text-center font-golos text-sm font-semibold" style={{ color: disc.color }}>{fmtHours(row.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {sheets.length === 0 && <Empty text="NO HOURS LOGGED THIS WEEK" />}
      </div>
    </div>
  )
}

function ExpensesTab({ disc, expenses }: { disc: Discipline; expenses: Expense[] }) {
  const [editing, setEditing] = useState<Expense | 'new' | null>(null)
  const total = expenses.reduce((s, e) => s + e.amount, 0)
  const approved = expenses.filter(e => e.status === 'approved').reduce((s, e) => s + e.amount, 0)
  const pending = expenses.filter(e => e.status === 'pending').reduce((s, e) => s + e.amount, 0)

  return (
    <div>
      <AddButton label="Add expense" onClick={() => setEditing('new')} />
      {editing && <ExpenseModal expense={editing === 'new' ? null : editing} defaultDiscipline={disc.id} onClose={() => setEditing(null)} />}
      <div className="grid grid-cols-3 gap-3 mb-4">
        {[
          { label: 'Total Submitted', value: `₹${fmt(total)}`, color: disc.color },
          { label: 'Approved', value: `₹${fmt(approved)}`, color: '#059669' },
          { label: 'Pending Review', value: `₹${fmt(pending)}`, color: '#d97706' },
        ].map(s => (
          <div key={s.label} className="rounded-lg px-4 py-3 flex justify-between items-center" style={CARD}>
            <span className="font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>{s.label.toUpperCase()}</span>
            <span className="font-golos text-lg font-semibold" style={{ color: s.color }}>{s.value}</span>
          </div>
        ))}
      </div>
      <div className="rounded-lg overflow-hidden" style={{ border: '1px solid var(--pmo-line)', boxShadow: 'var(--pmo-shadow)' }}>
        <table className="w-full text-sm">
          <thead>
            <tr style={{ background: 'var(--pmo-tint)', borderBottom: '1px solid var(--pmo-line)' }}>
              {['Ref', 'Description', 'Category', 'Submitted By', 'Date', 'Amount', 'Status', ''].map(h => (
                <th key={h} className="px-4 py-3 text-left font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>{h.toUpperCase()}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {expenses.map((e, i) => (
              <tr key={e.id} style={{ borderBottom: i < expenses.length - 1 ? '1px solid var(--pmo-hover)' : 'none', background: 'var(--pmo-paper)' }} {...rowHover('var(--pmo-paper)')}>
                <td className="px-4 py-3 font-golos text-xs" style={{ color: disc.color }}>{e.id}</td>
                <td className="px-4 py-3" style={{ color: 'var(--pmo-ink)', maxWidth: 240 }}>{e.description}</td>
                <td className="px-4 py-3">
                  <span className="font-golos text-xs px-2 py-0.5 rounded" style={{ background: 'var(--pmo-hover)', color: 'var(--pmo-muted)', border: '1px solid var(--pmo-line)' }}>{e.category}</span>
                </td>
                <td className="px-4 py-3 text-sm" style={{ color: 'var(--pmo-muted)' }}>{e.submitted_by}</td>
                <td className="px-4 py-3 font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>{e.date}</td>
                <td className="px-4 py-3 font-golos text-sm font-semibold" style={{ color: 'var(--pmo-ink)' }}>₹{fmt(e.amount)}</td>
                <td className="px-4 py-3"><StatusSelect status={e.status} options={EXPENSE_STATUSES} path={`/api/expenses/${e.id}`} /></td>
                <RowActions what={`expense ${e.id}`} path={`/api/expenses/${e.id}`} onEdit={() => setEditing(e)} />
              </tr>
            ))}
          </tbody>
        </table>
        {expenses.length === 0 && <Empty text="NO EXPENSES" />}
      </div>
    </div>
  )
}

type TabId = 'tasks' | 'timesheet' | 'expenses'

function DisciplinePage({ disc, data, onWeek }: { disc: Discipline; data: Payload; onWeek: (w: string) => void }) {
  const [tab, setTab] = useState<TabId>('tasks')
  const tabs: { id: TabId; label: string }[] = [
    { id: 'tasks', label: 'Tasks' },
    { id: 'timesheet', label: 'Timesheets' },
    { id: 'expenses', label: 'Expenses' },
  ]
  const tasks = data.tasks.filter(t => t.discipline === disc.id)
  const expenses = data.expenses.filter(e => e.discipline === disc.id)
  const sheets = data.timesheet.rows.filter(r => r.discipline === disc.id)
  const { week, weeks } = data.timesheet

  return (
    <div className="page-content flex-1 overflow-y-auto p-6" style={{ '--discipline': disc.color } as CSSProperties}>
      <div className="page-heading mb-6 flex items-end justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-3 mb-1">
            <span className="font-golos text-xs px-2 py-1 rounded" style={{ background: `${disc.color}18`, color: disc.color, border: `1px solid ${disc.color}40` }}>{disc.abbr}</span>
            <h1 className="text-2xl font-semibold" style={{ color: 'var(--pmo-ink)' }}>{disc.label}</h1>
          </div>
          <div className="font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>{data.project.code ? `${data.project.code} · ` : ''}PROJECT MANAGEMENT OFFICE</div>
        </div>
        <TeamPopover disc={disc} members={data.members[disc.id] ?? []} projectName={data.project.name} />
      </div>
      <div className="mb-5">
        <DisciplineOverview disc={disc} tasks={tasks} expenses={expenses} hours={data.project_hours[disc.id] ?? 0} memberCount={(data.members[disc.id] ?? []).length} />
      </div>
      <div className="workspace-tabs mb-5" style={{ '--tab-index': tabs.findIndex(t => t.id === tab), '--tab-count': tabs.length } as CSSProperties}>
        <span className="tab-indicator" aria-hidden="true" />
        {tabs.map(t => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            id={`tab-${t.id}`}
            aria-pressed={tab === t.id}
            aria-controls="workspace-panel"
            className="workspace-tab text-sm font-medium"
          >
            {t.label}
          </button>
        ))}
      </div>
      <div id="workspace-panel" key={tab} className="workspace-panel" role="region" aria-labelledby={`tab-${tab}`}>
        {tab === 'tasks' && <TasksTab disc={disc} tasks={tasks} />}
        {tab === 'timesheet' && <TimesheetTab disc={disc} sheets={sheets} week={week} weeks={weeks} onWeek={onWeek} />}
        {tab === 'expenses' && <ExpensesTab disc={disc} expenses={expenses} />}
      </div>
    </div>
  )
}

// ---------- all-disciplines page (project-wide Tasks / Timesheets / Expenses) ----------

// Tasks across every discipline, each row colored by its own discipline — the project-wide equivalent
// of a single discipline's TasksTab. statusFilter is fixed by the metric card that opened this view
// (e.g. "Blocked"), not user-switchable, so there's no filter bar here.
function ProjectTasksTab({ tasks, discById, statusFilter }: { tasks: Task[]; discById: Record<string, Discipline>; statusFilter?: string }) {
  const [editing, setEditing] = useState<Task | 'new' | null>(null)
  const filtered = statusFilter ? tasks.filter(t => t.status === statusFilter) : tasks

  return (
    <div>
      <AddButton label="Add task" onClick={() => setEditing('new')} />
      {editing && <TaskModal task={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      <div className="rounded-lg overflow-hidden" style={{ border: '1px solid var(--pmo-line)', boxShadow: 'var(--pmo-shadow)' }}>
        <table className="w-full text-sm">
          <thead>
            <tr style={{ background: 'var(--pmo-tint)', borderBottom: '1px solid var(--pmo-line)' }}>
              {['ID', 'Discipline', 'Task', 'Assignee', 'Priority', 'Status', 'Due', 'Progress', ''].map(h => (
                <th key={h} className="px-4 py-3 text-left font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map((t, i) => {
              const d = discById[t.discipline]
              return (
                <tr key={t.id} className="transition-colors" style={{ borderBottom: i < filtered.length - 1 ? '1px solid var(--pmo-hover)' : 'none', background: 'var(--pmo-paper)' }} {...rowHover('var(--pmo-paper)')}>
                  <td className="px-4 py-3 font-golos text-xs" style={{ color: d?.color ?? 'var(--pmo-muted)' }}>{t.id}</td>
                  <td className="px-4 py-3">
                    {d && <span className="font-golos text-xs px-2 py-0.5 rounded" style={{ color: d.color, background: `${d.color}18`, border: `1px solid ${d.color}30` }}>{d.abbr}</span>}
                  </td>
                  <td className="px-4 py-3 font-medium" style={{ color: 'var(--pmo-ink)', maxWidth: 260 }}>{t.title}</td>
                  <td className="px-4 py-3 text-sm" style={{ color: 'var(--pmo-muted)' }}>{t.assignee}</td>
                  <td className="px-4 py-3">
                    <span className="font-golos text-xs font-medium" style={{ color: PRIORITY_COLORS[t.priority] }}>{t.priority.toUpperCase()}</span>
                  </td>
                  <td className="px-4 py-3"><StatusSelect status={t.status} options={TASK_STATUSES} path={`/api/tasks/${t.id}`} /></td>
                  <td className="px-4 py-3 font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>{t.due}</td>
                  <td className="px-4 py-3 min-w-[120px]"><ProgressBar value={t.progress} color={d?.color ?? 'var(--pmo-accent)'} /></td>
                  <RowActions what={`task ${t.id}`} path={`/api/tasks/${t.id}`} onEdit={() => setEditing(t)} />
                </tr>
              )
            })}
          </tbody>
        </table>
        {filtered.length === 0 && <Empty text="NO TASKS" />}
      </div>
    </div>
  )
}

// Every member's timesheet across every discipline, one week at a time — the project-wide equivalent
// of a single discipline's TimesheetTab.
function ProjectTimesheetTab({ week, weeks, rows, discById, onWeek }: {
  week: string | null; weeks: string[]; rows: SheetRow[]; discById: Record<string, Discipline>; onWeek: (w: string) => void
}) {
  if (!week) return <Empty text="NO TIMESHEET DATA YET" />

  const { start, end } = weekSpan(week)
  const span = Array.from({ length: (Date.parse(end) - Date.parse(start)) / 86400000 + 1 }, (_, i) => addDays(start, i))
  const dates = span.filter(d => weekdayIdx(d) < 6 || rows.some(r => (r.days[d] ?? 0) > 0))

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <WeekSwitcher week={week} weeks={weeks} onWeek={onWeek} />
        <div className="font-golos text-xs" style={{ color: 'var(--pmo-secondary)' }}>
          TOTAL TEAM HRS: <span style={{ color: 'var(--pmo-accent)' }}>{fmtHours(totalHours(rows))}</span>
        </div>
      </div>
      <div className="rounded-lg overflow-hidden" style={{ border: '1px solid var(--pmo-line)', boxShadow: 'var(--pmo-shadow)' }}>
        <table className="w-full text-sm">
          <thead>
            <tr style={{ background: 'var(--pmo-tint)', borderBottom: '1px solid var(--pmo-line)' }}>
              <th className="px-4 py-3 text-left font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>TEAM MEMBER</th>
              <th className="px-4 py-3 text-left font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>DISCIPLINE</th>
              {dates.map(d => (
                <th key={d} className="px-4 py-3 text-center font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>{DAY_NAMES[weekdayIdx(d)].toUpperCase()}</th>
              ))}
              <th className="px-4 py-3 text-center font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>TOTAL</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => {
              const d = discById[row.discipline]
              return (
                <tr key={`${row.discipline}:${row.name}`} style={{ borderBottom: i < rows.length - 1 ? '1px solid var(--pmo-hover)' : 'none', background: 'var(--pmo-paper)' }} {...rowHover('var(--pmo-paper)')}>
                  <td className="px-4 py-3 font-medium" style={{ color: 'var(--pmo-ink)' }}>{row.name}</td>
                  <td className="px-4 py-3">
                    {d && <span className="font-golos text-xs px-2 py-0.5 rounded" style={{ color: d.color, background: `${d.color}18`, border: `1px solid ${d.color}30` }}>{d.abbr}</span>}
                  </td>
                  {dates.map(dt => (
                    <td key={dt} className="px-4 py-3 text-center font-golos text-xs" style={{ color: row.days[dt] ? 'var(--pmo-secondary)' : 'var(--pmo-muted)' }}>
                      {row.days[dt] ? `${row.days[dt]}h` : '–'}
                    </td>
                  ))}
                  <td className="px-4 py-3 text-center font-golos text-sm font-semibold" style={{ color: d?.color ?? 'var(--pmo-accent)' }}>{fmtHours(row.total)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {rows.length === 0 && <Empty text="NO HOURS LOGGED THIS WEEK" />}
      </div>
    </div>
  )
}

// Expenses across every discipline, each row colored by its own discipline — the project-wide equivalent
// of a single discipline's ExpensesTab.
function ProjectExpensesTab({ expenses, discById }: { expenses: Expense[]; discById: Record<string, Discipline> }) {
  const [editing, setEditing] = useState<Expense | 'new' | null>(null)
  const total = expenses.reduce((s, e) => s + e.amount, 0)
  const approved = expenses.filter(e => e.status === 'approved').reduce((s, e) => s + e.amount, 0)
  const pending = expenses.filter(e => e.status === 'pending').reduce((s, e) => s + e.amount, 0)

  return (
    <div>
      <AddButton label="Add expense" onClick={() => setEditing('new')} />
      {editing && <ExpenseModal expense={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      <div className="grid grid-cols-3 gap-3 mb-4">
        {[
          { label: 'Total Submitted', value: `₹${fmt(total)}`, color: 'var(--pmo-accent)' },
          { label: 'Approved', value: `₹${fmt(approved)}`, color: '#059669' },
          { label: 'Pending Review', value: `₹${fmt(pending)}`, color: '#d97706' },
        ].map(s => (
          <div key={s.label} className="rounded-lg px-4 py-3 flex justify-between items-center" style={CARD}>
            <span className="font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>{s.label.toUpperCase()}</span>
            <span className="font-golos text-lg font-semibold" style={{ color: s.color }}>{s.value}</span>
          </div>
        ))}
      </div>
      <div className="rounded-lg overflow-hidden" style={{ border: '1px solid var(--pmo-line)', boxShadow: 'var(--pmo-shadow)' }}>
        <table className="w-full text-sm">
          <thead>
            <tr style={{ background: 'var(--pmo-tint)', borderBottom: '1px solid var(--pmo-line)' }}>
              {['Ref', 'Discipline', 'Description', 'Category', 'Submitted By', 'Date', 'Amount', 'Status', ''].map(h => (
                <th key={h} className="px-4 py-3 text-left font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>{h.toUpperCase()}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {expenses.map((e, i) => {
              const d = discById[e.discipline]
              return (
                <tr key={e.id} style={{ borderBottom: i < expenses.length - 1 ? '1px solid var(--pmo-hover)' : 'none', background: 'var(--pmo-paper)' }} {...rowHover('var(--pmo-paper)')}>
                  <td className="px-4 py-3 font-golos text-xs" style={{ color: d?.color ?? 'var(--pmo-muted)' }}>{e.id}</td>
                  <td className="px-4 py-3">
                    {d && <span className="font-golos text-xs px-2 py-0.5 rounded" style={{ color: d.color, background: `${d.color}18`, border: `1px solid ${d.color}30` }}>{d.abbr}</span>}
                  </td>
                  <td className="px-4 py-3" style={{ color: 'var(--pmo-ink)', maxWidth: 240 }}>{e.description}</td>
                  <td className="px-4 py-3">
                    <span className="font-golos text-xs px-2 py-0.5 rounded" style={{ background: 'var(--pmo-hover)', color: 'var(--pmo-muted)', border: '1px solid var(--pmo-line)' }}>{e.category}</span>
                  </td>
                  <td className="px-4 py-3 text-sm" style={{ color: 'var(--pmo-muted)' }}>{e.submitted_by}</td>
                  <td className="px-4 py-3 font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>{e.date}</td>
                  <td className="px-4 py-3 font-golos text-sm font-semibold" style={{ color: 'var(--pmo-ink)' }}>₹{fmt(e.amount)}</td>
                  <td className="px-4 py-3"><StatusSelect status={e.status} options={EXPENSE_STATUSES} path={`/api/expenses/${e.id}`} /></td>
                  <RowActions what={`expense ${e.id}`} path={`/api/expenses/${e.id}`} onEdit={() => setEditing(e)} />
                </tr>
              )
            })}
          </tbody>
        </table>
        {expenses.length === 0 && <Empty text="NO EXPENSES" />}
      </div>
    </div>
  )
}

// What a metric card opens: a single fixed view, no switching between tabs or filters once there.
type ProjectView =
  | { kind: 'tasks'; statusFilter?: string; label: string }
  | { kind: 'timesheet' }
  | { kind: 'expenses' }

// Project-wide workspace opened from a Dashboard metric card. Shows exactly the one view the card
// promised (e.g. Blocked tasks, or the timesheet) — no tab bar, no other options to switch to.
// The heading is the same one shown on the dashboard (landing page), not a discipline-style heading.
function ProjectWorkspace({ data, view, onWeek }: { data: Payload; view: ProjectView; onWeek: (w: string) => void }) {
  const discById = Object.fromEntries(data.disciplines.map(d => [d.id, d]))
  const { week, weeks, rows } = data.timesheet
  const sectionLabel = view.kind === 'timesheet' ? 'TEAM HOURS' : view.kind === 'expenses' ? 'TOTAL EXPENSES' : view.label

  return (
    <div className="page-content flex-1 overflow-y-auto p-6">
      <div className="page-heading mb-6 flex items-end justify-between gap-4">
        <div className="min-w-0">
          <div className="font-golos text-xs tracking-widest mb-1" style={{ color: 'var(--pmo-muted)' }}>PROJECT MANAGEMENT OFFICE</div>
          <h1 className="text-2xl font-semibold" style={{ color: 'var(--pmo-ink)' }}>{data.project.name}</h1>
          <div className="font-golos text-xs mt-1" style={{ color: 'var(--pmo-accent)' }}>{data.project.phase}</div>
        </div>
        {view.kind === 'timesheet' && (
          <ProjectTeamPopover disciplines={data.disciplines} members={data.members} projectName={data.project.name} />
        )}
      </div>
      <div className="font-golos text-xs tracking-widest mb-3" style={{ color: 'var(--pmo-muted)' }}>{sectionLabel} — ALL DISCIPLINES</div>
      {view.kind === 'tasks' && <ProjectTasksTab tasks={data.tasks} discById={discById} statusFilter={view.statusFilter} />}
      {view.kind === 'timesheet' && <ProjectTimesheetTab week={week} weeks={weeks} rows={rows} discById={discById} onWeek={onWeek} />}
      {view.kind === 'expenses' && <ProjectExpensesTab expenses={data.expenses} discById={discById} />}
    </div>
  )
}

// ---------- dashboard ----------

function Dashboard({ data, onNavigate, onOpenView }: { data: Payload; onNavigate: (id: string) => void; onOpenView: (view: ProjectView) => void }) {
  const { tasks, expenses, disciplines, project } = data
  const projectHours = Object.values(data.project_hours).reduce((s, h) => s + h, 0)
  const totalBudget = project.budget
  const totalExp = expenses.reduce((s, e) => s + e.amount, 0)
  const pct = totalBudget ? Math.round((totalExp / totalBudget) * 100) : 0
  const discById = Object.fromEntries(disciplines.map(d => [d.id, d]))
  const recent = disciplines
    .flatMap(d => tasks.filter(t => t.discipline === d.id && t.status !== 'done').slice(0, 2))
    .slice(0, 12)

  return (
    <div className="page-content flex-1 overflow-y-auto p-6">
      <div className="page-heading mb-6">
        <div className="font-golos text-xs tracking-widest mb-1" style={{ color: 'var(--pmo-muted)' }}>PROJECT MANAGEMENT OFFICE</div>
        <h1 className="text-2xl font-semibold" style={{ color: 'var(--pmo-ink)' }}>{project.name}</h1>
        <div className="font-golos text-xs mt-1" style={{ color: 'var(--pmo-accent)' }}>{project.phase}</div>
      </div>

      <div className="grid grid-cols-5 gap-3 mb-6">
        {[
          { label: 'Total Tasks', value: tasks.length, sub: `${tasks.filter(t => t.status === 'active').length} active`, color: '#3b82f6', onClick: () => onOpenView({ kind: 'tasks', label: 'ALL TASKS' }) },
          { label: 'Done', value: tasks.filter(t => t.status === 'done').length, sub: 'completed', color: '#059669', onClick: () => onOpenView({ kind: 'tasks', statusFilter: 'done', label: 'DONE TASKS' }) },
          { label: 'Blocked', value: tasks.filter(t => t.status === 'blocked').length, sub: 'need attention', color: '#ef4444', onClick: () => onOpenView({ kind: 'tasks', statusFilter: 'blocked', label: 'BLOCKED TASKS' }) },
          { label: 'Total Expenses', value: `₹${fmt(totalExp)}`, sub: totalBudget ? `of ₹${fmt(totalBudget)}` : 'no budget set', color: '#d97706', onClick: () => onOpenView({ kind: 'expenses' }) },
          { label: 'Team Hours', value: fmtHours(projectHours), sub: 'logged to date', color: '#7c3aed', onClick: () => onOpenView({ kind: 'timesheet' }) },
        ].map(card => (
          <button key={card.label} onClick={card.onClick} className="metric-card clickable rounded-lg p-4" style={CARD}>
            <div className="font-golos text-xs tracking-widest mb-2" style={{ color: 'var(--pmo-muted)' }}>{card.label.toUpperCase()}</div>
            <div className="text-2xl font-semibold mb-1" style={{ color: card.color, fontFamily: 'Golos Text, sans-serif' }}>{card.value}</div>
            <div className="font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>{card.sub}</div>
          </button>
        ))}
      </div>

      {totalBudget ? (
        <div className="rounded-lg p-4 mb-6" style={CARD}>
          <div className="flex items-center justify-between mb-3">
            <div className="font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>OVERALL BUDGET UTILISATION</div>
            <div className="font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>₹{fmt(totalExp)} / ₹{fmt(totalBudget)}</div>
          </div>
          <div className="h-2 rounded-full mb-2" style={{ background: 'var(--pmo-line)' }}>
            <div className="progress-fill h-2 rounded-full" style={{ width: `${Math.min(pct, 100)}%`, background: pct > 80 ? '#ef4444' : pct > 60 ? '#f59e0b' : '#10b981' }} />
          </div>
          <div className="font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>{pct}% utilised</div>
        </div>
      ) : null}

      <div className="font-golos text-xs tracking-widest mb-3" style={{ color: 'var(--pmo-muted)' }}>DISCIPLINE BREAKDOWN</div>
      <div className="grid gap-3 mb-6" style={{ gridTemplateColumns: `repeat(${Math.max(disciplines.length, 1)}, minmax(0, 1fr))` }}>
        {disciplines.map(disc => {
          const dTasks = tasks.filter(t => t.discipline === disc.id)
          const expTotal = expenses.filter(e => e.discipline === disc.id).reduce((s, e) => s + e.amount, 0)
          const avg = avgProgress(dTasks) ?? 0
          return (
            <button
              key={disc.id}
              onClick={() => onNavigate(disc.id)}
              aria-label={`Open ${disc.label} workspace`}
              className="discipline-card rounded-lg p-4 text-left"
              style={{ '--discipline': disc.color } as CSSProperties}
            >
              <div className="flex items-center gap-2 mb-3">
                <span className="w-2 h-2 rounded-full" style={{ background: disc.color }} />
                <span className="font-golos text-xs font-semibold tracking-wider" style={{ color: disc.color }}>{disc.abbr}</span>
              </div>
              <div className="text-sm font-medium mb-3" style={{ color: 'var(--pmo-ink)' }}>{disc.label}</div>
              <div className="space-y-1 mb-3">
                <div className="font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>Tasks: <span style={{ color: 'var(--pmo-secondary)' }}>{dTasks.length}</span></div>
                <div className="font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>Expenses: <span style={{ color: 'var(--pmo-secondary)' }}>₹{fmt(expTotal)}</span></div>
                <div className="font-golos text-xs" style={{ color: 'var(--pmo-muted)' }}>Hours: <span style={{ color: 'var(--pmo-secondary)' }}>{fmtHours(data.project_hours[disc.id] ?? 0)}</span></div>
              </div>
              <ProgressBar value={avg} color={disc.color} />
              <div className="workspace-link">
                <span>Open workspace</span>
                <ArrowIcon />
              </div>
            </button>
          )
        })}
      </div>

      <div className="font-golos text-xs tracking-widest mb-3" style={{ color: 'var(--pmo-muted)' }}>RECENT ACTIVITY — ALL DISCIPLINES</div>
      <div className="rounded-lg overflow-hidden" style={{ border: '1px solid var(--pmo-line)', boxShadow: 'var(--pmo-shadow)' }}>
        <table className="w-full text-sm">
          <thead>
            <tr style={{ background: 'var(--pmo-tint)', borderBottom: '1px solid var(--pmo-line)' }}>
              {['Discipline', 'Task', 'Assignee', 'Status', 'Progress'].map(h => (
                <th key={h} className="px-4 py-3 text-left font-golos text-xs tracking-widest" style={{ color: 'var(--pmo-muted)' }}>{h.toUpperCase()}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {recent.map((t, i) => {
              const d = discById[t.discipline]
              return (
                <tr key={t.id} style={{ borderBottom: i < recent.length - 1 ? '1px solid var(--pmo-hover)' : 'none', background: 'var(--pmo-paper)' }} {...rowHover('var(--pmo-paper)')}>
                  <td className="px-4 py-3">
                    <span className="font-golos text-xs px-2 py-0.5 rounded" style={{ color: d.color, background: `${d.color}18`, border: `1px solid ${d.color}30` }}>{d.abbr}</span>
                  </td>
                  <td className="px-4 py-3" style={{ color: 'var(--pmo-ink)' }}>{t.title}</td>
                  <td className="px-4 py-3 text-sm" style={{ color: 'var(--pmo-muted)' }}>{t.assignee}</td>
                  <td className="px-4 py-3"><Badge status={t.status} /></td>
                  <td className="px-4 py-3 min-w-[120px]"><ProgressBar value={t.progress} color={d.color} /></td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {recent.length === 0 && <Empty text="NO OPEN TASKS" />}
      </div>
    </div>
  )
}

// ---------- app shell ----------

const ALL_PAGE = 'all-disciplines' // synthetic page id for the project-wide workspace opened from a metric card

export default function App() {
  const [page, setPage] = useState<'dashboard' | string>('dashboard')
  const [projectView, setProjectView] = useState<ProjectView>({ kind: 'tasks', label: 'ALL TASKS' })
  const [project, setProject] = useState<string | null>(storedProject) // null = server's default
  const [week, setWeek] = useState<string | null>(null)
  const todayIso = new Date().toLocaleDateString('en-CA') // local date (UTC would roll the week over at the wrong hour)
  const { data, error, reload } = usePayload(project, week)

  const openView = (view: ProjectView) => {
    setProjectView(view)
    setPage(ALL_PAGE)
  }

  // Keep the browser's back button inside the app: leaving the dashboard pushes a single
  // history entry, so one Back press always returns here instead of exiting to whatever
  // page the browser had open before this app (switching disciplines/tabs doesn't stack
  // further entries, since only the dashboard<->away transition touches history).
  const isPopRef = useRef(false)

  useEffect(() => {
    if (!window.history.state || window.history.state.pmoPage === undefined) {
      window.history.replaceState({ pmoPage: 'dashboard' }, '')
    }
    const onPopState = () => {
      isPopRef.current = true
      setPage('dashboard')
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useEffect(() => {
    if (isPopRef.current) {
      isPopRef.current = false
      return
    }
    const away = window.history.state?.pmoPage === 'away'
    if (page === 'dashboard') {
      if (away) window.history.replaceState({ pmoPage: 'dashboard' }, '')
    } else if (!away) {
      window.history.pushState({ pmoPage: 'away' }, '')
    }
  }, [page])

  const selectProject = (id: string) => {
    setProject(id)
    setWeek(null) // each project's workbook covers its own date range; open on its latest week
    try { localStorage.setItem(PROJECT_KEY, id) } catch { /* storage unavailable: selection lasts this session */ }
  }

  if (!data) {
    return (
      <div className="flex h-screen items-center justify-center font-golos text-xs tracking-widest" style={{ color: error ? '#ef4444' : 'var(--pmo-muted)' }}>
        {error ? `CANNOT REACH SERVER (${error}) — RETRYING…` : 'LOADING…'}
      </div>
    )
  }

  const activeDisc = data.disciplines.find(d => d.id === page)
  // Previous project's data until the new payload lands (an id no longer in project.json falls back to the default).
  const switching = project !== null && data.project.id !== project && data.projects.some(p => p.id === project)

  return (
    <div className="app-shell flex h-screen overflow-hidden" style={{ background: 'var(--pmo-canvas)' }}>
      <aside className="flex flex-col w-56 shrink-0" style={{ background: 'var(--pmo-sidebar)', borderRight: '1px solid var(--pmo-line)' }}>
        <div className="relative px-5 py-5 border-b flex items-center gap-3" style={{ borderColor: 'var(--pmo-line)' }}>
          <img src="/RV.svg" alt="RV" className="h-12 w-auto shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="font-mono text-base font-semibold tracking-widest leading-tight" style={{ color: 'var(--pmo-muted)' }}>PMO</div>
            <ProjectSwitcher projects={data.projects} current={data.project} onSelect={selectProject} />
            {data.project.code && <div className="font-mono text-xs mt-0.5" style={{ color: 'var(--pmo-accent)' }}>{data.project.code}</div>}
          </div>
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
          <button
            onClick={() => setPage('dashboard')}
            aria-current={page === 'dashboard' ? 'page' : undefined}
            className="nav-button dashboard-nav w-full text-left px-3 py-2.5 rounded-lg text-sm flex items-center gap-3"
          >
            <svg className="w-4 h-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4 5a1 1 0 011-1h4a1 1 0 011 1v5a1 1 0 01-1 1H5a1 1 0 01-1-1V5zm10 0a1 1 0 011-1h4a1 1 0 011 1v2a1 1 0 01-1 1h-4a1 1 0 01-1-1V5zM4 15a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1H5a1 1 0 01-1-1v-4zm10-3a1 1 0 011-1h4a1 1 0 011 1v7a1 1 0 01-1 1h-4a1 1 0 01-1-1v-7z" />
            </svg>
            Dashboard
          </button>

          <div className="font-mono text-xs tracking-widest px-3 pt-4 pb-1" style={{ color: 'var(--pmo-muted)' }}>DISCIPLINES</div>
          {data.disciplines.map(disc => (
            <button
              key={disc.id}
              onClick={() => setPage(disc.id)}
              aria-current={page === disc.id ? 'page' : undefined}
              className="nav-button w-full text-left px-3 py-2.5 rounded-lg text-sm flex items-center gap-3"
              style={{ '--discipline': disc.color } as CSSProperties}
            >
              <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: disc.color }} />
              {disc.label}
              <span className="nav-arrow ml-auto" aria-hidden="true"><ArrowIcon /></span>
            </button>
          ))}
        </nav>

        <div className="px-5 py-4 border-t" style={{ borderColor: 'var(--pmo-line)' }}>
          <div className="font-mono text-xs" style={{ color: 'var(--pmo-muted)' }}>{weekTag(todayIso)}</div>
          <div className="font-mono text-xs mt-0.5 flex items-start gap-1.5" style={{ color: error ? '#ef4444' : 'var(--pmo-muted)' }}>
            <span className="w-1.5 h-1.5 mt-1 rounded-full shrink-0" style={{ background: error ? '#ef4444' : '#10b981' }} />
            {error ? 'OFFLINE' : data.sync ? `DATA UPDATED ${dayMonth(data.sync.synced_at.slice(0, 10))} ${data.sync.synced_at.slice(11)}` : 'NO SYNC YET'}
          </div>
        </div>
      </aside>

      <EditCtx.Provider value={{ project: data.project.id, disciplines: data.disciplines, reload }}>
        <div className="project-view flex flex-1 min-w-0" aria-busy={switching} data-switching={switching || undefined}>
          {activeDisc
            ? <DisciplinePage key={activeDisc.id} disc={activeDisc} data={data} onWeek={setWeek} />
            : page === ALL_PAGE
              ? <ProjectWorkspace key={data.project.id} data={data} view={projectView} onWeek={setWeek} />
              : <Dashboard key={data.project.id} data={data} onNavigate={setPage} onOpenView={openView} />}
        </div>
      </EditCtx.Provider>
    </div>
  )
}
