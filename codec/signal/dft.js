/** 256-point radix-2 real power spectrum for ATRAC3plus tone analysis. */

import {
  TONE_ANALYSIS_FRAME_SAMPLES,
  TONE_DFT_BINS,
} from '../core/constants.js'

const BIT_REVERSAL_256 = new Uint8Array(TONE_ANALYSIS_FRAME_SAMPLES)
const FFT_COS_128 = new Float64Array(TONE_DFT_BINS)
const FFT_SIN_128 = new Float64Array(TONE_DFT_BINS)

for (let i = 0; i < TONE_ANALYSIS_FRAME_SAMPLES; i++) {
  let x = i
  let r = 0
  for (let bit = 0; bit < 8; bit++) {
    r = (r << 1) | (x & 1)
    x >>= 1
  }
  BIT_REVERSAL_256[i] = r
}

for (let k = 0; k < TONE_DFT_BINS; k++) {
  const angle = (-2 * Math.PI * k) / TONE_ANALYSIS_FRAME_SAMPLES
  FFT_COS_128[k] = Math.cos(angle)
  FFT_SIN_128[k] = Math.sin(angle)
}

/**
 * Compute the 128-bin one-sided power spectrum of a 256-sample real signal.
 *
 * @param {Float32Array} source Input time-domain samples (256 samples).
 * @param {Float32Array} destination Caller-owned 128-bin power spectrum.
 * @param {Float64Array} realWork Caller-owned 256-sample real FFT scratch.
 * @param {Float64Array} imagWork Caller-owned 256-sample imaginary FFT scratch.
 * @returns {Float32Array} The populated power spectrum.
 */
export function powerSpectrum256(source, destination, realWork, imagWork) {
  if (
    !(source instanceof Float32Array) ||
    source.length < TONE_ANALYSIS_FRAME_SAMPLES ||
    !(destination instanceof Float32Array) ||
    destination.length < TONE_DFT_BINS ||
    !(realWork instanceof Float64Array) ||
    realWork.length < TONE_ANALYSIS_FRAME_SAMPLES ||
    !(imagWork instanceof Float64Array) ||
    imagWork.length < TONE_ANALYSIS_FRAME_SAMPLES
  ) {
    throw new RangeError(
      'ATRAC3plus 256-point DFT buffers have invalid geometry'
    )
  }

  for (let i = 0; i < TONE_ANALYSIS_FRAME_SAMPLES; i++) {
    realWork[BIT_REVERSAL_256[i]] = source[i]
    imagWork[i] = 0
  }

  for (let size = 2; size <= TONE_ANALYSIS_FRAME_SAMPLES; size <<= 1) {
    const half = size >> 1
    const stride = TONE_ANALYSIS_FRAME_SAMPLES / size
    for (let base = 0; base < TONE_ANALYSIS_FRAME_SAMPLES; base += size) {
      for (let j = 0; j < half; j++) {
        const twiddle = j * stride
        const wr = FFT_COS_128[twiddle]
        const wi = FFT_SIN_128[twiddle]
        const even = base + j
        const odd = even + half
        const tr = wr * realWork[odd] - wi * imagWork[odd]
        const ti = wr * imagWork[odd] + wi * realWork[odd]
        realWork[odd] = realWork[even] - tr
        imagWork[odd] = imagWork[even] - ti
        realWork[even] += tr
        imagWork[even] += ti
      }
    }
  }

  for (let bin = 0; bin < TONE_DFT_BINS; bin++) {
    const re = realWork[bin]
    const im = imagWork[bin]
    destination[bin] = Math.fround(re * re + im * im)
  }
  return destination
}
