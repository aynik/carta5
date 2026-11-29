import { describe, expect, it } from 'vitest'

import { powerSpectrum256 } from '../codec/signal/dft.js'
import {
  extractToneCandidates,
  planToneGate,
  planToneWindow,
  selectToneBandCount,
} from '../codec/analysis/tones/detection.js'
import {
  packToneSection,
  planToneSection,
} from '../codec/syntax/tone/writer.js'
import {
  applyStereoToneFixes,
  unpackToneSection,
} from '../codec/syntax/tone/reader.js'
import { BitCounter, BitReader, BitWriter } from '../codec/syntax/bitstream.js'
import {
  TONE_HEADER_BAND_COUNT_WORD,
  TONE_HEADER_ENABLE_WORD,
  TONE_HEADER_FREQUENCY_ARRAY_WORD,
  TONE_HEADER_JOINT_ARRAY_WORD,
  TONE_HEADER_MODE_WORD,
  TONE_INDEPENDENT_AMPLITUDE_MODE,
} from '../codec/core/constants.js'
import { EncodeChannelState } from '../codec/state/encoder.js'
import { ChannelSyntaxState } from '../codec/state/shared.js'
import { ToneDecodeScratch } from '../codec/state/decoder/syntax.js'
import {
  ToneAnalysisScratch,
  ToneCodingPlan,
  ToneEntryPlan,
  ToneGate,
  ToneSlot,
  ToneSynthesisRecord,
  ToneWindow,
} from '../codec/state/tone.js'

