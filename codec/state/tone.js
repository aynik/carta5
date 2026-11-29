/** Shared fixed-capacity ATRAC3plus tone synthesis, planning, and coding state. */

import {
  CODING_UNIT_MAX_CHANNELS,
  SUBBAND_SAMPLES,
  TONE_ANALYSIS_BANDS,
  TONE_ANALYSIS_FRAME_SAMPLES,
  TONE_ANALYSIS_SOURCE_SAMPLES,
  TONE_DFT_BINS,
  TONE_MAX_ENTRIES,
  TONE_RECORD_COUNT,
  TONE_SHARED_WORDS,
} from '../core/constants.js'
import { TONE_HEADER_ARRAYS } from '../core/tables.js'
import { ToneSynthesisScratch } from './transform.js'

/**
 * Fixed-capacity sinusoidal components for one tone subband.
 *
 * @property {i32} hasLeftFade Left fade presence flag.
 * @property {i32} hasRightFade Right fade presence flag.
 * @property {i32} leftIndex Left window sample index.
 * @property {i32} rightIndex Right window sample index.
 * @property {i32} gateStartValid Coded start-boundary presence flag.
 * @property {i32} gateEndValid Coded end-boundary presence flag.
 * @property {i32} gateStartIndex Quantized gate start.
 * @property {i32} gateEndIndex Quantized gate end.
 * @property {i32} entryCount Active sinusoidal component count.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class ToneSynthesisRecord {
  /**
   * Allocate fixed-capacity sinusoidal component storage.
   */
  constructor() {
    this.scaleFactorIndices = new Int32Array(TONE_MAX_ENTRIES)
    this.amplitudeIndices = new Int32Array(TONE_MAX_ENTRIES)
    this.phaseBases = new Int32Array(TONE_MAX_ENTRIES)
    this.steps = new Int32Array(TONE_MAX_ENTRIES)
    this.clear()
  }

  /**
   * Reset the reusable tone synthesis record to its empty state without reallocating its storage.
   *
   * @returns {ToneSynthesisRecord} This cleared reusable record.
   */
  clear() {
    this.hasLeftFade = 0
    this.hasRightFade = 0
    this.leftIndex = 0
    this.rightIndex = 0
    this.gateStartValid = 0
    this.gateEndValid = 0
    this.gateStartIndex = 0
    this.gateEndIndex = 0
    this.entryCount = 0
    this.scaleFactorIndices.fill(0)
    this.amplitudeIndices.fill(0)
    this.phaseBases.fill(0)
    this.steps.fill(0)
    return this
  }

  /**
   * Copy every synthesis field into preallocated record storage.
   *
   * @param {ToneSynthesisRecord} destination Record to overwrite.
   * @returns {ToneSynthesisRecord} The destination record.
   */
  copyTo(destination) {
    destination.hasLeftFade = this.hasLeftFade
    destination.hasRightFade = this.hasRightFade
    destination.leftIndex = this.leftIndex
    destination.rightIndex = this.rightIndex
    destination.gateStartValid = this.gateStartValid
    destination.gateEndValid = this.gateEndValid
    destination.gateStartIndex = this.gateStartIndex
    destination.gateEndIndex = this.gateEndIndex
    destination.entryCount = this.entryCount
    destination.scaleFactorIndices.set(this.scaleFactorIndices)
    destination.amplitudeIndices.set(this.amplitudeIndices)
    destination.phaseBases.set(this.phaseBases)
    destination.steps.set(this.steps)
    return destination
  }
}

