/** Fixed-capacity storage for adaptive ATRAC3plus gain analysis. */

import { GainRecord, GainRecordPlan } from './coding.js'
import {
  GAIN_SLOT_COUNT,
  GAIN_WINDOW_BLOCKS,
  ARENA_ENTRIES,
  GAIN_DETECTION_CURRENT,
  GAIN_DETECTION_BANDS,
  GAIN_DETECTION_SAMPLES,
  GAIN_DETECTION_MAX_CHANNELS,
  GAIN_DETECTION_WINDOW_SAMPLES,
  GAIN_DETECTION_GROUP_ENTRIES,
  GAIN_DETECTION_NEXT,
  GAIN_DETECTION_NO_ENTRY,
  GAIN_DETECTION_PREVIOUS,
} from '../../core/constants.js'
import {
  GainEnvelopeScratch,
  GainMeasurementScratch,
  PeakEnvelopeComparison,
  SignalComparison,
} from '../analysis.js'
import { GainScaleScratch } from '../transform.js'

import { GAIN_POINT_FIELDS } from '../../core/tables.js'

/**
 * Translate a history generation and point ordinal into the flat gain-point arena index.
 *
 * @param {number} generation
 * @param {number} index
 * @returns {number} Flat arena index for the requested generation and ordinal.
 */
function generationSlot(generation, index) {
  return generation * GAIN_DETECTION_GROUP_ENTRIES + index
}

/**
 * One relinkable gain-point node shared by detector ordering and overflow reduction.
 *
 * @property {i32} index Gain-window block index.
 * @property {i32} delta Integral gain-level change.
 * @property {i32} nextActive Direct link to the next active point, or `-1`.
 * @property {i32} nextByIndex Direct link to the next indexed point, or `-1`.
 * @property {i32} previousByIndex Direct link to the preceding point, or `-1`.
 * @property {i32} disabled Whether reduction disabled this point.
 * @property {i32} step Integral weighted gain change.
 * @property {i32} hasLink Whether the point has a paired boundary.
 * @property {i32} linkGroupDelta Relative generation of the paired boundary.
 * @property {i32} linkIndex Ordinal of the paired boundary.
 * @property {i32} spanCost Accumulated bounded merge cost.
 * @property {i32} pointCount Number of detected points represented here.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
class GainPointWorkEntry {
  /**
   * Initialize one arena entry with empty ordering links and neutral gain-point fields.
   */
  constructor() {
    this.reset()
  }

  /**
   * Reset the reusable gain point work entry to its empty state without reallocating its storage.
   */
  reset() {
    this.index = 0
    this.delta = 0
    this.nextActive = GAIN_DETECTION_NO_ENTRY
    this.nextByIndex = GAIN_DETECTION_NO_ENTRY
    this.previousByIndex = GAIN_DETECTION_NO_ENTRY
    this.disabled = 0
    this.step = 0
    this.hasLink = 0
    this.linkGroupDelta = 0
    this.linkIndex = 0
    this.spanCost = 0
    this.pointCount = 0
  }
}

/**
 * Direct-index arena preserving detector point identity across searches.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class GainPointWorkArena {
  /**
   * Allocate every gain-point entry up front so detector searches only relink existing storage.
   */
  constructor() {
    this.entries = Array.from(
      { length: ARENA_ENTRIES },
      () => new GainPointWorkEntry()
    )
  }

  /**
   * Reset the reusable gain point work arena to its empty state without reallocating its storage.
   */
  reset() {
    for (const entry of this.entries) entry.reset()
  }

  /**
   * Resolve the next enabled gain-point entry.
   *
   * @param {i32} entry
   * @returns {i32}
   */
  nextActive(entry) {
    return this.entries[entry].nextActive
  }

  /**
   * Resolve the next node in gain-index order.
   *
   * @param {i32} entry
   * @returns {i32}
   */
  nextByIndex(entry) {
    return this.entries[entry].nextByIndex
  }

  /**
   * Resolve the previous node in gain-index order.
   *
   * @param {i32} entry
   * @returns {i32}
   */
  previousByIndex(entry) {
    return this.entries[entry].previousByIndex
  }

  /**
   * Store the direct link to the next active gain-point entry.
   *
   * @param {i32} entry
   * @param {i32} target
   */
  setNextActive(entry, target) {
    this.entries[entry].nextActive = target
  }

  /**
   * Store the direct link to the next gain point in index order.
   *
   * @param {i32} entry
   * @param {i32} target
   */
  setNextByIndex(entry, target) {
    this.entries[entry].nextByIndex = target
  }

  /**
   * Store the direct link to the previous gain point in index order.
   *
   * @param {i32} entry
   * @param {i32} target
   */
  setPreviousByIndex(entry, target) {
    this.entries[entry].previousByIndex = target
  }

  /**
   * Copy previous/current compact gain history into the detector arena generations.
   *
   * @param {GainDetectionBand} persisted
   */
  loadPersisted(persisted) {
    for (const [generation, persistedGroup] of [
      [GAIN_DETECTION_PREVIOUS, 0],
      [GAIN_DETECTION_CURRENT, 1],
    ]) {
      const count = Math.min(
        persisted.pointCounts[persistedGroup],
        GAIN_DETECTION_GROUP_ENTRIES
      )
      for (let index = 0; index < count; index++) {
        const source = persistedGroup * GAIN_DETECTION_GROUP_ENTRIES + index
        const destination = this.entries[generationSlot(generation, index)]
        destination.reset()
        for (const field of GAIN_POINT_FIELDS) {
          destination[field] = persisted.points[field][source]
        }
      }
    }
  }

  /**
   * Copy one gain-point generation from the arena to its compact persistent arrays.
   *
   * @param {GainDetectionBand} persisted
   * @param {number} persistedGroup
   * @param {number} generation
   * @param {number} count
   */
  persistGeneration(persisted, persistedGroup, generation, count) {
    const copied = Math.min(count, GAIN_DETECTION_GROUP_ENTRIES)
    for (let index = 0; index < copied; index++) {
      const source = this.entries[generationSlot(generation, index)]
      const destination = persistedGroup * GAIN_DETECTION_GROUP_ENTRIES + index
      for (const field of GAIN_POINT_FIELDS) {
        persisted.points[field][destination] = source[field]
      }
    }
  }

  /**
   * Rotate current and next gain-point generations into the persisted frame history.
   *
   * @param {GainDetectionBand} persisted
   */
  persistForNextFrame(persisted) {
    this.persistGeneration(
      persisted,
      0,
      GAIN_DETECTION_CURRENT,
      persisted.pointCounts[0]
    )
    this.persistGeneration(
      persisted,
      1,
      GAIN_DETECTION_NEXT,
      persisted.pointCounts[1]
    )
  }
}

