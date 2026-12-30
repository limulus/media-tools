#!/usr/bin/env node

import countries from 'i18n-iso-countries'
import ISO6391 from 'iso-639-1'
import { spawn } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { ulid } from 'ulid'

// Constants
const SEGMENT_LENGTH = {
  VIDEO: '6',
  SUBTITLE: '60',
}

const AUDIO_GROUPS = [
  { type: 'aac-lc-128', codec: 'mp4a.40.2' },
  { type: 'aac-he-64', codec: 'mp4a.40.5' },
]

// The language of an audio file with no language in its name, and the one that plays when
// the viewer's language is not available.
const DEFAULT_LANGUAGE = 'en'

const VTT_PREFIXES = {
  SUBTITLES: 'subs-',
  METADATA: 'meta-',
}

const SUBTITLE_CHARACTERISTICS =
  'public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound'

// Audio group assignments by resolution
const AUDIO_GROUP_ASSIGNMENTS = {
  LOW_RES_THRESHOLD: '540',
  LOW_RES_GROUP: 'aac-he-64',
  HIGH_RES_GROUP: 'aac-lc-128',
}

// Media track groups
const TRACK_GROUPS = {
  SUBTITLES: 'subtitles',
}

// File extensions
const FILE_EXTENSIONS = {
  VTT: '.vtt',
  M4A: '.m4a',
  MOV: '.mov',
  JPEG: '.jpeg',
}

const CODEC_RANKS = {
  avc: 1,
  hevc: 2,
}

const RESOLUTION_RANKS = {
  '540p': 1,
  '720p': 2,
  '1080p': 3,
  '1440p': 4,
  '2160p': 5,
}

// ============================================================================
// MAIN EXECUTION
// ============================================================================

await main().catch((error) => {
  console.error('Error:', error.message)
  process.exit(1)
})

/**
 * Main function that orchestrates the HLS preparation process
 */
async function main() {
  const dir = validateInput()
  const id = ulid()
  const streamDir = join(dir, id)

  const assets = await discoverAssets(dir)
  const variants = await processMediaAssets(assets, dir, streamDir)
  await generateManifest(assets, variants, streamDir)
  await copyStaticAssets(dir, streamDir)
}

function validateInput() {
  const [, , dir] = process.argv

  if (!dir) {
    throw new Error(
      'Usage: hls-prep <input-directory>\n' +
        'Please provide a directory path containing media files for HLS processing.'
    )
  }

  return dir
}

/**
 * Discovers and classifies all media assets in the input directory
 * @param {string} dir - Input directory path
 * @returns {Object} Classified assets including audio, video, subtitle tracks, and metadata directories
 */
async function discoverAssets(dir) {
  // Find m4a, mov, vtt files and meta- directories in the input directory
  const allFiles = await readdir(dir, { withFileTypes: true })

  const m4aFiles = allFiles
    .filter((f) => f.isFile() && f.name.endsWith(FILE_EXTENSIONS.M4A))
    .map((f) => f.name)
  const movFiles = allFiles
    .filter((f) => f.isFile() && f.name.endsWith(FILE_EXTENSIONS.MOV))
    .map((f) => f.name)
  const subtitleFiles = allFiles
    .filter(
      (f) =>
        f.isFile() && f.name.startsWith(VTT_PREFIXES.SUBTITLES) && f.name.endsWith(FILE_EXTENSIONS.VTT)
    )
    .map((f) => f.name)
  const metadataFiles = allFiles
    .filter(
      (f) =>
        f.isFile() && f.name.startsWith(VTT_PREFIXES.METADATA) && f.name.endsWith(FILE_EXTENSIONS.VTT)
    )
    .map((f) => f.name)

  // Classify subtitle files and validate naming
  const { subtitleTracks } = classifyVttFiles(subtitleFiles)
  const audioTracks = classifyAudioFiles(m4aFiles)

  return {
    m4aFiles,
    movFiles,
    subtitleFiles,
    metadataFiles,
    subtitleTracks,
    audioTracks,
  }
}

