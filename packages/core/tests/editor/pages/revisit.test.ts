import { expect, test } from 'bun:test'

import type { CanvasKit } from '@open-pencil/canvaskit'
import { createEditor } from '@open-pencil/core'
import type { SkiaRenderer } from '@open-pencil/core/canvas'
import { asDouble } from '@open-pencil/test-support/doubles'

/** An editor that draws, with a card on each of two pages, the first of them shown. */
function twoPages() {
  const editor = createEditor({ loadFont: async () => null })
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
