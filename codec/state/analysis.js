/** Fixed-capacity storage owned by encoder analysis stages. */

import { ANALYSIS_BANDS, SUBBAND_SAMPLES } from '../core/constants.js'

/**
 * Stage-private buffers for one coding-unit intensity analysis pass.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class IntensityScratch {
  /**
   * Allocate mixed samples, band weights, scale proposals, and powers.
   */
  constructor() {
    this.combinedSamples = new Float32Array(SUBBAND_SAMPLES * 2)
    this.weights = new Float32Array(ANALYSIS_BANDS)
    this.nextScales = [
      new Float32Array(ANALYSIS_BANDS),
      new Float32Array(ANALYSIS_BANDS),
    ]
    this.powers = new Float32Array(3)
  }
}

/**
 * Mutable exact aligned-signal comparison result.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class SignalComparison {
  /**
   * Initialize all energy and shape measures to zero.
   */
  constructor() {
    this.referenceEnergy = 0
    this.candidateEnergy = 0
    this.differenceEnergy = 0
    this.relativeDifferenceEnergy = 0
    this.shapeError = 0
  }
}

/**
 * Fixed peak-envelope storage for temporal merge comparisons.
 */
export class PeakEnvelopeComparison {
  /**
   * Allocate paired peak vectors and their shared result object.
   *
   * @param {number} blockCount Positive envelope block count.
   */
  constructor(blockCount) {
    if (!Number.isInteger(blockCount) || blockCount < 1) {
      throw new RangeError('peak-envelope block count must be positive')
    }
    this.candidate = new Float32Array(blockCount)
    this.reference = new Float32Array(blockCount)
    this.result = new SignalComparison()
  }
}