describe('ATRAC3plus encoder GHN tone analysis and syntax', () => {
  it('computes an accurate 256-point radix-2 real power spectrum', () => {
    const source = new Float32Array(256)
    const bin = 17
    for (let i = 0; i < 256; i++) {
      source[i] = Math.cos((2 * Math.PI * bin * i) / 256)
    }
    const spectrum = new Float32Array(128)
    powerSpectrum256(
      source,
      spectrum,
      new Float64Array(256),
      new Float64Array(256)
    )
    expect(spectrum[bin]).toBeCloseTo(128 * 128, 0)
    for (let k = 0; k < 128; k++) {
      if (k !== bin) expect(spectrum[k]).toBeLessThan(1e-4)
    }
  })

  it('extracts pure sinusoids and rejects broadband noise and short windows', () => {
    const scratch = new ToneAnalysisScratch()
    const mask = new Float32Array(128).fill(1)
    const window = new ToneWindow().set(0, 0, 0, 256)
    const plan = new ToneEntryPlan()

    const sine = new Float32Array(256)
    const step = 256
    for (let i = 0; i < 256; i++) {
      sine[i] = 4096 * Math.sin(((Math.PI * step) / 1024) * (i - 128) + 0.5)
    }
    extractToneCandidates(sine, window, mask, 8, true, scratch, plan)
    expect(plan.entryCount).toBe(1)
    expect(plan.steps[0]).toBe(step)
    expect(plan.scaleFactorIndices[0]).toBeGreaterThanOrEqual(50)

    // Broadband deterministic pseudo-noise should produce zero tones.
    const noise = new Float32Array(256)
    let state = 0x12345678
    for (let i = 0; i < 256; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      noise[i] = ((state / 0xffffffff) * 2 - 1) * 4096
    }
    extractToneCandidates(noise, window, mask, 8, true, scratch, plan)
    expect(plan.entryCount).toBe(0)

    // Windows shorter than the conditioning floor must be rejected.
    const tiny = new ToneWindow().set(1, 1, 128, 144)
    extractToneCandidates(sine, tiny, mask, 8, true, scratch, plan)
    expect(plan.entryCount).toBe(0)
  })

  it('honors attack-only gates in planToneWindow without treating endValid=0 as invalid', () => {
    const scratch = new ToneAnalysisScratch()
    const samples = new Float32Array(320)
    for (let i = 0; i < 160; i++) samples[i] = 10 * Math.sin(0.3 * i)
    for (let i = 160; i < 320; i++) samples[i] = 2000 * Math.sin(0.3 * i)
    const gate = planToneGate(samples, scratch, new ToneGate())
    expect(gate.startValid).toBe(1)
    expect(gate.endValid).toBe(0)

    const previous = new ToneSynthesisRecord()
    const window = planToneWindow(gate, previous, new ToneWindow())
    expect(window.hasLeftFade).toBe(1)
    expect(window.leftIndex).toBe(gate.startIndex * 4 + 128)
    expect(window.hasRightFade).toBe(0)
    expect(window.rightIndex).toBe(256)

    expect(selectToneBandCount(true, new Float32Array([10, 200]), 2)).toBe(2)
    expect(selectToneBandCount(true, new Float32Array([100, 200]), 2)).toBe(1)
  })

  it('plans and packs stereo tones idempotently without mutating slots across swap/joint/delta modes', () => {
    const left = new EncodeChannelState(0)
    const right = new EncodeChannelState(1)
    left.toneSlots[0].active = true
    right.toneSlots[0].active = true
    const header = left.toneSlots[0].shared
    header[TONE_HEADER_ENABLE_WORD] = 1
    header[TONE_HEADER_MODE_WORD] = TONE_INDEPENDENT_AMPLITUDE_MODE
    header[TONE_HEADER_BAND_COUNT_WORD] = 2
    // Band 0: independent with only secondary populated -> triggers virtual swap.
    header[TONE_HEADER_JOINT_ARRAY_WORD + 0] = 0
    header[TONE_HEADER_FREQUENCY_ARRAY_WORD + 0] = 0
    // Band 1: joint with polarity flip.
    header[TONE_HEADER_JOINT_ARRAY_WORD + 1] = 1
    header[TONE_HEADER_FREQUENCY_ARRAY_WORD + 1] = 1

    const rightB0 = right.toneSlots[0].records[0]
    rightB0.gateStartValid = 1
    rightB0.gateStartIndex = 7
    rightB0.gateEndValid = 0
    rightB0.gateEndIndex = 32
    rightB0.entryCount = 2
    rightB0.steps.set([120, 412])
    rightB0.scaleFactorIndices.set([30, 34])
    rightB0.phaseBases.set([5, 19])

    const leftB1 = left.toneSlots[0].records[1]
    leftB1.entryCount = 2
    leftB1.steps.set([200, 650])
    leftB1.scaleFactorIndices.set([28, 32])
    leftB1.phaseBases.set([3, 27])
    leftB1.copyTo(right.toneSlots[0].records[1])

    const plan = new ToneCodingPlan()
    const firstBits = planToneSection([left, right], plan).totalBits
    // Re-planning (as on allocation retry) must be completely idempotent and leave slots intact.
    const retryBits = planToneSection([left, right], plan).totalBits
    expect(retryBits).toBe(firstBits)
    expect(plan.swapFlags[0]).toBe(1)
    expect(plan.swapFlags[1]).toBe(0)
    expect(left.toneSlots[0].records[0].entryCount).toBe(0)
    expect(right.toneSlots[0].records[0].entryCount).toBe(2)

    const counter = new BitCounter()
    expect(packToneSection([left, right], plan, counter)).toBe(firstBits)

    const bytes = new Uint8Array(Math.ceil(firstBits / 8) + 2)
    const writer = new BitWriter(bytes)
    expect(packToneSection([left, right], plan, writer)).toBe(firstBits)

    const decodedSlots = [new ToneSlot(), new ToneSlot()]
    const decodedSyntaxes = [new ChannelSyntaxState(), new ChannelSyntaxState()]
    const decodeScratch = new ToneDecodeScratch()
    const reader = new BitReader(bytes)
    expect(
      unpackToneSection(decodedSlots, decodedSyntaxes, reader, decodeScratch)
    ).toBe(2)
    expect(reader.bitPosition).toBe(firstBits)

    const previous = [new ToneSlot(), new ToneSlot()]
    applyStereoToneFixes(
      [previous[0], decodedSlots[0]],
      [previous[1], decodedSlots[1]],
      decodeScratch
    )
    expect(decodedSlots[0].records[0].entryCount).toBe(0)
    expect(decodedSlots[1].records[0].entryCount).toBe(2)
    expect([...decodedSlots[1].records[0].steps.slice(0, 2)]).toEqual([
      120, 412,
    ])
    expect([
      ...decodedSlots[1].records[0].scaleFactorIndices.slice(0, 2),
    ]).toEqual([30, 34])
    expect([...decodedSlots[1].records[0].phaseBases.slice(0, 2)]).toEqual([
      5, 19,
    ])
    expect(decodedSlots[1].records[0].gateStartValid).toBe(1)
    expect(decodedSlots[1].records[0].gateStartIndex).toBe(7)
    expect(decodedSlots[0].records[1].entryCount).toBe(2)
    expect(decodedSlots[1].records[1].entryCount).toBe(2)
    expect([...decodedSlots[1].records[1].steps.slice(0, 2)]).toEqual([
      200, 650,
    ])
    expect(decodedSlots[0].shared[TONE_HEADER_FREQUENCY_ARRAY_WORD + 1]).toBe(1)
  })
})
