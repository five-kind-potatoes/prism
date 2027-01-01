import { ChevronRight, CircleCheck, TriangleAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { type KeyToCheck, PROVIDERS, type SecurityOverview } from './consoleApi'
import { dayLabel, daysSince, nearDay } from './format'
import { KEY_PAGE } from './KeyPage'
import { can } from './login'
import { pageLink } from './menu'
import { MODEL_PAGE } from './ModelPage'
import { Fact } from './SecurityDialog'
import { type Column, SortTable } from './SortTable'

/** 카드 제목. 누르면 자세한 화면으로 간다. to가 없으면 그 화면을 볼 권한이 없는 것이라 글자만 보인다 */
export function Title({ to, hint, children }: { to?: string; hint: string; children: ReactNode }) {
  return (
    <h2 className="security-link">
      {to ? (
        <a href={to} title={hint}>
          {children}
          <ChevronRight size={16} aria-hidden />
        </a>
      ) : (
        children
      )}
    </h2>
  )
}

/** 급한 것부터. 중지된 직원의 키는 계정과 달리 아직 동작한다 */
const URGENCY: KeyToCheck['problems'] = ['만료일 없음', '미사용', '곧 만료', '만료됨', '중지된 직원']
const urgencyOf = ({ problems }: KeyToCheck) => Math.max(...problems.map((problem) => URGENCY.indexOf(problem)))

function label(problem: KeyToCheck['problems'][number], { expires_at }: KeyToCheck): string {
  if (problem === '곧 만료') return daysSince(expires_at!) === 0 ? '오늘 만료' : `${-daysSince(expires_at!)}일 뒤 만료`
  return { '중지된 직원': '중지된 직원의 키', 미사용: '30일 넘게 미사용' }[problem as string] ?? problem
}

const COLUMNS: Column<KeyToCheck>[] = [
  {
    name: '키',
    value: ({ name }) => name,
    show: ({ name, team, employee }) => (
      <>
        {name}
        <span className="small muted policy-note">{[team, employee].filter(Boolean).join(' · ')}</span>
      </>
    ),
  },
  {
    name: '확인할 점',
    value: urgencyOf,
    show: (key) => (
      <span className="security-problems">
        {key.problems.map((problem) => (
          <span key={problem} className={`status ${problem === '중지된 직원' ? 'step-100' : 'step-80'}`}>
            {label(problem, key)}
          </span>
        ))}
      </span>
    ),
  },
  { name: '마지막 사용', value: ({ last_used_at }) => last_used_at && Date.parse(last_used_at), show: ({ last_used_at }) => (last_used_at ? nearDay(last_used_at) : '30일 내 없음') },
  { name: '만료일', value: ({ expires_at }) => expires_at && Date.parse(expires_at), show: ({ expires_at }) => (expires_at ? dayLabel(expires_at) : '없음') },
]

/** 키 관리 현황. 교체와 폐기는 키 관리 화면에서 한다 */
export function SecurityKeys({ keys }: { keys: SecurityOverview['keys'] }) {
  const { working, issued, revoked, to_check, companies } = keys
  return (
    <div className="security security-keys">
      <section className="card">
        <Title to={can('key.view') ? pageLink(KEY_PAGE) : undefined} hint="Prism 키 관리 보기">
          Prism 키
        </Title>
        <dl className="security-facts">
          <Fact name="사용 가능" value={`${working}개`} />
          <Fact name="확인 필요" value={`${to_check.length}개`} />
          <Fact name="최근 7일 발급" value={`${issued}개`} />
          <Fact name="최근 7일 폐기" value={`${revoked}개`} />
        </dl>
        {to_check.length === 0 ? (
          <p className="muted home-empty">확인할 키 없음</p>
        ) : (
          <div className="security-scroll" tabIndex={0} aria-label="확인할 키 목록">
            <SortTable rows={to_check} columns={COLUMNS} first="확인할 점" keyOf={({ id }) => String(id)} onPick={can('key.view') ? ({ id }) => void (location.hash = pageLink(KEY_PAGE, id)) : undefined} />
          </div>
        )}
      </section>
      <section className="card">
        <Title to={can('model.view') ? pageLink(MODEL_PAGE) : undefined} hint="AI 모델관리 보기">
          AI 회사 키
        </Title>
        {companies.length === 0 && <p className="muted home-empty">등록된 키 없음</p>}
        <ul className="rows security-short" tabIndex={0} aria-label="AI 회사 키 목록">
          {companies.map(({ provider, updated_at }) => (
            <li key={provider} className={`security-guard ${updated_at ? '' : 'off'}`}>
              {updated_at ? <CircleCheck size={16} aria-hidden /> : <TriangleAlert size={16} aria-hidden />}
              <span>{PROVIDERS[provider] ?? provider}</span>
              <span className="muted">{updated_at ? `${dayLabel(updated_at)} 등록` : '키 없음'}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