/**
 * Detached interval, boundary cost, and predecessor state for one gain-point search candidate.
 *
 * @property {number} value Interpolated gain-envelope value.
 * @property {i32} stride Integral span weight for gain-step costs.
 * @property {i32} start First block of the candidate interval.
 * @property {i32} end Last block of the candidate interval.
 * @property {i32} windowStart First block of the containing window.
 * @property {i32} windowEnd Last block of the containing window.
 * @property {i32} expansions Permitted boundary expansion flags.
 * @property {i32} indexPosition Candidate position, or the no-entry sentinel.
 * @property {i32} pointCount Number of represented gain points.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
class PointSearchState {
  /**
   * Allocate boundary-cost vectors and initialize the search interval for one candidate gain point.
   */
  constructor() {
    this.boundaryStart = new Int32Array(2)
    this.boundaryEnd = new Int32Array(2)
    this.reset()
  }

  /**
   * Reset the reusable point search state to its empty state without reallocating its storage.
   */
  reset() {
    this.value = 0
    this.stride = 0
    this.boundaryStart.fill(0)
    this.boundaryEnd.fill(0)
    this.start = 0
    this.end = 0
    this.windowStart = 0
    this.windowEnd = 0
    this.expansions = 0
    this.indexPosition = GAIN_DETECTION_NO_ENTRY
    this.pointCount = 0
  }

  /**
   * Copy retained search-boundary arrays into this point-search state.
   *
   * @param {PointSearchState} source
   */
  copyBoundaryFrom(source) {
    this.boundaryStart.set(source.boundaryStart)
    this.boundaryEnd.set(source.boundaryEnd)
  }
}

/**
 * @typedef {object} GainBandState
 * @property {Int32Array} pointCounts Points in each history generation.
 * @property {Int32Array} disabledCounts Disabled points by generation.
 * @property {Int32Array} duplicateCounts Duplicate indices by generation.
 * @property {number} previousAbsoluteLevel Retained absolute detector level.
 * @property {i32} previousPeakIndex Previous window's peak location.
 * @property {i32} currentPeakIndex Current window's peak location.
 * @property {number} previousPeak Previous window's peak amplitude.
 * @property {number} currentPeak Current window's peak amplitude.
 */

/**
 * Allocate compact gain-band counters and previous/current peak metadata.
 *
 * @returns {GainBandState} Fresh counters and peak history for one detector band.
 */
function createBandState() {
  return {
    pointCounts: new Int32Array(3),
    disabledCounts: new Int32Array(3),
    duplicateCounts: new Int32Array(3),
    previousAbsoluteLevel: 0,
    previousPeakIndex: 0,
    currentPeakIndex: 0,
    previousPeak: 0,
    currentPeak: 0,
  }
}

/**
 * @typedef {object} GainPointSpan
 * @property {i32} index Candidate block index.
 * @property {i32} start First affected block.
 * @property {i32} end Last affected block.
 * @property {i32} startGroup History generation of the first boundary.
 * @property {i32} endGroup History generation of the last boundary.
 * @property {i32} skip Blocks consumed by this span.
 */

