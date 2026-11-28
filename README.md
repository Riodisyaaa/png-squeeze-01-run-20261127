[![Bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/Riodisyaaa/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/Riodisyaaa/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze

A lossless PNG re-encoder for 1280×720 RGBA screenshots, written for the
[make.fun bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).
One program, `main.ts`, answers all 8 instances in a single run using only
Node 22 built-ins — no dependencies, no network, fully deterministic.

## Approach

1. **Decode** the input (a stored colour-type-6 PNG) to raw RGBA with Node's
   built-in `zlib`, un-filtering every row.
2. **Reduce the colour type** whenever the pixels allow it, because fewer
   bytes per pixel compress better:
   - at most 256 distinct RGBA colours → palette (type 3), with `tRNS`
     when any alpha is below 255 (flat-colour screenshots), tried in
     three index orderings — greedy nearest-neighbour, luminance, and
     frequency — keeping the smallest;
   - `R == G == B` on every pixel → grey (type 0), or grey+alpha (type 4)
     when alpha varies (grey screenshots);
   - every alpha 255 → plain RGB (type 2);
   - otherwise RGBA (type 6). Fully transparent pixels keep their exact
     RGB in every representation.
3. **Filter each row** under several strategies — adaptive per-row choice
   by minimum signed-sum, by fewest distinct byte pairs, and by brute
   force (each filter's real zlib size for the row, with the previous
   32 KiB as dictionary), plus fixed None / Sub / Up / Average / Paeth
   for the whole image — and keep the strategy whose deflated stream is
   smallest.
4. **Deflate** the filtered stream at zlib level 9, trying the default,
   filtered and RLE strategies and keeping the smallest result.

If any instance fails to compress, the program falls back to copying its
input file, so the instance stays answered instead of failing the run.

The output holds only `IHDR`, `PLTE`, `tRNS`, `IDAT`, `IEND` chunks, bit
depth 8, no interlacing, and decodes pixel-identical to the input.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

The program reads `/input/<id>/image.png` and writes
`/output/<id>/image.png` by default.
