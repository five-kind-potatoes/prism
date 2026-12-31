import { Download } from 'lucide-react'
import { type BudgetRow, consoleApi } from './consoleApi'
import { ImportDialog } from './ImportDialog'
import { readTable } from './rosterFile'

/** 회사마다 다르게 부르는 칸 이름. 앞에 있는 이름을 먼저 찾는다. 연 예산을 월 예산으로 잘못 읽지 않게 기간을 알 수 없는 이름은 받지 않는다 */
const COLUMNS: Record<keyof BudgetRow, string[]> = {
  code: ['조직코드', '조직번호', '부서코드', '부서번호', '팀코드'],
  name: ['조직명', '조직', '부서명', '부서', '팀명', '팀'],
  budget: ['월예산(달러)', '월예산', '월예산(USD)', '월예산($)'],
}
/** 칸 이름만 있는 빈 서식. 맨 앞의 BOM이 있어야 엑셀에서 한글이 깨지지 않는다 */
const FORM = `data:text/csv;charset=utf-8,${encodeURIComponent('\uFEFF조직 코드,조직명,월 예산(달러)\r\n')}`

async function readBudgets(file: File): Promise<BudgetRow[]> {
  const [header, ...rows] = await readTable(file)
  const names = (header ?? []).map((name) => name.replace(/\s/g, ''))
  const at = (key: keyof BudgetRow) => COLUMNS[key].map((name) => names.indexOf(name)).find((index) => index >= 0) ?? -1
  const [code, name, budget] = [at('code'), at('name'), at('budget')]
  if ((code < 0 && name < 0) || budget < 0) throw new Error('첫 줄에 "조직 코드"(또는 "조직명"), "월 예산(달러)" 항목 필요.')
  if (rows.length === 0) throw new Error('반영할 예산 없음.')
  return rows.map((row) => ({ code: row[code] ?? '', name: row[name] ?? '', budget: row[budget] ?? '' }))
}

/** 재무 시스템(SAP 등)에서 정한 조직별 예산을 파일로 옮긴다 */
export const BudgetImportDialog = ({ onClose }: { onClose: () => void }) => (
  <ImportDialog
    title="예산 올리기"
    doneTitle="예산 반영 완료"
    unit="개"
    action="반영"
    accept=".xlsx,.csv,.tsv,.txt"
    fileKind="엑셀(.xlsx) 또는 CSV"
    read={readBudgets}
    preview={consoleApi.previewBudgets}
    upload={consoleApi.importBudgets}
    onClose={onClose}
  >
    <p className="muted">SAP 같은 재무 시스템에서 정한 조직별 월 예산을 한 번에 옮겨요. 올린 예산은 콘솔에서 바꿀 수 없고, 파일을 다시 올려야 바뀌어요.</p>
    <p className="roster-form">
      <a href={FORM} download="조직예산_서식.csv">
        <Download size={16} aria-hidden /> CSV 서식 다운로드
      </a>
      <span className="small muted">필수 항목: 조직 코드(없으면 조직명), 월 예산(달러). 파일에 없거나 금액이 빈 조직은 그대로 둬요. 엑셀은 첫 번째 시트만 읽어요.</span>
    </p>
  </ImportDialog>
)
