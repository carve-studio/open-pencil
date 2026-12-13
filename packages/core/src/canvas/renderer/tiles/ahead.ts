import type { SceneGraph } from '@open-pencil/scene-graph'
import type { Color } from '@open-pencil/scene-graph/primitives'

import { type RenderChunkIndex, RenderChunkPictureCache } from '#core/canvas/renderer/chunks'
import type { SkiaRenderer } from '#core/canvas/renderer/skia'
import type { ViewportTransform } from '#core/geometry/types'

import type { TileImageCache } from './cache'
import type { TilePageContent } from './content'
import { exactTileLevel, tileKeysForWorldBounds } from './geometry'
import { recordTilePictures, renderTile, type TileRecordingProgress } from './render'
import type { TileSurfacePool } from './surface-pool'

/** The view a page will open with, and the colour its tiles are painted on. */
export interface PageOpeningView extends ViewportTransform {
  pageColor: Color
}

/**
 * Draws the tiles a page will open with while another page is on screen, so its visit finds
 * them as a return to a page left behind does. A page is drawn a slice at a time, from pictures
 * of its own that go once its tiles are drawn, and is then kept as a page left behind is.
 */
export class TilesAhead {
  private readonly pictures = new RenderChunkPictureCache()
  private readonly progress: TileRecordingProgress = new WeakMap()
  /** The index the pictures were recorded from. */
  private recordedFrom: RenderChunkIndex | null = null
  /** Pages whose text outgrew the bounds estimated for it: their visit measures and draws them. */
  private readonly leftToVisit = new Set<string>()

  constructor(
    private readonly content: TilePageContent,
    private readonly tileCache: TileImageCache,
    private readonly surfacePool: TileSurfacePool,
    private readonly now: () => number
  ) {}

  /**
   * Draws the tiles `view` shows of `pageId` for about `budgetMs`. True once nothing is left to
   * draw ahead: the tiles are all there, the page is on screen or cannot be drawn ahead, or the
   * cache has no room for more. With `spareOnly` a tile is drawn only where none is evicted for it.
   */
  draw(
    renderer: SkiaRenderer,
    graph: SceneGraph,
    pageId: string,
    view: PageOpeningView,
    budgetMs: number,
    spareOnly = false
  ): boolean {
    if (renderer.pageId === pageId || this.leftToVisit.has(pageId) || !graph.getNode(pageId)) {
      return true
    }
    const deadline = this.now() + budgetMs
    const level = exactTileLevel(view.zoom * renderer.dpr)
    const viewport = {
      minX: -view.panX / view.zoom,
      minY: -view.panY / view.zoom,
      maxX: (-view.panX + renderer.viewportWidth) / view.zoom,
      maxY: (-view.panY + renderer.viewportHeight) / view.zoom
    }
    const keys = [...tileKeysForWorldBounds(pageId, level, viewport)]
    // A page further off is drawn into room left over: the two neighbours of the page shown
    // next still fit after it, so drawing those evicts no tile that a return would show.
    const reserve = spareOnly ? 2 * keys.length + 1 : 0
    if (!this.tileCache.hasRoom(reserve) && !this.content.keeps(pageId)) return true
    const index = this.content.indexAhead(graph, pageId)
    // A tile is painted on its page's colour, which the renderer holds for the page on screen.
    const shownColor = renderer.pageColor
    renderer.pageColor = view.pageColor
    try {
      for (const key of keys) {
        const cached = this.tileCache.getIfPresent(key)
        if (cached && !cached.outdated) continue
        if (spareOnly && !this.tileCache.hasRoom(reserve)) break
        // A page with its tiles all drawn records nothing, so it leaves what another page has
        // recorded so far: asked first in every slice, it would otherwise undo that each time.
        if (index !== this.recordedFrom) this.pictures.clear()
        this.recordedFrom = index
        const budget = { now: this.now, remainingMs: Math.max(0, deadline - this.now()) }
        const recorded = recordTilePictures(
          renderer,
          graph,
          index,
          this.pictures,
          this.progress,
          key,
          budget,
          () => undefined
        )
        if (this.pictures.hasOutgrown()) return this.leaveToVisit(pageId)
        if (!recorded) return false
        const tile = renderTile(renderer, graph, index, key, this.pictures, this.surfacePool)
        if (!tile || !this.tileCache.install(tile, this.content.generation)) break
        if (this.now() >= deadline) return false
      }
    } finally {
      renderer.pageColor = shownColor
    }
    this.content.keepAhead(pageId)
    if (index === this.recordedFrom) this.forgetPictures()
    return true
  }

  /**
   * Gives up drawing `pageId` ahead: a text set to draw it reaches past the bounds estimated
   * for its chunk, which only the page's own frames build again from its ink.
   */
  private leaveToVisit(pageId: string): true {
    for (const chunk of this.pictures.takeOutgrown()) chunk.estimated = true
    this.leftToVisit.add(pageId)
    this.content.forgetPage(pageId)
    this.forgetPictures()
    return true
  }

  private forgetPictures(): void {
    this.pictures.clear()
    this.recordedFrom = null
  }
}
