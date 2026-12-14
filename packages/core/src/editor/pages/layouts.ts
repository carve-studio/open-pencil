import { DEFAULT_FONT_FAMILY } from '#core/constants'
import type { EditorContext } from '#core/editor/types'
import { getTextMeasurer, type TextMeasurer } from '#core/layout/text/measurement'
import { fontManager } from '#core/text/font/manager'
import {
  collectFontRequirements,
  collectGraphNodes,
  collectNodeFontFaceRefs
} from '#core/text/requirements/collect'
import { missingGraphFontScripts } from '#core/text/requirements/resolved'

/** What sized a page's text when it was laid out. */
interface TextBasis {
  fontGeneration: number
  measurer: TextMeasurer | null
  /**
   * The families a new face of which would size the page's text anew: those of the faces it names
   * that were not loaded, with the default family they drew in; null for any family, when a
   * script in its text had no font. Text whose faces are all loaded is sized by those alone.
   */
  awaited: ReadonlySet<string> | null
}

/**
 * Which pages are laid out as they are now, so switching back to one does not lay it out again.
 * A page needs layout again once a layer on it changes, other than by layout itself, or once
 * the fonts or text measurer that size its text change. A face registered while its own faces were
 * all loaded leaves it laid out: preparing one page loads that page's fonts, and would otherwise
 * undo every page prepared before it. Layout reads variables only through the layers
 * they are bound to, whose updates count as changes.
 */
export function createPageLayouts(ctx: Pick<EditorContext, 'graph' | 'onEditorEvent'>) {
  const laidOut = new Map<string, TextBasis>()
  let edits = 0

  function changed(nodeId: string | null | undefined) {
    if (!nodeId || ctx.graph.isApplyingLayout) return
    edits++
    const pageId = ctx.graph.pageOf(nodeId)
    if (pageId) laidOut.delete(pageId)
  }

  ctx.onEditorEvent('node:created', (node) => changed(node.id))
  ctx.onEditorEvent('node:updated', (id) => changed(id))
  ctx.onEditorEvent('node:deleted', (_id, parentId) => changed(parentId))
  ctx.onEditorEvent('node:reparented', (_id, oldParentId, newParentId) => {
    changed(oldParentId)
    changed(newParentId)
  })
  ctx.onEditorEvent('node:reordered', (_id, parentId, _index, previousParentId) => {
    changed(parentId)
    changed(previousParentId)
  })
  ctx.onEditorEvent('graph:replaced', () => {
    edits++
    laidOut.clear()
  })

  /** Whether `pageId` is laid out as its layers, fonts and text measurer are now. */
  function isCurrent(pageId: string): boolean {
    const last = laidOut.get(pageId)
    if (!last || last.measurer !== getTextMeasurer()) return false
    const generation = fontManager.generation()
    if (last.fontGeneration === generation) return true
    const registered = fontManager.familiesRegisteredSince(last.fontGeneration)
    const awaited = last.awaited
    if (!registered || !awaited || [...registered].some((family) => awaited.has(family)))
      return false
    last.fontGeneration = generation
    return true
  }

  /** Call once `pageId` has been laid out. */
  function record(pageId: string) {
    const nodes = collectGraphNodes(ctx.graph, [pageId])
    const unloaded = nodes
      .flatMap(collectNodeFontFaceRefs)
      .filter((face) => !fontManager.isStyleLoaded(face.family, face.style))
    const awaited = new Set(unloaded.map((face) => face.family))
    if (awaited.size > 0) awaited.add(DEFAULT_FONT_FAMILY)
    const lacksScript = missingGraphFontScripts(collectFontRequirements(nodes)).length > 0
    laidOut.set(pageId, {
      fontGeneration: fontManager.generation(),
      measurer: getTextMeasurer(),
      awaited: lacksScript ? null : awaited
    })
  }

  /**
   * Advances with every change to a layer anywhere in the document, other than by layout, so
   * what was read from other pages, as the component sets a page uses, can be kept until then.
   */
  function editCount(): number {
    return edits
  }

  return { isCurrent, record, editCount }
}
