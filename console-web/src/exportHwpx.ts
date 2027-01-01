// 한글(.hwpx) 파일. 표준 형식(KS X 6101 OWPML)이라 한글 2014 이후와 한컴오피스 웹에서 열린다. 길이는 1/100포인트(HWPUNIT)로 적는다.
import { CHART_RATIO, chartPng, WIDTH } from './exportChart'
import { columnShares, escapeXml, isNumber, isWide, type Report, type Table, textOf } from './exportFile'
import { zip, type ZipItem } from './zipFile'

const HANCOM = 'http://www.hancom.co.kr/hwpml'
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>'
/** 쓰지 않는 것도 있지만, 한글이 저장한 파일과 똑같이 모두 적어야 어느 버전에서나 열린다 */
const SPACES = [
  ...Object.entries({ ha: '2011/app', hp: '2011/paragraph', hp10: '2016/paragraph', hs: '2011/section', hc: '2011/core', hh: '2011/head', hhs: '2011/history', hm: '2011/master-page', ooxmlchart: '2016/ooxmlchart', hwpunitchar: '2016/HwpUnitChar' }).map(([name, path]) => `xmlns:${name}="${HANCOM}/${path}"`),
  'xmlns:hpf="http://www.hancom.co.kr/schema/2011/hpf" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf/" xmlns:epub="http://www.idpf.org/2007/ops" xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0"',
].join(' ')
const A4 = [59_528, 84_186]
const MARGIN = 4_252 // 15mm

const LANGS = ['hangul', 'latin', 'hanja', 'japanese', 'other', 'symbol', 'user']
const each = (value: number) => LANGS.map((lang) => `${lang}="${value}"`).join(' ')

/** 글자 모양. 배열의 순서가 번호다 */
const CHARS = [
  { size: 10, isBold: false, color: '#1B1F27' }, // 본문
  { size: 18, isBold: true, color: '#1B1F27' }, // 제목
  { size: 9, isBold: false, color: '#4E5667' }, // 머리말
  { size: 12, isBold: true, color: '#1B1F27' }, // 표 제목
  { size: 8, isBold: true, color: '#1B1F27' }, // 표의 칸 이름
  { size: 8, isBold: false, color: '#1B1F27' }, // 표
]
/** 문단 모양 */
const PARAGRAPHS = [
  { align: 'LEFT', before: 0, after: 0, line: 150, isKept: 0 }, // 본문
  { align: 'LEFT', before: 0, after: 600, line: 130, isKept: 1 }, // 제목
  { align: 'LEFT', before: 1000, after: 500, line: 130, isKept: 1 }, // 표 제목. 다음 줄과 같은 쪽에 둔다
  { align: 'LEFT', before: 0, after: 0, line: 120, isKept: 0 }, // 표, 왼쪽
  { align: 'CENTER', before: 0, after: 0, line: 120, isKept: 0 }, // 표, 가운데
  { align: 'RIGHT', before: 0, after: 0, line: 120, isKept: 0 }, // 표, 오른쪽
]
/** [글자 모양, 문단 모양] */
const LOOK = { body: [0, 0], title: [1, 1], fact: [2, 0], name: [3, 2], head: [4, 4], left: [5, 3], right: [5, 5] }

