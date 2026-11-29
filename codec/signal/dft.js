/** Exact ATRAC3plus 16-point real-DFT primitive used by gain flatness analysis. */

import { DFT_16_TWIDDLES } from '../core/tables.js'
import { float32Round } from '../utils.js'

/**
 * Apply the two swaps in the fixed eight-pair bit-reversal permutation.
 *
 * @param {Float32Array} spectrum
 * @nativeUnchecked The caller validates the sixteen-sample input.
 */
function bitReverseComplexPairs16(spectrum) {
  // Complex pair 1 <-> 4.
  let temporary = spectrum[2]
  spectrum[2] = spectrum[8]
  spectrum[8] = temporary
  temporary = spectrum[3]
  spectrum[3] = spectrum[9]
  spectrum[9] = temporary

  // Complex pair 3 <-> 6.
  temporary = spectrum[6]
  spectrum[6] = spectrum[12]
  spectrum[12] = temporary
  temporary = spectrum[7]
  spectrum[7] = spectrum[13]
  spectrum[13] = temporary
}

/**
 * Apply the first two radix-4 butterflies to lanes 0..15 of a bit-reversed spectrum.
 *
 * @param {Float32Array} spectrum Mutable real DFT work buffer.
 * @param {number} scale Quarter-turn twiddle scalar (`twiddles[2]`).
 * @nativeUnchecked Callers validate the transform buffer length.
 */
function applyLeadRadix4Butterflies(spectrum, scale) {
  {
    const lane0 = spectrum[0]
    const lane1 = spectrum[1]
    const lane2 = spectrum[2]
    const lane3 = spectrum[3]
    const lane4 = spectrum[4]
    const lane5 = spectrum[5]
    const lane6 = spectrum[6]
    const lane7 = spectrum[7]
    const butterfly0 = lane0 + lane2
    const butterfly1 = lane1 + lane3
    const butterfly2 = lane1 - lane3
    const butterfly3 = lane4 + lane6
    const butterfly4 = lane5 + lane7
    const butterfly5 = lane5 - lane7
    const butterfly6 = lane0 - lane2
    const butterfly7 = lane4 - lane6
    spectrum[0] = float32Round(butterfly0 + butterfly3)
    spectrum[1] = float32Round(butterfly1 + butterfly4)
    spectrum[4] = float32Round(butterfly0 - butterfly3)
    spectrum[5] = float32Round(butterfly1 - butterfly4)
    spectrum[2] = float32Round(butterfly6 - butterfly5)
    spectrum[3] = float32Round(butterfly2 + butterfly7)
    spectrum[6] = float32Round(butterfly5 + butterfly6)
    spectrum[7] = float32Round(butterfly2 - butterfly7)
  }

  {
    const lane8 = spectrum[8]
    const lane9 = spectrum[9]
    const lane10 = spectrum[10]
    const lane11 = spectrum[11]
    const lane12 = spectrum[12]
    const lane13 = spectrum[13]
    const lane14 = spectrum[14]
    const lane15 = spectrum[15]
    const butterfly0 = lane8 + lane10
    const butterfly1 = lane9 + lane11
    const butterfly2 = lane9 - lane11
    const butterfly3 = lane8 - lane10
    const butterfly4 = lane14 + lane12
    const butterfly5 = lane13 + lane15
    const butterfly6 = lane13 - lane15
    const butterfly7 = lane12 - lane14
    spectrum[8] = float32Round(butterfly0 + butterfly4)
    spectrum[9] = float32Round(butterfly1 + butterfly5)
    spectrum[12] = float32Round(butterfly5 - butterfly1)
    const quarter0 = butterfly2 + butterfly7
    const quarter1 = butterfly3 - butterfly6
    spectrum[13] = float32Round(butterfly0 - butterfly4)
    const quarter2 = butterfly7 - butterfly2
    const quarter3 = butterfly6 + butterfly3
    spectrum[10] = float32Round((quarter1 - quarter0) * scale)
    spectrum[11] = float32Round((quarter1 + quarter0) * scale)
    spectrum[14] = float32Round((quarter2 - quarter3) * scale)
    spectrum[15] = float32Round((quarter2 + quarter3) * scale)
  }
}

/**
 * Unpack the half-size complex DFT output into a packed real DFT spectrum.
 *
 * @param {Float32Array} spectrum Mutable transform buffer.
 * @param {i32} length Real transform length (16 or 256).
 * @param {Float32Array} twiddles Twiddle table for the transform length.
 * @param {i32} lowStart Starting index for the ascending sine twiddle cursor.
 * @param {i32} highStart Starting index for the descending cosine twiddle cursor.
 * @returns {Float32Array} The transformed spectrum.
 * @nativeUnchecked Callers validate the transform and twiddle buffer capacities.
 */
function finishRealDft(spectrum, length, twiddles, lowStart, highStart) {
  /** @type {i32} */
  const halfLength = length >> 1
  for (let lane = 0; lane < halfLength; lane += 2) {
    const firstReal = spectrum[lane]
    const firstImaginary = spectrum[lane + 1]
    const secondReal = spectrum[halfLength + lane]
    const secondImaginary = spectrum[halfLength + lane + 1]
    spectrum[lane] = float32Round(firstReal + secondReal)
    spectrum[lane + 1] = float32Round(firstImaginary + secondImaginary)
    spectrum[halfLength + lane] = float32Round(firstReal - secondReal)
    spectrum[halfLength + lane + 1] = float32Round(
      firstImaginary - secondImaginary
    )
  }

  /** @type {i32} */
  let lowTwiddle = lowStart
  /** @type {i32} */
  let highTwiddle = highStart
  for (let forward = 2; forward < halfLength; forward += 2) {
    /** @type {i32} */
    const mirrored = length - forward
    const realDifference = spectrum[forward] - spectrum[mirrored]
    const imaginarySum = spectrum[forward + 1] + spectrum[mirrored + 1]
    const rotationReal = 0.5 - twiddles[highTwiddle]
    const rotationImaginary = twiddles[lowTwiddle]
    const rotatedReal =
      rotationReal * realDifference - rotationImaginary * imaginarySum
    const rotatedImaginary =
      rotationReal * imaginarySum + rotationImaginary * realDifference
    spectrum[forward] = float32Round(spectrum[forward] - rotatedReal)
    spectrum[forward + 1] = float32Round(
      spectrum[forward + 1] - rotatedImaginary
    )
    spectrum[mirrored] = float32Round(spectrum[mirrored] + rotatedReal)
    spectrum[mirrored + 1] = float32Round(
      spectrum[mirrored + 1] - rotatedImaginary
    )
    lowTwiddle++
    highTwiddle--
  }

  const originalImaginary = spectrum[1]
  spectrum[1] = float32Round(spectrum[0] - originalImaginary)
  spectrum[0] = float32Round(spectrum[0] + originalImaginary)
  return spectrum
}

/**
 * In-place 16-point real DFT used by gain flatness analysis.
 *
 * @param {Float32Array} spectrum Mutable 16-float real spectrum.
 * @returns {Float32Array} The transformed spectrum.
 * @nativeUnchecked The entry guard validates every fixed-size transform access.
 */
export function forwardRealDft16(spectrum) {
  if (!(spectrum instanceof Float32Array) || spectrum.length < 16) {
    throw new RangeError('ATRAC3plus 16-point DFT requires 16 floats')
  }
  bitReverseComplexPairs16(spectrum)
  applyLeadRadix4Butterflies(spectrum, DFT_16_TWIDDLES[2])
  return finishRealDft(spectrum, 16, DFT_16_TWIDDLES, 5, 7)
}
