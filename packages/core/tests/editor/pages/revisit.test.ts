import { expect, test } from 'bun:test'

import { failingPopulationWorker } from '#core-tests/helpers/fig/population-worker'

import type { CanvasKit } from '@open-pencil/canvaskit'
import { createEditor } from '@open-pencil/core'
import type { SkiaRenderer } from '@open-pencil/core/canvas'
import { exportFigFile } from '@open-pencil/core/io/formats/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph } from '@open-pencil/scene-graph'
import { asDouble } from '@open-pencil/test-support/doubles'

import { deserializeSceneGraph, serializeSceneGraph } from '#core/kiwi/fig/parse/transfer'
import {
  registerFigPopulationWorker,
  releaseFigPopulationWorker
} from '#core/kiwi/fig/population/client'
import { registerReaderRecovery } from '#core/kiwi/fig/session/document-state'
import { openReaderSession } from '#core/kiwi/fig/session/reader'

function drawingRenderer(draw: SkiaRenderer['tiledScene']['ahead']['draw'] = () => true) {
  return asDouble<SkiaRenderer>({
    fontsLoaded: true,
    measureTextNode: () => ({ width: 10, height: 10 }),
    nodeFontReadiness: () => 'ready',
    syncFontGeneration: () => undefined,
    invalidateAllPictures: () => undefined,
    invalidateNodePicture: () => undefined,
    invalidateVectorPath: () => undefined,
    redrawNode: () => undefined,
    redrawPatternTargetsAround: () => undefined,
    forgetNode: () => undefined,
    tiledScene: asDouble<SkiaRenderer['tiledScene']>({
      invalidateNode: () => undefined,
      invalidateStructure: () => undefined,
      ahead: asDouble<SkiaRenderer['tiledScene']['ahead']>({ draw })
    })
  })
}

/** An editor that draws, with a card on each of two pages, the first of them shown. */
function twoPages(preparePagesAhead = false) {
  const editor = createEditor({ loadFont: async () => null, preparePagesAhead })
  editor.setCanvasKit(asDouble<CanvasKit>({}), drawingRenderer())
  const first = editor.state.currentPageId
  const second = editor.graph.addPage('Second').id
  const card = editor.graph.createNode('FRAME', first, { width: 100, height: 50 })
  editor.graph.createNode('FRAME', second, { width: 100, height: 50 })
  /** The phases showing `pageId` reports; none when it had nothing to prepare. */
  async function phasesOf(pageId: string): Promise<string[]> {
    const phases: string[] = []
    await editor.switchPage(pageId, { onProgress: ({ phase }) => phases.push(phase) })
    return phases
  }
  return { editor, first, second, card, phasesOf }
}

test('a page shown again with nothing changed is shown without preparing it', async () => {
  const { editor, first, second, phasesOf } = twoPages()
  try {
    expect(await phasesOf(second)).toContain('layout')
    expect(await phasesOf(first)).toContain('layout')

    expect(await phasesOf(second)).toEqual([])
    expect(await phasesOf(first)).toEqual([])
    expect(editor.state.currentPageId).toBe(first)
  } finally {
    editor.dispose()
  }
})

test('a page shown again is prepared again once a layer changed, on it or another page', async () => {
  const { editor, first, second, card, phasesOf } = twoPages()
  try {
    await phasesOf(second)
    await phasesOf(first)

    editor.graph.updateNode(card.id, { width: 120 })

    // The sets a page uses live on other pages, so a change anywhere has it read them again.
    expect(await phasesOf(second)).toEqual(['populating-page'])
    expect(await phasesOf(first)).toContain('layout')
  } finally {
    editor.dispose()
  }
})

test('pages prepared ahead are shown at their first visit without preparing them', async () => {
  const { editor, first, second, phasesOf } = twoPages(true)
  const third = editor.graph.addPage('Third').id
  editor.graph.createNode('FRAME', third, { width: 100, height: 50 })
  try {
    expect(await phasesOf(first)).toContain('layout')
    expect(editor.isPreparingAhead()).toBe(true)
    while (editor.isPreparingAhead()) await Bun.sleep(20)

    expect(await phasesOf(third)).toEqual([])
    expect(await phasesOf(second)).toEqual([])
    expect(editor.state.currentPageId).toBe(second)
  } finally {
    editor.dispose()
  }
})