function headerXml(): string {
  const font = '<hh:font id="0" face="함초롬돋움" type="TTF" isEmbedded="0"><hh:typeInfo familyType="FCAT_GOTHIC" weight="6" proportion="4" contrast="0" strokeVariation="1" armStyle="1" letterform="1" midline="1" xHeight="1"/></hh:font>'
  const border = (id: number, line: string, fill: string) =>
    `<hh:borderFill id="${id}" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0"><hh:slash type="NONE" Crooked="0" isCounter="0"/><hh:backSlash type="NONE" Crooked="0" isCounter="0"/>${['left', 'right', 'top', 'bottom'].map((side) => `<hh:${side}Border type="${line}" width="0.12 mm" color="#9AA3B2"/>`).join('')}<hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/><hc:fillBrush><hc:winBrush faceColor="${fill}" hatchColor="#999999" alpha="0"/></hc:fillBrush></hh:borderFill>`
  const chars = CHARS.map(
    ({ size, isBold, color }, id) =>
      `<hh:charPr id="${id}" height="${size * 100}" textColor="${color}" shadeColor="none" useFontSpace="0" useKerning="0" symMark="NONE" borderFillIDRef="1"><hh:fontRef ${each(0)}/><hh:ratio ${each(100)}/><hh:spacing ${each(0)}/><hh:relSz ${each(100)}/><hh:offset ${each(0)}/>${isBold ? '<hh:bold/>' : ''}<hh:underline type="NONE" shape="SOLID" color="#000000"/><hh:strikeout shape="NONE" color="#000000"/><hh:outline type="NONE"/><hh:shadow type="NONE" color="#C0C0C0" offsetX="10" offsetY="10"/></hh:charPr>`,
  )
  const paragraphs = PARAGRAPHS.map(
    ({ align, before, after, line, isKept }, id) =>
      `<hh:paraPr id="${id}" tabPrIDRef="0" condense="0" fontLineHeight="0" snapToGrid="0" suppressLineNumbers="0" checked="0" textDir="LTR"><hh:align horizontal="${align}" vertical="BASELINE"/><hh:heading type="NONE" idRef="0" level="0"/><hh:breakSetting breakLatinWord="BREAK_WORD" breakNonLatinWord="BREAK_WORD" widowOrphan="0" keepWithNext="${isKept}" keepLines="0" pageBreakBefore="0" lineWrap="BREAK"/><hh:autoSpacing eAsianEng="0" eAsianNum="0"/><hh:margin><hc:intent value="0" unit="HWPUNIT"/><hc:left value="0" unit="HWPUNIT"/><hc:right value="0" unit="HWPUNIT"/><hc:prev value="${before}" unit="HWPUNIT"/><hc:next value="${after}" unit="HWPUNIT"/></hh:margin><hh:lineSpacing type="PERCENT" value="${line}" unit="HWPUNIT"/><hh:border borderFillIDRef="1" offsetLeft="0" offsetRight="0" offsetTop="0" offsetBottom="0" connect="0" ignoreMargin="0"/></hh:paraPr>`,
  )
  return (
    `${HEAD}<hh:head ${SPACES} version="1.5" secCnt="1"><hh:beginNum page="1" footnote="1" endnote="1" pic="1" tbl="1" equation="1"/><hh:refList>` +
    `<hh:fontfaces itemCnt="7">${LANGS.map((lang) => `<hh:fontface lang="${lang.toUpperCase()}" fontCnt="1">${font}</hh:fontface>`).join('')}</hh:fontfaces>` +
    `<hh:borderFills itemCnt="3">${border(1, 'NONE', 'none')}${border(2, 'SOLID', 'none')}${border(3, 'SOLID', '#E4E8EE')}</hh:borderFills>` +
    `<hh:charProperties itemCnt="${chars.length}">${chars.join('')}</hh:charProperties>` +
    '<hh:tabProperties itemCnt="1"><hh:tabPr id="0" autoTabLeft="0" autoTabRight="0"/></hh:tabProperties>' +
    '<hh:numberings itemCnt="1"><hh:numbering id="1" start="0"><hh:paraHead start="1" level="1" align="LEFT" useInstWidth="1" autoIndent="1" widthAdjust="0" textOffsetType="PERCENT" textOffset="50" numFormat="DIGIT" charPrIDRef="4294967295" checkable="0">^1.</hh:paraHead></hh:numbering></hh:numberings>' +
    `<hh:paraProperties itemCnt="${paragraphs.length}">${paragraphs.join('')}</hh:paraProperties>` +
    '<hh:styles itemCnt="1"><hh:style id="0" type="PARA" name="바탕글" engName="Normal" paraPrIDRef="0" charPrIDRef="0" nextStyleIDRef="0" langID="1042" lockForm="0"/></hh:styles></hh:refList>' +
    '<hh:compatibleDocument targetProgram="HWP201X"><hh:layoutCompatibility/></hh:compatibleDocument><hh:docOption><hh:linkinfo path="" pageInherit="0" footnoteInherit="0"/></hh:docOption><hh:trackchageConfig flags="56"/></hh:head>'
  )
}

