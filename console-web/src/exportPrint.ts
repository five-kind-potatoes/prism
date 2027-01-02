// 인쇄. 화면 대신 종이에 맞춘 문서를 보이지 않는 틀(iframe)에 만들어 브라우저의 인쇄 창을 연다.
import { drawChart } from './exportChart'
import { columnShares, escapeXml, isNumber, isWide, type Report, type Table, textOf } from './exportFile'

const STYLE = `
  * { box-sizing: border-box; }
  body { margin: 0; color: #1b1f27; font: 9pt/1.45 'Pretendard Variable', 'Malgun Gothic', 'Apple SD Gothic Neo', sans-serif; word-break: keep-all; overflow-wrap: anywhere; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  h1 { margin: 0 0 6pt; font-size: 18pt; }
  h2 { margin: 16pt 0 5pt; font-size: 12pt; break-after: avoid; }
  p { margin: 0; color: #4e5667; }
  img { display: block; width: 100%; break-inside: avoid; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 8pt; }
  th, td { padding: 3pt 4pt; border: 0.5pt solid #b4bbc7; text-align: left; }
  th { background: #e4e8ee; text-align: center; }
  td.number { text-align: right; }
  tr { break-inside: avoid; }
`

function tableHtml(table: Table): string {
  if (table.rows.length === 0) return '<p>기록 없음</p>'
  const sizes = columnShares(table).map((share) => `<col style="width:${(share * 100).toFixed(2)}%">`)
  const rows = table.rows.map((row) => `<tr>${row.map((cell) => `<td${isNumber(cell) ? ' class="number"' : ''}>${escapeXml(textOf(cell))}</td>`).join('')}</tr>`)
  return `<table><colgroup>${sizes.join('')}</colgroup><thead><tr>${table.columns.map(({ name }) => `<th>${escapeXml(name)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`
}

export async function printReport(report: Report): Promise<void> {
  const parts: string[] = []
  for (const part of report.parts) {
    parts.push(`${part.title === report.title ? '<br>' : `<h2>${escapeXml(part.title)}</h2>`}${part.type === 'table' ? tableHtml(part) : `<img alt="" src="${(await drawChart(part)).toDataURL()}">`}`)
  }
  const page = `@page { size: A4 ${isWide(report) ? 'landscape' : 'portrait'}; margin: 15mm; @bottom-center { content: counter(page) ' / ' counter(pages); font-size: 8pt; color: #4e5667; } }`
  const facts = report.facts.map(([name, value]) => `<p>${escapeXml(`${name}: ${value}`)}</p>`)
  const frame = document.createElement('iframe')
  frame.className = 'hidden-text'
  frame.setAttribute('aria-hidden', 'true')
  frame.tabIndex = -1
  frame.srcdoc = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${escapeXml(report.title)}</title><style>${page}${STYLE}</style></head><body><h1>${escapeXml(report.title)}</h1>${facts.join('')}${parts.join('')}</body></html>`
  document.querySelector('.print-frame')?.remove()
  frame.classList.add('print-frame')
  await new Promise((done) => {
    frame.onload = done
    document.body.append(frame)
  })
  // 인쇄 창을 닫기 전에 틀을 지우면 빈 종이가 나오는 브라우저가 있어, 다음에 인쇄할 때 지운다
  frame.contentWindow!.focus()
  frame.contentWindow!.print()
}