/** An editor that draws a document read from a file, whose pages after the first are unread. */
async function threeUnreadPages() {
  await initCodec()
  const source = new SceneGraph()
  source.createNode('FRAME', source.getPages()[0].id, { width: 100, height: 50 })
  for (const name of ['Second', 'Third'])
    source.createNode('FRAME', source.addPage(name).id, { width: 100, height: 50 })
  const bytes = await exportFigFile(source)
  const backend = openReaderSession(bytes.buffer as ArrayBuffer, 'first-page')
  const graph = deserializeSceneGraph(serializeSceneGraph(backend.graph))
  registerReaderRecovery(graph, bytes.buffer as ArrayBuffer, structuredClone(backend.checkpoint()))
  registerFigPopulationWorker(graph, failingPopulationWorker())
  const editor = createEditor({ graph, loadFont: async () => null, preparePagesAhead: true })
  editor.setCanvasKit(asDouble<CanvasKit>({}), drawingRenderer())
  const dispose = () => {
    editor.dispose()
    releaseFigPopulationWorker(graph)
  }
  return { editor, graph, pages: graph.getPages().map((page) => page.id), dispose }
}

test('pages read ahead from a file are shown at their first visit without preparing them', async () => {
  const { editor, graph, pages, dispose } = await threeUnreadPages()
  const [first, second, third] = pages
  try {
    await editor.switchPage(first)
    while (editor.isPreparingAhead()) await Bun.sleep(20)

    // Reading the third page changed the document after the second was read.
    for (const pageId of [second, third]) {
      const phases: string[] = []
      await editor.switchPage(pageId, { onProgress: ({ phase }) => phases.push(phase) })
      expect(graph.getChildren(pageId)).toHaveLength(1)
      expect(phases).toEqual([])
    }
  } finally {
    dispose()
  }
})

test('idle time draws the pages around the one shown, the nearest first and the next before the previous', async () => {
  const asked: Array<[string, boolean]> = []
  const renderer = drawingRenderer((_renderer, _graph, pageId, _view, _budgetMs, spareOnly) => {
    asked.push([pageId, spareOnly === true])
    return true
  })
  const editor = createEditor({ loadFont: async () => null, preparePagesAhead: true })
  editor.setCanvasKit(asDouble<CanvasKit>({}), renderer)
  const pages = [editor.state.currentPageId]
  for (const name of ['Second', 'Third', 'Fourth', 'Fifth'])
    pages.push(editor.graph.addPage(name).id)
  for (const page of pages) editor.graph.createNode('FRAME', page, { width: 100, height: 50 })
  const [first, second, third, fourth, fifth] = pages
  try {
    await editor.switchPage(third)
    // The canvas that draws the scene holds the tiles drawn ahead.
    Object.assign(renderer, { tracksSceneSettlement: true, pageId: third })
    while (editor.isPreparingAhead()) await Bun.sleep(20)

    // The two neighbours are always drawn; those further off only into tile memory left over.
    // The last slice, with every page prepared, asks for them all.
    expect(asked.slice(-4)).toEqual([
      [fourth, false],
      [second, false],
      [fifth, true],
      [first, true]
    ])
  } finally {
    editor.dispose()
  }
})

test('no page is prepared ahead unless the editor is asked to', async () => {
  const { editor, first, second, phasesOf } = twoPages()
  try {
    await phasesOf(first)

    expect(editor.isPreparingAhead()).toBe(false)
    expect(await phasesOf(second)).toContain('layout')
  } finally {
    editor.dispose()
  }
})

test('an editor disposed while it rests prepares no page', async () => {
  const { editor, first, phasesOf } = twoPages(true)
  await phasesOf(first)

  editor.dispose()

  expect(editor.isPreparingAhead()).toBe(false)
})

for (const [activity, begin] of [
  ['drags a layer', (state: { transforming: boolean }) => (state.transforming = true)],
  ['types in a text', (state: { editingTextId: string | null }) => (state.editingTextId = 'text')]
] as const) {
  test(`no page is prepared ahead while the user ${activity}`, async () => {
    const { editor, first, second, phasesOf } = twoPages(true)
    try {
      await phasesOf(first)
      begin(editor.state)
      await Bun.sleep(500)

      expect(editor.isPreparingAhead()).toBe(true)
      expect(await phasesOf(second)).toContain('layout')
    } finally {
      editor.dispose()
    }
  })
}

test('the rest before a page is prepared ahead starts again at every repaint', async () => {
  const { editor, first, second, phasesOf } = twoPages(true)
  try {
    await phasesOf(first)
    for (let repaint = 0; repaint < 5; repaint++) {
      await Bun.sleep(100)
      editor.requestRepaint()
    }

    expect(await phasesOf(second)).toContain('layout')
  } finally {
    editor.dispose()
  }
})

test('no page is read ahead in a document that already holds many layers', async () => {
  const { editor, graph, pages, dispose } = await threeUnreadPages()
  try {
    Object.defineProperty(graph.nodes, 'size', { get: () => 100_000 })
    await editor.switchPage(pages[0])
    while (editor.isPreparingAhead()) await Bun.sleep(20)

    expect(graph.getChildren(pages[1])).toHaveLength(0)
    expect(graph.getChildren(pages[2])).toHaveLength(0)
  } finally {
    dispose()
  }
})