async function processMediaAssets(assets, dir, streamDir) {
  const variants = []

  // Run mediafilesegmenter on each video file
  for (const file of assets.movFiles) {
    variants.push(await segmentMedia(file, streamDir))
  }

  // Run mediafilesegmenter on each audio file
  for (const file of assets.m4aFiles) {
    await segmentMedia(file, streamDir)
  }

  // Process subtitle tracks
  for (const subtitleTrack of assets.subtitleTracks) {
    await processSubtitleVttTrack(subtitleTrack, streamDir)
  }

  // Process metadata WebVTT files
  await processMetadataVttFiles(assets.metadataFiles, dir, streamDir)

  return variants
}

// ============================================================================
// MANIFEST GENERATION
// ============================================================================

/**
 * Generates the HLS multivariant playlist with all media tracks
 * @param {Object} assets - Discovered media assets
 * @param {Array} variants - Video/audio variants with metadata
 * @param {string} streamDir - Output stream directory
 */
async function generateManifest(assets, variants, streamDir) {
  await createBasePlaylist(variants, streamDir)

  const playlist = await readFile(join(streamDir, 'index.m3u8'), 'utf8')
  let lines = playlist.split('\n')

  lines = addAudioTracks(lines, assets)
  lines = addSubtitleTracks(lines, assets)
  lines = addSessionDataEntries(lines, assets)
  lines = updateStreamEntries(lines, assets)

  await writeFile(join(streamDir, 'index.m3u8'), lines.join('\n'))
}

async function createBasePlaylist(variants, streamDir) {
  // Run variantplaylistcreator to create a multivariant playlist
  await run(
    'variantplaylistcreator',
    [
      '-o',
      'index.m3u8',
      ...variants
        .sort(({ score: a }, { score: b }) => (parseFloat(a) <= parseFloat(b) ? -1 : 1))
        .reverse() // Sort variants by score in descending order. This gets HEVC 2160p first.
        .map((v) => [v.url, v.plist, v.iframe && ['-iframe-url', v.iframe]].flat())
        .flat()
        .filter(Boolean),
    ],
    streamDir
  )
}

function addAudioTracks(lines, assets) {
  const modifiedLines = [...lines]
  const audioMediaEntries = assets.audioTracks.map(generateAudioMediaEntry)
  modifiedLines.splice(findStreamEntryIndex(modifiedLines), 0, ...audioMediaEntries)
  return modifiedLines
}

function addSubtitleTracks(lines, assets) {
  const modifiedLines = [...lines]
  const vttMediaEntries = [...assets.subtitleTracks.map(generateSubtitleMediaEntry)]
  modifiedLines.splice(findStreamEntryIndex(modifiedLines), 0, ...vttMediaEntries)
  return modifiedLines
}

function updateStreamEntries(lines, assets) {
  const modifiedLines = [...lines]

  for (const line of modifiedLines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const variant = line.match(/RESOLUTION=\d+x(\d+)/)[1]
      const group =
        variant === AUDIO_GROUP_ASSIGNMENTS.LOW_RES_THRESHOLD
          ? AUDIO_GROUP_ASSIGNMENTS.LOW_RES_GROUP
          : AUDIO_GROUP_ASSIGNMENTS.HIGH_RES_GROUP
      const audioCodec = AUDIO_GROUPS.find((g) => g.type === group).codec

      let updatedLine = line.replace(/CODECS="[^"]+/, `$&,${audioCodec}`)
      updatedLine += `,AUDIO="${group}"`

      // Add subtitles group if subtitle tracks exist
      if (assets.subtitleTracks.length > 0) {
        updatedLine += `,SUBTITLES="${TRACK_GROUPS.SUBTITLES}"`
      }

      modifiedLines.splice(modifiedLines.indexOf(line), 1, updatedLine)
    }
  }

  return modifiedLines
}

async function copyStaticAssets(dir, streamDir) {
  // Copy poster.jpeg to the stream directory
  const posterFileName = `poster${FILE_EXTENSIONS.JPEG}`
  await writeFile(
    join(streamDir, posterFileName),
    await readFile(join(dir, posterFileName))
  )
}

// ============================================================================
// MEDIA PROCESSING
// ============================================================================