/**
 * One logical slot in an encoder or decoder tone history.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class ToneSlot {
  /**
   * Allocate shared header words and per-band records.
   *
   * @param {number} [bandCount] Number of tone subbands owned by this slot.
   */
  constructor(bandCount = TONE_RECORD_COUNT) {
    this.active = false
    this.shared = new Int32Array(TONE_SHARED_WORDS)
    this.records = Array.from(
      { length: bandCount },
      () => new ToneSynthesisRecord()
    )
  }

  /**
   * Reset the reusable tone slot to its empty state without reallocating its storage.
   *
   * @returns {ToneSlot} This cleared reusable history slot.
   */
  clear() {
    this.active = false
    this.shared.fill(0)
    for (const record of this.records) record.clear()
    return this
  }

  /**
   * Copy this slot into preallocated history storage.
   *
   * @param {ToneSlot} destination Slot to overwrite.
   * @returns {ToneSlot} The destination slot.
   */
  copyTo(destination) {
    destination.active = this.active
    destination.shared.set(this.shared)
    const count = Math.min(this.records.length, destination.records.length)
    for (let band = 0; band < count; band++) {
      this.records[band].copyTo(destination.records[band])
    }
    return destination
  }
}

/**
 * Return the active delayed tone slot for one channel block, or `null`.
 *
 * @param {object} channel Channel state exposing `toneSlots`.
 * @returns {ToneSlot|null} Active slot zero, or `null`.
 */
export function activeToneSlot(channel) {
  const slot = channel?.toneSlots?.[0]
  return slot?.active ? slot : null
}

/**
 * Detached attack/release tone gate decision for one subband.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class ToneGate {
  /**
   * Initialize cleared gate bounds.
   */
  constructor() {
    this.startValid = 0
    this.endValid = 0
    this.startIndex = -1
    this.endIndex = 32
  }

  /**
   * Overwrite all gate fields in place.
   *
   * @param {i32} startValid
   * @param {i32} endValid
   * @param {i32} startIndex
   * @param {i32} endIndex
   * @returns {ToneGate}
   */
  set(startValid, endValid, startIndex, endIndex) {
    this.startValid = startValid
    this.endValid = endValid
    this.startIndex = startIndex
    this.endIndex = endIndex
    return this
  }

  /**
   * Publish gate fields into a tone synthesis record.
   *
   * @param {ToneSynthesisRecord} record
   * @returns {ToneSynthesisRecord}
   */
  commitTo(record) {
    record.gateStartValid = this.startValid
    record.gateEndValid = this.endValid
    record.gateStartIndex = this.startValid ? this.startIndex : 0
    record.gateEndIndex = this.endValid ? this.endIndex : 32
    return record
  }
}

/**
 * Detached synthesis window derived from previous and current tone gates.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class ToneWindow {
  /**
   * Initialize full-frame window bounds.
   */
  constructor() {
    this.hasLeftFade = 0
    this.hasRightFade = 0
    this.leftIndex = 0
    this.rightIndex = TONE_ANALYSIS_FRAME_SAMPLES
  }

  /**
   * Overwrite all window fields in place.
   *
   * @param {i32} hasLeftFade
   * @param {i32} hasRightFade
   * @param {i32} leftIndex
   * @param {i32} rightIndex
   * @returns {ToneWindow}
   */
  set(hasLeftFade, hasRightFade, leftIndex, rightIndex) {
    this.hasLeftFade = hasLeftFade
    this.hasRightFade = hasRightFade
    this.leftIndex = leftIndex
    this.rightIndex = rightIndex
    return this
  }

  /**
   * Publish window fields into a tone synthesis record.
   *
   * @param {ToneSynthesisRecord} record
   * @returns {ToneSynthesisRecord}
   */
  commitTo(record) {
    record.hasLeftFade = this.hasLeftFade
    record.hasRightFade = this.hasRightFade
    record.leftIndex = this.leftIndex
    record.rightIndex = this.rightIndex
    return record
  }
}

