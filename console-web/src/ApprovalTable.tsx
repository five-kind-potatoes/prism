import { ShieldAlert, Wallet, X } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { BulkApproval } from './BulkApproval'
import type { SendsTo } from './consoleApi'
import { ExportButton, filterFacts } from './ExportDialog'
import { dayOf } from './format'
import { Nothing, personColumn, teamColumn, timeColumn } from './RecordCells'
import { Choice, RecordFilters, useRowsThatFit } from './RecordFilters'
import { type Column, type Sort, sortRows, SortTable, tableOf } from './SortTable'
import { type PickedTeam, TeamButton } from './TeamPicker'

export type Kind = 'exception' | 'budget'
const KIND_NAME: Record<Kind, string> = { exception: '보안 예외', budget: '예산' }

/** 신청 한 건이 표의 한 줄이다 */
export type ApprovalRow = {
  key: string
  kind: Kind
  /** 제목을 받기 전에 낸 신청이면 null */
  title: string | null
  /** 신청한 검사 대상이나 금액 */
  about: string
  reason: string
  name: string
  team: string | null
  /** 날짜 칸에 보이는 때 */
  at: string
  myKind?: string
  /** 지금 차례인 사람. 끝난 신청은 마지막으로 처리한 사람 */
  reviewer?: Reviewer
  state: string
  stateStyle: 'approved' | 'rejected' | 'canceled' | 'warn'
  /** 줄을 누르면 창에 보이는 내용 */
  detail: ReactNode
  /** 일괄 승인할 수 있는 신청에만 있다 */
  bulk?: Bulk
}
export type Reviewer = { name: string; position?: string | null }
export type Bulk = {
  /** 승인하면 어떻게 되는지. 예: 다음 차례 보안 관리자 */
  note: string
  /** 승인하면 바로 생기는 문제 */
  warning?: string
  /** 보안 예외에만 있다. 주면 보낼 곳을 고르는 칸이 나온다 */
  hasInternalAI?: boolean
  approve: (sendsTo: SendsTo) => Promise<unknown>
}

/** 제목이 없는 신청은 무엇을 신청했는지로 부른다 */
export const nameOf = ({ title, about }: ApprovalRow) => title ?? about

export function KindTag({ kind }: { kind: Kind }) {
  const Icon = kind === 'exception' ? ShieldAlert : Wallet
  return (
    <span className={`tag kind-tag ${kind}`}>
      <Icon size={12} aria-hidden /> {KIND_NAME[kind]}
    </span>
  )
}

