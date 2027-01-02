import type { ReactNode } from 'react'
import { timeCell } from './exportFile'
import { shortTime } from './format'
import type { Column } from './SortTable'

/** 빈 값 */
export const Nothing = () => <span className="muted">-</span>

const TONES = { plain: 'request-canceled', good: 'request-approved', bad: 'request-rejected', masked: 'rail-mask', warn: 'request-warn' }
export type Tone = keyof typeof TONES

/** 결과 딱지. 탈 없이 끝난 일은 plain으로 둬서 막히거나 실패한 것만 눈에 띄게 한다 */
export const State = ({ tone, note, children }: { tone: Tone; /** 딱지 아래에 적는 까닭 */ note?: string | null; children: ReactNode }) => (
  <>
    <span className={`status ${TONES[tone]}`}>{children}</span>
    {note && <span className="small muted policy-note">{note}</span>}
  </>
)

/** 모든 기록 표에 있는 칸. 순서는 분류, 사람, 부서, 내용, 결과, 시각이고 너비는 style.css의 .c-person 등이 정한다 */
export const personColumn = <T,>(of: (row: T) => string | null, name = '직원'): Column<T> => ({ name, size: 'c-person', isPerson: true, value: of, show: (row) => of(row) ?? <Nothing /> })
export const teamColumn = <T,>(of: (row: T) => string | null): Column<T> => ({ name: '부서', size: 'c-team', value: of, show: (row) => (of(row) === null ? <Nothing /> : <span className="two-lines">{of(row)}</span>) })
export const timeColumn = <T,>(of: (row: T) => string, name = '시각'): Column<T> => ({ name, size: 'c-time', value: (row) => Date.parse(of(row)), file: (row) => timeCell(of(row)), show: (row) => shortTime(of(row)) })
