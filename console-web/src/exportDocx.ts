// 워드(.docx) 파일. 길이는 1/20포인트(twip)로, 그림은 1/12700포인트(EMU)로 적는다.
import { CHART_RATIO, chartPng } from './exportChart'
import { columnShares, escapeXml, isNumber, isWide, type Report, type Table, textOf } from './exportFile'
import { zip, type ZipItem } from './zipFile'

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const LINKS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006'
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006'
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const A4 = [11_906, 16_838]
const MARGIN = 850 // 15mm

type Style = { size?: number; isBold?: boolean; color?: string; align?: 'left' | 'center' | 'right'; before?: number; after?: number; isKept?: boolean }
/** 한 문단. size는 포인트 */
function paragraph(text: string, { size = 10, isBold, color, align = 'left', before = 0, after = 0, isKept }: Style = {}): string {
  const run = `<w:rPr>${isBold ? '<w:b/>' : ''}${color ? `<w:color w:val="${color}"/>` : ''}<w:sz w:val="${size * 2}"/><w:szCs w:val="${size * 2}"/></w:rPr>`
  const lines = text.split(/\r?\n/).map((line) => `<w:t xml:space="preserve">${escapeXml(line)}</w:t>`)
  return `<w:p><w:pPr>${isKept ? '<w:keepNext/>' : ''}<w:spacing w:before="${before}" w:after="${after}"/><w:jc w:val="${align}"/></w:pPr><w:r>${run}${lines.join('<w:br/>')}</w:r></w:p>`
}

function tableXml(table: Table, width: number): string {
  const sizes = columnShares(table).map((share) => Math.floor(share * width))
  const cell = (n: number, text: string, style: Style, fill = '') => `<w:tc><w:tcPr><w:tcW w:w="${sizes[n]}" w:type="dxa"/>${fill}<w:vAlign w:val="center"/></w:tcPr>${paragraph(text, style)}</w:tc>`
  const line = (name: string) => `<w:${name} w:val="single" w:sz="4" w:space="0" w:color="B4BBC7"/>`
  const head = table.columns.map(({ name }, n) => cell(n, name, { size: 8, isBold: true, align: 'center' }, '<w:shd w:val="clear" w:color="auto" w:fill="E4E8EE"/>'))
  const rows = table.rows.map((row) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${row.map((value, n) => cell(n, textOf(value), { size: 8, align: isNumber(value) ? 'right' : 'left' })).join('')}</w:tr>`)
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="${sizes.reduce((sum, size) => sum + size, 0)}" w:type="dxa"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(line).join('')}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="80" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
    `<w:tblGrid>${sizes.map((size) => `<w:gridCol w:w="${size}"/>`).join('')}</w:tblGrid><w:tr><w:trPr><w:cantSplit/><w:tblHeader/></w:trPr>${head.join('')}</w:tr>${rows.join('')}</w:tbl>`
  )
}

const pictureXml = (n: number, name: string, width: number) => {
  const [x, y] = [width * 635, Math.round(width * 635 * CHART_RATIO)]
  const label = `id="${n}" name="그래프 ${n}" descr="${escapeXml(name)}"`
  return `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${x}" cy="${y}"/><wp:docPr ${label}/><a:graphic xmlns:a="${DRAWING}/main"><a:graphicData uri="${DRAWING}/picture"><pic:pic xmlns:pic="${DRAWING}/picture"><pic:nvPicPr><pic:cNvPr ${label}/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="chart${n}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${x}" cy="${y}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
}

export async function writeDocx(report: Report): Promise<Blob> {
  const [short, long] = A4
  const [paperWidth, paperHeight] = isWide(report) ? [long, short] : [short, long]
  const width = paperWidth - MARGIN * 2
  const pictures: ZipItem[] = []
  const body = [paragraph(report.title, { size: 18, isBold: true, after: 120 }), ...report.facts.map(([name, value]) => paragraph(`${name}: ${value}`, { size: 9, color: '4E5667' }))]
  for (const part of report.parts) {
    body.push(part.title === report.title ? paragraph('', { size: 4 }) : paragraph(part.title, { size: 12, isBold: true, before: 280, after: 100, isKept: true }))
    if (part.type === 'table') body.push(part.rows.length > 0 ? tableXml(part, width) : paragraph('기록 없음'))
    else {
      pictures.push([`word/media/chart${pictures.length + 1}.png`, await chartPng(part)])
      body.push(pictureXml(pictures.length, part.title, width))
    }
  }
  const landscape = paperWidth > paperHeight ? ' w:orient="landscape"' : ''
  const page = `<w:p><w:pPr><w:spacing w:after="0"/></w:pPr></w:p><w:sectPr><w:footerReference w:type="default" r:id="footer"/><w:pgSz w:w="${paperWidth}" w:h="${paperHeight}"${landscape}/><w:pgMar w:top="${MARGIN}" w:right="${MARGIN}" w:bottom="${MARGIN}" w:left="${MARGIN}" w:header="400" w:footer="400" w:gutter="0"/></w:sectPr>`
  const field = (code: string) => `<w:fldSimple w:instr=" ${code} "><w:r><w:t>1</w:t></w:r></w:fldSimple>`
  const type = 'application/vnd.openxmlformats-officedocument.wordprocessingml'
  return zip(
    [
      ['[Content_Types].xml', `${HEAD}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="${type}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${type}.styles+xml"/><Override PartName="/word/footer1.xml" ContentType="${type}.footer+xml"/></Types>`],
      ['_rels/.rels', `${HEAD}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${LINKS}/officeDocument" Target="word/document.xml"/></Relationships>`],
      ['word/document.xml', `${HEAD}<w:document xmlns:w="${WORD}" xmlns:r="${LINKS}" xmlns:wp="${DRAWING}/wordprocessingDrawing"><w:body>${body.join('')}${page}</w:body></w:document>`],
      ['word/_rels/document.xml.rels', `${HEAD}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="styles" Type="${LINKS}/styles" Target="styles.xml"/><Relationship Id="footer" Type="${LINKS}/footer" Target="footer1.xml"/>${pictures.map((_, n) => `<Relationship Id="chart${n + 1}" Type="${LINKS}/image" Target="media/chart${n + 1}.png"/>`).join('')}</Relationships>`],
      ['word/styles.xml', `${HEAD}<w:styles xmlns:w="${WORD}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="맑은 고딕" w:eastAsia="맑은 고딕" w:hAnsi="맑은 고딕" w:cs="맑은 고딕"/><w:sz w:val="20"/><w:lang w:val="en-US" w:eastAsia="ko-KR"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`],
      ['word/footer1.xml', `${HEAD}<w:ftr xmlns:w="${WORD}"><w:p><w:pPr><w:jc w:val="center"/></w:pPr>${field('PAGE')}<w:r><w:t xml:space="preserve"> / </w:t></w:r>${field('NUMPAGES')}</w:p></w:ftr>`],
      ...pictures,
    ],
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  )
}
