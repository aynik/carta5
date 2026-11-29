/** ATRAC3plus correlation and low-rate signal comparison helpers. */

import { PeakEnvelopeComparison, SignalComparison } from '../state/analysis.js'
import {
  CORRELATION_CAP,
  CORRELATION_LOG_FALLBACK,
  CORRELATION_LOG_SCALE,
  CORRELATION_LOW,
  CORRELATION_LOW_DB,
} from '../core/constants.js'

/**
 * Convert the weaker normalized channel correlation into decibels.
 *
 * @param {i32} kind Correlation classification from zero through three.
 * @param {number} [ratio]
 * @returns {number}
 */
function lowerCorrelationDb(kind, ratio = 0) {
  if (kind === 0) return CORRELATION_LOW_DB
  let scaledLog = 0
  if (kind === 2) {
    scaledLog = Math.fround(Math.log(ratio) * CORRELATION_LOG_SCALE)
  } else if (kind === 3) {
    scaledLog = CORRELATION_LOG_FALLBACK
  }
  const correlation = Math.fround(-scaledLog)
  return correlation > CORRELATION_CAP ? CORRELATION_CAP : correlation
}

/**
 * Lower generic channel/difference powers to ATRAC3plus correlation decibels.
 *
 * @param {number} first First-channel power.
 * @param {number} second Second-channel power.
 * @param {number} difference Difference-channel power.
 * @returns {number} Correlation in decibels.
 */
export function channelCorrelationDb(first, second, difference) {
  let ratio
  if (first === 0) {
    ratio = second === 0 || difference === 0 ? CORRELATION_LOW : 1
  } else if (difference === 0) {
    ratio = CORRELATION_LOW
  } else if (second === 0) {
    ratio = 1
  } else {
    ratio = difference / (second > first ? second : first)
  }
  if (ratio === CORRELATION_LOW) return lowerCorrelationDb(0)
  if (ratio === 1) return lowerCorrelationDb(1)
  return ratio > 0 ? lowerCorrelationDb(2, ratio) : lowerCorrelationDb(3)
}

/**
 * Lower intensity-stereo channel/difference powers to reference decibels.
 *
 * @param {number} first First-channel power.
 * @param {number} second Second-channel power.
 * @param {number} difference Difference-channel power.
 * @returns {number} Intensity correlation in decibels.
 */
export function intensityCorrelationDb(first, second, difference) {
  /**
   * Report whether a floating-point measurement is non-finite and therefore unusable.
   *
   * @param {number} value
   * @returns {boolean}
   */
  const bad = (value) => value < 0 || Number.isNaN(value) || value === 0
  if ((bad(first) && bad(second)) || bad(difference)) {
    return lowerCorrelationDb(0)
  }
  if (bad(first) || bad(second)) return lowerCorrelationDb(1)
  const denominator = second > first ? second : first
  const ratioF32 = Math.fround(difference / denominator)
  const ratioF64 = difference / denominator
  if (ratioF32 === CORRELATION_LOW) return lowerCorrelationDb(0)
  if (ratioF32 === 1) return lowerCorrelationDb(1)
  return ratioF32 >= 0 ? lowerCorrelationDb(2, ratioF64) : lowerCorrelationDb(3)
}

/**
 * Exact two-row channel-correlation measurement used by intensity history.
 *
 * @param {Float32Array} firstLeft First left-channel segment.
 * @param {Float32Array} firstRight First right-channel segment.
 * @param {Float32Array} secondLeft Second left-channel segment.
 * @param {Float32Array} secondRight Second right-channel segment.
 * @returns {number} Combined correlation in decibels.
 */
export function channelCorrelationTwoSegments(
  firstLeft,
  firstRight,
  secondLeft,
  secondRight
) {
  let firstPower = 0
  let secondPower = 0
  let differencePower = 0
  const segmentLength = firstLeft.length
  for (let index = 0; index < segmentLength; index++) {
    const left0 = firstLeft[index]
    const right0 = firstRight[index]
    const delta0 = left0 - right0
    firstPower += left0 * left0
    secondPower += right0 * right0
    differencePower += delta0 * delta0

    const left1 = secondLeft[index]
    const right1 = secondRight[index]
    const delta1 = left1 - right1
    firstPower += left1 * left1
    secondPower += right1 * right1
    differencePower += delta1 * delta1
  }

  return channelCorrelationDb(
    Math.fround(firstPower),
    Math.fround(secondPower),
    Math.fround(differencePower)
  )
}

/**
 * Accumulate channel powers and left-minus-right power across one sample segment.
 *
 * @param {Float32Array} first First channel samples.
 * @param {Float32Array} second Second channel samples.
 * @param {i32} sampleCount Active sample count.
 * @param {Float32Array} destination Three-element power triplet (`[first, second, diff]`).
 * @returns {Float32Array} The populated destination triplet.
 */
export function channelAndDifferencePower(
  first,
  second,
  sampleCount,
  destination
) {
  let firstPower = 0
  let secondPower = 0
  let differencePower = 0
  for (let index = 0; index < sampleCount; index++) {
    const left = first[index]
    const right = second[index]
    const delta = left - right
    firstPower += left * left
    secondPower += right * right
    differencePower += delta * delta
  }
  destination[0] = Math.fround(firstPower)
  destination[1] = Math.fround(secondPower)
  destination[2] = Math.fround(differencePower)
  return destination
}

