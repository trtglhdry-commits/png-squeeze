[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/trtglhdry-commits/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/trtglhdry-commits/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze — smallest PNG encoder

Losslessly re-encodes 1280×720 screenshots into the smallest PNG possible.
Practice score (grade-local): **682,688** — 8/8 answered, all pixels exact.

## How it works

- **Own PNG decoder** (Node `zlib` inflate for the stored input) and
  colour-type reduction: palette (≤256 colours, entries ordered by
  luminance so neighbouring colours get neighbouring indices), grey,
  grey+alpha, RGB, RGBA — plus a tRNS key when every non-opaque pixel is
  fully transparent in one single colour value.
- **Filter screen**: every image is tried under seven filter strategies
  (fixed 0/1/2/4, minimum-sum, fewest-distinct-pairs, and brute force —
  each row tried under all five filters, weighed by zlib level 4 with the
  preceding 32 KiB as dictionary) and the smallest whole-image zlib
  level-6 stream wins.
- **Own deflater**: lazy-match LZ77 (hash chains, up to 1024 candidates,
  matches to 258 bytes) with two parse passes — the first builds symbol
  frequencies, the second re-parses with those code lengths as its cost
  model — and dynamic Huffman codes built by length-limited
  package-merge, in 256 KiB blocks. Deterministic: no clock, no
  randomness, fixed work per image (~26 s for a set of 8 locally).

## Run

```sh
node main.ts   # reads /input/<id>/image.png, writes /output/<id>/image.png
```

`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the paths for local
testing. Node 22+ (type stripping runs `main.ts` as-is).

## License

MIT
