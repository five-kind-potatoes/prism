// 통계의 막대그래프를 그림(PNG)으로 그린다. 파일에는 화면의 그래프를 그대로 옮길 수 없어서 따로 그린다.
import type { Chart } from './exportFile'
import { tickStep } from './UsageCards'

export const WIDTH = 1600
const HEIGHT = 560
const AREA = { left: 120, top: 70, right: 20, bottom: 50 }
/** 그림의 높이 ÷ 너비 */
export const CHART_RATIO = HEIGHT / WIDTH
const FONT = "'Pretendard Variable', 'Malgun Gothic', sans-serif"

/** 종이에 넣는 그림이라 어두운 화면에서도 흰 바탕에 그린다 */
export async function drawChart({ labels, parts, show, least }: Chart): Promise<HTMLCanvasElement> {
  const texts = [...labels, ...parts.map(({ name }) => name), '0123456789$.,%건만'].join('')
  await Promise.all([document.fonts.load(`400 24px ${FONT}`, texts), document.fonts.load(`600 24px ${FONT}`, texts)])
  const canvas = document.createElement('canvas')
  canvas.width = WIDTH
  canvas.height = HEIGHT
  const pen = canvas.getContext('2d')!
  pen.fillStyle = '#ffffff'
  pen.fillRect(0, 0, WIDTH, HEIGHT)
  const totals = labels.map((_, n) => parts.reduce((sum, { values }) => sum + values[n], 0))
  const most = Math.max(...totals)
  const step = tickStep(most, least)
  const tickCount = Math.max(Math.ceil(most / step), 1)
  const [width, height] = [WIDTH - AREA.left - AREA.right, HEIGHT - AREA.top - AREA.bottom]
  const bottom = AREA.top + height
  const heightOf = (value: number) => (value / (step * tickCount)) * height
  pen.textBaseline = 'middle'
  pen.font = `400 22px ${FONT}`
  pen.textAlign = 'right'
  for (let n = 0; n <= tickCount; n++) {
    const y = bottom - heightOf(n * step)
    pen.fillStyle = n === 0 ? '#747d8d' : '#d5d9e1'
    pen.fillRect(AREA.left, y, width, n === 0 ? 2 : 1)
    pen.fillStyle = '#4e5667'
    pen.fillText(show(n * step), AREA.left - 14, y)
  }
  const slot = width / labels.length
  const bar = Math.min(slot * 0.6, 72)
  const gap = Math.ceil(labels.length / 16) // 날짜가 많으면 건너뛰며 적는다
  pen.textAlign = 'center'
  labels.forEach((label, n) => {
    const x = AREA.left + slot * (n + 0.5)
    let y = bottom
    for (const { color, values } of parts) {
      const size = heightOf(values[n])
      y -= size
      pen.fillStyle = color
      pen.fillRect(x - bar / 2, y, bar, size)
    }
    pen.fillStyle = '#1b1f27'
    if (labels.length <= 14 && totals[n] > 0) pen.fillText(show(totals[n]), x, y - 16)
    pen.fillStyle = '#4e5667'
    if (n % gap === 0) pen.fillText(label, x, bottom + 26)
  })
  if (parts.length > 1) {
    pen.textAlign = 'left'
    let x = AREA.left
    for (const { name, color } of parts) {
      pen.fillStyle = color
      pen.fillRect(x, 16, 20, 20)
      pen.fillStyle = '#1b1f27'
      pen.fillText(name, x + 30, 27)
      x += pen.measureText(name).width + 70
    }
  }
  return canvas
}

export async function chartPng(chart: Chart): Promise<Uint8Array<ArrayBuffer>> {
  const canvas = await drawChart(chart)
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'))
  if (!blob) throw new Error('그래프를 그리지 못함')
  return new Uint8Array(await blob.arrayBuffer())
}