/**
 * @typedef {object} GainPointBudget
 * @property {i32} requestedBitCount Unclipped integral gain change.
 * @property {i32} bitCount Gain change after boundary saturation.
 * @property {boolean} saturationStart Whether the first boundary saturated.
 * @property {boolean} saturationEnd Whether the last boundary saturated.
 * @property {number} value Reference envelope magnitude.
 * @property {number} interpolationScale Envelope interpolation factor.
 */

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
 * @typedef {object} GainMergeFrontier
 * @property {Uint32Array} cost Unsigned candidate costs.
 * @property {Int32Array} first First gain-point indices.
 * @property {Int32Array} second Second gain-point indices.
 * @property {i32} length Populated candidate count, at most four.
 */

/**
 * @typedef {object} GainProbeSet
 * @property {Int32Array} entry Active gain-point indices.
 * @property {Uint8Array} hasCandidate Whether a probe has a legal merge.
 * @property {Uint32Array} cost Unsigned candidate costs.
 * @property {Int32Array} first First candidate gain-point indices.
 * @property {Int32Array} second Second candidate gain-point indices.
 * @property {i32} length Populated probe count, bounded by arena capacity.
 */

/**
 * @typedef {object} GainReductionCandidate
 * @property {number} cost Unsigned merge cost, including the full 32-bit range.
 * @property {i32} first First gain-point index.
 * @property {i32} second Second gain-point index.
 */

/**
 * @typedef {object} GainReductionAction
 * @property {boolean} merge Whether to merge rather than remove a point.
 * @property {i32} entry Point to remove when no merge is selected.
 * @property {number} cost Unsigned merge cost.
 * @property {i32} first First point of the selected merge.
 * @property {i32} second Second point of the selected merge.
 */

/**
 * Stage-private owner for one coding-unit gain detector transaction.
 *
 * @property {GainBandState} bandState Counters and peak history for the active band.
 * @property {GainPointSpan} span Reusable candidate interval.
 * @property {GainPointBudget} budget Reusable candidate bit budget.
 * @property {GainDetectionRequest} request Configured detector geometry.
 * @property {GainMergeFrontier} frontier Fixed-capacity merge candidates.
 * @property {GainProbeSet} probes Fixed-capacity active-point probes.
 * @property {GainReductionAction} action Reusable reduction decision.
 * @nativeStable Own data descriptors and field order stay fixed after construction.
 */
export class GainDetectionScratch {
  /**
   * Allocate complete detector, measurement, and envelope work.
   */
  constructor() {
    const plan = new GainRecordPlan(
      GAIN_DETECTION_MAX_CHANNELS,
      GAIN_DETECTION_BANDS
    )
    this.arena = new GainPointWorkArena()
    this.sentinels = Array.from({ length: 3 }, () => new GainPointWorkEntry())
    this.analysisWindow = new Float32Array(GAIN_DETECTION_SAMPLES)
    this.absoluteLevels = new Float32Array(GAIN_WINDOW_BLOCKS)
    this.scaleFactors = new Float32Array(GAIN_WINDOW_BLOCKS + 1)
    this.pointStates = Array.from(
      { length: GAIN_DETECTION_GROUP_ENTRIES },
      () => new PointSearchState()
    )
    this.bandState = createBandState()
    this.deltaSums = new Int32Array(GAIN_WINDOW_BLOCKS)
    this.idealDeltaSums = new Int32Array(GAIN_WINDOW_BLOCKS)
    this.eventLocations = new Int32Array(GAIN_DETECTION_GROUP_ENTRIES)
    this.eventDeltas = new Int32Array(GAIN_DETECTION_GROUP_ENTRIES)
    this.records = plan.records
    this.plan = plan
    this.request = {}
    this.unitChannelBlocks = new Array(GAIN_DETECTION_MAX_CHANNELS)
    this.unitAnalysisStates = new Array(GAIN_DETECTION_MAX_CHANNELS)
    this.measurement = new GainMeasurementScratch()
    this.envelope = new GainEnvelopeScratch()
    this.span = {
      index: 0,
      start: 0,
      end: 0,
      startGroup: 0,
      endGroup: 0,
      skip: 0,
    }
    this.budget = {
      requestedBitCount: 0,
      bitCount: 0,
      saturationStart: false,
      saturationEnd: false,
      value: 0,
      interpolationScale: 1,
    }
    this.frontier = {
      cost: new Uint32Array(4),
      first: new Int32Array(4),
      second: new Int32Array(4),
      length: 0,
    }
    this.probes = {
      entry: new Int32Array(GAIN_DETECTION_GROUP_ENTRIES),
      hasCandidate: new Uint8Array(GAIN_DETECTION_GROUP_ENTRIES),
      cost: new Uint32Array(GAIN_DETECTION_GROUP_ENTRIES),
      first: new Int32Array(GAIN_DETECTION_GROUP_ENTRIES),
      second: new Int32Array(GAIN_DETECTION_GROUP_ENTRIES),
      length: 0,
    }
    this.action = {
      merge: false,
      entry: GAIN_DETECTION_NO_ENTRY,
      cost: 0,
      first: 0,
      second: 0,
    }
    this.referencePrepared = false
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
