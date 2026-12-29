import { useEffect, useState } from 'react'

export type Loading<T> = { data: T | null; error: string; retry: () => void }

/** 화면이 열릴 때 읽는다. key가 바뀌면 앞의 값은 버리고 다시 읽는다. */
export function useLoad<T>(load: () => Promise<T>, key: string | number = 0): Loading<T> {
  const [state, setState] = useState<{ key: string | number; data: T | null; error: string }>({ key, data: null, error: '' })
  const [version, setVersion] = useState(0)
  // load는 그릴 때마다 새로 만들어져서 넣지 않는다
  useEffect(() => {
    let isOld = false
    load().then(
      (data) => !isOld && setState({ key, data, error: '' }),
      (reason: Error) => !isOld && setState((before) => ({ key, data: before.key === key ? before.data : null, error: reason.message })),
    )
    return () => {
      isOld = true
    }
  }, [key, version])
  const { data, error } = state.key === key ? state : { data: null, error: '' }
  return { data, error, retry: () => setVersion((before) => before + 1) }
}

export function Waiting({ error, retry }: { error: string; retry: () => void }) {
  if (!error) return <p className="muted">불러오는 중</p>
  return (
    <p role="alert" className="notice danger page-error">
      {error}
      <button onClick={retry}>다시 불러오기</button>
    </p>
  )
}