async function segmentMedia(file, streamDir) {
  const variant = basename(file).replace(/\.[^/.]+$/, '')
  const outdir = join(streamDir, variant)
  await mkdir(outdir, { recursive: true })
  const score = determineScore(variant)
  await run(
    'mediafilesegmenter',
    [
      '-r', // Create a fragmented MPEG-4 file
      '-s', // Create a single MPEG-4 file (do not split segments into multiple files)
      '-t',
      SEGMENT_LENGTH.VIDEO,
      '-start-segments-with-iframe',
      ...(score ? ['-score', score] : []),
      '-i', // Index file name
      'index.m3u8',
      '-f',
      variant, // Relative to streamDir
      '-variant-plist',
      variant, // Put plist in the variant subdirectory
      `../${file}`, // Relative path from streamDir back to input file
    ],
    streamDir
  )
  return {
    url: `${variant}/index.m3u8`,
    plist: `${variant}/${variant}.plist`,
    score,
    ...(file.endsWith('.mov') && { iframe: `${variant}/iframe_index.m3u8` }),
  }
}

function determineScore(variant) {
  const [codec, resolution] = variant.split('-')
  if (codec === 'aac') return null

  const codecRank = CODEC_RANKS[codec]
  if (!codecRank) {
    throw new Error(`Unknown codec: ${codec}`)
  }

  const resolutionRank = RESOLUTION_RANKS[resolution]
  if (!resolutionRank) {
    throw new Error(`Unknown resolution: ${resolution}`)
  }

  return `${codecRank}.${resolutionRank}`
}

/**
 * Reads the group and language of each audio file from its name: `aac-lc-128-es-mx.m4a`, or
 * `aac-lc-128.m4a` for a video in one language. Every group must have the same languages, so
 * that a player keeps the language when it changes quality.
 */
function classifyAudioFiles(m4aFiles) {
  const audioTracks = m4aFiles.map((file) => {
    const variant = file.slice(0, FILE_EXTENSIONS.M4A.length * -1)
    const group = AUDIO_GROUPS.find(
      ({ type }) => variant === type || variant.startsWith(`${type}-`)
    )
    if (!group) {
      const types = AUDIO_GROUPS.map(({ type }) => type).join(' or ')
      throw new Error(`Audio file name must start with ${types}: ${file}`)
    }
    const langCode = variant.slice(group.type.length + 1) || DEFAULT_LANGUAGE
    const { language, languageTag, displayName } = parseLanguageCode(langCode)
    return {
      variant,
      group: group.type,
      languageTag,
      isDefaultLanguage: language === DEFAULT_LANGUAGE,
      displayName,
    }
  })

  const languageTags = [...new Set(audioTracks.map(({ languageTag }) => languageTag))]
  for (const { type } of AUDIO_GROUPS) {
    for (const languageTag of languageTags) {
      const matches = audioTracks.filter(
        (track) => track.group === type && track.languageTag === languageTag
      )
      if (matches.length !== 1) {
        throw new Error(
          `Expected one ${type} file for ${languageTag}, found ${matches.length}`
        )
      }
    }
  }

  // The default language first, since a player with no better match takes the first. A
  // playlist may name only one default per group.
  audioTracks.sort((a, b) => b.isDefaultLanguage - a.isDefaultLanguage)
  const defaultLanguageTag = languageTags.length > 1 && audioTracks[0].languageTag
  return audioTracks.map((track) => ({
    ...track,
    isDefault: track.languageTag === defaultLanguageTag,
  }))
}

function classifyVttFiles(vttFiles) {
  const subtitleTracks = []

  for (const file of vttFiles) {
    const langCode = file.slice(
      VTT_PREFIXES.SUBTITLES.length,
      FILE_EXTENSIONS.VTT.length * -1
    )
    const languageInfo = parseLanguageCode(langCode)
    subtitleTracks.push({
      filename: file,
      langCode,
      ...languageInfo,
      outputDir: `subs-${langCode}`,
    })
  }

  return { subtitleTracks }
}