/** inside는 글 대신 넣을 표나 그림 */
const paragraphXml = (inside: string, [char, paragraph]: number[]) => `<hp:p id="0" paraPrIDRef="${paragraph}" styleIDRef="0" pageBreak="0" columnBreak="0" merged="0"><hp:run charPrIDRef="${char}">${inside}</hp:run></hp:p>`
const textXml = (text: string, look: number[]) => paragraphXml(`<hp:t>${text.replaceAll('\t', ' ').split(/\r?\n/).map(escapeXml).join('<hp:lineBreak/>')}</hp:t>`, look)

const position = (isInLine: 0 | 1, above = 0, below = 0) => `<hp:pos treatAsChar="${isInLine}" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="COLUMN" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/><hp:outMargin left="0" right="0" top="${above}" bottom="${below}"/>`

/** 표가 여러 쪽으로 이어지고(한 줄은 나누지 않음), 쪽마다 칸 이름이 다시 나온다 */
function tableXml(id: number, table: Table, width: number): string {
  const sizes = columnShares(table).map((share) => Math.floor(share * width))
  const height = 1_400
  const margin = 'left="340" right="340" top="200" bottom="200"'
  const line = (texts: string[], row: number, look: (n: number) => number[]) => {
    const cells = texts.map(
      (text, n) =>
        `<hp:tc name="" header="${row === 0 ? 1 : 0}" hasMargin="0" protect="0" editable="0" dirty="0" borderFillIDRef="${row === 0 ? 3 : 2}"><hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="CENTER" linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">${textXml(text, look(n))}</hp:subList><hp:cellAddr colAddr="${n}" rowAddr="${row}"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:cellSz width="${sizes[n]}" height="${height}"/><hp:cellMargin ${margin}/></hp:tc>`,
    )
    return `<hp:tr>${cells.join('')}</hp:tr>`
  }
  const rows = [line(table.columns.map(({ name }) => name), 0, () => LOOK.head), ...table.rows.map((row, n) => line(row.map(textOf), n + 1, (at) => (isNumber(row[at]) ? LOOK.right : LOOK.left)))]
  return paragraphXml(
    `<hp:tbl id="${id}" zOrder="${id}" numberingType="TABLE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="TABLE" repeatHeader="1" rowCnt="${rows.length}" colCnt="${sizes.length}" cellSpacing="0" borderFillIDRef="2" noAdjust="0"><hp:sz width="${sizes.reduce((sum, size) => sum + size, 0)}" widthRelTo="ABSOLUTE" height="${rows.length * height}" heightRelTo="ABSOLUTE" protect="0"/>${position(0, 250, 1000)}<hp:inMargin ${margin}/>${rows.join('')}</hp:tbl><hp:t/>`,
    LOOK.body,
  )
}

function pictureXml(id: number, name: string, width: number): string {
  const height = Math.round(width * CHART_RATIO)
  const [pictureWidth, pictureHeight] = [WIDTH * 75, Math.round(WIDTH * CHART_RATIO) * 75] // 그림의 1픽셀은 75
  const matrix = 'e1="1" e2="0" e3="0" e4="0" e5="1" e6="0"'
  return paragraphXml(
    `<hp:pic id="${id}" zOrder="${id}" numberingType="PICTURE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" href="" groupLevel="0" instid="${id}" reverse="0"><hp:offset x="0" y="0"/><hp:orgSz width="${width}" height="${height}"/><hp:curSz width="${width}" height="${height}"/><hp:flip horizontal="0" vertical="0"/><hp:rotationInfo angle="0" centerX="${Math.round(width / 2)}" centerY="${Math.round(height / 2)}" rotateimage="1"/><hp:renderingInfo><hc:transMatrix ${matrix}/><hc:scaMatrix ${matrix}/><hc:rotMatrix ${matrix}/></hp:renderingInfo><hp:imgRect><hc:pt0 x="0" y="0"/><hc:pt1 x="${width}" y="0"/><hc:pt2 x="${width}" y="${height}"/><hc:pt3 x="0" y="${height}"/></hp:imgRect><hp:imgClip left="0" right="${pictureWidth}" top="0" bottom="${pictureHeight}"/><hp:inMargin left="0" right="0" top="0" bottom="0"/><hp:imgDim dimwidth="${pictureWidth}" dimheight="${pictureHeight}"/><hc:img binaryItemIDRef="image${id}" bright="0" contrast="0" effect="REAL_PIC" alpha="0"/><hp:effects/><hp:sz width="${width}" widthRelTo="ABSOLUTE" height="${height}" heightRelTo="ABSOLUTE" protect="0"/>${position(1)}<hp:shapeComment>${escapeXml(name)}</hp:shapeComment></hp:pic><hp:t/>`,
    LOOK.body,
  )
}

