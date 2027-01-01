import { ArrowDown, ArrowUp, Building2, ChevronsUpDown, ShieldAlert, Wallet, X } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { BulkApproval } from './BulkApproval'
import { dayOf } from './format'
import { type PickedTeam, TeamPicker } from './TeamPicker'

export type Kind = 'exception' | 'budget'
export const KIND_NAME: Record<Kind, string> = { exception: '보안 예외', budget: '예산' }

/** 신청 한 건이 표의 한 줄이다 */
export type ApprovalRow = {
  key: string
  kind: Kind
  /** 제목을 받기 전에 낸 신청이면 null */
  title: string | null
  /** 보안 예외는 검사 대상, 예산은 금액 */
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
  /** 승인하면 어떻게 되는지. 예: 월 한도 $5 → $15 */
  note: string
  /** 승인 전에 꼭 봐야 할 것 */
  warning?: string
  approve: () => Promise<unknown>
}

/** 제목이 없는 신청은 무엇을 신청했는지로 부른다 */
export const nameOf = ({ title, about }: ApprovalRow) => title ?? about

const PAGE_SIZE = 20

const byText = (valueOf: (r: ApprovalRow) => string) => (a: ApprovalRow, b: ApprovalRow) => valueOf(a).localeCompare(valueOf(b), 'ko', { numeric: true })
const byDate = (a: ApprovalRow, b: ApprovalRow) => Date.parse(a.at) - Date.parse(b.at)
const byState = byText((r) => r.state.replace(/^\d+일째 /, ''))
/** 칸마다 오름차순으로 견주는 방법 */
const ORDERS = {
  kind: byText((r) => KIND_NAME[r.kind]),
  title: byText((r) => r.title ?? ''),
  about: byText((r) => r.about),
  name: byText((r) => r.name),
  date: byDate,
  myKind: byText((r) => r.myKind ?? ''),
  reviewer: byText((r) => r.reviewer?.name ?? ''),
  // 상태가 같으면 오래된 것부터
  state: (a: ApprovalRow, b: ApprovalRow) => byState(a, b) || byDate(a, b),
}
type Sort = { column: keyof typeof ORDERS; isDown: boolean }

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
  hasKinds = true,
  hasName = true,
  hasMyKind = true,
  hasReviewer = false,
  first,
  onBulkDone,
}: {
  rows: ApprovalRow[]
  dateName?: string
  hasKinds?: boolean
  hasName?: boolean
  hasMyKind?: boolean
  hasReviewer?: boolean
  /** 처음부터 열어 둘 줄의 key */
  first?: string
  /** 주면 줄마다 체크 칸이 생기고 여러 건을 한꺼번에 승인할 수 있다 */
  onBulkDone?: () => void
}) {
  const [kind, setKind] = useState<Kind | null>(null)
  const [text, setText] = useState('')
  const [from, setFrom] = useState('') // 찾을 기간. 한쪽만 고를 수도 있다
  const [to, setTo] = useState('')
  const [team, setTeam] = useState<PickedTeam | null>(null) // 신청한 직원의 부서. null이면 전체
  const [isPickingTeam, setIsPickingTeam] = useState(false)
  const [sort, setSort] = useState<Sort | null>(null)
  const [page, setPage] = useState(0)
  const [openKey, setOpenKey] = useState<string | null>(first ?? null)
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())
  const [approving, setApproving] = useState<ApprovalRow[] | null>(null)

  const word = text.trim().toLowerCase()
  const found = rows.filter((r) => {
    const day = dayOf(r.at)
    if (team && !team.names.includes(r.team ?? '')) return false
    return (!from || day >= from) && (!to || day <= to) && [r.title ?? '', r.about, r.reason, r.name, r.team ?? '', r.reviewer?.name ?? ''].some((value) => value.toLowerCase().includes(word))
  })
  const picked = kind ? found.filter((r) => r.kind === kind) : found
  const shown = sort ? picked.toSorted((a, b) => ORDERS[sort.column](a, b) * (sort.isDown ? -1 : 1)) : picked
  const lastPage = Math.max(Math.ceil(shown.length / PAGE_SIZE) - 1, 0)
  const now = Math.min(page, lastPage) // 처리한 줄이 빠져 쪽이 줄었을 수 있다
  const onPage = shown.slice(now * PAGE_SIZE, (now + 1) * PAGE_SIZE)
  const open = rows.find(({ key }) => key === openKey) // 처리해서 목록에서 빠지면 창도 닫힌다

  // 걸러서 안 보이는 줄은 체크했어도 승인하지 않는다
  const chosen = shown.filter((r) => r.bulk && checked.has(r.key))
  const checkable = onPage.filter((r) => r.bulk)
  const isAllChecked = checkable.length > 0 && checkable.every((r) => checked.has(r.key))
  function check(targets: ApprovalRow[], isOn: boolean) {
    const next = new Set(checked)
    for (const { key } of targets) isOn ? next.add(key) : next.delete(key)
    setChecked(next)
  }
  const columns: { column: Sort['column']; name: string; isShown?: boolean }[] = [
    { column: 'kind', name: '종류', isShown: hasKinds },
    { column: 'title', name: '제목' },
    { column: 'about', name: '내용' },
    { column: 'name', name: '신청자', isShown: hasName },
    { column: 'date', name: dateName },
    { column: 'myKind', name: '내 구분', isShown: hasMyKind },
    { column: 'reviewer', name: '검토자', isShown: hasReviewer },
    { column: 'state', name: '결재상태' },
  ]
  return (
    <section className="card approval-list" aria-label="목록">
      <div className="filters">
        {hasKinds && (
          <div className="tabs" role="group" aria-label="종류">
            {([null, 'exception', 'budget'] as const).map((value) => (
              <button
                key={value}
                aria-pressed={value === kind}
                onClick={() => {
                  setKind(value)
                  setPage(0)
                }}
              >
                {value ? KIND_NAME[value] : '전체'} <span className="count">{value ? found.filter((r) => r.kind === value).length : found.length}</span>
              </button>
            ))}
          </div>
        )}
        <div className="approval-tools">
          {hasName && (
            <div className="approval-team">
              <button onClick={() => setIsPickingTeam(true)}>
                <Building2 size={16} aria-hidden /> {team?.name ?? '전체 부서'}
              </button>
              {team && (
                <button
                  className="icon"
                  aria-label="부서 지우기"
                  onClick={() => {
                    setTeam(null)
                    setPage(0)
                  }}
                >
                  <X size={16} aria-hidden />
                </button>
              )}
            </div>
          )}
          <div className="approval-period" role="group" aria-label={dateName}>
            <span className="small muted">{dateName}</span>
            {(
              [
                ['시작', from, setFrom],
                ['끝', to, setTo],
              ] as const
            ).map(([name, value, set]) => (
              <input
                key={name}
                type="date"
                aria-label={`${dateName} ${name}`}
                value={value}
                min={name === '끝' ? from : undefined}
                max={name === '시작' ? to : undefined}
                onChange={(event) => {
                  set(event.target.value)
                  setPage(0)
                }}
              />
            ))}
            {(from || to) && (
              <button
                className="icon"
                aria-label="기간 지우기"
                onClick={() => {
                  setFrom('')
                  setTo('')
                  setPage(0)
                }}
              >
                <X size={16} aria-hidden />
              </button>
            )}
          </div>
          <input
            type="search"
            aria-label="이름·제목 검색"
            placeholder="이름·제목 검색"
            value={text}
            onChange={(event) => {
              setText(event.target.value)
              setPage(0)
            }}
          />
          {onBulkDone && (
            <button className="primary" disabled={chosen.length === 0} onClick={() => setApproving(chosen)}>
              일괄 승인{chosen.length > 0 && ` ${chosen.length}건`}
            </button>
          )}
        </div>
      </div>
      {shown.length === 0 ? (
        <p className="muted no-requests">{rows.length === 0 ? '신청 없음' : '검색 결과 없음'}</p>
      ) : (
        <table className="approval-table">
          <thead>
            <tr className="small muted">
              {onBulkDone && (
                <th className="check">
                  <input type="checkbox" aria-label="이 쪽 모두 선택" disabled={checkable.length === 0} checked={isAllChecked} onChange={(event) => check(checkable, event.target.checked)} />
                </th>
              )}
              {columns
                .filter(({ isShown = true }) => isShown)
                .map(({ column, name }) => {
                  const isDown = sort?.column === column ? sort.isDown : null // 이 칸으로 정렬하지 않았으면 null
                  const Icon = isDown === null ? ChevronsUpDown : isDown ? ArrowDown : ArrowUp
                  return (
                    <th key={column} className={column} aria-sort={isDown === null ? undefined : isDown ? 'descending' : 'ascending'}>
                      <button
                        className="sort"
                        onClick={() => {
                          // 날짜는 최근 것부터
                          setSort({ column, isDown: isDown === null ? column === 'date' : !isDown })
                          setPage(0)
                        }}
                      >
                        {name} <Icon size={13} aria-hidden />
                      </button>
                    </th>
                  )
                })}
            </tr>
          </thead>
          <tbody>
            {onPage.map((r) => (
              <tr key={r.key}>
                {onBulkDone && (
                  <td className="check">
                    <input
                      type="checkbox"
                      aria-label={`${r.name} ${nameOf(r)} 선택`}
                      disabled={!r.bulk}
                      checked={!!r.bulk && checked.has(r.key)}
                      onChange={(event) => check([r], event.target.checked)}
                    />
                  </td>
                )}
                {hasKinds && (
                  <td>
                    <KindTag kind={r.kind} />
                  </td>
                )}
                <th scope="row" className="title">
                  <button className="row-open one-line" onClick={() => setOpenKey(r.key)}>
                    {r.title ?? <span className="muted">제목 없음</span>}
                  </button>
                </th>
                <td className="about one-line">{r.about}</td>
                {hasName && (
                  <td>
                    {r.name} <span className="small muted">{r.team}</span>
                  </td>
                )}
                <td>{dayOf(r.at)}</td>
                {hasMyKind && <td>{r.myKind}</td>}
                {hasReviewer && (
                  <td>
                    {r.reviewer?.name} <span className="small muted">{r.reviewer?.position}</span>
                  </td>
                )}
                <td>
                  <StateBadge row={r} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {lastPage > 0 && (
        <nav className="pages" aria-label="쪽">
          <button disabled={now === 0} onClick={() => setPage(now - 1)}>
            이전
          </button>
          <span className="muted">
            {now + 1} / {lastPage + 1}
          </span>
          <button disabled={now === lastPage} onClick={() => setPage(now + 1)}>
            다음
          </button>
        </nav>
      )}
      {open && (
        <DetailDialog
          key={open.key}
          kind={open.kind}
          title={open.title ?? `${KIND_NAME[open.kind]} 신청`}
          badge={open.kind === 'exception' && <StateBadge row={open} />}
          onClose={() => setOpenKey(null)}
        >
          {open.detail}
        </DetailDialog>
      )}
      {isPickingTeam && (
        <TeamPicker
          picked={team}
          onPick={(picked) => {
            setTeam(picked)
            setPage(0)
          }}
          onClose={() => setIsPickingTeam(false)}
        />
      )}
      {approving && onBulkDone && (
        <BulkApproval
          rows={approving}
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

function DetailDialog({ kind, title, badge, onClose, children }: { kind: Kind; title: string; badge: ReactNode; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return (
    // 이 창에서 연 승인 창을 닫을 때도 onClose가 불려서, 이 창이 닫힌 것인지 확인한다
    <dialog ref={dialog} className="approval-dialog" onClose={(event) => event.target === event.currentTarget && onClose()} aria-labelledby="approval-title">
      <div className="row">
        <h2 id="approval-title">
          <KindTag kind={kind} /> {title} {badge}
        </h2>
        <button className="icon" aria-label="닫기" onClick={() => dialog.current?.close()}>
          <X size={20} aria-hidden />
        </button>
      </div>
      {children}
    </dialog>
  )
}
