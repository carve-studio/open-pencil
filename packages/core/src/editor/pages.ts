import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'
import {
  instanceMainComponent,
  keepUsedMainComponents,
  repairDoubledCopies
} from '@open-pencil/scene-graph/instances'
import type { Color } from '@open-pencil/scene-graph/primitives'

import type { SkiaRenderer } from '#core/canvas/renderer/skia'
import { KEPT_AHEAD_PAGES } from '#core/canvas/renderer/tiles'
import {
  getPageColor,
  setDefaultPageBackground,
  setPageBackgrounds
} from '#core/figma-api/page-backgrounds'
import {
  canUseFigPopulationWorker,
  createFigPopulationWorker
} from '#core/kiwi/fig/population/client'
import {
  isReaderPagePending,
  pendingReaderPageOfNode,
  recoverReaderPage
} from '#core/kiwi/fig/session/document-state'
import { computeAllLayouts } from '#core/layout'
import { fontManager } from '#core/text/font/manager'
import { prepareGraphFonts } from '#core/text/prepare'

import { createPageLayouts } from './pages/layouts'
import { createPageViewportStore } from './pages/viewports'
import type { EditorContext, EditorOptions } from './types'

export interface PageSwitchProgress {
  phase:
    | 'populating-page'
    | 'resolving-fonts'
    | 'resolving-fallbacks'
    | 'layout'
    | 'drawing-shaders'
  detail?: string
  completed?: number
  total?: number
}

export interface PreparePageOptions {
  onProgress?: (progress: PageSwitchProgress) => void
  signal?: AbortSignal
}

export interface PreparedPage {
  pageId: string
  generation: number
}

export type SwitchPageOptions = PreparePageOptions

function throwIfAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted()
}

const MAX_CONCURRENT_FONT_LOADS = 4
/** How long the editor rests before it prepares the next page ahead. */
const PREPARE_AHEAD_REST_MS = 300
/**
 * How many layers the document may hold in memory before no further page is prepared ahead. A
 * page's size is known only once it is read, so the last page prepared can pass this.
 */
const PREPARE_AHEAD_MAX_LAYERS = 100_000
/** How long one slice of drawing a page ahead may hold the main thread. */
const DRAW_AHEAD_SLICE_MS = 8
/** What preparing a page needs drawn once it is laid out, such as its shaders' frames. */
interface PageDrawing {
  drawPageShaderFrames(
    pageId: string,
    options: { signal?: AbortSignal; onProgress?: (progress: PageSwitchProgress) => void }
  ): Promise<void>
}

/**
 * The component sets on other pages that instances on `pageId` show a variant of, nested
 * instances included, and the sets those sets' variants use in turn. Reading a page brings in
 * each such set whole, so its variants can be switched to; they get fonts and layout here
 * rather than their pages, whose other layers the page does not use.
 */
export function componentSetsUsed(graph: SceneGraph, pageId: string): string[] {
  const sets = new Set<string>()
  const pending = [pageId]
  const visit = (id: string): void => {
    for (const childId of graph.getNode(id)?.childIds ?? []) {
      const node = graph.getNode(childId)
      if (!node) continue
      if (node.type === 'INSTANCE') {
        const component = instanceMainComponent(graph, node)
        const set = component?.parentId ? graph.getNode(component.parentId) : undefined
        if (set?.type === 'COMPONENT_SET' && graph.pageOf(set.id) !== pageId && !sets.has(set.id)) {
          sets.add(set.id)
          pending.push(set.id)
        }
      }
      visit(node.id)
    }
  }
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) visit(id)
  return [...sets]
}