/**
 * Fixed-capacity detached sinusoid publication plan for one tone band.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class ToneEntryPlan {
  /**
   * Allocate maximum-capacity tone-entry syntax vectors.
   */
  constructor() {
    this.entryCount = 0
    this.scaleFactorIndices = new Int32Array(TONE_MAX_ENTRIES)
    this.amplitudeIndices = new Int32Array(TONE_MAX_ENTRIES)
    this.phaseBases = new Int32Array(TONE_MAX_ENTRIES)
    this.steps = new Int32Array(TONE_MAX_ENTRIES)
  }

  /**
   * Reset this plan to zero entries.
   *
   * @returns {ToneEntryPlan}
   */
  clear() {
    this.entryCount = 0
    this.scaleFactorIndices.fill(0)
    this.amplitudeIndices.fill(0)
    this.phaseBases.fill(0)
    this.steps.fill(0)
    return this
  }

  /**
   * Append a quantized tone entry when capacity remains.
   *
   * @param {i32} scaleFactorIndex
   * @param {i32} phaseBase
   * @param {i32} step
   * @returns {boolean}
   */
  append(scaleFactorIndex, phaseBase, step) {
    if (this.entryCount >= TONE_MAX_ENTRIES) return false
    const index = this.entryCount++
    this.scaleFactorIndices[index] = scaleFactorIndex | 0
    this.amplitudeIndices[index] = 0
    this.phaseBases[index] = phaseBase | 0
    this.steps[index] = step | 0
    return true
  }

  /**
   * Sort active entries by ascending frequency step.
   *
   * @returns {ToneEntryPlan}
   */
  sortByStep() {
    for (let index = 1; index < this.entryCount; index++) {
      const sf = this.scaleFactorIndices[index]
      const amp = this.amplitudeIndices[index]
      const ph = this.phaseBases[index]
      const st = this.steps[index]
      let slot = index
      while (slot > 0 && this.steps[slot - 1] > st) {
        this.scaleFactorIndices[slot] = this.scaleFactorIndices[slot - 1]
        this.amplitudeIndices[slot] = this.amplitudeIndices[slot - 1]
        this.phaseBases[slot] = this.phaseBases[slot - 1]
        this.steps[slot] = this.steps[slot - 1]
        slot--
      }
      this.scaleFactorIndices[slot] = sf
      this.amplitudeIndices[slot] = amp
      this.phaseBases[slot] = ph
      this.steps[slot] = st
    }
    return this
  }

  /**
   * Copy active entries into a tone synthesis record.
   *
   * @param {ToneSynthesisRecord} record
   * @returns {ToneSynthesisRecord}
   */
  commitTo(record) {
    record.entryCount = this.entryCount
    record.scaleFactorIndices.fill(0)
    record.amplitudeIndices.fill(0)
    record.phaseBases.fill(0)
    record.steps.fill(0)
    record.scaleFactorIndices.set(
      this.scaleFactorIndices.subarray(0, this.entryCount)
    )
    record.amplitudeIndices.set(
      this.amplitudeIndices.subarray(0, this.entryCount)
    )
    record.phaseBases.set(this.phaseBases.subarray(0, this.entryCount))
    record.steps.set(this.steps.subarray(0, this.entryCount))
    return record
  }
}

/**
 * Per-channel selected tone syntax modes and presence flags.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
class ToneChannelPlan {
  /**
   * Allocate per-band presence and frequency-direction flags.
   */
  constructor() {
    this.locationMode = 0
    this.countMode = 0
    this.frequencyMode = 0
    this.scaleFactorMode = 0
    this.presenceFlags = new Uint8Array(TONE_RECORD_COUNT)
    this.frequencyDirectionFlags = new Uint8Array(TONE_RECORD_COUNT)
  }

  /**
   * Clear per-channel selected modes.
   */
  clear() {
    this.locationMode = 0
    this.countMode = 0
    this.frequencyMode = 0
    this.scaleFactorMode = 0
    this.presenceFlags.fill(0)
    this.frequencyDirectionFlags.fill(0)
  }
}

/**
 * Detached tone coding plan shared between allocation pricing and bitstream packing.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class ToneCodingPlan {
  /**
   * Allocate header flags, swap flags, and per-channel syntax plans.
   */
  constructor() {
    this.totalBits = 0
    this.bandCount = 0
    this.headerEnables = new Uint8Array(TONE_HEADER_ARRAYS.length)
    this.headerModes = new Uint8Array(TONE_HEADER_ARRAYS.length)
    this.swapFlags = new Uint8Array(TONE_RECORD_COUNT)
    this.sides = Array.from(
      { length: CODING_UNIT_MAX_CHANNELS },
      () => new ToneChannelPlan()
    )
  }

  /**
   * Reset all planned tone coding fields.
   *
   * @returns {ToneCodingPlan}
   */
  clear() {
    this.totalBits = 0
    this.bandCount = 0
    this.headerEnables.fill(0)
    this.headerModes.fill(0)
    this.swapFlags.fill(0)
    for (const side of this.sides) side.clear()
    return this
  }
}

