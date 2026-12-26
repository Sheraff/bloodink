# Bloodink

Turns the drawings of [Whiteboard Comics](https://github.com/Sheraff/whiteboard-comics) into animations: SVGs that carry
their own timeline go in, a GIF and an MP4 of each come out. Written in [Blood](https://blood-lang.org), with nothing else at
runtime: no SVG library, no FFmpeg.

```sh
bloodink DRAWINGS ANIMATIONS       # a GIF and an MP4 of every SVG that has none yet
bloodink frames DRAWING [EVERY]    # raw 1200x630 RGBA on standard output, for anything else
```

## Speed

All 194 drawings, which make 33 minutes of video, on a Ryzen 9 9955HX:

| | resvg and FFmpeg | Bloodink | |
|---|---|---|---|
| Time | 114 s | 0.13 s | 880× |
| CPU time | 695 s | 2.6 s | 267× |
| Compared with playing them | 17× faster | 15,000× faster | |
| Peak memory, all processes | 903 MB | 140 MB | 6× |
| All GIFs | 12.3 MB | 9.5 MB | −23% |
| All MP4s | 12.7 MB | 9.4 MB | −26% |

Bloodink uses every core it is given, here 16 with two threads each; the other pipeline used about six. Each thread makes
one drawing at a time and takes about 4 MB. So there is a choice between time and memory:

| Cores | Time | CPU time | Peak memory |
|---|---|---|---|
| All | 0.13 s | 2.6 s | 140 MB |
| 4 | 0.5 s | 1.6 s | 23 MB |
| 1 (`taskset -c 0`) | 1.5 s | 1.5 s | 10 MB |

A single drawing is made without any other threads. In the static build for Alpine, a typical one needs 3.5 MB.

## How it works

**A stroke only ever grows.** Paths are parsed once and flattened when the pen gets to them. Every pixel under the
active stroke has 64 sample points and remembers which ones are inked, so a frame only adds the ink since the last
one (`src/ink.blood`). Finished strokes are just pixels on the canvas. The canvas is made of 16 by 16 tiles, and only
tiles that a stroke touches are looked at.

**The finished drawing comes first.** Both encoders need it before they can show the animation. As the pen moves,
Bloodink saves the tiles that changed in each frame. Once it gets to the end it can play them back into both encoders.
If there are more than 1024 frames or the saved pixels would take more than 4 MiB, it draws the animation again instead.

**Paper takes no memory.** Four of five tiles never see a pen. The canvas and the pictures that the encoders keep
only store the others (`src/tiles.blood`), and code blank ones without looking at them.

**The encoders know what changed.** Drawing was a quarter of the work; the rest was FFmpeg looking for changes in
frames that hardly have any. So both encoders are part of the program and get the list of changed tiles.

- **MP4** (`src/video.blood`): tiles are also the blocks of H.264, and all unchanged ones are skipped with a single number.
  The first frame is the finished drawing, for apps that show only one. It is kept as a long-term reference, and a
  block that the pen is done with is copied from it. Only what is around the tip of the pen takes new bits. Those are
  worked out 16 samples at a time (`src/small.blood`).
- **GIF** (`src/gif.blood`): only the rectangle around the changes is stored. In it, unchanged pixels can be transparent or
  not, whichever compresses better. The palette is made from the pens' colors instead of being guessed from pixels.

## Accuracy

Edges differ from resvg's, because resvg takes fewer samples per pixel. The same drawing made by resvg at 8 times the size
and scaled down tells who is right: in the 12 finished drawings measured, Bloodink's error is 30 to 55% of resvg's.
During the animation, resvg puts the tip of the pen up to 2 pixels too far along curves, and Bloodink does not.

In 12 videos compared, every one is closer to its source than the one from x264, at 70 to 90% of the size.

## Limits

This is not a general SVG renderer. It reads what `pnpm drawings` writes, and refuses anything else with a message instead of
drawing it wrong: other elements and attributes, gradients, transforms that are not a similarity, strokes drawn at the
same time.

Videos have one keyframe, so jumping to the middle makes a player decode from the start. That is at most 11 seconds.

## Install

[Releases](https://github.com/Sheraff/bloodink/releases) have a static program for Linux on x86-64 with AVX2 (2013 or later).

## Build

Needs Blood 0.0.23, and Clang 16 or later (`$BLOOD_CC` if it is not on `PATH`) with its LLD. The result needs a CPU with AVX2.

```sh
blood build --lto thin -o bloodink                               # needs glibc 2.34
blood build --lto thin --target x86_64-linux-musl -o bloodink    # static, for Alpine; needs musl-dev
```

Without LLD, leave out `--lto thin`, which only makes it 2 to 3% faster.

## Tests

```sh
blood test                  # geometry, corners, masks, timing, code tables
node tests/frames.ts        # frames of every drawing, compared with those that the site made with resvg
node tests/media.ts         # every GIF and MP4, decoded by FFmpeg and compared with its frames
```

The last two need `bloodink` to be built and whiteboard-comics to be next to this folder, or as their first argument.
