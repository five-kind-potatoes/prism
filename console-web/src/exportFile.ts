// 기록과 통계를 파일로 만든다. 화면은 표와 그래프(Report)만 넘기고, 형식마다 파일 하나가 그것을 옮겨 적는다.
// 형식을 더하려면 FORMATS에 한 줄, writers에 한 줄, 서버의 app/exports.py와 action_words.py에 이름을 넣는다.
import { dayOf, exactTime } from './format'
import { maskReport } from './exportMask'

/** 숫자는 엑셀에서 계산할 수 있게 값과 보일 글을 함께 둔다. time의 값은 밀리초다 */
export type Cell = string | number | null | { value: number; text: string; as: 'percent' | 'usd' | 'ms' | 'time' }
/** isPerson은 직원 이름이나 사번이 든 칸 */
export type FileColumn = { name: string; isPerson?: boolean }
export type Table = { type: 'table'; title: string; columns: FileColumn[]; rows: Cell[][] }
/** 하루에 막대 하나. 아래부터 parts의 순서대로 쌓는다 */
export type Chart = { type: 'chart'; title: string; labels: string[]; parts: { name: string; color: string; values: number[] }[]; /** 눈금과 막대 위에 적을 글 */ show: (value: number) => string; least: number }
export type Part = Table | Chart
export type Report = { title: string; /** 머리말. 예: 조회 기간, 부서, 출력자 */ facts: [string, string][]; parts: Part[]; /** 이름 칸 말고 다른 칸에만 나오는 직원. 가릴 때 함께 찾는다 */ people?: string[] }

export const FORMATS = {
  hwpx: { name: '한글', ending: '.hwpx' },
  xlsx: { name: '엑셀', ending: '.xlsx' },
  pdf: { name: 'PDF', ending: '.pdf' },
  docx: { name: '워드', ending: '.docx' },
  csv: { name: 'CSV', ending: '.csv' },
  print: { name: '인쇄', ending: '' },
}
export type Format = keyof typeof FORMATS

/** 한 번에 내보내는 가장 많은 줄. 서버의 app/exports.py와 같아야 한다 */
export const MAX_ROWS = 10_000
/** 한글과 워드는 표가 길면 여는 데 오래 걸린다 */
const MAX_PAPER_ROWS = 2_000
export const rowLimit = (format: Format) => (format === 'xlsx' || format === 'csv' ? MAX_ROWS : MAX_PAPER_ROWS)

// 형식마다 쓰는 코드가 커서, 고른 것만 그때 받는다
const writers: Record<Format, () => Promise<(report: Report) => Blob | void | Promise<Blob | void>>> = {
  hwpx: async () => (await import('./exportHwpx')).writeHwpx,
  xlsx: async () => (await import('./exportXlsx')).writeXlsx,
  pdf: async () => (await import('./exportPdf')).writePdf,
  docx: async () => (await import('./exportDocx')).writeDocx,
  csv: async () => writeCsv,
  print: async () => (await import('./exportPrint')).printReport,
}

export async function exportReport(format: Format, report: Report, isMasked: boolean) {
  const write = await writers[format]()
  const blob = await write(cleanReport(isMasked ? maskReport(report) : report))
  if (!blob) return
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  const now = exactTime(new Date().toISOString()).replace(/[-:]/g, '').replace(' ', '_').slice(0, 13)
  link.download = `프리즘_${report.title.replaceAll(' ', '')}_${now}${FORMATS[format].ending}`
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
}

/** XML에 넣을 수 없는 글자를 뺀다. 하나라도 있으면 파일 전체가 열리지 않는다 */
const clean = (text: string) => text.replace(/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]|\p{Surrogate}/gu, '')
const cleanReport = ({ title, facts, parts }: Report): Report => ({
  title,
  facts: facts.map(([name, value]) => [name, clean(value)]),
  parts: parts.map((part) => (part.type === 'table' ? { ...part, rows: part.rows.map((row) => row.map((cell) => (typeof cell === 'string' ? clean(cell) : cell))) } : part)),
})

