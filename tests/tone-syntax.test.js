import { describe, expect, it } from 'vitest'

import { BufferPool } from '../codec/state/storage.js'
import { resolveProfile } from '../codec/core/profiles.js'
import { encode } from '../codec/pipeline/encoder.js'
import { BitReader } from '../codec/syntax/bitstream.js'
import {
  FrameDecodeScratch,
  unpackFrameSyntax,
} from '../codec/syntax/frame/reader.js'
import {
  applyStereoToneFixes,
  unpackToneSection,
} from '../codec/syntax/tone/reader.js'
import { ChannelSyntaxState } from '../codec/state/shared.js'
import { ToneSlot } from '../codec/state/tone.js'
import { ToneDecodeScratch } from '../codec/state/decoder/syntax.js'
import {
  copyDecoderState,
  initializeDecoderStream,
} from '../codec/state/decoder/image.js'
import { PCM_SCALE } from '../codec/boundary/pcm.js'

const STEREO_TONE_FIXTURE_HEX =
  'ef9cb59f97c5e1190864e11c240a201dff8c51665c209a0692ae276f5300c0e19f6a94466480'

describe('ATRAC3plus tone syntax decoding', () => {
  it('unpacks stereo tone payloads and applies joint/swap fixes', () => {
    const bytes = Uint8Array.from(Buffer.from(STEREO_TONE_FIXTURE_HEX, 'hex'))
    const decodedSlots = [new ToneSlot(), new ToneSlot()]
    const decodedSyntaxes = [new ChannelSyntaxState(), new ChannelSyntaxState()]
    const decodeScratch = new ToneDecodeScratch()
    const reader = new BitReader(bytes)
    expect(
      unpackToneSection(decodedSlots, decodedSyntaxes, reader, decodeScratch)
    ).toBe(4)
    expect(reader.bitPosition).toBe(298)
    expect(
      decodedSlots.map((slot) =>
        slot.records.slice(0, 4).map((record) => record.entryCount)
      )
    ).toEqual([
      [2, 3, 2, 1],
      [0, 3, 0, 0],
    ])
    expect([...decodedSlots[1].records[1].steps.slice(0, 3)]).toEqual([
      902, 958, 1002,
    ])
    expect([
      ...decodedSlots[1].records[1].scaleFactorIndices.slice(0, 3),
    ]).toEqual([23, 24, 29])
    expect([...decodedSlots[1].records[1].phaseBases.slice(0, 3)]).toEqual([
      6, 12, 18,
    ])
    expect(
      decodedSyntaxes.map((syntax) => [
        syntax.toneScaleFactorMode,
        ...syntax.tonePresenceFlags.slice(0, 4),
      ])
    ).toEqual([
      [0, 1, 1, 1, 1],
      [2, 0, 1, 1, 0],
    ])

    const previous = [new ToneSlot(), new ToneSlot()]
    applyStereoToneFixes(
      [previous[0], decodedSlots[0]],
      [previous[1], decodedSlots[1]],
      decodeScratch
    )
    expect(
      decodedSlots.map((slot) =>
        slot.records.slice(0, 4).map((record) => record.entryCount)
      )
    ).toEqual([
      [2, 3, 0, 1],
      [2, 3, 2, 1],
    ])
  })

  it('unpacks encoded stereo tone sections without mutating spectra during syntax-only decode', () => {
    const options = {
      bitrateKbps: 320,
      channels: 6,
      sampleRate: 44100,
    }
    const encodeFrame = encode(options, new BufferPool())
    let encoded = null
    for (let frame = 0; frame < 10; frame++) {
      const channels = Array.from({ length: 6 }, (_, channel) =>
        Float32Array.from({ length: 2048 }, (_, sample) => {
          const time = frame * 2048 + sample
          const pair = channel < 2 ? 0 : channel < 5 ? 1 : 2
          const frequency = pair === 0 ? 440 : pair === 1 ? 880 : 110
          const sign = channel === 4 ? -1 : 1
          return (
            (sign *
              (12000 * Math.sin((2 * Math.PI * frequency * time) / 44100) +
                2500 *
                  Math.sin((2 * Math.PI * frequency * 2 * time) / 44100))) /
            PCM_SCALE
          )
        })
      )
      encoded = encodeFrame(channels) ?? encoded
    }

    const profile = resolveProfile(options)
    const pool = new BufferPool()
    initializeDecoderStream(profile, pool.decoder)
    pool.decoder.frame.spectra[0][0] = 17
    pool.decoder.frame.subbandSamples[0][0] = 19
    copyDecoderState(pool.decoder.state, pool.decoder.frame)
    const topology = pool.decoder.state.topology
    unpackFrameSyntax(
      encoded,
      profile.bytesPerFrame,
      topology.codingUnitCount,
      topology.codingUnitChannels,
      pool.decoder.frame,
      new FrameDecodeScratch(pool.decoder.scratch.syntax)
    )
    const frame = pool.decoder.frame
    for (const unit of [0, 2]) {
      const channels = topology.codingUnitChannels[unit]
      const primary = frame.channelBlocks[channels.at(0)]
      const secondary = frame.channelBlocks[channels.at(1)]
      expect(primary.toneSlots[1].active).toBe(true)
      expect(secondary.toneSlots[1].active).toBe(true)
      expect(primary.toneSlots[1].records[0].entryCount).toBeGreaterThan(0)
    }
    expect(pool.decoder.frame.spectra[0][0]).toBe(17)
    expect(pool.decoder.frame.subbandSamples[0][0]).toBe(19)
  })
})
