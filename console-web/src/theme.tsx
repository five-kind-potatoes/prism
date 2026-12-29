import { Monitor, Moon, Sun } from 'lucide-react'
import { useState } from 'react'

const THEMES = [
  { name: 'light', label: '밝은 화면', icon: Sun },
  { name: 'dark', label: '어두운 화면', icon: Moon },
  { name: 'system', label: '기기 설정에 맞추기', icon: Monitor },
] as const
type Theme = (typeof THEMES)[number]['name']

const KEY = 'prism-theme'
const saved = (): Theme => THEMES.find(({ name }) => name === localStorage.getItem(KEY))?.name ?? 'system'

/** 색은 style.css가 html의 data-theme을 보고 고른다. */
function apply(theme: Theme) {
  document.documentElement.dataset.theme = theme
}
apply(saved()) // 화면을 그리기 전에 정해서 밝은 화면이 잠깐 보이지 않게 한다

export function ThemeSwitch() {
  const [theme, setTheme] = useState(saved)
  return (
    <div className="switch theme" role="group" aria-label="화면 테마">
      {THEMES.map(({ name, label, icon: Icon }) => (
        <button
          key={name}
          aria-label={label}
          title={label}
          aria-pressed={theme === name}
          onClick={() => {
            localStorage.setItem(KEY, name)
            apply(name)
            setTheme(name)
          }}
        >
          <Icon size={16} aria-hidden />
        </button>
      ))}
    </div>
  )
}