export function createPageActions(
  ctx: EditorContext,
  drawing?: PageDrawing,
  options?: Pick<EditorOptions, 'preparePagesAhead'>
) {
  const pageViewportStore = createPageViewportStore(ctx)
  const pageLayouts = createPageLayouts(ctx)
  function syncPageColor() {
    ctx.state.pageColor = getPageColor(ctx.graph.getNode(ctx.state.currentPageId))
  }
  syncPageColor()
  ctx.onEditorEvent('graph:replaced', syncPageColor)
  ctx.onEditorEvent('node:updated', (id, changes) => {
    if (id === ctx.state.currentPageId && changes.source) syncPageColor()
  })
  // Undo or redo can take away the page on screen, as one that brings back pages an edit replaced
  // does: the page the edit was made from opens, where it exists, else the first page.
  ctx.onEditorEvent('history:changed', (change, step) => {
    if (change !== 'undo' && change !== 'redo') return
    if (ctx.graph.getNode(ctx.state.currentPageId)) return
    const madeFrom = step?.changes.flatMap((item) =>
      item.kind === 'document' ? [item.change.pageId] : []
    )
    const target =
      madeFrom?.find((pageId) => ctx.graph.getNode(pageId)?.type === 'CANVAS') ??
      ctx.graph.getPages().at(0)?.id
    if (target) void switchPage(target)
  })
  let populationWorkerInstance: ReturnType<typeof createFigPopulationWorker> | undefined
  let populationWorkerGeneration = 0
  let pageSwitchGeneration = 0
  // Off-screen preparations per document, shared by concurrent callers and kept once they
  // succeed. Later edits lay out their own scope, as they do on the page on screen.
  /** The document's edit count when each page was last prepared whole, its sets included. */
  const preparedAt = new Map<string, number>()
  const offscreenPreparations = new WeakMap<SceneGraph, Map<string, Promise<boolean>>>()

  function populationWorker() {
    if (!canUseFigPopulationWorker(ctx.graph)) return null
    populationWorkerInstance ??= createFigPopulationWorker(ctx.graph)
    return populationWorkerInstance
  }

  // Pages checked for instances holding a layer's copy twice, per document.
  const repairedPages = new WeakMap<SceneGraph, Set<string>>()

  /**
   * Removes the extra copies a document can hold when an instance has two of one layer, once per
   * page: the document cannot be saved with them. The repair is a change to save, not an edit to
   * undo.
   */
  function repairPage(pageId: string): void {
    const graph = ctx.graph
    let repaired = repairedPages.get(graph)
    if (!repaired) {
      repaired = new Set()
      repairedPages.set(graph, repaired)
    }
    if (repaired.has(pageId)) return
    repaired.add(pageId)
    graph.runOutsideEdits(() => repairDoubledCopies(graph, pageId))
  }

  /** `switchGeneration` is null for a lookup, which no page switch can supersede. */
  async function populatePage(
    pageId: string,
    switchGeneration: number | null,
    signal?: AbortSignal
  ): Promise<boolean | null> {
    throwIfAborted(signal)
    // A page the reader has loaded, or one made here, has nothing to load.
    if (!isReaderPagePending(ctx.graph, pageId)) {
      repairPage(pageId)
      return false
    }
    ctx.emitEditorEvent('page:loading', pageId)
    // A load the caller stops waiting for goes on in the worker, whose layers still apply here;
    // the page has loaded once they all have.
    const load = { ended: false, workerLoading: false, abandoned: false }
    const end = () => {
      if (load.ended) return
      load.ended = true
      ctx.emitEditorEvent('page:loaded', pageId)
    }
    try {
      return await loadFromFile(pageId, switchGeneration, signal, load, end)
    } finally {
      load.abandoned = true
      if (!load.workerLoading) end()
    }
  }

  async function loadFromFile(
    pageId: string,
    switchGeneration: number | null,
    signal: AbortSignal | undefined,
    load: { workerLoading: boolean; abandoned: boolean },
    end: () => void
  ): Promise<boolean | null> {
    const worker = populationWorker()
    const workerGeneration = populationWorkerGeneration
    if (worker) load.workerLoading = true
    const workerResult = worker
      ? await worker.populate(pageId, signal, () => {
          load.workerLoading = false
          if (load.abandoned) end()
        })
      : null
    throwIfAborted(signal)
    if (
      workerGeneration !== populationWorkerGeneration ||
      (switchGeneration !== null && switchGeneration !== pageSwitchGeneration)
    ) {
      return null
    }
    if (workerResult === null) {
      worker?.terminate()
      populationWorkerInstance = undefined
    }
    const populated =
      workerResult ??
      (isReaderPagePending(ctx.graph, pageId) && recoverReaderPage(ctx.graph, pageId))
    repairPage(pageId)
    return populated
  }

  /** Loads the fonts the layers under `rootIds` use, with fallbacks for their scripts. */
  async function resolveFonts(
    rootIds: readonly string[],
    pageName: string,
    options: PreparePageOptions
  ): Promise<void> {
    const childIds = rootIds.flatMap((id) => ctx.graph.getChildren(id).map((node) => node.id))
    const generationBefore = fontManager.generation()
    try {
      await prepareGraphFonts(ctx.graph, childIds, {
        loadFont: ctx.loadFont,
        hide: true,
        signal: options.signal,
        concurrency: MAX_CONCURRENT_FONT_LOADS,
        label: pageName,
        onProgress: options.onProgress
      })
    } finally {
      // Pictures, shaped text, and every page's tiles survive a switch that registered no face;
      // text the preparation hid is redrawn when it is unblocked.
      if (fontManager.generation() !== generationBefore) ctx.getRenderer()?.invalidateAllPictures()
    }
  }

  /**
   * Whether `pageId` was prepared with no layer changed anywhere since: it is laid out with its
   * fonts, and so are the sets it uses, so nothing is read or walked again to show it.
   */
  function isPrepared(pageId: string): boolean {
    return (
      !isReaderPagePending(ctx.graph, pageId) &&
      preparedAt.get(pageId) === pageLayouts.editCount() &&
      pageLayouts.isCurrent(pageId)
    )
  }

  /** Reads `page`, loads its fonts and lays it out; false when another switch overtook it. */
  async function layOutPage(
    page: SceneNode,
    generation: number,
    options: PreparePageOptions
  ): Promise<boolean> {
    const pageId = page.id
    options.onProgress?.({ phase: 'populating-page', detail: page.name })
    const populated = await populatePage(pageId, generation, options.signal)
    if (populated === null || generation !== pageSwitchGeneration) return false
    // Switching a variant, in the panel or in preview, needs the rest of its set laid out with
    // its fonts. Reading the page brought each set it uses in whole; those on other pages are
    // laid out here, without the rest of their pages.
    const sets = componentSetsUsed(ctx.graph, pageId)
    // A page unchanged since it was laid out has its fonts: they were prepared before that, and
    // no face has been registered since. Sets from other pages can change apart from it.
    if (sets.length > 0 || !pageLayouts.isCurrent(pageId)) {
      await resolveFonts([pageId, ...sets], page.name, options)
      throwIfAborted(options.signal)
      if (generation !== pageSwitchGeneration) return false
    }
    if (sets.length > 0)
      ctx.graph.applyDerivedLayoutDuring(() => {
        for (const setId of sets) computeAllLayouts(ctx.graph, setId)
      })
    // A page visited before keeps the layout it got then, unless something it depends on changed.
    if ((ctx.getRenderer() || populated) && !pageLayouts.isCurrent(pageId)) {
      options.onProgress?.({ phase: 'layout', detail: page.name })
      ctx.graph.applyDerivedLayoutDuring(() => computeAllLayouts(ctx.graph, pageId))
      pageLayouts.record(pageId)
    }
    throwIfAborted(options.signal)
    if (generation !== pageSwitchGeneration) return false
    preparedAt.set(pageId, pageLayouts.editCount())
    return true
  }

  async function preparePage(
    pageId: string,
    options: PreparePageOptions = {}
  ): Promise<PreparedPage | null> {
    const page = ctx.graph.getNode(pageId)
    if (page?.type !== 'CANVAS') return null
    const generation = ++pageSwitchGeneration
    throwIfAborted(options.signal)

    if (!isPrepared(pageId) && !(await layOutPage(page, generation, options))) return null
    // Frames are drawn at the size layout gives each layer.
    await drawing?.drawPageShaderFrames(pageId, options)
    throwIfAborted(options.signal)
    return generation === pageSwitchGeneration ? { pageId, generation } : null
  }

  /**
   * The pages read ahead and those laid out ahead in this document, so one that failed is left
   * to its own visit.
   */
  const readAhead = new Set<string>()
  const preparedAhead = new Set<string>()
  let aheadTimer: ReturnType<typeof setTimeout> | null = null
  let preparingAhead = false
  /** Pages are prepared ahead from the first page shown until the editor goes. */
  let ahead: 'waiting' | 'on' | 'off' = options?.preparePagesAhead ? 'waiting' : 'off'

  function stopPreparingAhead() {
    ahead = 'off'
    if (aheadTimer) clearTimeout(aheadTimer)
    aheadTimer = null
  }

  /** Prepares the nearest page not prepared yet once the editor has rested, then the next. */
  function prepareAheadSoon() {
    if (aheadTimer) clearTimeout(aheadTimer)
    aheadTimer =
      ahead === 'on' ? setTimeout(() => void prepareNextAhead(), PREPARE_AHEAD_REST_MS) : null
  }

  /** Whether the user is moving the view, dragging a layer, or typing: a layout would stall it. */
  function userIsBusy(): boolean {
    const { navigation, transforming, editingTextId, renamingLabelId } = ctx.state
    return (
      navigation.phase === 'pan' ||
      navigation.phase === 'zoom' ||
      navigation.phase === 'momentum' ||
      transforming ||
      editingTextId !== null ||
      renamingLabelId !== null
    )
  }

  /** Reads `page` and loads its fonts, without laying it out; false when a switch overtook it. */
  async function readPage(page: SceneNode, generation: number): Promise<boolean> {
    const populated = await populatePage(page.id, generation)
    if (populated === null || generation !== pageSwitchGeneration) return false
    await resolveFonts([page.id, ...componentSetsUsed(ctx.graph, page.id)], page.name, {})
    return generation === pageSwitchGeneration
  }

  /** The page nearest the one shown, in the pages panel, among those `wanted`. */
  function nearestPage(wanted: (page: SceneNode) => boolean): SceneNode | undefined {
    const pages = ctx.graph.getPages()
    const shown = pages.findIndex((page) => page.id === ctx.state.currentPageId)
    return pages
      .map((each, index) => ({ each, distance: Math.abs(index - shown) }))
      .filter(({ each }) => wanted(each))
      .toSorted((a, b) => a.distance - b.distance)
      .at(0)?.each
  }

  /**
   * Draws a slice of the tiles the pages around the one shown will open with, once they are
   * prepared: the nearest first, the next before the previous. The two neighbours a reader is
   * likeliest to turn to are always drawn; those further off only into tile memory left over.
   * True while tiles remain to draw.
   */
  function drawNeighboursAhead(): boolean {
    const pages = ctx.graph.getPages()
    const shown = pages.findIndex((page) => page.id === ctx.state.currentPageId)
    // The canvas that draws the scene holds the tiles; one that draws overlays has none.
    const renderer: SkiaRenderer | undefined = Array.from(ctx.getRenderers()).find(
      (each) => each.tracksSceneSettlement && each.pageId === ctx.state.currentPageId
    )
    if (shown === -1 || !renderer) return false
    const around = pages
      .map((page, index) => ({ page, away: index - shown }))
      .filter(({ away }) => away !== 0)
      .toSorted((a, b) => Math.abs(a.away) - Math.abs(b.away) || b.away - a.away)
      .slice(0, KEPT_AHEAD_PAGES)
    for (const { page, away } of around) {
      const viewport = isPrepared(page.id) && pageViewportStore.openingViewport(page.id)
      if (!viewport) continue
      const view = { ...viewport, pageColor: getPageColor(page) }
      const drawn = renderer.tiledScene.ahead.draw(
        renderer,
        ctx.graph,
        page.id,
        view,
        DRAW_AHEAD_SLICE_MS,
        Math.abs(away) > 1
      )
      if (!drawn) return true
    }
    return false
  }

  async function prepareNextAhead(): Promise<void> {
    aheadTimer = null
    if (userIsBusy()) return prepareAheadSoon()
    // Text is sized by a canvas, so pages wait for one.
    if (!ctx.getRenderer()) return
    // The next slice follows at once; a render or an edit meanwhile starts the rest again.
    if (drawNeighboursAhead()) {
      aheadTimer = setTimeout(() => void prepareNextAhead(), 0)
      return
    }
    // Reading a page, or loading a face for it, undoes the preparation of every page before it.
    // So the pages are all read with their fonts first, and laid out once none is left to read.
    const unread =
      ctx.graph.nodes.size < PREPARE_AHEAD_MAX_LAYERS
        ? nearestPage((page) => !readAhead.has(page.id) && isReaderPagePending(ctx.graph, page.id))
        : undefined
    const page =
      unread ??
      nearestPage(
        (each) =>
          !preparedAhead.has(each.id) &&
          !isReaderPagePending(ctx.graph, each.id) &&
          !isPrepared(each.id)
      )
    if (!page) return
    const tried = unread ? readAhead : preparedAhead
    tried.add(page.id)
    preparingAhead = true
    // A switch the user starts advances the generation, and this preparation gives way to it.
    const generation = pageSwitchGeneration
    const prepared = await (
      unread ? readPage(page, generation) : layOutPage(page, generation, {})
    ).catch(() => null)
    preparingAhead = false
    // Overtaken by a switch, it is tried again after the page that switch shows; a page that
    // failed is left to its own visit.
    if (prepared === false) tried.delete(page.id)
    else prepareAheadSoon()
  }

  ctx.onEditorEvent('page:shown', () => {
    if (ahead === 'waiting') ahead = 'on'
    prepareAheadSoon()
  })
  // An edit or a repaint starts the rest again, also once nothing was left to do: it may have
  // dropped the tiles of a page drawn ahead, as an image that finished decoding does.
  ctx.onEditorEvent('render:requested', prepareAheadSoon)
  ctx.onEditorEvent('repaint:requested', prepareAheadSoon)
  ctx.onEditorEvent('graph:replaced', () => {
    readAhead.clear()
    preparedAhead.clear()
    prepareAheadSoon()
  })

  function commitPageSwitch(prepared: PreparedPage): boolean {
    if (prepared.generation !== pageSwitchGeneration) return false
    const page = ctx.graph.getNode(prepared.pageId)
    if (page?.type !== 'CANVAS') return false

    pageViewportStore.saveCurrentPageViewport()
    const previousPageId = ctx.state.currentPageId
    ctx.state.currentPageId = prepared.pageId
    ctx.state.enteredContainerId = null
    ctx.setSelectedIds(new Set())
    pageViewportStore.restorePageViewport(prepared.pageId)
    if (previousPageId !== prepared.pageId) {
      ctx.emitEditorEvent('page:changed', prepared.pageId, previousPageId)
    }
    ctx.emitEditorEvent('page:shown', prepared.pageId)
    ctx.requestRender()
    return true
  }

  /**
   * Loads a page's layers so they can be searched, without fonts, layout, or switching to
   * it — and without superseding a page switch the user has in progress.
   */
  async function loadPageNodes(pageId: string): Promise<void> {
    if (ctx.graph.getNode(pageId)?.type === 'CANVAS') await populatePage(pageId, null)
  }

  /** The page holding a layer not in the document yet because its page has not loaded. */
  function pageHoldingNode(nodeId: string): Promise<string | null> {
    return ctx.graph.getNode(nodeId)
      ? Promise.resolve(null)
      : pendingReaderPageOfNode(ctx.graph, nodeId)
  }

  async function prepareOffscreenPage(graph: SceneGraph, page: SceneNode): Promise<boolean> {
    const populated = await populatePage(page.id, null)
    if (populated === null || graph !== ctx.graph) return false
    await resolveFonts([page.id], page.name, {})
    if (graph !== ctx.graph) return false
    graph.applyDerivedLayoutDuring(() => computeAllLayouts(graph, page.id))
    return true
  }

  /**
   * Loads a page's layers with their fonts and layout, ready to render, without switching to
   * it or superseding a page switch in progress. False when the document was closed or
   * replaced first. The page on screen already was prepared, when it was shown.
   */
  function preparePageNodes(pageId: string): Promise<boolean> {
    const graph = ctx.graph
    const page = graph.getNode(pageId)
    if (page?.type !== 'CANVAS') return Promise.resolve(false)
    if (pageId === ctx.state.currentPageId) return Promise.resolve(true)
    let preparations = offscreenPreparations.get(graph)
    if (!preparations) {
      preparations = new Map()
      offscreenPreparations.set(graph, preparations)
    }
    const pending = preparations.get(pageId)
    if (pending) return pending
    // A failed or superseded preparation is retried by the next caller.
    const forget = () => preparations.delete(pageId)
    const preparation = prepareOffscreenPage(graph, page).then(
      (ready) => {
        if (!ready) forget()
        return ready
      },
      (error: unknown) => {
        forget()
        throw error
      }
    )
    preparations.set(pageId, preparation)
    return preparation
  }

  /**
   * Lays out the page on screen again when what sized its text has changed since, as for a page
   * shown before any canvas could measure text, which preparing it leaves to the canvas.
   */
  function layOutStaleCurrentPage(): void {
    const pageId = ctx.state.currentPageId
    if (ctx.graph.getNode(pageId)?.type !== 'CANVAS' || pageLayouts.isCurrent(pageId)) return
    ctx.graph.applyDerivedLayoutDuring(() => computeAllLayouts(ctx.graph, pageId))
    pageLayouts.record(pageId)
    ctx.requestRender()
  }

  async function switchPage(pageId: string, options: SwitchPageOptions = {}): Promise<void> {
    const prepared = await preparePage(pageId, options)
    if (prepared) commitPageSwitch(prepared)
  }

  /** Opens the page before or after the current one in the pages panel, stopping at the ends. */
  async function switchToAdjacentPage(step: 1 | -1): Promise<void> {
    const pages = ctx.graph.getPages()
    const index = pages.findIndex((page) => page.id === ctx.state.currentPageId)
    const next = index + step
    if (index === -1 || next < 0 || next >= pages.length) return
    await switchPage(pages[next].id)
  }

  function clearPageViewports() {
    populationWorkerGeneration++
    pageSwitchGeneration++
    populationWorkerInstance?.terminate()
    populationWorkerInstance = undefined
    pageViewportStore.clearPageViewports()
  }

  function addPage(name?: string) {
    const pages = ctx.graph.getPages()
    const pageName = name ?? `Page ${pages.length + 1}`
    const page = ctx.graph.addPage(pageName)
    setDefaultPageBackground(ctx.graph, page, ctx.state.theme)
    void switchPage(page.id)
    return page.id
  }

  function deletePage(pageId: string) {
    const pages = ctx.graph.getPages()
    if (pages.length <= 1) return
    const idx = pages.findIndex((p) => p.id === pageId)
    // A main component that instances on other pages use moves to the internal page.
    keepUsedMainComponents(ctx.graph, [pageId])
    ctx.graph.deleteNode(pageId)
    pageViewportStore.deletePageViewport(pageId)
    if (ctx.state.currentPageId === pageId) {
      const newIdx = Math.min(idx, pages.length - 2)
      const remaining = ctx.graph.getPages()
      void switchPage(remaining[newIdx].id)
    }
  }

  function movePage(pageId: string, index: number) {
    const pages = ctx.graph.getPages()
    const currentIndex = pages.findIndex((page) => page.id === pageId)
    if (currentIndex === -1) return

    const nextIndex = Math.max(0, Math.min(index, pages.length - 1))
    if (nextIndex === currentIndex) return

    ctx.graph.insertChildAt(pageId, ctx.graph.rootId, nextIndex)
  }

  function renamePage(pageId: string, name: string) {
    ctx.graph.updateNode(pageId, { name })
  }

  function setPageColor(color: Color) {
    const page = ctx.graph.getNode(ctx.state.currentPageId)
    if (!page) return
    setPageBackgrounds(ctx.graph, page, [
      { type: 'SOLID', color: { ...color }, opacity: 1, visible: true, blendMode: 'NORMAL' }
    ])
    syncPageColor()
    ctx.requestRender()
  }

  /** Advances whenever a page switch starts, so a caller can tell it was overtaken. */
  function pageSwitchCount(): number {
    return pageSwitchGeneration
  }

  /** Whether a page's layers are still in the file it was opened from, not loaded yet. */
  function isPagePending(pageId: string): boolean {
    return isReaderPagePending(ctx.graph, pageId)
  }

  return {
    isPagePending,
    loadPageNodes,
    pageHoldingNode,
    preparePageNodes,
    stopPreparingAhead,
    /** Whether a page is being prepared ahead, or one is about to be. */
    isPreparingAhead: () => preparingAhead || aheadTimer !== null,
    pageSwitchCount,
    preparePage,
    commitPageSwitch,
    switchPage,
    layOutStaleCurrentPage,
    switchToNextPage: () => switchToAdjacentPage(1),
    switchToPreviousPage: () => switchToAdjacentPage(-1),
    addPage,
    deletePage,
    movePage,
    renamePage,
    setPageColor,
    clearPageViewports
  }
}