/** 종이 크기, 여백, 쪽 번호. 첫 문단 안에 들어간다. 눕힌 종이도 너비와 높이는 세운 그대로 적는다 */
function sectionXml(isLandscape: boolean): string {
  const note = (name: string, between: number, place: string, length: number) => `<hp:${name}><hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar=")" supscript="0"/><hp:noteLine length="${length}" type="SOLID" width="0.12 mm" color="#000000"/><hp:noteSpacing betweenNotes="${between}" belowLine="567" aboveLine="850"/><hp:numbering type="CONTINUOUS" newNum="1"/><hp:placement place="${place}" beneathText="0"/></hp:${name}>`
  const borders = ['BOTH', 'EVEN', 'ODD'].map((type) => `<hp:pageBorderFill type="${type}" borderFillIDRef="1" textBorder="PAPER" headerInside="0" footerInside="0" fillArea="PAPER"><hp:offset left="1417" right="1417" top="1417" bottom="1417"/></hp:pageBorderFill>`)
  return (
    '<hp:secPr id="" textDirection="HORIZONTAL" spaceColumns="1134" tabStop="8000" tabStopVal="4000" tabStopUnit="HWPUNIT" outlineShapeIDRef="1" memoShapeIDRef="0" textVerticalWidthHead="0" masterPageCnt="0"><hp:grid lineGrid="0" charGrid="0" wonggojiFormat="0"/><hp:startNum pageStartsOn="BOTH" page="0" pic="0" tbl="0" equation="0"/><hp:visibility hideFirstHeader="0" hideFirstFooter="0" hideFirstMasterPage="0" border="SHOW_ALL" fill="SHOW_ALL" hideFirstPageNum="0" hideFirstEmptyLine="0" showLineNumber="0"/><hp:lineNumberShape restartType="0" countBy="0" distance="0" startNumber="0"/>' +
    `<hp:pagePr landscape="${isLandscape ? 'NARROWLY' : 'WIDELY'}" width="${A4[0]}" height="${A4[1]}" gutterType="LEFT_ONLY"><hp:margin header="1417" footer="1417" gutter="0" left="${MARGIN}" right="${MARGIN}" top="2835" bottom="2835"/></hp:pagePr>` +
    `${note('footNotePr', 283, 'EACH_COLUMN', -1)}${note('endNotePr', 0, 'END_OF_DOCUMENT', 14_692_344)}${borders.join('')}</hp:secPr>` +
    '<hp:ctrl><hp:colPr id="" type="NEWSPAPER" layout="LEFT" colCount="1" sameSz="1" sameGap="0"/></hp:ctrl><hp:ctrl><hp:pageNum pos="BOTTOM_CENTER" formatType="DIGIT" sideChar="-"/></hp:ctrl>'
  )
}