export const textOf = (cell: Cell): string => (cell === null || cell === '' ? '-' : typeof cell === 'number' ? cell.toLocaleString('ko-KR') : typeof cell === 'string' ? cell : cell.text)
/** 오른쪽으로 맞출 칸 */
export const isNumber = (cell: Cell) => typeof cell === 'number' || (typeof cell === 'object' && cell !== null && cell.as !== 'time')
export const escapeXml = (text: string) => text.replace(/[&<>"]/g, (letter) => `&#${letter.charCodeAt(0)};`)

export const timeCell = (at: string): Cell => ({ value: Date.parse(at), text: exactTime(at), as: 'time' })
export const percentCell = (part: number, all: number): Cell => (all > 0 ? { value: part / all, text: `${((part / all) * 100).toFixed(1)}%`, as: 'percent' } : null)
/** 화면은 좁아서 줄여 적지만 파일에는 끝자리까지 적는다 */
export const usdCell = (amount: string | number): Cell => ({ value: Number(amount), text: `$${Number(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`, as: 'usd' })

export const msCell = (ms: number | null): Cell => (ms === null ? null : { value: ms, text: `${ms.toLocaleString('ko-KR')}ms`, as: 'ms' })

/** 글의 너비. 한글은 영문 두 글자만큼 넓다 */
const widthOf = (text: string) => [...text].reduce((sum, letter) => sum + (letter > '\u02ff' ? 2 : 1), 0)
/** 칸마다 알맞은 너비(영문 글자 수). 글이 긴 칸을 넓히되, 한 칸이 다 차지하지 않게 한다 */
export function columnSizes({ columns, rows }: Table): number[] {
  const sample = rows.slice(0, 300)
  return columns.map(({ name }, n) => {
    const lengths = sample.map((row) => widthOf(textOf(row[n]))).sort((a, b) => a - b)
    const usual = lengths[Math.floor(lengths.length * 0.9)] ?? 0
    return Math.min(Math.max(widthOf(name) + 2, usual + 2, 7), 40)
  })
}
const total = (sizes: number[]) => sizes.reduce((sum, size) => sum + size, 0)
/** 칸마다 차지할 너비의 비율. 합은 1이다 */
export function columnShares(table: Table): number[] {
  const sizes = columnSizes(table)
  return sizes.map((size) => size / total(sizes))
}
/** 세운 종이에 넣기에 넓은 표가 있으면 종이를 눕힌다 */
export const isWide = ({ parts }: Report) => parts.some((part) => part.type === 'table' && total(columnSizes(part)) > 110)

/** 엑셀은 =, +, -, @로 시작하는 글을 수식으로 실행한다. 앞에 작은따옴표를 붙여 글로 읽게 한다 */
const safe = (text: string) => (/^\s*[=+\-@＝＋－＠]/.test(text) ? `'${text}` : text)
const csvOf = (cell: Cell): string => {
  const text = cell === null ? '' : typeof cell === 'string' ? safe(cell) : typeof cell === 'number' ? String(cell) : cell.as === 'usd' ? String(cell.value) : cell.text
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}
/** 다른 프로그램이 읽는 형식이라 머리말 없이 표만 적는다. 표가 여럿이면 제목을 적고 이어 붙인다 */
function writeCsv({ parts }: Report) {
  const tables = parts.filter((part) => part.type === 'table')
  const text = tables
    .map(({ title, columns, rows }) => [...(tables.length > 1 ? [[title]] : []), columns.map(({ name }) => name), ...rows].map((row) => row.map(csvOf).join(',')).join('\r\n'))
    .join('\r\n\r\n')
  return new Blob(['\ufeff', text, '\r\n'], { type: 'text/csv;charset=utf-8' }) // 맨 앞의 표시(BOM)가 있어야 엑셀에서 한글이 깨지지 않는다
}

/** 머리말의 조회 기간. 예: 2027.01.01 ~ 2027.01.07 */
export function periodText({ start, end }: { start: string; end: string }): string {
  const dots = (day: string) => day.replaceAll('-', '.')
  return start || end ? `${dots(start) || '처음'} ~ ${dots(end || dayOf(new Date()))}` : '전체 기간'
}

/** 그래프의 날짜. 예: 2027-01-02 → 1/2 */
export const shortDay = (day: string) => `${parseInt(day.slice(5))}/${parseInt(day.slice(8))}`
