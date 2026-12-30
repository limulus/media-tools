# @limulus/media-tools

Various scrappy tools for media production.

> :warning: This repository is made up of scripts that I have cobbled together to aid in
> producing videos for my [website]. They were made quickly with LLM assistance with minimal
> concern for maintainability. They are meant to run on a Mac with [Node.js], [Xcode],
> [Compressor], and [HTTP Live Streaming Tools].

[website]: https://limulus.net/
[node.js]: https://nodejs.org/
[xcode]: https://developer.apple.com/xcode/
[compressor]: https://www.apple.com/final-cut-pro/compressor/
[http live streaming tools]: https://developer.apple.com/documentation/http-live-streaming/using-apple-s-http-live-streaming-hls-tools

## Setup

Run these commands:

```bash
npm install
./setup.sh
```

The `setup.sh` script will download and set up [whisper.cpp]. The Whisper model is a large
file, so beware of doing this on a metered connection. [CMake], and its CLI command is
required to build the tool (follow the instructions from the apps “Tools” menu to add the
CLI to the `PATH`).

[whisper.cpp]: https://github.com/ggerganov/whisper.cpp
[CMake]: https://cmake.org/

## Transcribing Video

The `bin/whisper.js` script can be used to transcribe video files in WebVTT format. It will
first extract the audio to a WAV file that will work with whisper.cpp.

The `--track` option can be used to specify the track number to transcribe. I use this
because I record with OBS set up to record a separate audio track for my microphone that
does have noise gate or other filters applied. Interestingly, the Whisper model seems to be
faster at transcribing when there is some background noise and a bit less prone to repeating
the last phrase over and over.

## Convert Captions From Final Cut Pro

The iTunes Text Timing format that FCP produces is a better match for the WebVTT format. The
`bin/itt-to-webvtt.js` script will do some basic conversion of `.itt` files to WebVTT.

## Preparing a Video for HTTP Live Streaming

Once you have a master 4K ProRes video ready for distribution, follow these steps to prepare
it for being served via HLS:

1. Drop it onto `Applications/Encode for HLS.app` to create a directory of MP4 files of
   various encodings.
2. Create a `poster.jpeg` file in that directory to serve as the video’s poster image.
3. Create subtitle files with `subs-` prefix in that directory (e.g., `subs-en-us.vtt`, `subs-es.vtt`).
   (Check out the `bin/itt-to-webvtt.js` script if creating captions in FCP.)
4. Optional: Add WebVTT metadata tracks with a `meta-` prefix (e.g., `meta-location.vtt`).
5. Optional: For audio in more than one language, replace the audio files with one pair per
   language (see [Audio Languages](#audio-languages)).
6. Run `./bin/hls-prep.js DIR` to create HLS manifest M3U8 files and segments.
7. A new directory will be created inside that directory with a ULID. Upload this directory
   to vod.limulus.net.

### Audio Languages

A video with one audio language needs no language in its audio file names: `aac-lc-128.m4a`
and `aac-he-64.m4a` are published as English. For a video in several languages, add the
language to each name, and include both files for every language:

- `aac-lc-128-en-us.m4a` and `aac-he-64-en-us.m4a` - English (United States)
- `aac-lc-128-es-mx.m4a` and `aac-he-64-es-mx.m4a` - Spanish (Mexico)

Each language’s mix must be exactly as long as the video. To encode the pair from a mix:

```bash
afconvert -f m4af -d aac -b 128000 mix-es-mx.m4a DIR/aac-lc-128-es-mx.m4a
afconvert -f m4af -d aach -b 64000 mix-es-mx.m4a DIR/aac-he-64-es-mx.m4a
```

Players choose the viewer’s language when the video has it. Otherwise they play English, or
the first language if there is no English.

### Subtitle Track Naming

Create subtitle files in your video directory using these naming conventions:

- `subs-en-us.vtt` - English (US) subtitles
- `subs-en.vtt` - English subtitles
- `subs-es.vtt` - Spanish subtitles
- `subs-fr.vtt` - French subtitles

Use `bin/itt-to-webvtt.js` to convert Final Cut Pro ITT captions to WebVTT format.

### Metadata Tracks

WebVTT metadata files (e.g., `meta-location.vtt`) are made available via HLS session data
entries. HLS players can use these session data entries to dynamically add track elements of
`kind="metadata"` to their video element.

Session data entries are keyed like so: `net.limulus.hls.meta.webvtt.{name}.url`, where
`{name}` is the filename without the `meta-` prefix and `.vtt` extension. The value of the
entry is the relative path to the WebVTT file.

### Complete Directory Structure Example

```
my-video/
├── avc-1080p.mov           # Video files (multiple resolutions)
├── hevc-2160p.mov
├── aac-lc-128-en-us.m4a    # Audio files (two per language)
├── aac-he-64-en-us.m4a
├── aac-lc-128-es-mx.m4a
├── aac-he-64-es-mx.m4a
├── poster.jpeg             # Video poster image
├── subs-en-us.vtt          # English subtitle track
├── subs-es.vtt             # Spanish subtitle track
└── meta-location.vtt       # Location metadata track
```
