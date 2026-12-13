import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'
import type { VisualBounds } from '@open-pencil/scene-graph/geometry'

import {
  changeStaysWithinLayer,
  nodeRequiresAtomicChunk,
  RenderChunkIndex,
  type RenderChunk,
  type RenderChunkPictureCache
} from '#core/canvas/renderer/chunks'

import type { TileImageCache } from './cache'
import {
  applyInvalidations,
  applyStructureChanges,
  type PageTiles,
  type PendingInvalidation,
  type PendingStructureChange
} from './structure'

/** How many pages left behind keep their index and tiles, to show again at once on return. */
const KEPT_PAGES = 4
/** How many pages drawn ahead and not visited yet are kept beside them. */
export const KEPT_AHEAD_PAGES = 8

interface ContentResets {
  pageSwitched: () => void
  tooManyStructureChanges: () => void
}

/**
 * The page the tiles show: its chunk index, the content generation the tiles were built for,
 * and the layer changes recorded since the last frame, applied to the index and the caches
 * built from it when the next frame starts.
 */
export class TilePageContent {
  private chunkIndex: RenderChunkIndex | null = null
  private page: string | null = null
  private contentGeneration = -1
  private pendingInvalidations: PendingInvalidation[] = []
  /** Layers added, removed, moved between parents, or changed in kind since the last frame. */
  private pendingStructure: PendingStructureChange[] = []
  /** When the content last changed, so the background stages wait for a quiet spell. */
  private changedAt = Number.NEGATIVE_INFINITY
  /**
   * Indexes of pages shown before, least recently left first. Their tiles stay in the cache; a
   * change to a layer one of them holds drops it with its tiles, as it is not there to apply.
   */
  private readonly kept = new Map<string, RenderChunkIndex>()
  /** The page whose tiles are being drawn ahead of its visit, kept once they are all drawn. */
  private ahead: { page: string; index: RenderChunkIndex } | null = null
  /**
   * The kept pages that were drawn ahead and not visited since, oldest first. They keep to a
   * limit of their own, so drawing ahead takes no page left behind out of reach.
   */
  private readonly keptAhead = new Set<string>()

  constructor(
    private readonly now: () => number,
    private readonly pictureCache: RenderChunkPictureCache,
    private readonly tileCache: TileImageCache
  ) {}

  /** The page's chunk index, null until a frame builds it. */
  get index(): RenderChunkIndex | null {
    return this.chunkIndex
  }

  indexFor(pageId: string): RenderChunkIndex | null {
    return this.page === pageId ? this.chunkIndex : null
  }

  /** The content generation the index and the tiles reflect. */
  get generation(): number {
    return this.contentGeneration
  }

  /** When a recorded change last reached the index. */
  get lastChangeAt(): number {
    return this.changedAt
  }

  /**
   * Records that `nodeId` changed, with the bounds of the chunks that drew it; a change that
   * moves it between interruptible and atomic chunks reshapes them and counts as structural.
   */
  invalidateNode(nodeId: string, graph?: SceneGraph): void {
    this.forgetKeptPagesHolding(nodeId)
    // An index built later already reflects the change, as for `invalidateStructure`.
    if (!this.chunkIndex) return
    const chunks = this.chunkIndex.getChunksDependingOnNode(nodeId)
    const owningChunks = this.chunkIndex.getChunksForNode(nodeId)
    const node = graph?.getNode(nodeId)
    if (
      graph &&
      node &&
      owningChunks.some((chunk) => chunk.interruptible === nodeRequiresAtomicChunk(graph, node))
    ) {
      this.invalidateStructure(nodeId, node.parentId)
      return
    }
    const drawn = graph && node ? this.drawnLayerBounds(graph, node, chunks) : undefined
    this.pendingInvalidations.push({
      nodeId,
      previousBounds:
        drawn ?? chunks.map(({ minX, minY, maxX, maxY }) => ({ minX, minY, maxX, maxY })),
      layerOnly: drawn !== undefined
    })
  }

  /**
   * Where the tiles show `node`, when it lies inside one subtree chunk whose picture recorded it
   * and its change draws only where it does: its bounds, or none when it drew nothing. Undefined
   * otherwise, and the whole chunk is drawn again.
   */
  private drawnLayerBounds(
    graph: SceneGraph,
    node: SceneNode,
    chunks: readonly RenderChunk[]
  ): VisualBounds[] | undefined {
    const chunk = chunks.length === 1 ? chunks.at(0) : undefined
    if (chunk?.kind !== 'subtree') return undefined
    if (!changeStaysWithinLayer(graph, node, chunk.nodeId)) return undefined
    const drawn = this.pictureCache.drawnBounds(chunk.id, node.id)
    if (drawn === undefined) return undefined
    return drawn ? [drawn] : []
  }

