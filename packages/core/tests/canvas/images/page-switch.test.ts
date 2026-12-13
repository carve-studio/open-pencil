import { afterAll, expect, test } from 'bun:test'

import { SkiaRenderer } from '@open-pencil/core/canvas'
import { getCanvasKit } from '@open-pencil/core/canvaskit'
import { SceneGraph } from '@open-pencil/scene-graph'
import { expectDefined } from '@open-pencil/test-support/assert'

import { needsImagePreviews } from '#core/canvas/images/previews'
import { renderFromEditorState } from '#core/canvas/renderer/pipeline'
import { createDefaultEditorState } from '#core/editor'

const SIZE = 96
const ck = await getCanvasKit()
const renderer = new SkiaRenderer(ck, expectDefined(ck.MakeSurface(SIZE, SIZE), 'surface'))
afterAll(() => renderer.destroy())

test('a document drawn with image previews shows a page again from the tiles it drew', () => {
  const graph = new SceneGraph()
  for (let n = 0; n < 129; n++) graph.images.set(String(n), new Uint8Array(1))
  const first = expectDefined(graph.getPages()[0], 'first page')
  const second = graph.addPage('Second')
  for (const page of [first, second]) {
    graph.createNode('RECTANGLE', page.id, {
      width: 48,
      height: 48,
      fills: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0, a: 1 }, opacity: 1, visible: true }]
    })
  }
  renderer.images.previews.setDecoder({
    decode: () => Promise.reject(new Error('no preview in this test')),
    destroy: () => undefined
  })
  expect(needsImagePreviews(graph)).toBe(true)

  const state = createDefaultEditorState(first.id)
  const drawFrame = () =>
    renderFromEditorState(renderer, state, graph, null, SIZE, SIZE, false, 1, 'scene')
  const show = (pageId: string) => {
    state.currentPageId = pageId
    state.sceneVersion++
    drawFrame()
  }
  const settle = () => {
    const unsettled = () => renderer.tiledScenePending || renderer.tiledSceneBackgroundPending
    // The tiles around the view are drawn once the page has been still for a moment.
    for (let frame = 0; frame < 200 && unsettled(); frame++) {
      Bun.sleepSync(5)
      drawFrame()
    }
  }
  show(first.id)
  settle()
  show(second.id)
  settle()

  const drawNode = renderer.renderNode.bind(renderer)
  let drawn = 0
  renderer.renderNode = (...args) => {
    drawn++
    drawNode(...args)
  }
  show(first.id)

  expect(renderer.tiledSceneCovered).toBe(true)
  expect(drawn).toBe(0)
})
