# makefun-png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/lblanda/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/lblanda/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor that squeezes 1280×720 RGBA screenshots into as
few bytes as it can. One run answers a whole set of 8 instances: it reads
`/input/<id>/image.png` and writes `/output/<id>/image.png`, creating the
output directory itself. Every answer decodes to exactly the same pixels,
in an accepted PNG form only (bit depth 8, no interlacing, chunks IHDR,
PLTE, tRNS, IDAT, IEND, one zlib stream).

How it works, per instance:

1. Decode the input PNG to RGBA (any accepted colour type and filter).
2. Analyse it — opaque? grey? at most 256 colours? — and try the lossless
   forms it admits: a palette (entries ordered by count, and by luminance),
   grey / grey+alpha / RGB / RGBA, with a tRNS key where one fully
   transparent value lets the alpha channel go.
3. Screen every form's filter choices — each row unfiltered, one fixed
   filter, minimum-sum, fewest-distinct-pairs, brute force per row — by zlib
   level 6, and keep the smallest.
4. Re-encode the winner's filtered data with a custom deflate encoder
   (hash-chain match finder, lazy matching, two cost passes, dynamic
   Huffman, 256 KiB blocks), keeping it only when it beats zlib level 9 on
   the same data — and zlib level 9 only when it beats the level-6 stream
   the screen already weighed.

Everything is deterministic: no clock reads, no environment value as a
source of variation, every search budget bounded by the amount of work, so
two executions write the same bytes. One run over the practice set takes
about 15 seconds on one CPU, well inside the 60-second wall.

## Run it

```sh
node main.ts
```

With custom directories, as the local grader does:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Node 22 or later (erasable-syntax TypeScript, Node built-ins only, nothing
installed). Practice score on the kit's practice set: **714,990** of
1,000,000, against the house baseline's ~420,000.

---

<sub>Entered on [make.fun](https://make.fun/?ref=3zwarjv0&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