  /** Records that `nodeId` was added, removed, or moved under another parent. */
  invalidateStructure(nodeId: string, parentId?: string | null): void {
    this.forgetKeptPagesHolding(nodeId)
    if (parentId) this.forgetKeptPagesHolding(parentId)
    if (!this.chunkIndex) return
    this.pendingStructure.push({ nodeId, parentId: parentId ?? null })
  }

  /** Whether changes recorded since the last frame still await it. */
  hasPendingWork(): boolean {
    return (
      this.pendingInvalidations.length > 0 ||
      this.pendingStructure.length > 0 ||
      this.pictureCache.hasOutgrown()
    )
  }

  /**
   * Brings the index up to the frame: applies the recorded changes to the page it was built
   * for, and builds it for `pageId` when there is none. Each reset drops every tile: when the
   * page changed, or when its structure changed too much to apply a subtree at a time.
   */
  sync(
    graph: SceneGraph,
    pageId: string | null,
    contentGeneration: number,
    resets: ContentResets
  ): void {
    // Node changes arrive through invalidateNode() and structural ones through
    // invalidateStructure(), so a new content generation on its own is a redraw request (every
    // requestRender() bumps it) and the rendered tiles stay valid. Invalidations also arrive
    // without a new generation, as when an image preview decodes.
    // A chunk whose texts, once drawn, outgrew the bounds estimated for them builds its subtree
    // again from their ink.
    for (const { nodeId } of this.pictureCache.takeOutgrown()) {
      this.invalidateStructure(nodeId, graph.getNode(nodeId)?.parentId)
    }
    if (this.chunkIndex && this.page === pageId && this.pendingStructure.length > 0) {
      this.applyPendingStructure(graph, contentGeneration, resets.tooManyStructureChanges)
    }
    if (
      this.chunkIndex &&
      this.page === pageId &&
      (this.contentGeneration !== contentGeneration || this.pendingInvalidations.length > 0)
    ) {
      this.applyPendingInvalidations(graph, contentGeneration)
    }
    if (this.chunkIndex && this.page !== pageId) {
      this.leavePage(pageId)
      resets.pageSwitched()
    }
    // Without an index nothing can be shown, so a page that arrives mid-gesture builds its index
    // at once; its tiles then fill in under the moving budget rather than after the gesture.
    if (this.chunkIndex === null && pageId) {
      if (!this.returnTo(pageId, contentGeneration))
        this.ensureIndex(graph, pageId, contentGeneration)
    }
  }

  /**
   * The index to draw `pageId` from ahead of its visit: the one kept for it, or one built for
   * it now, which replaces the one built for another page with the tiles drawn from that.
   */
  indexAhead(graph: SceneGraph, pageId: string): RenderChunkIndex {
    const kept = this.kept.get(pageId)
    if (kept) return kept
    if (this.ahead?.page !== pageId) {
      if (this.ahead) this.forget(this.ahead.page, this.ahead.index)
      this.ahead = { page: pageId, index: RenderChunkIndex.build(graph, pageId).index }
    }
    return this.ahead.index
  }

  /** Keeps the page drawn ahead, its tiles drawn, as a page left behind is kept. */
  keepAhead(pageId: string): void {
    // A page asked for again stays the latest kept, so the pages no longer asked for go first.
    if (this.keptAhead.delete(pageId)) this.keptAhead.add(pageId)
    if (this.ahead?.page !== pageId) return
    this.kept.set(pageId, this.ahead.index)
    this.ahead = null
    this.keptAhead.add(pageId)
    for (const oldest of this.keptAhead) {
      if (this.keptAhead.size <= KEPT_AHEAD_PAGES) break
      this.forgetPage(oldest)
    }
  }

  /** Whether `pageId` is kept with its tiles, left behind or drawn ahead. */
  keeps(pageId: string): boolean {
    return this.kept.has(pageId)
  }

  /** Drops what is kept of `pageId`, a page not on screen: its index and its tiles. */
  forgetPage(pageId: string): void {
    const index = this.kept.get(pageId) ?? (this.ahead?.page === pageId ? this.ahead.index : null)
    if (index) this.forget(pageId, index)
  }