/** 신청을 한 건에 한 줄로 보이는 표. 줄을 누르면 창에서 내용을 본다. 칸 이름을 눌러 정렬하기 전에는 rows의 순서대로 보인다 */
export function ApprovalTable({
  rows,
  dateName = '신청일',
  hasKinds = false,
  hasName = true,
  hasMyKind = true,
  hasReviewer = false,
  first,
  onBulkDone,
  exportAs,
}: {
  rows: ApprovalRow[]
  dateName?: string
  /** 여러 종류의 신청이 섞여 있다 */
  hasKinds?: boolean
  hasName?: boolean
  hasMyKind?: boolean
  hasReviewer?: boolean
  /** 처음부터 열어 둘 줄의 key */
  first?: string
  /** 주면 줄마다 체크 칸이 생기고 여러 건을 한꺼번에 승인할 수 있다 */
  onBulkDone?: () => void
  /** 주면 내보내기 단추가 생긴다. page는 파일의 제목, state는 위에서 고른 상태다 */
  exportAs?: { page: string; state: string }
}) {
  const sorting = useState<Sort | null>(null)
  const [text, setText] = useState('')
  const [period, setPeriod] = useState({ start: '', end: '' }) // 찾을 기간. 한쪽만 고를 수도 있다
  const [team, setTeam] = useState<PickedTeam | null>(null) // 신청한 직원의 부서. null이면 전체
  const [kind, setKind] = useState('') // 종류 이름. 빈 글자면 전체
  const [rowCount, listRef] = useRowsThatFit()
  const [openKey, setOpenKey] = useState<string | null>(first ?? null)
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())
  const [approving, setApproving] = useState<ApprovalRow[] | null>(null)

  const word = text.trim().toLowerCase()
  const shown = rows.filter((r) => {
    const day = dayOf(r.at)
    if (team && !team.names.includes(r.team ?? '')) return false
    if (kind && KIND_NAME[r.kind] !== kind) return false
    return (
      (!period.start || day >= period.start) &&
      (!period.end || day <= period.end) &&
      [r.title ?? '', r.about, r.reason, r.name, r.team ?? '', r.reviewer?.name ?? ''].some((value) => value.toLowerCase().includes(word))
    )
  })
  const open = rows.find(({ key }) => key === openKey) // 처리해서 목록에서 빠지면 창도 닫힌다

  // 걸러서 안 보이는 줄은 체크했어도 승인하지 않는다
  const chosen = shown.filter((r) => r.bulk && checked.has(r.key))
  function check(keys: string[], isOn: boolean) {
    const next = new Set(checked)
    for (const key of keys) isOn ? next.add(key) : next.delete(key)
    setChecked(next)
  }
  const all: (Column<ApprovalRow> | false)[] = [
    hasKinds && { name: '종류', size: 'c-kind', value: (r) => KIND_NAME[r.kind], show: (r) => <KindTag kind={r.kind} /> },
    hasName && personColumn((r) => r.name, '신청자'),
    hasName && teamColumn((r) => r.team),
    { name: '제목', value: (r) => r.title, show: (r) => (r.title === null ? <Nothing /> : <b className="two-lines">{r.title}</b>) },
    { name: '내용', size: 'c-about', value: (r) => r.about, show: (r) => <span className="two-lines">{r.about}</span> },
    hasMyKind && { name: '내 구분', size: 'c-mine', value: (r) => r.myKind ?? null, show: (r) => r.myKind ?? <Nothing /> },
    hasReviewer && {
      name: '검토자',
      size: 'c-reviewer',
      value: (r) => r.reviewer?.name ?? null,
      file: ({ reviewer }) => (reviewer ? [reviewer.name, reviewer.position].filter(Boolean).join(' ') : null),
      show: ({ reviewer }) =>
        reviewer ? (
          <>
            {reviewer.name} <span className="small muted">{reviewer.position}</span>
          </>
        ) : (
          <Nothing />
        ),
    },
    // 기다린 날 수는 빼고 견준다
    { name: '결재상태', size: 'c-result', value: (r) => r.state.replace(/^\d+일째 /, ''), show: (r) => <StateBadge row={r} /> },
    timeColumn((r) => r.at, dateName),
  ]
  const columns = all.filter((column) => column !== false)
  const fileColumns = columns.toSpliced(-2, 0, { name: '사유', value: (r) => r.reason || null, show: (r) => r.reason }) // 화면에서는 줄을 눌러야 보인다
  return (
    <section className="card approval-list" aria-label="목록">
      <RecordFilters
        name="신청"
        hint="제목, 이름, 내용"
        query={text}
        onQuery={setText}
        period={period}
        onPeriod={setPeriod}
        action={
          <>
            {exportAs && (
              <ExportButton
                page={exportAs.page}
                facts={filterFacts(period, team, ['상태', exportAs.state], ['검색', text.trim()])}
                total={shown.length}
                hasPeople
                make={(limit) => {
                  const picked = sortRows(shown, columns, sorting[0]).slice(0, limit)
                  return { parts: [tableOf(exportAs.page, fileColumns, picked)], people: picked.map((r) => r.reviewer?.name ?? '') }
                }}
              />
            )}
            {onBulkDone && (
              <button className="primary" disabled={chosen.length === 0} onClick={() => setApproving(chosen)}>
                일괄 승인{chosen.length > 0 && ` ${chosen.length}건`}
              </button>
            )}
          </>
        }
      >
        {hasName && <TeamButton picked={team} onPick={setTeam} />}
        {hasKinds && <Choice name="종류" value={kind} options={Object.values(KIND_NAME)} onPick={setKind} />}
      </RecordFilters>
      <div ref={listRef} className="action-list by-approval">
        {shown.length === 0 ? (
          <p className="muted home-empty">{rows.length === 0 ? '신청 없음' : '검색 결과 없음'}</p>
        ) : (
          <SortTable
            rows={shown}
            columns={columns}
            sorting={sorting}
            pageSize={rowCount}
            search={[text, period.start, period.end, team?.name, kind].join('|')}
            keyOf={(r) => r.key}
            onPick={(r) => setOpenKey(r.key)}
            check={onBulkDone && { checked, canCheck: (r) => !!r.bulk, labelOf: (r) => `${r.name} ${nameOf(r)}`, onCheck: check }}
          />
        )}
      </div>
      {open && (
        <DetailDialog key={open.key} title={open.title ?? `${KIND_NAME[open.kind]} 신청`} badge={<StateBadge row={open} />} onClose={() => setOpenKey(null)}>
          {open.detail}
        </DetailDialog>
      )}
      {approving && onBulkDone && (
        <BulkApproval
          rows={approving}
          hasKinds={hasKinds}
          onClose={() => {
            setApproving(null)
            setChecked(new Set())
            onBulkDone()
          }}
          onCancel={() => setApproving(null)}
        />
      )}
    </section>
  )
}

const StateBadge = ({ row }: { row: ApprovalRow }) => <span className={`status request-${row.stateStyle}`}>{row.state}</span>

function DetailDialog({ title, badge, onClose, children }: { title: string; badge: ReactNode; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return (
    // 이 창에서 연 승인 창을 닫을 때도 onClose가 불려서, 이 창이 닫힌 것인지 확인한다
    <dialog ref={dialog} className="approval-dialog" onClose={(event) => event.target === event.currentTarget && onClose()} aria-labelledby="approval-title">
      <div className="row">
        <h2 id="approval-title">
          {title} {badge}
        </h2>
        <button className="icon" aria-label="닫기" onClick={() => dialog.current?.close()}>
          <X size={20} aria-hidden />
        </button>
      </div>
      {children}
    </dialog>
  )
}
