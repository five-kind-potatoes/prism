// 엑셀(.xlsx) 파일. 표마다 시트 하나이고, 머리말은 첫 시트의 맨 위에 적는다. 그래프 대신 그 숫자가 든 표를 넣는다.
import { type Cell, columnSizes, escapeXml, type Report, type Table } from './exportFile'
import { XLSX } from './xlsxFile'
import { zip } from './zipFile'

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const LINKS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006'
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

/** styles.xml의 cellXfs 순서 */
const STYLE = { text: 0, title: 1, name: 2, head: 3, cell: 4, count: 5, percent: 6, usd: 7, time: 8, ms: 9 }
const border = '<left style="thin"><color rgb="FFD5D9E1"/></left><right style="thin"><color rgb="FFD5D9E1"/></right><top style="thin"><color rgb="FFD5D9E1"/></top><bottom style="thin"><color rgb="FFD5D9E1"/></bottom>'
const xf = (format: number, font: number, fill: number, line: number, align: string) => `<xf numFmtId="${format}" fontId="${font}" fillId="${fill}" borderId="${line}" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment ${align}/></xf>`
const STYLES = `${HEAD}<styleSheet xmlns="${MAIN}"><numFmts count="4"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd\\ hh:mm:ss"/><numFmt numFmtId="165" formatCode="&quot;$&quot;#,##0.00####"/><numFmt numFmtId="166" formatCode="0.0%"/><numFmt numFmtId="167" formatCode="#,##0&quot;ms&quot;"/></numFmts><fonts count="4"><font><sz val="10"/><name val="맑은 고딕"/></font><font><b/><sz val="16"/><name val="맑은 고딕"/></font><font><b/><sz val="10"/><name val="맑은 고딕"/></font><font><sz val="10"/><color rgb="FF4E5667"/><name val="맑은 고딕"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE4E8EE"/></patternFill></fill></fills><borders count="2"><border/><border>${border}</border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="10">${[
  xf(0, 0, 0, 0, 'vertical="center"'),
  xf(0, 1, 0, 0, 'vertical="center"'),
  xf(0, 3, 0, 0, 'vertical="center"'),
  xf(0, 2, 2, 1, 'horizontal="center" vertical="center"'),
  xf(0, 0, 0, 1, 'vertical="center" wrapText="1"'),
  xf(3, 0, 0, 1, 'vertical="center"'),
  xf(166, 0, 0, 1, 'vertical="center"'),
  xf(165, 0, 0, 1, 'vertical="center"'),
  xf(164, 0, 0, 1, 'horizontal="left" vertical="center"'),
  xf(167, 0, 0, 1, 'vertical="center"'),
].join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`

/** 0은 A, 26은 AA */
const letter = (n: number): string => (n < 26 ? '' : letter(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + (n % 26))
/** 글은 inlineStr로 적어서 =로 시작해도 수식이 되지 않는다 */
const textCell = (at: string, text: string, style: number) => `<c r="${at}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`
const DAY = 86_400_000
function cellXml(at: string, cell: Cell): string {
  if (cell === null) return `<c r="${at}" s="${STYLE.cell}"/>`
  if (typeof cell === 'string') return textCell(at, cell, STYLE.cell)
  if (typeof cell === 'number') return `<c r="${at}" s="${Number.isInteger(cell) ? STYLE.count : STYLE.cell}"><v>${cell}</v></c>`
  // 엑셀의 날짜는 1899-12-30부터 센 날 수다. 시간대가 없어서 한국 시각으로 옮겨 적는다
  const value = cell.as === 'time' ? Math.floor((cell.value + 9 * 3_600_000) / 1000) * 1000 / DAY + 25_569 : cell.value
  return `<c r="${at}" s="${STYLE[cell.as]}"><v>${value}</v></c>`
}

/** 머리말(head)이 있으면 그 아래에 표를 둔다. 표의 칸 이름은 내려도 보이고 거르기 단추가 붙는다 */
function sheetXml(table: Table, head: [string, string][], title: string | null): string {
  const lines: ((row: number) => string)[] = []
  if (title !== null) lines.push((row) => textCell(`A${row}`, title, STYLE.title))
  for (const [name, value] of head) lines.push((row) => textCell(`A${row}`, `${name}: ${value}`, STYLE.name))
  if (title !== null) lines.push(() => '')
  const top = lines.length + 1
  lines.push((row) => table.columns.map(({ name }, n) => textCell(letter(n) + row, name, STYLE.head)).join(''))
  for (const cells of table.rows) lines.push((row) => cells.map((cell, n) => cellXml(letter(n) + row, cell)).join(''))
  const last = letter(table.columns.length - 1)
  const widths = columnSizes(table).map((size, n) => `<col min="${n + 1}" max="${n + 1}" width="${Math.max(size + 2, 11)}" customWidth="1"/>`)
  return (
    `${HEAD}<worksheet xmlns="${MAIN}"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetViews><sheetView workbookViewId="0" showGridLines="0"><pane ySplit="${top}" topLeftCell="A${top + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="18"/><cols>${widths.join('')}</cols>` +
    `<sheetData>${lines.map((line, n) => `<row r="${n + 1}"${title !== null && n === 0 ? ' ht="28" customHeight="1"' : ''}>${line(n + 1)}</row>`).join('')}</sheetData>` +
    `<autoFilter ref="A${top}:${last}${top + table.rows.length}"/><pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/><pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/></worksheet>`
  )
}

export function writeXlsx({ title, facts, parts }: Report): Promise<Blob> {
  const tables = parts.filter((part) => part.type === 'table')
  // 시트 이름은 31자까지이고 쓸 수 없는 글자가 있다
  const names = tables.map((table) => escapeXml(table.title.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31)))
  const sheets = names.map((name, n) => `<sheet name="${name}" sheetId="${n + 1}" r:id="rId${n + 1}"/>`)
  return zip(
    [
      ['[Content_Types].xml', `${HEAD}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${tables.map((_, n) => `<Override PartName="/xl/worksheets/sheet${n + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`],
      ['_rels/.rels', `${HEAD}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${LINKS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
      ['xl/workbook.xml', `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${LINKS}"><sheets>${sheets.join('')}</sheets></workbook>`],
      ['xl/_rels/workbook.xml.rels', `${HEAD}<Relationships xmlns="${PACKAGE}/relationships">${tables.map((_, n) => `<Relationship Id="rId${n + 1}" Type="${LINKS}/worksheet" Target="worksheets/sheet${n + 1}.xml"/>`).join('')}<Relationship Id="rId${tables.length + 1}" Type="${LINKS}/styles" Target="styles.xml"/></Relationships>`],
      ['xl/styles.xml', STYLES],
      ...tables.map((table, n): [string, string] => [`xl/worksheets/sheet${n + 1}.xml`, sheetXml(table, n === 0 ? facts : [], n === 0 ? title : null)]),
    ],
    XLSX,
  )
}
