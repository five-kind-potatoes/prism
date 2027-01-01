// PDF 파일. 글자를 그림이 아니라 글로 넣어서 찾고 복사할 수 있다. 글꼴은 쓴 글자만 파일에 담긴다.
import { jsPDF } from 'jspdf'
import { autoTable } from 'jspdf-autotable'
import fontUrl from 'pretendard/dist/public/variable/PretendardVariable.ttf?url'
import { CHART_RATIO, drawChart } from './exportChart'
import { columnShares, isNumber, isWide, type Report, textOf } from './exportFile'

const MARGIN = 40
const FONT = 'Pretendard'

async function fontText(): Promise<string> {
  const response = await fetch(fontUrl)
  if (!response.ok) throw new Error('글꼴을 받지 못함')
  const bytes = new Uint8Array(await response.arrayBuffer())
  let text = ''
  for (let at = 0; at < bytes.length; at += 30_000) text += String.fromCharCode(...bytes.subarray(at, at + 30_000)) // 한꺼번에 넘기면 넘친다
  return text
}

export async function writePdf(report: Report): Promise<Blob> {
  const pdf = new jsPDF({ unit: 'pt', format: 'a4', orientation: isWide(report) ? 'landscape' : 'portrait', compress: true })
  pdf.addFileToVFS('font.ttf', await fontText())
  pdf.addFont('font.ttf', FONT, 'normal', 'normal', 'Identity-H')
  pdf.setFont(FONT, 'normal')
  pdf.setProperties({ title: report.title, creator: 'Prism' })
  const [paperWidth, paperHeight] = [pdf.internal.pageSize.getWidth(), pdf.internal.pageSize.getHeight()]
  const width = paperWidth - MARGIN * 2
  let y = MARGIN + 14
  pdf.setFontSize(18).text(report.title, MARGIN, y)
  y += 20
  pdf.setFontSize(9).setTextColor('#4e5667')
  for (const [name, value] of report.facts) {
    const lines: string[] = pdf.splitTextToSize(`${name}: ${value}`, width)
    pdf.text(lines, MARGIN, y)
    y += lines.length * 13
  }
  /** 이만큼 들어갈 자리가 없으면 새 쪽으로 넘긴다 */
  const need = (height: number) => {
    if (y + height <= paperHeight - MARGIN) return
    pdf.addPage()
    y = MARGIN
  }
  for (const part of report.parts) {
    need(part.type === 'chart' ? 34 + width * CHART_RATIO : 80)
    if (part.title !== report.title) {
      y += 24
      pdf.setFontSize(12).setTextColor('#1b1f27').text(part.title, MARGIN, y)
      y += 10
    }
    if (part.type === 'chart') {
      pdf.addImage(await drawChart(part), 'PNG', MARGIN, y, width, width * CHART_RATIO, undefined, 'FAST')
      y += width * CHART_RATIO
      continue
    }
    const shares = columnShares(part)
    autoTable(pdf, {
      startY: y,
      margin: MARGIN,
      theme: 'grid',
      styles: { font: FONT, fontStyle: 'normal', fontSize: 8, cellPadding: 4, lineColor: '#b4bbc7', lineWidth: 0.5, textColor: '#1b1f27', valign: 'middle' },
      headStyles: { fontStyle: 'normal', fillColor: '#e4e8ee', textColor: '#1b1f27', halign: 'center' },
      columnStyles: Object.fromEntries(shares.map((share, n) => [n, { cellWidth: share * width }])),
      head: [part.columns.map(({ name }) => name)],
      body: part.rows.length > 0 ? part.rows.map((row) => row.map((cell) => ({ content: textOf(cell), styles: { halign: isNumber(cell) ? ('right' as const) : ('left' as const) } }))) : [[{ content: '기록 없음', colSpan: part.columns.length }]],
      rowPageBreak: 'avoid',
      didDrawPage: ({ cursor }) => {
        y = cursor?.y ?? y
      },
    })
  }
  const pages = pdf.getNumberOfPages()
  pdf.setFontSize(8).setTextColor('#4e5667')
  for (let page = 1; page <= pages; page++) pdf.setPage(page).text(`${page} / ${pages}`, paperWidth / 2, paperHeight - 20, { align: 'center' })
  return pdf.output('blob')
}
