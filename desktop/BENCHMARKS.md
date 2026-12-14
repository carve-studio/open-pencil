# Desktop shell benchmarks

Measured on 2026-12-13 and 2026-12-14 to choose the macOS shell. The app now runs on Tauri 3 with
the Chromium (CEF) runtime. The numbers for the shells that were dropped are kept here.

## Setup

- MacBook Pro M4 Pro, 24 GB, macOS 27.0.
- Production web build, full interface, window 1280x800 at 2x.
- `orbit-local.fig`: 10 pages, 72,754 layers. Local only, not in the repository.
- `material3.fig`: 33 pages.
- One scenario runs unchanged in every engine: start, open, prepare pages ahead, visit every page
  three times, pan 240 frames, zoom 240 frames.
- "Out of order" visits pages in a fixed shuffled order. "In order" visits them first to last.
- The first day ran on a 60 Hz external display, the second on the 120 Hz built-in display. Frame
  times from different days do not compare.
- All times are milliseconds. A range is the spread of repeated runs. A single value is one run.

## Day 1, 60 Hz: WKWebView against Chrome

`orbit-local.fig`, out of order, before any fix.

| Scenario | Tauri 2, WKWebView | Chrome 159 |
|---|---|---|
| Start to first frame | 1672 (2568 on first launch) | 609-651 |
| Open document | 2887-3570 | 835-1018 |
| Pages prepared ahead | 20,200-35,900 | 16,300-21,400 |
| First visits, all pages | 7317-8161 | 2853-2882 |
| Slowest first visit | 2912-5352 | 1408-1502 |
| First visits in order | 5016 | 1154 |
| Revisits, all pages | 434-518 | 303-412 |
| Pan p95 frame | 18-19 | 16.8-18 |
| Zoom p95 frame | 24-26 | 17.3-18.5 |

WKWebView was slower than Chrome in start (2.6x), open (3.5x), first visits (2.7x) and zoom. Pan
and revisits were close. WKWebView was not measured on `material3.fig`, and not again after the
fixes below.

WKWebView draws no frames and opens no document while the screen is locked. Chrome and CEF keep
drawing with renderer backgrounding switched off.

## Fix 1: minimap thumbnails wait for the shown page (`f84fc1c41`)

Chrome 159, 60 Hz, first-visit frames.

| Run | Before | After |
|---|---|---|
| `orbit-local.fig` out of order, total | 3312 | 545 |
| `orbit-local.fig` out of order, slowest | 1470 | 173 |
| `orbit-local.fig` in order, total | 3140 | 462 |
| `material3.fig` out of order, total | 2523 | 1206 |

With the minimap off, first visits took 345 in total and 117 at most.

## Day 1, 60 Hz: Electron 45.7.0 (dropped)

`orbit-local.fig`, out of order, after fix 1.

| Scenario | Electron | Chrome 159 |
|---|---|---|
| Start to first frame | 463-619 | 609-651 |
| Open document | 862-900 | 835-1018 |
| Pages prepared ahead | 16,700-17,100 | 16,300-21,400 |
| First-visit frames, total | 549-562 | 545 |
| First-visit frames, slowest | 183 | 173 |
| Revisits, all pages | 308-316 | 303-412 |
| Pan p95 frame | 17 | 16.8-18 |
| Zoom p95 frame | 17 | 17.3-18.5 |

Electron matched Chrome within about 7%. It was dropped because it had none of the Rust backend:
menu, credential store, MCP and agent hosts, updater, file associations.

### Chromium flags, all reverted

Each flag was measured against the same build in the same hour, in the Electron shell.

| Flag | Result |
|---|---|
| `--js-flags=--no-wasm-lazy-compilation` | Within noise |
| `--js-flags=--max-semi-space-size=64` | Open 885, ahead 16,816, first visits 544. Within noise |
| `--enable-zero-copy` | Open 911, ahead 16,933, first visits 550. Within noise |
| `--enable-features=SkiaGraphite` | Open 916, ahead 17,137, first visits 556. One of two runs failed to open |
| `--js-flags=--no-wasm-dynamic-tiering` | Zoom p95 33. Worse |
| `--use-angle=gl` | The document never opens |