export async function writeHwpx(report: Report): Promise<Blob> {
  const isLandscape = isWide(report)
  const width = A4[isLandscape ? 1 : 0] - MARGIN * 2
  const pictures: ZipItem[] = []
  const names: string[] = []
  const body = [paragraphXml(`${sectionXml(isLandscape)}<hp:t>${escapeXml(report.title)}</hp:t>`, LOOK.title), ...report.facts.map(([name, value]) => textXml(`${name}: ${value}`, LOOK.fact))]
  for (const [n, part] of report.parts.entries()) {
    const id = n + 1
    if (part.title !== report.title) body.push(textXml(part.title, LOOK.name))
    if (part.type === 'table') body.push(part.rows.length > 0 ? tableXml(id, part, width) : textXml('기록 없음', LOOK.body))
    else {
      names.push(`image${id}`)
      pictures.push([`BinData/image${id}.png`, await chartPng(part)])
      body.push(pictureXml(id, part.title, width))
    }
  }
  const items = names.map((name) => `<opf:item id="${name}" href="BinData/${name}.png" media-type="image/png" isEmbeded="1"/>`)
  const preview = [report.title, ...report.facts.map(([name, value]) => `${name}: ${value}`)].join('\r\n')
  const now = new Date().toISOString().replace(/\.\d+/, '')
  const meta = `${HANCOM}/2016/meta/pkg#`
  const describe = (file: string, type: string) => `<rdf:Description rdf:about=""><pkg:hasPart xmlns:pkg="${meta}" rdf:resource="${file}"/></rdf:Description><rdf:Description rdf:about="${file}"><rdf:type rdf:resource="${meta}${type}"/></rdf:Description>`
  return zip(
    [
      ['mimetype', 'application/hwp+zip'],
      ['version.xml', `${HEAD}<hv:HCFVersion xmlns:hv="${HANCOM}/2011/version" tagetApplication="WORDPROCESSOR" major="5" minor="1" micro="1" buildNumber="0" os="1" xmlVersion="1.5" application="Hancom Office Hangul" appVersion="13, 0, 0, 1408 WIN32LEWindows_10"/>`],
      ['Contents/header.xml', headerXml()],
      ['Contents/section0.xml', `${HEAD}<hs:sec ${SPACES}>${body.join('')}</hs:sec>`],
      ...pictures,
      ['Preview/PrvText.txt', preview],
      ['settings.xml', `${HEAD}<ha:HWPApplicationSetting xmlns:ha="${HANCOM}/2011/app"><ha:CaretPosition listIDRef="0" paraIDRef="0" pos="0"/></ha:HWPApplicationSetting>`],
      ['META-INF/container.rdf', `${HEAD}<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${describe('Contents/header.xml', 'HeaderFile')}${describe('Contents/section0.xml', 'SectionFile')}<rdf:Description rdf:about=""><rdf:type rdf:resource="${meta}Document"/></rdf:Description></rdf:RDF>`],
      ['Contents/content.hpf', `${HEAD}<opf:package ${SPACES} version="" unique-identifier="" id=""><opf:metadata><opf:title>${escapeXml(report.title)}</opf:title><opf:language>ko</opf:language><opf:meta name="creator" content="text">Prism</opf:meta><opf:meta name="CreatedDate" content="text">${now}</opf:meta><opf:meta name="ModifiedDate" content="text">${now}</opf:meta></opf:metadata><opf:manifest><opf:item id="header" href="Contents/header.xml" media-type="application/xml"/><opf:item id="section0" href="Contents/section0.xml" media-type="application/xml"/><opf:item id="settings" href="settings.xml" media-type="application/xml"/>${items.join('')}</opf:manifest><opf:spine><opf:itemref idref="header" linear="yes"/><opf:itemref idref="section0" linear="yes"/></opf:spine></opf:package>`],
      ['META-INF/container.xml', `${HEAD}<ocf:container xmlns:ocf="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:hpf="http://www.hancom.co.kr/schema/2011/hpf"><ocf:rootfiles><ocf:rootfile full-path="Contents/content.hpf" media-type="application/hwpml-package+xml"/><ocf:rootfile full-path="Preview/PrvText.txt" media-type="text/plain"/><ocf:rootfile full-path="META-INF/container.rdf" media-type="application/rdf+xml"/></ocf:rootfiles></ocf:container>`],
      ['META-INF/manifest.xml', `${HEAD}<odf:manifest xmlns:odf="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"/>`],
    ],
    'application/hwp+zip',
  )
}
