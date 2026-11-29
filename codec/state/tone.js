/** Shared fixed-capacity ATRAC3plus tone synthesis state. */

import {
  TONE_MAX_ENTRIES,
  TONE_RECORD_COUNT,
  TONE_SHARED_WORDS,
} from '../core/constants.js'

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
 * One logical slot in a decoder tone history.
 */
export class ToneSlot {
  /**
   * Allocate shared header words and all per-band records.
   */
  constructor() {
    this.active = false
    this.shared = new Int32Array(TONE_SHARED_WORDS)
    this.records = Array.from(
      { length: TONE_RECORD_COUNT },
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
    for (let band = 0; band < TONE_RECORD_COUNT; band++) {
      this.records[band].copyTo(destination.records[band])
    }
    return destination
  }
}