/**
 * Create caller-owned storage for exact aligned-signal energy and shape metrics.
 *
 * @returns {SignalComparison} Mutable comparison result.
 */
export function createSignalComparison() {
  return new SignalComparison()
}

/**
 * Compare aligned float32 signals using widened accumulation order.
 *
 * @param {Float32Array} candidate Candidate samples.
 * @param {Float32Array} reference Reference samples.
 * @param {SignalComparison} result Caller-owned result.
 * @param {number} [sampleCount] Compared prefix length.
 * @returns {SignalComparison} The supplied result.
 */
export function compareSignalsExact(
  candidate,
  reference,
  result,
  sampleCount = candidate?.length
) {
  if (
    !(candidate instanceof Float32Array) ||
    !(reference instanceof Float32Array) ||
    !Number.isInteger(sampleCount) ||
    sampleCount < 0 ||
    candidate.length < sampleCount ||
    reference.length < sampleCount ||
    !result
  ) {
    throw new RangeError('aligned signal comparison geometry is invalid')
  }
  let candidateEnergy = 0
  let referenceEnergy = 0
  let differenceEnergy = 0
  let correlation = 0
  for (let index = 0; index < sampleCount; index++) {
    const candidateValue = candidate[index]
    const referenceValue = reference[index]
    const difference = candidateValue - referenceValue
    candidateEnergy += candidateValue * candidateValue
    referenceEnergy += referenceValue * referenceValue
    differenceEnergy += difference * difference
    correlation += candidateValue * referenceValue
  }
  result.candidateEnergy = candidateEnergy
  result.referenceEnergy = referenceEnergy
  result.differenceEnergy = differenceEnergy
  result.relativeDifferenceEnergy =
    referenceEnergy > 0 ? differenceEnergy / referenceEnergy : 0
  let shapeError = 0
  if (candidateEnergy > 0 && referenceEnergy > 0) {
    correlation /= Math.sqrt(candidateEnergy * referenceEnergy)
    correlation = Math.max(-1, Math.min(1, correlation))
    shapeError = Math.max(0, 1 - correlation * correlation)
  } else if (candidateEnergy > 0 || referenceEnergy > 0) {
    shapeError = 1
  }
  result.shapeError = shapeError
  return result
}

/**
 * Allocate fixed peak-envelope storage for temporal merge comparisons.
 *
 * @param {number} blockCount Positive envelope block count.
 * @returns {PeakEnvelopeComparison} Reusable envelope comparison.
 */
export function createPeakEnvelopeComparison(blockCount) {
  return new PeakEnvelopeComparison(blockCount)
}

/**
 * Measure block peaks and store their indices in stable descending-magnitude order.
 *
 * @param {Float32Array} samples
 * @param {number} sourceOffset
 * @param {number} chunkLength
 * @param {Float32Array} destination
 */
function fillOrderedPeakEnvelope(
  samples,
  sourceOffset,
  chunkLength,
  destination
) {
  if (
    !(samples instanceof Float32Array) ||
    !Number.isInteger(sourceOffset) ||
    sourceOffset < 0 ||
    !Number.isInteger(chunkLength) ||
    chunkLength < 1 ||
    samples.length < sourceOffset + destination.length * chunkLength
  ) {
    throw new RangeError('peak-envelope source geometry is invalid')
  }
  for (let chunk = 0; chunk < destination.length; chunk++) {
    let maximum = 0
    const start = sourceOffset + chunk * chunkLength
    for (let sample = 0; sample < chunkLength; sample++) {
      const magnitude = Math.fround(Math.abs(samples[start + sample]))
      if (!Number.isNaN(magnitude) && magnitude > maximum) maximum = magnitude
    }
    destination[chunk] = maximum
  }
}

/**
 * Load the immutable side of one peak-envelope comparison.
 *
 * @param {Float32Array} samples Reference signal.
 * @param {number} sourceOffset First reference sample.
 * @param {number} chunkLength Samples per peak block.
 * @param {PeakEnvelopeComparison} scratch Reusable comparison storage.
 * @returns {PeakEnvelopeComparison} The supplied storage.
 */
export function loadPeakEnvelopeReference(
  samples,
  sourceOffset,
  chunkLength,
  scratch
) {
  fillOrderedPeakEnvelope(samples, sourceOffset, chunkLength, scratch.reference)
  return scratch
}

/**
 * Compare a candidate peak envelope against the previously loaded reference.
 *
 * @param {Float32Array} samples Candidate signal.
 * @param {number} sourceOffset First candidate sample.
 * @param {number} chunkLength Samples per peak block.
 * @param {PeakEnvelopeComparison} scratch Loaded comparison storage.
 * @returns {SignalComparison} Exact envelope comparison result.
 */
export function comparePeakEnvelopeCandidate(
  samples,
  sourceOffset,
  chunkLength,
  scratch
) {
  fillOrderedPeakEnvelope(samples, sourceOffset, chunkLength, scratch.candidate)
  return compareSignalsExact(
    scratch.candidate,
    scratch.reference,
    scratch.result
  )
}
