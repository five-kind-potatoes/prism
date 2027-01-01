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
      action="반영"
      accept=".xlsx,.csv,.tsv,.txt"
      fileKind="엑셀(.xlsx) 또는 CSV"
      read={readRoster}
      preview={consoleApi.previewRoster}
      upload={consoleApi.importRoster}
      sub={(result) => result.employee_no || '사번 없음'}
      gone={{
        ask: (missing) => {
          const keys = missing.reduce((sum, result) => sum + result.keys, 0)
          return `명단에 없는 ${missing.length}명을 퇴사 처리하고 계정 중지${keys ? `, Prism 키 ${keys}개 폐기` : ''}`
        },
        note: '사용 기록은 남고, 계정은 지우지 않아요. 폐기한 키는 되돌릴 수 없어요. 직접 등록한 계정은 묻지 않아요.',
      }}
      confirm={{
        ask: ({ old_name, name, employee_no }) => (old_name ? `${old_name} → ${name} (${employee_no})` : ''),
        note: '이름이 바뀐 직원이 있어요. 같은 사람이면 체크해 주세요. 다른 사람이면 이전 사람의 권한과 사용 기록이 넘어가니, 파일에서 새 사번으로 고쳐 주세요.',
      }}
      note={(results, isDone) => {
        const moved = results.filter((result) => result.needs_check).length
        return (
          <>
            {isDone && hasPasswords && results.some(({ status }) => status === 'new') && <p className="notice warn">신규 직원 비밀번호 미발급.</p>}
            {moved > 0 && <p className="notice warn">따로 정한 한도가 있는 직원 {moved}명 이동. 새 팀에 맞는 금액인지 예산 배분에서 확인 필요.</p>}
          </>
        )
      }}
      onClose={onClose}
    >
      <p className="muted">필수 항목: 사번, 이름. 팀은 조직 코드로 찾고, 없으면 팀 이름으로 찾음. 올린 직원의 이름, 이메일, 팀, 직위는 파일로만 변경 가능.</p>
      <p className="roster-form">
        <a href={ROSTER_FORM} download="직원명단_서식.csv">
          <Download size={16} aria-hidden /> CSV 서식 다운로드
        </a>
        <span className="small muted">엑셀은 첫 번째 시트만 읽음. 0으로 시작하는 사번은 셀 서식 "텍스트" 지정 필요.</span>
      </p>
    </ImportDialog>
  )
}
