import { beforeAll, describe, expect, test } from 'bun:test'

import { getCanvasKit } from '@open-pencil/core/canvaskit'
import { SceneGraph } from '@open-pencil/scene-graph'
import { expectDefined } from '@open-pencil/test-support/assert'

import { SkiaRenderer } from '#core/canvas'
import { RenderChunkIndex, RenderChunkPictureCache } from '#core/canvas/renderer/chunks'
let ck: Awaited<ReturnType<typeof getCanvasKit>>

beforeAll(async () => {
  ck = await getCanvasKit()
})

describe('render chunk picture cache', () => {
  test('removes a deleted stale picture before replacement recording can fail', () => {
    const graph = new SceneGraph()
    const page = expectDefined(graph.getPages()[0], 'page')
    const node = graph.createNode('RECTANGLE', page.id, { width: 20, height: 20 })
    const { index } = RenderChunkIndex.build(graph, page.id)
    const chunk = expectDefined(index.getChunksForNode(node.id)[0], 'chunk')
    const surface = expectDefined(ck.MakeSurface(32, 32), 'surface')
    const renderer = new SkiaRenderer(ck, surface)
    const cache = new RenderChunkPictureCache()
    try {
      const stale = cache.get(renderer, graph, chunk)
      renderer.fontGeneration++
      const original = renderer.renderNode
      renderer.renderNode = () => {
        throw new Error('replacement failed')
      }
      expect(() => cache.get(renderer, graph, chunk)).toThrow('replacement failed')
      expect(cache.size()).toBe(0)
      renderer.renderNode = original
      expect(cache.get(renderer, graph, chunk)).not.toBe(stale)
    } finally {
      cache.clear()
      index.dispose()
      renderer.destroy()
    }
  })

  /** Two frames with a square each, their chunks, and a cache to record them into. */
  function twoFrames() {
    const graph = new SceneGraph()
    const page = expectDefined(graph.getPages()[0], 'page')
    const frames = [0, 500].map((x) => {
      const frame = graph.createNode('FRAME', page.id, { x, width: 200, height: 200 })
      const square = graph.createNode('RECTANGLE', frame.id, {
        x: 10,
        y: 20,
        width: 30,
        height: 40
      })
      return { frame, square }
    })
    const { index } = RenderChunkIndex.build(graph, page.id)
    const chunks = frames.map(({ square }) =>
      expectDefined(index.getChunksDependingOnNode(square.id)[0], 'chunk')
    )
    const renderer = new SkiaRenderer(ck, expectDefined(ck.MakeSurface(32, 32), 'surface'))
    const cache = new RenderChunkPictureCache()
    const dispose = () => {
      cache.clear()
      index.dispose()
      renderer.destroy()
    }
    return { graph, frames, chunks, renderer, cache, dispose }
  }

  test('the layers a picture drew are unknown until they are measured, and again once it is recorded anew', () => {
    const { graph, frames, chunks, renderer, cache, dispose } = twoFrames()
    const [{ square }] = frames
    const [chunk] = chunks
    try {
      cache.get(renderer, graph, chunk)
      expect(cache.drawnBounds(chunk.id, square.id)).toBeUndefined()
      expect(cache.hasUnmeasured()).toBe(true)

      cache.measureDrawnLayers(graph, () => false)

      expect(cache.drawnBounds(chunk.id, square.id)).toEqual({
        minX: 10,
        minY: 20,
        maxX: 40,
        maxY: 60
      })
      expect(cache.hasUnmeasured()).toBe(false)

      renderer.fontGeneration++
      cache.get(renderer, graph, chunk)
      expect(cache.drawnBounds(chunk.id, square.id)).toBeUndefined()
    } finally {
      dispose()
    }
  })

  test('a picture dropped before its layers were measured leaves them unknown', () => {
    const { graph, frames, chunks, renderer, cache, dispose } = twoFrames()
    const [{ square }] = frames
    const [chunk] = chunks
    try {
      cache.get(renderer, graph, chunk)
      // The square has moved since the picture drew it: measured now, it would be taken there.
      graph.updateNode(square.id, { x: 100 })
      cache.invalidate(chunk.id)

      cache.measureDrawnLayers(graph, () => false)

      expect(cache.drawnBounds(chunk.id, square.id)).toBeUndefined()
    } finally {
      dispose()
    }
  })

  test('a frame out of time measures one chunk, the one recorded last', () => {
    const { graph, frames, chunks, renderer, cache, dispose } = twoFrames()
    try {
      for (const chunk of chunks) cache.get(renderer, graph, chunk)

      cache.measureDrawnLayers(graph, () => true)

      expect(cache.drawnBounds(chunks[0].id, frames[0].square.id)).toBeUndefined()
      expect(cache.drawnBounds(chunks[1].id, frames[1].square.id)).toBeDefined()
      expect(cache.hasUnmeasured()).toBe(true)
    } finally {
      dispose()
    }
  })
})
