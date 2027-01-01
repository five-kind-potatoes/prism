import type { ReactNode } from 'react'

/** 값이 없는 줄은 보이지 않는다 */
export type Fact = [name: string, value: ReactNode]

/** 신청서의 내용을 이름과 값으로 늘어놓은 표 */
export const PaperFacts = ({ facts }: { facts: Fact[] }) => (
  <dl className="paper-facts">
    {facts.map(
      ([name, value]) =>
        value && (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ),
    )}
  </dl>
)