/**
 * Compact 2-band encoder scratch for GHN tone detection, planning, and subtraction.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class ToneAnalysisScratch {
  /**
   * Allocate reusable FFT, gate, candidate, and 2-band residual storage.
   */
  constructor() {
    this.sourcePresent = new Uint8Array(CODING_UNIT_MAX_CHANNELS)
    this.recordPresent = new Uint8Array(CODING_UNIT_MAX_CHANNELS)
    this.gatePresent = new Uint8Array(
      CODING_UNIT_MAX_CHANNELS * TONE_ANALYSIS_BANDS
    )
    this.residualPresent = new Uint8Array(
      CODING_UNIT_MAX_CHANNELS * TONE_ANALYSIS_BANDS
    )
    this.sourceRows = Array.from({ length: CODING_UNIT_MAX_CHANNELS }, () =>
      Array.from(
        { length: TONE_ANALYSIS_BANDS },
        () => new Float32Array(TONE_ANALYSIS_SOURCE_SAMPLES)
      )
    )
    this.residualRows = Array.from({ length: CODING_UNIT_MAX_CHANNELS }, () =>
      Array.from(
        { length: TONE_ANALYSIS_BANDS },
        () => new Float32Array(SUBBAND_SAMPLES)
      )
    )
    this.records = Array.from({ length: CODING_UNIT_MAX_CHANNELS }, () =>
      Array.from(
        { length: TONE_ANALYSIS_BANDS },
        () => new ToneSynthesisRecord()
      )
    )
    this.gates = Array.from({ length: CODING_UNIT_MAX_CHANNELS }, () =>
      Array.from({ length: TONE_ANALYSIS_BANDS }, () => new ToneGate())
    )
    this.bandPower = Array.from(
      { length: CODING_UNIT_MAX_CHANNELS },
      () => new Float32Array(TONE_ANALYSIS_BANDS)
    )
    this.bandPowerSum = new Float32Array(TONE_ANALYSIS_BANDS)
    this.jointFlags = new Int32Array(TONE_ANALYSIS_BANDS)
    this.mixFlags = new Int32Array(TONE_ANALYSIS_BANDS)
    this.resolvedJointFlags = new Int32Array(TONE_ANALYSIS_BANDS)
    this.resolvedMixFlags = new Int32Array(TONE_ANALYSIS_BANDS)
    this.powerTriplet = new Float32Array(3)
    this.mixed = new Float32Array(TONE_ANALYSIS_FRAME_SAMPLES)
    this.primarySpectrum = new Float32Array(TONE_DFT_BINS)
    this.secondarySpectrum = new Float32Array(TONE_DFT_BINS)
    this.fftReal = new Float64Array(TONE_ANALYSIS_FRAME_SAMPLES)
    this.fftImag = new Float64Array(TONE_ANALYSIS_FRAME_SAMPLES)
    this.windowSamples = new Float32Array(TONE_ANALYSIS_FRAME_SAMPLES)
    this.spectrum = new Float32Array(TONE_DFT_BINS)
    this.candidateSamples = new Float32Array(TONE_ANALYSIS_FRAME_SAMPLES)
    this.candidateSpectrum = new Float32Array(TONE_DFT_BINS)
    this.frequencyMask = new Float32Array(TONE_DFT_BINS)
    this.sourceGroupPeaks = new Float32Array(8)
    this.groupMax = new Float32Array(32)
    this.pairMax = new Float32Array(32)
    this.attackRatio = new Float32Array(32)
    this.releaseRatio = new Float32Array(32)
    this.window = new ToneWindow()
    this.entryPlan = new ToneEntryPlan()
    this.estimate = { magnitude: 0, phase: 0, step: 0 }
    this.synthesis = new ToneSynthesisScratch()
    this.headerEnabled = 0
    this.headerAmplitudeMode = 0
    this.headerBandCount = 1
  }
}
