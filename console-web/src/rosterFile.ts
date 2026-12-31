import type { RosterRow } from './consoleApi'

/** 회사마다 다르게 부르는 칸 이름. 앞에 있는 이름을 먼저 찾는다 */
const COLUMNS: Record<keyof RosterRow, string[]> = {
  employee_no: ['사번', '사원번호', '직원번호'],
  name: ['이름', '성명', '직원명', '사원명'],
  email: ['회사이메일', '이메일', '메일', 'email', 'e-mail'],
  team: ['팀', '팀명', '부서', '부서명', '소속'],
  position: ['직위', '직급', '직책'],
}

/** 칸 이름만 있는 빈 서식. 예시 직원을 넣으면 그대로 등록될 수 있어 넣지 않는다. 맨 앞의 BOM이 있어야 엑셀에서 한글이 깨지지 않는다 */
export const ROSTER_FORM = `data:text/csv;charset=utf-8,${encodeURIComponent('\uFEFF사번,이름,회사 이메일,팀,직위\r\n')}`

/** 엑셀에서 저장한 CSV는 UTF-8이 아니라 옛 한글 방식(CP949)일 때가 많다 */
async function readText(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) throw new Error('읽을 수 없는 엑셀 파일. .xlsx로 저장 후 다시 선택.')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('euc-kr').decode(bytes)
  }
}

/** 따옴표로 묶은 칸 안에서는 쉼표와 줄바꿈도 글자다 */
function split(text: string, comma: string): string[][] {
  const rows: string[][] = [[]]
  let cell = ''
  let isQuoted = false
  for (let i = 0; i < text.length; i++) {
    const letter = text[i]
    if (isQuoted) {
      if (letter !== '"') cell += letter
      else if (text[i + 1] === '"') cell += text[++i]
      else isQuoted = false
    } else if (letter === '"' && cell === '') isQuoted = true
    else if (letter === comma || letter === '\n') {
      rows[rows.length - 1].push(cell.trim())
      cell = ''
      if (letter === '\n') rows.push([])
    } else cell += letter
  }
  rows[rows.length - 1].push(cell.trim())
  return rows.filter((row) => row.some((value) => value !== ''))
}

/** 쉼표나 탭으로 나눈 글을 표로 읽는다 */
function splitTable(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  // 엑셀의 '텍스트(탭으로 분리)' 파일은 칸 사이가 탭이다
  return split(clean, clean.split('\n', 1)[0].includes('\t') ? '\t' : ',')
}

/** 엑셀 파일은 첫 번째 시트만 읽는다 */
export async function readTable(file: File): Promise<string[][]> {
  if (!/\.xlsx$/i.test(file.name)) return splitTable(await readText(file))
  const { readSheet } = await import('read-excel-file/browser') // 파일을 고를 때만 내려받는다
  const rows = await readSheet(file).catch(() => {
    throw new Error('엑셀 파일을 읽을 수 없음. 암호 해제 후 .xlsx로 다시 저장 필요.')
  })
  return rows.map((row) => row.map((cell) => String(cell ?? '').trim())).filter((row) => row.some((cell) => cell !== ''))
}

/** 첫 줄의 칸 이름을 보고 명단을 읽는다. 칸의 순서는 상관없고, 모르는 칸은 버린다 */
export async function readRoster(file: File): Promise<RosterRow[]> {
  const [header, ...rows] = await readTable(file)
  const names = (header ?? []).map((name) => name.replace(/\s/g, '').toLowerCase())
  const at = (key: keyof RosterRow) => COLUMNS[key].map((name) => names.indexOf(name)).find((index) => index >= 0) ?? -1
  if (at('employee_no') < 0 || at('name') < 0) throw new Error('첫 줄에 "사번", "이름" 항목 필요.')
  if (rows.length === 0) throw new Error('등록할 직원 없음.')
  const cell = (row: string[], key: keyof RosterRow) => row[at(key)] ?? ''
  return rows.map((row) => ({ employee_no: cell(row, 'employee_no'), name: cell(row, 'name'), email: cell(row, 'email'), team: cell(row, 'team'), position: cell(row, 'position') }))
}
