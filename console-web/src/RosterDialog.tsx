import { Download } from 'lucide-react'
import { consoleApi } from './consoleApi'
import { ImportDialog } from './ImportDialog'
import { readRoster, ROSTER_FORM } from './rosterFile'

/** 엑셀이나 CSV 명단으로 직원을 한 번에 등록한다 */
export function RosterDialog({ hasPasswords, onClose }: { hasPasswords: boolean; onClose: () => void }) {
  return (
    <ImportDialog
      title="직원 명단 올리기"
      doneTitle="명단 등록 완료"
      unit="명"
      action="등록"
      accept=".xlsx,.csv,.tsv,.txt"
      fileKind="엑셀(.xlsx) 또는 CSV"
      read={readRoster}
      preview={consoleApi.previewRoster}
      upload={consoleApi.importRoster}
      sub={(result) => result.employee_no || '사번 없음'}
      note={(results, isDone) => isDone && hasPasswords && results.some(({ status }) => status === 'new') && <p className="notice warn">신규 직원 비밀번호 미발급.</p>}
      onClose={onClose}
    >
      <p className="muted">필수 항목: 사번, 이름. 올린 직원의 이메일, 팀, 직위는 파일로만 변경 가능.</p>
      <p className="roster-form">
        <a href={ROSTER_FORM} download="직원명단_서식.csv">
          <Download size={16} aria-hidden /> CSV 서식 다운로드
        </a>
        <span className="small muted">엑셀은 첫 번째 시트만 읽음. 0으로 시작하는 사번은 셀 서식 "텍스트" 지정 필요.</span>
      </p>
    </ImportDialog>
  )
}
