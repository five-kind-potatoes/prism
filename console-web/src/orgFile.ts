import type { OrgRow } from './consoleApi'
import { readTable } from './rosterFile'

/** 회사마다 다르게 부르는 칸 이름. 앞에 있는 이름을 먼저 찾는다 */
const COLUMNS: Record<keyof OrgRow, string[]> = {
  code: ['조직코드', '조직번호', '부서코드', '부서번호', '팀코드'],
  name: ['조직명', '조직', '부서명', '부서', '팀명', '팀'],
  parent: ['위조직코드', '위조직번호', '상위조직코드', '상위조직번호', '상위부서코드', '상위부서번호', '상위팀코드'],
}

/** 칸 이름만 있는 빈 서식. 맨 앞의 BOM이 있어야 엑셀에서 한글이 깨지지 않는다 */
export const ORG_FORM = `data:text/csv;charset=utf-8,${encodeURIComponent('\uFEFF조직 코드,조직명,위 조직 코드\r\n')}`

/** 첫 줄의 칸 이름을 보고 조직도를 읽는다. 칸의 순서는 상관없고, 모르는 칸은 버린다 */
export async function readOrgFile(file: File): Promise<OrgRow[]> {
  const [header, ...rows] = await readTable(file)
  const names = (header ?? []).map((name) => name.replace(/\s/g, ''))
  const at = (key: keyof OrgRow) => COLUMNS[key].map((name) => names.indexOf(name)).find((index) => index >= 0) ?? -1
  const [code, name, parent] = [at('code'), at('name'), at('parent')]
  // 위 조직 칸이 없는데 그냥 올리면 모든 조직이 맨 위로 옮겨진다
  if (code < 0 || name < 0 || parent < 0) throw new Error('첫 줄에 "조직 코드", "조직명", "위 조직 코드" 항목 필요.')
  if (rows.length === 0) throw new Error('등록할 조직 없음.')
  return rows.map((row) => ({ code: row[code] ?? '', name: row[name] ?? '', parent: row[parent] ?? '' }))
}
