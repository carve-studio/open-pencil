import { beforeAll, describe, expect, test } from 'bun:test'

import { getCanvasKit } from '@open-pencil/core/canvaskit'

import type { SkiaRenderer } from '#core/canvas'
import { TiledSceneController } from '#core/canvas/renderer/tiles'

import { color, createGridScene, pixelAt, renderUntilSettled } from './helpers'

let ck: Awaited<ReturnType<typeof getCanvasKit>>

beforeAll(async () => {
  ck = await getCanvasKit()
})

const WHITE = { r: 1, g: 1, b: 1, a: 1 }
const GREEN = { r: 0, g: 1, b: 0, a: 1 }
/** The view the pages open with, on a green page. */
const OPENING = { panX: 0, panY: 0, zoom: 1, pageColor: GREEN }

describe('tiles drawn ahead of a page visit', () => {
  /** A grid page on screen and six more pages, a red square on each. */
  function pagesScene(controller = new TiledSceneController()) {
    const scene = createGridScene(ck)
    const { graph, renderer, surface } = scene
    const others = Array.from({ length: 6 }, (_, index) => {
      const page = graph.addPage(`Page ${index + 2}`)
      const square = graph.createNode('RECTANGLE', page.id, {
        x: 40,
        y: 40,
        width: 80,
        height: 80,
        fills: color(1, 0, 0)
      })
      return { pageId: page.id, square }
    })
    let contentGeneration = 1
    /** Shows `pageId` and draws its first frame; how many visible tiles that frame rendered. */
    const visit = (pageId: string, pageColor = GREEN) => {
      renderer.pageId = pageId
      renderer.pageColor = pageColor
      const before = controller.visibleTilesRendered
      const frame = controller.renderFrame(
        renderer,
        surface.getCanvas(),
        graph,
        ++contentGeneration,
        0
      )
      return { covered: frame.covered, rendered: controller.visibleTilesRendered - before }
    }
    const drawAhead = (pageId: string) => {
      for (let slices = 1; slices < 200; slices++) {
        if (controller.ahead.draw(renderer, graph, pageId, OPENING, 8)) return slices
      }
      throw new Error('The page was never drawn ahead')
    }
    const settle = () => renderUntilSettled(controller, { renderer, graph })
    const dispose = () => {
      controller.destroy()
      renderer.destroy()
    }
    return { ...scene, controller, others, visit, drawAhead, settle, dispose }
  }

  const rgbAt = (scene: { surface: SkiaRenderer['surface'] }, x: number, y: number) =>
    pixelAt(ck, scene.surface, x, y).slice(0, 3)

  test('a page drawn ahead covers the view at its first frame, on its own colour', () => {
    const scene = pagesScene()
    const [second] = scene.others
    try {
      scene.settle()

      scene.drawAhead(second.pageId)

      expect(scene.renderer.pageColor).toEqual(WHITE)
      expect(scene.visit(second.pageId)).toEqual({ covered: true, rendered: 0 })
      expect(rgbAt(scene, 80, 80)).toEqual([255, 0, 0])
      expect(rgbAt(scene, 300, 300)).toEqual([0, 255, 0])
    } finally {
      scene.dispose()
    }
  })

  test('a slice out of time leaves the rest of the page to the next', () => {
    let time = 0
    const scene = pagesScene(new TiledSceneController({ now: () => (time += 10) }))
    try {
      scene.settle()

      expect(scene.drawAhead(scene.others[0].pageId)).toBeGreaterThan(1)
    } finally {
      scene.dispose()
    }
  })

  test('a page shown while it is drawn ahead keeps the tiles drawn so far', () => {
    let time = 0
    const scene = pagesScene(new TiledSceneController({ now: () => (time += 10) }))
    const [second, third] = scene.others
    try {
      scene.settle()
      expect(
        scene.controller.ahead.draw(scene.renderer, scene.graph, second.pageId, OPENING, 8)
      ).toBe(false)

      scene.visit(second.pageId)
      scene.settle()
      scene.drawAhead(third.pageId)

      // Drawing another page ahead drops what was drawn ahead for the page now on screen.
      expect(scene.visit(second.pageId)).toEqual({ covered: true, rendered: 0 })
    } finally {
      scene.dispose()
    }
  })

  test('a page drawn ahead keeps what it recorded while a page already drawn is passed over', () => {
    let time = 0
    // Every slice is out of time at once, so it records one chunk and leaves the rest.
    const scene = pagesScene(new TiledSceneController({ now: () => (time += 10) }))
    const [second] = scene.others
    const heavy = scene.graph.addPage('Heavy')
    for (let index = 0; index < 400; index++) {
      scene.graph.createNode('RECTANGLE', heavy.id, {
        x: (index % 20) * 25,
        y: Math.floor(index / 20) * 25,
        width: 20,
        height: 20,
        fills: color(1, 0, 0)
      })
    }
    const draw = (pageId: string) =>
      scene.controller.ahead.draw(scene.renderer, scene.graph, pageId, OPENING, 8)
    try {
      scene.settle()
      scene.drawAhead(second.pageId)

      // As idle time draws the two neighbours: the one already drawn is asked first each time.
      let slices = 0
      while (slices++ < 2000 && !(draw(second.pageId) && draw(heavy.id)));

      expect(slices).toBeLessThan(2000)
    } finally {
      scene.dispose()
    }
  })

  test('two pages drawn ahead are kept, beside the pages left behind', () => {
    const scene = pagesScene()
    const [second, third, fourth, fifth, sixth, seventh] = scene.others
    const first = scene.pageId
    /** Shows a page and draws it to the end, so that it is kept when it is left. */
    const revisit = (pageId: string, pageColor = GREEN) => {
      const frame = scene.visit(pageId, pageColor)
      scene.settle()
      return frame
    }
    try {
      scene.settle()
      for (const { pageId } of [second, third, fourth]) revisit(pageId)
      for (const { pageId } of [fifth, sixth, seventh]) scene.drawAhead(pageId)

      // Three pages left behind and two drawn ahead: the two take no place of the four.
      expect(revisit(first, WHITE)).toEqual({ covered: true, rendered: 0 })
      expect(revisit(second.pageId)).toEqual({ covered: true, rendered: 0 })
      expect(revisit(sixth.pageId)).toEqual({ covered: true, rendered: 0 })
      // Leaving the sixth makes five left behind, so the least recently left goes: the third.
      expect(revisit(seventh.pageId)).toEqual({ covered: true, rendered: 0 })
      // The page shown next is not the one to go, though it is now the least recently left.
      expect(revisit(fourth.pageId)).toEqual({ covered: true, rendered: 0 })
      expect(scene.visit(third.pageId).rendered).toBeGreaterThan(0)
      // The first of the three drawn ahead made room for the third of them.
      scene.settle()
      expect(scene.visit(fifth.pageId).rendered).toBeGreaterThan(0)
    } finally {
      scene.dispose()
    }
  })

  test('a layer changed on a page drawn ahead has the page drawn at its visit', () => {
    const scene = pagesScene()
    const [second] = scene.others
    try {
      scene.settle()
      scene.drawAhead(second.pageId)

      scene.graph.updateNode(second.square.id, { fills: color(0, 0, 1) })
      scene.controller.invalidateNode(second.square.id, scene.graph)

      expect(scene.visit(second.pageId).rendered).toBeGreaterThan(0)
      scene.settle()
      expect(rgbAt(scene, 80, 80)).toEqual([0, 0, 255])
    } finally {
      scene.dispose()
    }
  })
})