Lending the canvas's image previews to the minimap thumbnails was also reverted: 0 of 80 cache
hits, 4425 to 4238 for all thumbnails.

## Fix 2: prepared pages stay laid out when another page's fonts load (`9e26a3b8b`)

Tauri 3 with CEF, 120 Hz, `orbit-local.fig` out of order. The desktop app reads fonts from the
system, so each page prepared ahead used to undo every page prepared before it. A browser build
without local fonts does not show this.

| First-visit frames | Before (2 runs) | After (3 runs) |
|---|---|---|
| Total | 1752-1937 | 378-418 |
| Slowest page | 930-1078 | 111-123 |

## Day 2, 120 Hz: Tauri 3 with CEF 156 against Electron

After both fixes, one run each, in the same hour.

| Run | Measure | Tauri 3, CEF | Electron |
|---|---|---|---|
| `orbit-local.fig` out of order | Open | 964 | 999 |
| | Pages prepared ahead | 17,916 | 17,676 |
| | First-visit frames, total | 414 | 392 |
| | First-visit frames, slowest | 116 | 120 |
| | Longest hitch after a page shows | 1475 | 1459 |
| | Revisits, all pages | 269 | 257 |
| | Pan p95 frame | 8.8 | 8.7 |
| | Zoom p95 frame | 25 | 25 |
| `orbit-local.fig` in order | Open | 2069 | 1194 |
| | First-visit frames, total | 643 | 398 |
| | Revisits, all pages | 797 | 253 |
| `material3.fig` out of order | Open | 2719 | 2130 |
| | Pages prepared ahead | 164,545 | 37,131 |
| | First-visit frames, total | 1484 | 957 |
| | Revisits, all pages | 880 | 750 |
| | Zoom p95 frame | 17.6 | 17.7 |

CEF matched Electron in one run and was slower in two. Each is a single run, so the size of the
gap is not established. No run showed CEF faster.

CEF start to first frame read 1201-1292 where the page's own first paint was available. Electron
read 396-689. The driver attaches late to CEF, so the CEF value is less certain.

## Against the starting point

`orbit-local.fig`, out of order. The displays differ, so only the times that do not depend on the
refresh rate are compared.

| Scenario | Tauri 2, WKWebView, before | Tauri 3, CEF, after |
|---|---|---|
| Start to first frame | 1672 | 1201-1292 |
| Open document | 2887-3570 | 962-1004 |
| First visits, all pages | 7317-8161 | 345-361 |
| Slowest first visit | 2912-5352 | 100-114 |
| Revisits, all pages | 434-518 | 263-278 |

## Still slow

- One hitch of 1.3 to 1.5 s after a page shows on `orbit-local.fig`. The heaviest minimap
  thumbnail causes it. About 60% of thumbnail time is image decoding.
- Preparing pages ahead takes about 17 s on `orbit-local.fig`, with a longest frame of 0.5 s.
  On `material3.fig` in CEF one run took 165 s.
- Zoom p95 is 25 on a 120 Hz display, three frames per step.
- CanvasKit is prebuilt, so its SIMD and thread settings were not changed.

## Known gaps of the CEF runtime (3.0.0-alpha.8)

- A second command-line launch with a file path is dropped. Opening a file in Finder works.
- One IPC call is rejected during the first page load with "Origin header is not a valid URL".
  A reload shows none.
- A launch without `OPENPENCIL_DEBUGGING_PORT` leaves the profile refusing the debugging port.
  Deleting `~/Library/Caches/<identifier>/cef/Local State` clears it.
- The WebDriver test plugin has no Tauri 3 release. Tests attach through the debugging port.
