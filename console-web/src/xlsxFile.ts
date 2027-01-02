// 엑셀(.xlsx) 파일을 글자 표로 읽고, 서식의 드롭다운 목록을 채운다. xlsx는 XML 파일 여러 개를 묶은 ZIP이라, 라이브러리 없이 브라우저 기능만으로 푼다.
import { zip } from './zipFile'

export const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** ZIP 안의 파일 이름과 내용. 크기는 파일 앞이 아니라 맨 끝의 목록에 적힌 것이 맞다 */
async function unzip(bytes: Uint8Array<ArrayBuffer>) {
  const view = new DataView(bytes.buffer)
  let end = bytes.length - 22
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--
  if (end < 0) throw new Error('ZIP 목록 없음')
  const files = new Map<string, () => Promise<string>>()
  let at = view.getUint32(end + 16, true)
  for (let left = view.getUint16(end + 10, true); left > 0; left--) {
    const method = view.getUint16(at + 10, true)
    const size = view.getUint32(at + 20, true)
    const nameSize = view.getUint16(at + 28, true)
    const start = view.getUint32(at + 42, true)
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameSize))
    files.set(name, async () => {
      const from = start + 30 + view.getUint16(start + 26, true) + view.getUint16(start + 28, true)
      const raw = new Blob([bytes.subarray(from, from + size)])
      return new Response(method === 8 ? raw.stream().pipeThrough(new DecompressionStream('deflate-raw')) : raw).text()
    })
    at += 46 + nameSize + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
  }
  return files
}

const all = (from: Document | Element, tag: string) => [...from.getElementsByTagNameNS('*', tag)]
/** 한 칸의 글. 글자마다 모양이 다르면 여러 조각으로 나뉘어 있다. rPh는 한자 읽는 법이라 뺀다 */
const textOf = (cell: Element) =>
  all(cell, 't')
    .filter((t) => (t.parentNode as Element).localName !== 'rPh')
    .map((t) => t.textContent)
    .join('')
/** "AB12"의 AB를 0부터 센 칸 번호로 바꾼다 */
const columnOf = (ref: string) => [...ref.replace(/\d/g, '')].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1

type Sheet = { name: string; rows: string[][] }
/** 시트마다 빈 줄을 뺀 글자 표를 돌려준다 */
export async function readXlsx(bytes: Uint8Array<ArrayBuffer>): Promise<Sheet[]> {
  try {
    const files = await unzip(bytes)
    const open = async (name: string) => {
      const text = await files.get(name)?.()
      return text === undefined ? undefined : new DOMParser().parseFromString(text, 'application/xml')
    }
    const strings = await open('xl/sharedStrings.xml')
    const shared = strings ? all(strings, 'si').map(textOf) : []
    const rowOf = (row: Element) => {
      const cells: string[] = []
      all(row, 'c').forEach((cell, i) => {
        const value = all(cell, 'v')[0]?.textContent ?? ''
        const type = cell.getAttribute('t')
        const ref = cell.getAttribute('r')
        cells[ref ? columnOf(ref) : i] = (type === 's' ? shared[Number(value)] : type === 'inlineStr' ? textOf(cell) : value).trim()
      })
      return Array.from(cells, (cell) => cell ?? '')
    }
    const links = all((await open('xl/_rels/workbook.xml.rels'))!, 'Relationship')
    return await Promise.all(
      all((await open('xl/workbook.xml'))!, 'sheet').map(async (sheet) => {
        const id = [...sheet.attributes].find(({ localName, prefix }) => localName === 'id' && prefix)?.value
        const target = links.find((link) => link.getAttribute('Id') === id)!.getAttribute('Target')!
        const page = (await open(target.startsWith('/') ? target.slice(1) : `xl/${target}`))!
        return {
          name: sheet.getAttribute('name') ?? '',
          rows: all(page, 'row')
            .map(rowOf)
            .filter((row) => row.some(Boolean)),
        }
      }),
    )
  } catch {
    throw new Error('읽을 수 없는 엑셀 파일')
  }
}

const LISTS = '목록'
/**
 * 서식의 드롭다운을 채운다. 드롭다운의 자리 이름(예: @CATEGORY)을 숨긴 시트의 칸 범위로 바꾸고, 비어 있는 그 시트에 목록을 한 열씩 적는다.
 * 드롭다운에 값을 바로 적으면 쉼표가 든 이름이 둘로 갈라지고 255자를 넘지 못한다.
 */
export async function fillXlsx(form: string, lists: Record<string, string[]>) {
  const files = await unzip(new Uint8Array(await (await fetch(form)).arrayBuffer()))
  const escape = (text: string) => text.replace(/[&<>]/g, (letter) => `&#${letter.charCodeAt(0)};`)
  const columns = Object.values(lists)
  const rows = Array.from({ length: Math.max(...columns.map((list) => list.length)) }, (_, row) => {
    const cells = columns.map((list, i) => (row < list.length ? `<c r="${'ABCDEF'[i]}${row + 1}" t="inlineStr"><is><t>${escape(list[row])}</t></is></c>` : ''))
    return `<row r="${row + 1}">${cells.join('')}</row>`
  })
  const fill = (text: string) =>
    Object.entries(lists)
      .reduce((now, [mark, list], i) => now.replaceAll(mark, () => `'${LISTS}'!$${'ABCDEF'[i]}$1:$${'ABCDEF'[i]}$${Math.max(list.length, 1)}`), text)
      .replace(/<sheetData\s*\/>|<sheetData><\/sheetData>/, () => `<sheetData>${rows.join('')}</sheetData>`)
  return zip(await Promise.all([...files].map(async ([name, read]): Promise<[string, string]> => [name, fill(await read())])), XLSX)
}
