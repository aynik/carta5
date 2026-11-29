/** Fixed-capacity storage for ATRAC3plus gain detection and low-rate adjustment. */

import { GainRecord, GainRecordPlan } from './coding.js'
import {
  GAIN_DETECTION_BANDS,
  GAIN_DETECTION_MAX_CHANNELS,
  GAIN_DETECTION_WINDOW_SAMPLES,
  GAIN_SLOT_COUNT,
  GAIN_WINDOW_BLOCKS,
} from '../../core/constants.js'
import { PeakEnvelopeComparison, SignalComparison } from '../analysis.js'
import { GainScaleScratch } from '../transform.js'

/**
 * @typedef {object} GainDetectionRequest
 * @property {number} correlationStartBand First stereo-correlation band.
 * @property {number} bandCount Configured gain-band count, validated by the detector.
 * @property {number} spanShift Fractional gain-placement adjustment.
 * @property {i32} coreMode Resolved profile core-mode selector.
 * @property {boolean} lowMode Whether low-rate adjustment is active.
 * @property {number} channelCount Configured coding-unit channel count.
 */

/**
 * Stage-private owner for one coding-unit gain detector transaction.
 *
 * @property {GainDetectionRequest} request Configured detector geometry.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class GainDetectionScratch {
  /**
   * Allocate compact peak, delta, segment, and publication work.
   */
  constructor() {
    const plan = new GainRecordPlan(
      GAIN_DETECTION_MAX_CHANNELS,
      GAIN_DETECTION_BANDS
    )
    this.peaks = new Float32Array(GAIN_WINDOW_BLOCKS * 2)
    this.deltas = new Int32Array(GAIN_WINDOW_BLOCKS)
    this.levels = new Int32Array(GAIN_WINDOW_BLOCKS)
    this.segmentStarts = new Int32Array(GAIN_WINDOW_BLOCKS)
    this.segmentEnds = new Int32Array(GAIN_WINDOW_BLOCKS)
    this.records = plan.records
    this.plan = plan
    this.request = {}
    this.unitChannelBlocks = new Array(GAIN_DETECTION_MAX_CHANNELS)
    this.unitAnalysisStates = new Array(GAIN_DETECTION_MAX_CHANNELS)
  }
}

/**
 * Fixed storage shared by low-rate gain-record merge policy.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class GainRecordPolicyScratch {
  /**
   * Allocate detached merge, edit, and transition records.
   */
  constructor() {
    this.mergeIndices = new Int32Array(GAIN_SLOT_COUNT)
    this.stereoRecords = [new GainRecord(), new GainRecord()]
    this.mergedRecord = new GainRecord()
    this.band0Incumbent = new GainRecord()
    this.band0HasIncumbent = false
    this.transition = {
      entry: 0,
      location: 0,
      levelBefore: 0,
      levelAfter: 0,
      drop: 0,
    }
    this.edit = { type: 0, index: 0, location: 0, level: 0 }
  }
}

/**
 * Return the adjustment policy level required by one coding-unit profile.
 *
 * @param {number} channelCount Active coding-unit channels.
 * @param {number} coreMode Profile core-mode selector.
 * @returns {number} Negative one when adjustment is unused, otherwise a non-negative policy level.
 */
export function lowRateGainScratchDepth(channelCount, coreMode) {
  if (channelCount === 1) return coreMode < 0x10 ? 1 : -1
  if (channelCount === 2) return coreMode < 0x14 ? 2 : -1
  return -1
}

/**
 * Fixed numerical and policy work for low-rate gain adjustment.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class LowRateGainScratch {
  /**
   * Allocate reusable window, scale, envelope, and publication storage.
   */
  constructor() {
    this.source = new Float32Array(GAIN_DETECTION_WINDOW_SAMPLES)
    this.incumbent = new Float32Array(GAIN_DETECTION_WINDOW_SAMPLES)
    this.candidate = new Float32Array(GAIN_DETECTION_WINDOW_SAMPLES)
    this.gainScale = new GainScaleScratch()
    this.effect = new SignalComparison()
    this.peakEnvelopes = new PeakEnvelopeComparison(GAIN_WINDOW_BLOCKS)
    this.recordPolicy = new GainRecordPolicyScratch()
    this.publication = new GainRecordPlan(
      GAIN_DETECTION_MAX_CHANNELS,
      GAIN_DETECTION_BANDS
    )
  }
}

/**
 * Complete stage-private work shared by gain detection and adjustment.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class GainAnalysisScratch {
  /**
   * Allocate profile-neutral detection work. Adjustment storage is configured with the stream.
   */
  constructor() {
    this.detection = new GainDetectionScratch()
    this.adjustment = null
    this.adjustmentDepth = -1
  }

  /**
   * Configure low-rate adjustment storage for the active stream policy.
   *
   * @param {number} nestedDepth Negative one when the profile never adjusts gain.
   * @returns {LowRateGainScratch|null} Configured reusable adjustment storage.
   */
  configureAdjustment(nestedDepth) {
    if (
      !Number.isInteger(nestedDepth) ||
      nestedDepth < -1 ||
      nestedDepth > GAIN_DETECTION_MAX_CHANNELS
    ) {
      throw new RangeError('ATRAC3plus gain scratch depth is invalid')
    }
    if (nestedDepth < 0) {
      this.adjustment = null
    } else if (this.adjustment === null) {
      this.adjustment = new LowRateGainScratch()
    }
    this.adjustmentDepth = nestedDepth
    return this.adjustment
  }
}
