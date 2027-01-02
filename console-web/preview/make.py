# 시안을 HTML 하나로 묶는다. 사용: vite build 뒤에 python make.py <빌드 폴더> <결과 파일>
import base64, glob, subprocess, sys
out, result = sys.argv[1:3]
text = lambda pattern: open(glob.glob(f"{out}/assets/{pattern}")[0], encoding="utf-8").read()
hangul = {bytes([a, b]).decode("euc-kr") for a in range(0xB0, 0xC9) for b in range(0xA1, 0xFF)}
js, css = text("*.js"), text("*.css")
glyphs = "".join(sorted(hangul | {c for c in js if ord(c) > 126} | {chr(i) for i in range(32, 127)}))
open("/tmp/glyphs.txt", "w", encoding="utf-8").write(glyphs)
subprocess.run(["pyftsubset", "node_modules/pretendard/dist/web/variable/woff2/PretendardVariable.woff2", "--text-file=/tmp/glyphs.txt", "--flavor=woff2", "--output-file=/tmp/font.woff2"], check=True)
font = base64.b64encode(open("/tmp/font.woff2", "rb").read()).decode()
# 저장소를 막는 창(앱 안의 미리 보기)에서도 화면이 뜨도록 메모리에 대신 담는다
storage = """<script>for (const name of ['localStorage', 'sessionStorage']) {
  try { window[name].getItem('') } catch {
    const kept = new Map()
    Object.defineProperty(window, name, { value: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, String(v)), removeItem: (k) => void kept.delete(k), clear: () => kept.clear() } })
  }
}</script>"""
open(result, "w", encoding="utf-8").write(f"""<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><title>Prism 정책 시안</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="claude:search" content="전사 정책, LLM 정책, MCP 정책, 정책총괄, 직원 동의서, 프롬프트 저장 화면 시안">
<style>@font-face{{font-family:'Pretendard Variable';font-weight:45 920;src:url(data:font/woff2;base64,{font}) format('woff2')}}
{css}</style></head><body><div id="root"></div>{storage}<script type="module">{js.replace("</script", "<\\/script")}</script></body></html>""")
