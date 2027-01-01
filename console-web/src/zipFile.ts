// 파일 여러 개를 ZIP 하나로 묶는다. 엑셀(xlsx), 워드(docx), 한글(hwpx) 파일은 모두 XML을 묶은 ZIP이다.

function crc32(bytes: Uint8Array) {
  let sum = -1
  for (const byte of bytes) {
    sum ^= byte
    for (let bit = 0; bit < 8; bit++) sum = (sum >>> 1) ^ (sum & 1 ? 0xedb88320 : 0)
  }
  return ~sum >>> 0
}

export type ZipItem = [name: string, body: string | Uint8Array<ArrayBuffer>]

const deflate = async (bytes: Uint8Array<ArrayBuffer>) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer())

/** mimetype이라는 파일은 압축하지 않는다. 한글은 맨 앞에 있는 이 파일을 그대로 읽어 문서 종류를 안다 */
export async function zip(files: ZipItem[], type: string) {
  const encode = (text: string) => new TextEncoder().encode(text)
  const bodies: Uint8Array<ArrayBuffer>[] = []
  const list: Uint8Array<ArrayBuffer>[] = []
  const sizeOf = (parts: Uint8Array[]) => parts.reduce((sum, part) => sum + part.length, 0)
  for (const [title, content] of files) {
    const name = encode(title)
    const raw = typeof content === 'string' ? encode(content) : content
    const isStored = title === 'mimetype'
    const body = isStored ? raw : await deflate(raw)
    // 버전 20, 압축 방법(0은 그대로, 8은 deflate), 날짜는 1980-01-01. 앞머리와 목록이 같은 값을 쓴다
    const common = new DataView(new ArrayBuffer(26))
    common.setUint16(0, 20, true)
    common.setUint16(2, 0x0800, true) // 파일 이름은 UTF-8
    common.setUint16(4, isStored ? 0 : 8, true)
    common.setUint16(8, 0x21, true)
    common.setUint32(10, crc32(raw), true)
    common.setUint32(14, body.length, true)
    common.setUint32(18, raw.length, true)
    common.setUint16(22, name.length, true)
    const place = new DataView(new ArrayBuffer(14))
    place.setUint32(10, sizeOf(bodies), true)
    const shared = new Uint8Array(common.buffer)
    bodies.push(new Uint8Array([0x50, 0x4b, 3, 4]), shared, name, body)
    list.push(new Uint8Array([0x50, 0x4b, 1, 2, 20, 0]), shared, new Uint8Array(place.buffer), name)
  }
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, files.length, true)
  end.setUint16(10, files.length, true)
  end.setUint32(12, sizeOf(list), true)
  end.setUint32(16, sizeOf(bodies), true)
  return new Blob([...bodies, ...list, end], { type })
}
