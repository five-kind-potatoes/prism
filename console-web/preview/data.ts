// 시안에 쓰는 예시 값. 서버와 연결되어 있지 않다
import type { Team } from '../src/consoleApi'

const team = (id: number, name: string, parent_id: number | null) => ({ id, name, parent_id }) as Team
export const TEAMS = [team(1, '정글컴퍼니', null), team(2, '경영지원본부', 1), team(3, '인사팀', 2), team(4, '법무·보안팀', 2), team(5, 'IT·총무팀', 2), team(6, '사업본부', 1), team(7, '마케팅팀', 6), team(8, '영업팀', 6), team(9, '고객지원팀', 6)]
export const LEAVES = TEAMS.filter(({ id }) => ![1, 2, 6].includes(id))
export const nameOf = (id: number | null) => TEAMS.find((t) => t.id === id)?.name ?? '전 직원'

/** 누가 언제 왜 바꿨는지 */
export type Edit = { by: string; at: string; why: string }
export type Budget = { synced: number; now: number; used: number; onLimit: 'block' | 'downgrade' | 'notify'; low: string; edit?: Edit }
export type OrgDiff = { id: number; what: string; synced: string; now: string; edit: Edit }
export type Company = { approval: 'on' | 'off'; budget: 'lock' | 'edit'; org: 'lock' | 'edit'; prompt: 'none' | 'rewritten' | 'raw'; rewrittenDays: number; rawDays: number; /** 학습과 평가에도 쓸지. 쓰면 따로 동의를 받는다 */ training: boolean }
/** 직원 한 명의 답. of는 동의할 때의 저장 방식 */
export type Consent = { of: string; safety: boolean; training: boolean; at: string }
/** 이 값이 바뀌면 동의를 다시 받는다 */
export const storeKey = (c: Company) => JSON.stringify([c.prompt, c.prompt === 'raw' ? c.rawDays : c.rewrittenDays, c.training])
export const PEOPLE: Record<number, number> = { 3: 12, 4: 8, 5: 10, 7: 18, 8: 24, 9: 20 }

export type Act = 'block' | 'mask' | 'log'
export const ACT: Record<Act, string> = { block: '막기', mask: '가리기', log: '기록만' }
export const GUARDS: { id: string; name: string; items: { name: string; act: Act; find: RegExp; sample: string }[] }[] = [
  {
    id: 'person',
    name: '개인정보',
    items: [
      { name: '주민등록번호', act: 'block', find: /\d{6}-[1-4]\d{6}/g, sample: '900101-1234567 이 직원의 입사일을 찾아줘' },
      { name: '카드번호', act: 'block', find: /\d{4}-\d{4}-\d{4}-\d{4}/g, sample: '카드 4111-1111-1111-1111 결제 내역을 정리해줘' },
      { name: '전화번호', act: 'mask', find: /01\d-\d{3,4}-\d{4}/g, sample: '010-1234-5678 고객에게 보낼 안내문을 써줘' },
      { name: '이메일', act: 'mask', find: /[\w.]+@[\w.]+\w/g, sample: 'kim@example.com 으로 보낼 답장을 써줘' },
    ],
  },
  {
    id: 'key',
    name: '인증정보',
    items: [{ name: '비밀 키', act: 'block', find: /sk-[\w-]{6,}/g, sample: 'sk-demo-123456 이 키가 왜 안 되는지 봐줘' }],
  },
  {
    id: 'secret',
    name: '회사 기밀',
    items: [{ name: '기밀 질문', act: 'log', find: /발표 전|미공개|인수합병/g, sample: '발표 전인데 3분기 매출이 줄어든 이유를 정리해줘' }],
  },
]
export const MODELS = [
  { alias: 'prism-fast', model: 'claude-haiku-5-5', backup: 'gpt-6-luna' },
  { alias: 'prism-smart', model: 'claude-opus-5-6', backup: 'gpt-6-sol' },
  { alias: 'prism-local', model: '사내 AI', backup: '' },
]
export const LEVELS = ['품질 최우선', '품질 우선', '균형', '절약 우선', '절약 최우선']