function parseLanguageCode(langCode) {
  const parts = langCode.split('-')
  const language = parts[0].toLowerCase()
  const region = parts[1]?.toLowerCase()

  // Get language name using ISO 639-1
  const languageName = ISO6391.getName(language)
  if (!languageName) {
    console.warn(`Unknown language code: ${language}. Using code as display name.`)
  }

  let displayName = languageName || language.toUpperCase()

  // Add region if specified
  if (region) {
    const regionName = countries.getName(region.toUpperCase(), 'en', { select: 'alias' })
    if (regionName) {
      displayName = `${displayName} (${regionName})`
    } else {
      console.warn(`Unknown region code: ${region}. Using code as display name.`)
      displayName = `${displayName} (${region.toUpperCase()})`
    }
  }

  return {
    language,
    region,
    languageTag: region ? `${language}-${region.toUpperCase()}` : language,
    displayName,
  }
}

async function processSubtitleVttTrack(track, streamDir) {
  await mkdir(join(streamDir, track.outputDir), { recursive: true })

  await run(
    'mediasubtitlesegmenter',
    [
      '-t',
      SEGMENT_LENGTH.SUBTITLE,
      '-f',
      track.outputDir,
      '-i',
      'index.m3u8',
      `../${track.filename}`,
    ],
    streamDir
  )
}

async function processMetadataVttFiles(metaVttFiles, dir, streamDir) {
  for (const filename of metaVttFiles) {
    const sourceFile = join(dir, filename)
    const destFile = join(streamDir, filename)

    await writeFile(destFile, await readFile(sourceFile))
  }
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

function generateMediaEntry(type, groupId, name, options = {}) {
  const {
    language = '',
    autoselect = 'NO',
    defaultTrack = 'NO',
    forced,
    characteristics = '',
    uri,
  } = options

  const parts = [
    `TYPE=${type}`,
    `GROUP-ID="${groupId}"`,
    `NAME="${name}"`,
    language && `LANGUAGE="${language}"`,
    `AUTOSELECT=${autoselect}`,
    `DEFAULT=${defaultTrack}`,
    forced !== undefined && `FORCED=${forced}`,
    characteristics && `CHARACTERISTICS="${characteristics}"`,
    `URI="${uri}"`,
  ].filter(Boolean)

  return `#EXT-X-MEDIA:${parts.join(',')}`
}

function generateAudioMediaEntry(track) {
  return generateMediaEntry('AUDIO', track.group, track.displayName, {
    language: track.languageTag,
    autoselect: 'YES',
    defaultTrack: track.isDefault ? 'YES' : 'NO',
    forced: undefined,
    uri: `${track.variant}/index.m3u8`,
  })
}

function generateSubtitleMediaEntry(subtitleTrack) {
  return generateMediaEntry(
    'SUBTITLES',
    TRACK_GROUPS.SUBTITLES,
    subtitleTrack.displayName,
    {
      language: subtitleTrack.languageTag,
      autoselect: 'YES',
      defaultTrack: subtitleTrack.language === 'en' ? 'YES' : 'NO',
      forced: 'NO',
      characteristics: SUBTITLE_CHARACTERISTICS,
      uri: `${subtitleTrack.outputDir}/index.m3u8`,
    }
  )
}

function generateSessionDataEntry(dataId, value) {
  return `#EXT-X-SESSION-DATA:DATA-ID="${dataId}",VALUE="${value}"`
}

function addSessionDataEntries(lines, assets) {
  const modifiedLines = [...lines]

  for (const filename of assets.metadataFiles) {
    const id = filename.slice(5, -4) // Remove 'meta-' prefix and '.vtt' suffix
    const dataId = `net.limulus.hls.meta.webvtt.${id}.url`
    const sessionDataEntry = generateSessionDataEntry(dataId, filename)

    modifiedLines.splice(findStreamEntryIndex(modifiedLines), 0, sessionDataEntry)
  }

  return modifiedLines
}

function findStreamEntryIndex(lines) {
  return lines.findIndex(
    (line) =>
      line.startsWith('#EXT-X-STREAM-INF:') || line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')
  )
}

function run(command, args, cwd) {
  console.log(`Running: ${command} ${args.join(' ')}`)
  return new Promise((resolve, reject) => {
    const cmd = spawn(command, args, { stdio: 'inherit', cwd })

    cmd.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${command} ${args.join(' ')} exited with code ${code}`))
        return
      }
      resolve()
    })
  })
}