  /** Drops the index, the kept pages, and every recorded change. */
  reset(): void {
    this.ahead?.index.dispose()
    this.ahead = null
    for (const index of this.kept.values()) index.dispose()
    this.kept.clear()
    this.keptAhead.clear()
    this.chunkIndex?.dispose()
    this.chunkIndex = null
    this.page = null
    this.contentGeneration = -1
    this.changedAt = Number.NEGATIVE_INFINITY
    this.pendingInvalidations = []
    this.pendingStructure = []
  }

  /**
   * Keeps the page being left, with its tiles, unless changes recorded for it never reached its
   * index; the least recently left page past the limit goes, but not the page shown next.
   */
  private leavePage(next: string | null): void {
    const index = this.chunkIndex
    const page = this.page
    this.chunkIndex = null
    this.page = null
    if (!index || !page) return
    if (this.hasPendingWork()) {
      index.dispose()
      this.tileCache.dropPage(page)
    } else {
      this.kept.set(page, index)
    }
    this.pendingInvalidations = []
    this.pendingStructure = []
    const spared = (kept: string) => kept === next || this.keptAhead.has(kept)
    let left = Array.from(this.kept.keys()).filter((kept) => !spared(kept)).length
    for (const [oldest, oldestIndex] of this.kept) {
      if (left <= KEPT_PAGES) break
      if (spared(oldest)) continue
      this.forget(oldest, oldestIndex)
      left--
    }
  }

  /**
   * Shows a kept page again: its index as it was, its tiles current but the outdated ones. A
   * page still being drawn ahead is shown the same way, with the tiles drawn so far.
   */
  private returnTo(pageId: string, contentGeneration: number): boolean {
    const index = this.kept.get(pageId) ?? (this.ahead?.page === pageId ? this.ahead.index : null)
    if (!index) return false
    this.kept.delete(pageId)
    this.keptAhead.delete(pageId)
    if (this.ahead?.page === pageId) this.ahead = null
    this.chunkIndex = index
    this.page = pageId
    this.contentGeneration = contentGeneration
    this.tileCache.refreshPage(pageId, contentGeneration)
    return true
  }

  private forgetKeptPagesHolding(nodeId: string): void {
    const pages = this.ahead
      ? [...this.kept, [this.ahead.page, this.ahead.index] as const]
      : this.kept
    for (const [page, index] of pages) {
      if (page === nodeId || index.getChunksDependingOnNode(nodeId).length > 0) {
        this.forget(page, index)
      }
    }
  }

  private forget(page: string, index: RenderChunkIndex): void {
    if (this.ahead?.index === index) this.ahead = null
    this.kept.delete(page)
    this.keptAhead.delete(page)
    index.dispose()
    this.tileCache.dropPage(page)
  }

  private applyPendingInvalidations(graph: SceneGraph, contentGeneration: number): void {
    const page = this.pageTiles()
    if (!page) return
    applyInvalidations(page, graph, this.pendingInvalidations, contentGeneration)
    if (this.pendingInvalidations.length > 0) this.changedAt = this.now()
    this.pendingInvalidations = []
    this.contentGeneration = contentGeneration
  }

  private applyPendingStructure(
    graph: SceneGraph,
    contentGeneration: number,
    invalidate: () => void
  ): void {
    const page = this.pageTiles()
    if (!page) return
    if (!applyStructureChanges(page, graph, this.pendingStructure, contentGeneration)) {
      invalidate()
      return
    }
    this.pendingStructure = []
    this.contentGeneration = contentGeneration
    this.changedAt = this.now()
  }

  private pageTiles(): PageTiles | null {
    if (!this.chunkIndex || !this.page) return null
    return {
      index: this.chunkIndex,
      pageId: this.page,
      pictureCache: this.pictureCache,
      tileCache: this.tileCache
    }
  }

  private ensureIndex(graph: SceneGraph, pageId: string | null, contentGeneration: number): void {
    if (this.chunkIndex && this.page === pageId && this.contentGeneration === contentGeneration) {
      return
    }
    this.chunkIndex?.dispose()
    this.pictureCache.clear()
    this.tileCache.markStale(contentGeneration)
    this.page = pageId
    this.contentGeneration = contentGeneration
    // A fresh index already reflects every change recorded before it was built.
    this.pendingInvalidations = []
    this.chunkIndex = pageId ? RenderChunkIndex.build(graph, pageId).index : null
  }
}