export type Tool = { name: string; about: string; isWrite: boolean; input: string; output: string }
export const SERVERS: { id: string; name: string; tools: Tool[] }[] = [
  {
    id: 'notion',
    name: 'Notion',
    tools: [
      { name: 'search', about: '문서 검색', isWrite: false, input: '신입 교육 자료', output: '신입 교육 자료 3건. 담당자 연락처 010-1234-5678' },
      { name: 'create_page', about: '문서 만들기', isWrite: true, input: '주간 회의록. 참석자 연락처 010-2222-3333', output: '문서 1개를 만듦' },
      { name: 'delete_page', about: '문서 삭제', isWrite: true, input: '지난해 회의록', output: '문서 1개를 지움' },
    ],
  },
  {
    id: 'github',
    name: 'GitHub',
    tools: [
      { name: 'get_file', about: '파일 읽기', isWrite: false, input: '.env.example', output: 'API_KEY=sk-demo-123456' },
      { name: 'create_issue', about: '이슈 만들기', isWrite: true, input: '로그인 화면 오류', output: '이슈 12번을 만듦' },
    ],
  },
  {
    id: 'slack',
    name: 'Slack',
    tools: [
      { name: 'read_channel', about: '대화 읽기', isWrite: false, input: '공지 채널', output: '공지 2건. 문의 kim@example.com' },
      { name: 'send_message', about: '메시지 보내기', isWrite: true, input: '주민등록번호 900101-1234567 확인 부탁', output: '메시지 1건을 보냄' },
    ],
  },
]
export const toolKey = (server: string, tool: string) => `${server}/${tool}`
export const ALL_TOOLS = SERVERS.flatMap((s) => s.tools.map((t) => toolKey(s.id, t.name)))
export const READ_TOOLS = SERVERS.flatMap((s) => s.tools.filter((t) => !t.isWrite).map((t) => toolKey(s.id, t.name)))

/** null이면 상위 정책을 따른다 */
type Common = { id: string; name: string; team: number | null; isBase?: boolean; isFirst?: boolean; isOn: boolean; edit: Edit }
export type Route = { mode: 'auto' | 'prism-fast' | 'prism-smart'; level: number }
export type Llm = Common & { guards: string[] | null; route: Route | null; models: string[] | null }
export type Mcp = Common & { tools: string[] | null; input: string[] | null; output: string[] | null }

const ALL_GUARDS = GUARDS.map(({ id }) => id)
const admin = (at: string, why: string): Edit => ({ by: '박서준', at, why })
const safety = (at: string, why: string): Edit => ({ by: '이도윤', at, why })
export type State = { company: Company; consent?: Consent; budgets: Record<number, Budget>; orgs: OrgDiff[]; llm: Llm[]; mcp: Mcp[]; changes: (Edit & { id: number; what: string; text: string })[] }
const budget = (synced: number, used: number, more: Partial<Budget> = {}): Budget => ({ synced, now: synced, used, onLimit: 'block', low: '', ...more })
export const START: State = {
  company: { approval: 'on', budget: 'edit', org: 'edit', prompt: 'none', rewrittenDays: 90, rawDays: 3, training: true },
  budgets: {
    1: budget(5000, 1240),
    2: budget(900, 388),
    3: budget(300, 212, { now: 450, edit: admin('1. 2. 10:12', '상반기 채용 기간') }),
    4: budget(300, 96),
    5: budget(300, 80),
    6: budget(2400, 852),
    7: budget(800, 431, { now: 600, onLimit: 'downgrade', low: 'prism-fast', edit: admin('12. 30. 16:40', '광고 문구 작업 종료') }),
    8: budget(800, 265),
    9: budget(800, 156),
  },
  orgs: [{ id: 9, what: '고객지원팀 위 조직', synced: '경영지원본부', now: '사업본부', edit: admin('12. 29. 09:30', '인사 발령 먼저 반영') }],
  llm: [
    { id: 'saving', name: '전사 비용 절감', team: null, isOn: false, guards: null, route: { mode: 'prism-fast', level: 2 }, models: null, edit: admin('12. 28. 11:00', '연말 비용 점검') },
    { id: 'base', name: '기본 정책', team: null, isBase: true, isOn: true, guards: ALL_GUARDS, route: { mode: 'auto', level: 2 }, models: MODELS.map(({ alias }) => alias), edit: admin('12. 27. 18:20', '처음 설정') },
    { id: 'hr', name: '인사팀 정책', team: 3, isOn: true, guards: ['person', 'key'], route: null, models: null, edit: safety('1. 2. 10:20', '인사 평가 문서 작업') },
    { id: 'legal', name: '법무·보안팀 정책', team: 4, isOn: true, guards: null, route: { mode: 'prism-smart', level: 1 }, models: ['prism-smart', 'prism-local'], edit: safety('12. 30. 14:05', '계약서 검토 품질') },
    { id: 'biz', name: '사업본부 정책', team: 6, isOn: true, guards: null, route: { mode: 'auto', level: 3 }, models: null, edit: admin('12. 29. 17:10', '사업본부 비용 절감') },
  ],
  mcp: [
    { id: 'base', name: '기본 정책', team: null, isBase: true, isOn: true, tools: READ_TOOLS, input: ALL_GUARDS, output: ALL_GUARDS, edit: admin('1. 1. 13:30', '처음 설정') },
    { id: 'it', name: 'IT·총무팀 정책', team: 5, isOn: true, tools: ALL_TOOLS, input: null, output: ['person', 'secret'], edit: safety('1. 2. 09:15', '배포 자동화 시험') },
    { id: 'cs', name: '고객지원팀 정책', team: 9, isOn: true, tools: ['notion/search', 'slack/read_channel', 'slack/send_message'], input: null, output: null, edit: admin('1. 1. 15:02', '문의 답변 전달') },
  ],
  changes: [],
}

