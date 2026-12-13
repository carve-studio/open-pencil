import { expect, test } from 'bun:test'

import type { CanvasKit } from '@open-pencil/canvaskit'
import { createEditor } from '@open-pencil/core'
import type { SkiaRenderer } from '@open-pencil/core/canvas'
import { asDouble } from '@open-pencil/test-support/doubles'

/** An editor that draws, with a card on each of two pages, the first of them shown. */
function twoPages(preparePagesAhead = false) {
  const editor = createEditor({ loadFont: async () => null, preparePagesAhead })
  editor.setCanvasKit(
    asDouble<CanvasKit>({}),
    asDouble<SkiaRenderer>({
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
        invalidateStructure: () => undefined
      })
    })
  )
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

test('no page is prepared ahead in a document that already holds many layers', async () => {
  const { editor, first, second, phasesOf } = twoPages(true)
  try {
    Object.defineProperty(editor.graph.nodes, 'size', { get: () => 100_000 })
    await phasesOf(first)
    await Bun.sleep(400)

    expect(editor.isPreparingAhead()).toBe(false)
    expect(await phasesOf(second)).toContain('layout')
  } finally {
    editor.dispose()
  }
})
