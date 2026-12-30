import { useSyncExternalStore } from 'react'
import { FIRST, type Guard } from './guardExample'

// 가드레일 예시 값. 화면을 옮겨 다녀도 남고, 새로고침하면 처음으로 돌아간다. 서버와 연결하면 이 파일 대신 API를 쓴다.
let guards: Guard[] = FIRST
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}
export const useGuards = () => useSyncExternalStore(subscribe, () => guards)
export function saveGuards(next: Guard[]) {
  guards = next
  for (const listener of listeners) listener()
}