const upOf = (id: number) => {
  const line: number[] = []
  for (let now: number | null = id; now !== null; now = TEAMS.find((t) => t.id === now)?.parent_id ?? null) line.push(now)
  return line
}
/** 그 팀에 적용되는 차례: 우선 적용 전 직원, 가까운 조직 하나, 나머지 전 직원, 기본 정책 */
export function lineOf<T extends Common>(all: T[], team: number | null): T[] {
  const on = all.filter((p) => p.isOn)
  const near = team === null ? undefined : upOf(team).flatMap((id) => on.filter((p) => p.team === id))[0]
  return [...on.filter((p) => p.team === null && p.isFirst && !p.isBase), ...(near ? [near] : []), ...on.filter((p) => p.team === null && !p.isFirst && !p.isBase), ...on.filter((p) => p.isBase)]
}
/** 차례대로 보아 그 설정을 처음으로 정한 정책 */
export const decides = <T extends Common, K extends keyof T>(line: T[], key: K) => line.find((p) => p[key] !== null)!
export const guardNames = (ids: string[]) => (ids.length === GUARDS.length ? '전체' : ids.length ? GUARDS.filter(({ id }) => ids.includes(id)).map(({ name }) => name).join(', ') : '안 함')
export const routeText = (r: Route) => (r.mode === 'auto' ? `난이도별 · ${LEVELS[r.level]}` : r.mode === 'prism-fast' ? '저비용만' : '고성능만')
export const usd = (n: number) => `$${n.toLocaleString('en-US')}`

export type Gap = { key: string; kind: '예산' | '조직' | '보안'; team: string; teamIds: number[]; what: string; base: string; now: string; edit: Edit; to: string }
/** 연동 값이나 기본 정책과 다른 곳 */
export function gapsOf({ budgets, orgs, llm, mcp }: State): Gap[] {
  const money = Object.entries(budgets).flatMap(([id, b]): Gap[] => (b.edit && b.now !== b.synced ? [{ key: `b${id}`, kind: '예산', team: nameOf(Number(id)), teamIds: [Number(id)], what: '월 예산', base: `연동 ${usd(b.synced)}`, now: usd(b.now), edit: b.edit, to: '#company' }] : []))
  const org = orgs.map((o): Gap => ({ key: `o${o.id}`, kind: '조직', team: nameOf(o.id), teamIds: [o.id], what: '위 조직', base: `연동 ${o.synced}`, now: o.now, edit: o.edit, to: '#company' }))
  const miss = (kind: 'llm' | 'mcp', p: Common, label: string, mine: string[] | null, base: string[]): Gap[] => {
    const off = mine && base.filter((id) => !mine.includes(id))
    return p.isOn && !p.isBase && off?.length ? [{ key: `${kind}${p.id}${label}`, kind: '보안', team: nameOf(p.team), teamIds: p.team === null ? [] : [p.team], what: label, base: '기본 검사', now: `${guardNames(off)} 안 함`, edit: p.edit, to: `#${kind}-${p.id}` }] : []
  }
  const [lb, mb] = [llm.find((p) => p.isBase)!, mcp.find((p) => p.isBase)!]
  return [
    ...money,
    ...llm.flatMap((p) => miss('llm', p, 'LLM 질문 검사', p.guards, lb.guards!)),
    ...mcp.flatMap((p) => [...miss('mcp', p, 'MCP 입력 검사', p.input, mb.input!), ...miss('mcp', p, 'MCP 결과 검사', p.output, mb.output!)]),
    ...org,
  ]
}

export type Checked = { result: Act | 'pass'; found: { name: string; act: Act }[]; sent: string }
export function check(text: string, guards: string[]): Checked {
  const items = GUARDS.filter(({ id }) => guards.includes(id)).flatMap((g) => g.items)
  const found = items.filter((i) => text.match(i.find))
  const result = (['block', 'mask', 'log'] as const).find((act) => found.some((i) => i.act === act)) ?? 'pass'
  return { result, found, sent: found.filter((i) => i.act === 'mask').reduce((all, i) => all.replace(i.find, `[${i.name}_1]`), text) }
}
