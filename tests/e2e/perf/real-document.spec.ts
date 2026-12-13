import { test } from '#tests/e2e/fixtures'
import { CanvasHelper } from '#tests/helpers/canvas'

const FIXTURE = process.env.OPENPENCIL_PERF_FIG ?? '/tests/fixtures/material3.fig'

test('switching between the pages of a real document', async ({ page }) => {
  test.setTimeout(600_000)
  const ahead = Boolean(process.env.OPENPENCIL_PERF_AHEAD)
  await page.goto(`/?test&no-chrome&no-rulers${ahead ? '&prepare-ahead' : ''}`)
  const canvas = new CanvasHelper(page)
  await canvas.waitForInit()
  await page.evaluate((path) => window.openPencil?.openFile?.(path), FIXTURE)
  await canvas.waitForRender()

  // With pages prepared ahead, the visits are timed once every page is, and so is the wait.
  const idle = ahead
    ? await page.evaluate(async () => {
        const store = window.openPencil?.getStore?.()
        if (!store) throw new Error('OpenPencil store not initialized')
        const startedAt = performance.now()
        let longestFrameMs = 0
        let last = startedAt
        while (store.isPreparingAhead()) {
          const now = await new Promise<number>(requestAnimationFrame)
          longestFrameMs = Math.max(longestFrameMs, now - last)
          last = now
          if (now - startedAt > 120_000) break
        }
        return { preparedAheadMs: performance.now() - startedAt, longestFrameMs }
      })
    : null
  const profiling = process.env.OPENPENCIL_PERF_PROFILE
  const cdp = profiling ? await page.context().newCDPSession(page) : null
  if (cdp) {
    await cdp.send('Profiler.enable')
    await cdp.send('Profiler.setSamplingInterval', { interval: 200 })
  }
  const profile = cdp
    ? new Promise<unknown>((resolve) => {
        cdp.on('Profiler.consoleProfileFinished', ({ profile }) => resolve(profile))
      })
    : null
  // OPENPENCIL_PERF_PROFILE_PASS=cold profiles the first visits instead of the heavy-page turns.
  const profileCold = process.env.OPENPENCIL_PERF_PROFILE_PASS === 'cold'
  // OPENPENCIL_PERF_REST=1 rests on each page, as a reader does, until nothing is done ahead.
  const rests = ahead && Boolean(process.env.OPENPENCIL_PERF_REST)
  // OPENPENCIL_PERF_ORDER=jump visits the pages out of order, as a reader looking for one does.
  const jumps = process.env.OPENPENCIL_PERF_ORDER === 'jump'
  const result = await page.evaluate(
    async ({ profileCold, rests, jumps }) => {
      const found = window.openPencil?.getStore?.()
      if (!found) throw new Error('OpenPencil store not initialized')
      const store = found
      const renderer = store.canvasRenderers.find((each) => each.tracksSceneSettlement)
      if (!renderer) throw new Error('OpenPencil scene renderer not initialized')
      const frame = () => new Promise<number>(requestAnimationFrame)
      const idle = () =>
        !renderer.tiledScenePending &&
        !renderer.tiledSceneBackgroundPending &&
        !renderer.tiledScene.hasPendingWork()
      async function settle() {
        await frame()
        for (let count = 0; count < 600; count++) {
          await frame()
          if (idle()) break
        }
      }
      async function timeSwitch(id: string) {
        const startedAt = performance.now()
        const phases: string[] = []
        await store.switchPage(id, { onProgress: (progress) => phases.push(progress.phase) })
        const switchMs = performance.now() - startedAt
        await frame()
        const frameMs = performance.now() - startedAt
        await settle()
        const settledMs = performance.now() - startedAt
        if (rests) while (store.isPreparingAhead()) await frame()
        return { startedAt, switchMs, frameMs, settledMs, phases }
      }
      const inOrder = store.graph.getPages().map((each) => each.id)
      // Jumping skips pages, by a stride that shares no factor with their number, so every
      // page is visited once and none right after its neighbour.
      const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))
      let stride = jumps ? 3 : 1
      while (gcd(stride, inOrder.length) !== 1) stride++
      const ids = inOrder.map((_, index) => inOrder[(index * stride) % inOrder.length])
      const passes: Array<Array<Awaited<ReturnType<typeof timeSwitch>>>> = []
      let profiledFrom = 0
      for (let pass = 0; pass < 3; pass++) {
        const timings = []
        if (pass === 0) profiledFrom = performance.now()
        if (pass === 0 && profileCold) console.profile('cold')
        for (const id of ids) timings.push(await timeSwitch(id))
        if (pass === 0 && profileCold) console.profileEnd('cold')
        passes.push(timings)
      }
      // The three pages that took longest to show first, visited in turn as a reader would.
      const heavy = ids
        .map((id, index) => ({ id, ms: passes[0][index].switchMs }))
        .toSorted((a, b) => b.ms - a.ms)
        .slice(0, 3)
      for (const { id } of heavy) await timeSwitch(id)
      const trio = []
      if (!profileCold) console.profile('trio')
      for (let round = 0; round < 5; round++)
        for (const { id } of heavy) trio.push(await timeSwitch(id))
      if (!profileCold) console.profileEnd('trio')
      return { passes, trio, layers: store.graph.nodes.size, profiledFrom }
    },
    { profileCold, rests, jumps }
  )
  if (profile && profiling) {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(profiling, JSON.stringify(await profile))
    // When each first visit ran, in milliseconds from the start of the cold profile, so its
    // samples can be told from those of the settling between visits.
    const windows = result.passes[0].map((each) => ({
      from: each.startedAt - result.profiledFrom,
      to: each.startedAt - result.profiledFrom + each.switchMs
    }))
    if (profileCold) await writeFile(`${profiling}.windows.json`, JSON.stringify(windows))
  }
  const round = (value: number) => Math.round(value * 10) / 10
  const sum = (values: number[]) => round(values.reduce((total, each) => total + each, 0))
  const max = (values: number[]) => round(values.reduce((most, each) => Math.max(most, each), 0))
  const median = (values: number[]) => round(values.toSorted((a, b) => a - b)[values.length >> 1])
  console.log(
    JSON.stringify({
      pages: result.passes[0].length,
      layers: result.layers,
      ...(idle && {
        preparedAheadMs: round(idle.preparedAheadMs),
        aheadLongestFrameMs: round(idle.longestFrameMs)
      }),
      coldSwitchMaxMs: max(result.passes[0].map((each) => each.switchMs)),
      coldSwitchTotalMs: sum(result.passes[0].map((each) => each.switchMs)),
      coldPhases: result.passes[0].filter((each) => each.phases.length > 0).length,
      coldSettledMaxMs: max(result.passes[0].map((each) => each.settledMs)),
      coldSettledTotalMs: sum(result.passes[0].map((each) => each.settledMs)),
      secondSwitchTotalMs: sum(result.passes[1].map((each) => each.switchMs)),
      thirdSwitchTotalMs: sum(result.passes[2].map((each) => each.switchMs)),
      thirdSwitchMaxMs: max(result.passes[2].map((each) => each.switchMs)),
      thirdPhases: result.passes[2].filter((each) => each.phases.length > 0).length,
      trioSwitchMedianMs: median(result.trio.map((each) => each.switchMs)),
      trioFrameMedianMs: median(result.trio.map((each) => each.frameMs)),
      trioSettledMedianMs: median(result.trio.map((each) => each.settledMs)),
      trioSettledMaxMs: max(result.trio.map((each) => each.settledMs))
    })
  )
})
