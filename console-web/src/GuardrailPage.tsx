import { Pencil, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { teamOf } from './aiExample'
import { GUARD_ACTIONS, teamsOf, type WordGuard } from './policyExample'
import { allGuardrails, removeWordGuard, store } from './policyStore'
import { PolicyUsers } from './PolicyUsers'
import type { Login } from './tempLogin'
import { DeleteWordGuard, WordGuardDialog } from './WordGuardDialog'

/** 정책이 불러다 쓰는 가드레일 목록. 개인정보 다섯 가지는 규칙이 코드에 있어서 보기만 하고, 금지어는 관리자가 만들고 고친다 */
export function GuardrailPage({ login }: { login: Login }) {
  const ownTeam = teamOf(login)
  const policies = store.applied.policies.filter((policy) => !ownTeam || teamsOf(policy).includes(ownTeam))
  const [open, setOpen] = useState<{ guard?: WordGuard; isDelete?: boolean } | null>(null)
  const guardrails = allGuardrails()
  const close = () => setOpen(null)
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          가드레일 <span className="muted">{guardrails.length}</span>
        </h2>
        {!ownTeam && (
          <button className="primary" onClick={() => setOpen({})}>
            <Plus size={16} aria-hidden /> 가드레일 추가
          </button>
        )}
      </div>
      <p className="muted">정책관리의 개인정보 검사에서 필요한 항목을 불러와 써요. 회사에서 막을 단어는 직접 추가할 수 있어요.</p>
      <div className={ownTeam ? 'guard-table' : 'guard-table can-edit'}>
        <div className="small muted" aria-hidden>
          <span>이름</span>
          <span>예시·금지어</span>
          <span>찾는 방법</span>
          <span>기본 처리</span>
          <span>사용하는 정책</span>
        </div>
        <ul>
          {guardrails.map(({ id, name, example, how, action, own }) => {
            const users = policies.filter(({ guards }) => guards[id])
            return (
              <li key={id}>
                <b>{name}</b>
                <span className="muted guard-example" title={own && example}>{example}</span>
                <span>{how}</span>
                <span>
                  <span className="phone-only muted">기본 처리 </span>
                  {GUARD_ACTIONS[action]}
                </span>
                <PolicyUsers policies={users} />
                {!ownTeam &&
                  (own ? (
                    <span className="guard-edit">
                      <button className="icon" aria-label={`${name} 수정`} title="수정" onClick={() => setOpen({ guard: own })}>
                        <Pencil size={16} aria-hidden />
                      </button>
                      <button className="icon" aria-label={`${name} 삭제`} title="삭제" onClick={() => setOpen({ guard: own, isDelete: true })}>
                        <Trash2 size={16} aria-hidden />
                      </button>
                    </span>
                  ) : (
                    <span className="small muted">기본 제공</span>
                  ))}
              </li>
            )
          })}
        </ul>
      </div>
      {open && !open.isDelete && <WordGuardDialog guard={open.guard} onClose={close} />}
      {open?.guard && open.isDelete && (
        <DeleteWordGuard
          guard={open.guard}
          onClose={close}
          onDelete={() => {
            removeWordGuard(open.guard!.id)
            close()
          }}
        />
      )}
    </section>
  )
}
