import { Download } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { consoleApi } from './consoleApi'
import { exactTime } from './format'
import { exportReport, type Format, FORMATS, type Part, periodText, rowLimit } from './exportFile'
import { WRITER } from './exportMask'
import { useSend } from './KeyPage'
import { whoAmI } from './login'
import { Frame } from './SecurityDialog'
import type { PickedTeam } from './TeamPicker'

/** 머리말과 작업 기록에 남길 조회 조건. 고르지 않은 것(빈 글자)은 뺀다 */
export type Facts = [name: string, value: string | undefined][]
/** people은 이름 칸 말고 다른 칸에 나오는 직원 */
type Made = { parts: Part[]; people?: string[] }
type Props = {
  /** 화면 이름. 파일의 제목이 되고, 서버의 app/exports.py에 있는 이름이어야 한다 */
  page: string
  facts: Facts
  /** 조건에 맞는 모든 줄의 수. 통계는 비운다 */
  total?: number
  /** 직원 이름이나 사번이 나오는지 */
  hasPeople: boolean
  /** 화면과 같은 순서로 앞에서부터 limit줄까지 담는다 */
  make: (limit: number) => Made | Promise<Made>
}

/** 기록의 조회 조건. 기간과 부서는 고르지 않아도 적는다 */
export const filterFacts = (period: { start: string; end: string }, team: PickedTeam | null, ...rest: Facts): Facts => [['조회 기간', periodText(period)], ['부서', team?.name ?? '전체 부서'], ...rest]

/** 모든 기록과 통계 화면에 있는 내보내기 단추와 창 */
export function ExportButton(props: Props) {
  const [isOpen, setIsOpen] = useState(false)
  return (
    <>
      <button className="export-button" disabled={props.total === 0} onClick={() => setIsOpen(true)}>
        <Download size={16} aria-hidden />
        내보내기
      </button>
      {isOpen && <ExportDialog {...props} onClose={() => setIsOpen(false)} />}
    </>
  )
}

/** 마지막으로 고른 형식 */
let lastFormat: Format = 'hwpx'
const rows = (count: number) => `${count.toLocaleString('ko-KR')}건`

function ExportDialog({ page, facts, total, hasPeople, make, onClose }: Props & { onClose: () => void }) {
  const [format, setFormat] = useState(lastFormat)
  const [isMasked, setIsMasked] = useState(true)
  const [reason, setReason] = useState('')
  const { isSending, error, send } = useSend()
  const limit = rowLimit(format)
  const isCut = total !== undefined && total > limit
  const conditions = facts.flatMap(([name, value]): [string, string][] => (value ? [[name, value]] : []))

  function submit(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      if (!reason.trim()) throw new Error('사유 입력 필요')
      lastFormat = format
      const { parts, people } = await make(limit)
      const isList = total !== undefined
      const count = isList ? parts.reduce((sum, part) => sum + (part.type === 'table' ? part.rows.length : 0), 0) : null
      // 누가 가져갔는지 먼저 남긴다. 남기지 못하면 파일도 만들지 않는다
      await consoleApi.recordExport({ page, reason: reason.trim(), file: format, count, is_masked: hasPeople ? isMasked : null, conditions: conditions.map((fact) => fact.join(': ')).join(', ').slice(0, 1000) })
      const me = whoAmI()
      const report = {
        title: page,
        people,
        parts,
        facts: [
          ...conditions,
          ...(count === null ? [] : [['건수', total! > count ? `${rows(total!)} 중 ${rows(count)}` : rows(count)] satisfies [string, string]]),
          [WRITER, [me?.team, me?.name].filter(Boolean).join(' ')] satisfies [string, string],
          ['출력 일시', exactTime(new Date().toISOString())] satisfies [string, string],
        ],
      }
      await exportReport(format, report, hasPeople && isMasked)
      onClose()
    })
  }

  return (
    <Frame title={`${page} 내보내기`} note={conditions.map(([, value]) => value).join(' · ')} onClose={onClose}>
      <form className="export-form" onSubmit={submit}>
        <fieldset className="export-formats">
          <legend className="hidden-text">형식</legend>
          {Object.entries(FORMATS).map(([key, { name, ending }]) => (
            <label key={key}>
              <input type="radio" name="format" value={key} checked={key === format} onChange={() => setFormat(key as Format)} />
              <b>{name}</b>
              <span className="small muted">{ending || 'A4'}</span>
            </label>
          ))}
        </fieldset>
        {hasPeople && (
          <label className="export-mask">
            <input type="checkbox" checked={isMasked} onChange={(event) => setIsMasked(event.target.checked)} />
            이름·사번·연락처 가리기
          </label>
        )}
        <label>
          사유
          <textarea autoFocus required maxLength={500} rows={2} value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        {/* 형식을 바꿔도 창의 높이가 그대로다 */}
        {total !== undefined && <p className="small muted export-count">{isCut ? `${rows(total)} 중 앞의 ${rows(limit)}${limit < rowLimit('xlsx') ? `. 엑셀·CSV는 ${rows(rowLimit('xlsx'))}까지` : ''}` : rows(total)}</p>}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="security-actions">
          <button type="submit" className="primary" disabled={isSending}>
            {isSending ? '만드는 중' : format === 'print' ? '인쇄' : '내려받기'}
          </button>
        </div>
      </form>
    </Frame>
  )
}
