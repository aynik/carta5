/**
 * Streaming ATRAC3plus encoder pipeline.
 *
 * PCM passes through analysis, allocation, quantization, and packing.
 * Validation, detached state, retry, delay, commit, and output detachment
 * surround that semantic recipe.
 */

import { allocate } from '../allocation/stage.js'
import { BufferPool } from '../state/storage.js'
import { resolveProfile } from '../core/profiles.js'
import { FRAME_SAMPLES } from '../core/constants.js'
import { initializeEncoderStream } from '../state/encoder.js'
import { PCM_SCALE } from '../boundary/pcm.js'
import { analyze } from '../analysis/stage.js'
import {
  beginEncoderFrame,
  commitEncoderFrame,
  delayEncoderFrame,
} from '../state/stream.js'
import { pack } from '../packing.js'
import { quantize } from '../quantization/stage.js'
import { pipe } from '../utils.js'

/**
 * Validate and zero-pad one complete ATRAC3plus frame before state capture.
 * This preparatory stage accepts arbitrary valid sample counts while keeping
 * chunk/timeline adaptation outside the transform transaction.
 *
 * @param {object} context Pipeline ownership context.
 * @returns {Function} Validation stage.
 */
export function validateFrame(context) {
  const { profile } = context
  const pcmChannels = context.bufferPool.encoder.frame.pcmChannels
  return (input) => {
    const channels = Array.isArray(input) ? input : input?.channels
    const sampleCount = Array.isArray(input)
      ? FRAME_SAMPLES
      : (input?.sampleCount ?? FRAME_SAMPLES)
    if (
      !Array.isArray(channels) ||
      channels.length !== profile.channels ||
      !Number.isInteger(sampleCount) ||
      sampleCount < 0 ||
      sampleCount > FRAME_SAMPLES
    ) {
      throw new RangeError('ATRAC3plus PCM frame geometry is invalid')
    }
    for (let channel = 0; channel < channels.length; channel++) {
      const source = channels[channel]
      if (
        !(source instanceof Float32Array) ||
        source.length !== FRAME_SAMPLES
      ) {
        throw new RangeError(
          `Each ATRAC3plus PCM channel must contain ${FRAME_SAMPLES} float samples`
        )
      }
      pcmChannels[channel].set(source)
      pcmChannels[channel].fill(0, sampleCount)
    }
    return {
      channels:
        context.bufferPool.encoder.frame.pcmChannelViews[channels.length],
      channelCount: channels.length,
      sampleCount,
    }
  }
}

/**
 * Detach a packed frame; analysis-delay frames intentionally emit none.
 *
 * @returns {Function} Output stage.
 */
export function detachOutput() {
  return (frame) => (frame.output === null ? null : frame.output.slice())
}

/**
 * Allocate stream state and stable construction context.
 *
 * @param {object} options Maintained profile options.
 * @param {BufferPool} bufferPool Reusable codec storage.
 * @returns {object} Pipeline ownership context.
 */
function createEncoderContext(options, bufferPool) {
  const profile = resolveProfile(options)
  if (!profile) throw new RangeError('Unsupported ATRAC3plus encoder profile')
  initializeEncoderStream(profile, bufferPool.encoder)
  return { profile, bufferPool }
}

/**
 * Validate, scale normalized Web Audio PCM into pool storage, and zero-pad
 * in one pass before state capture.
 *
 * @param {object} context Pipeline ownership context.
 * @returns {Function} Validation and scaling stage.
 */
function validateAndScaleFrame(context) {
  const { profile } = context
  const pcmChannels = context.bufferPool.encoder.frame.pcmChannels
  const channelViews = context.bufferPool.encoder.frame.pcmChannelViews
  return (input) => {
    const channels = Array.isArray(input) ? input : input?.channels
    const sampleCount = Array.isArray(input)
      ? FRAME_SAMPLES
      : (input?.sampleCount ?? FRAME_SAMPLES)
    if (
      !Array.isArray(channels) ||
      channels.length !== profile.channels ||
      !Number.isInteger(sampleCount) ||
      sampleCount < 0 ||
      sampleCount > FRAME_SAMPLES
    ) {
      throw new RangeError('ATRAC3plus PCM frame geometry is invalid')
    }
    for (let channel = 0; channel < channels.length; channel++) {
      const source = channels[channel]
      if (
        !(source instanceof Float32Array) ||
        source.length !== FRAME_SAMPLES
      ) {
        throw new RangeError(
          `Each ATRAC3plus PCM channel must contain ${FRAME_SAMPLES} float samples`
        )
      }
      const destination = pcmChannels[channel]
      for (let sample = 0; sample < sampleCount; sample++) {
        destination[sample] = Math.fround(source[sample] * PCM_SCALE)
      }
      destination.fill(0, sampleCount)
    }
    return {
      channels: channelViews[channels.length],
      channelCount: channels.length,
      sampleCount,
    }
  }
}

/**
 * Compose one persistent encoder accepting normalized Web Audio PCM.
 *
 * The adapter reuses one codec-domain frame for the lifetime of the closure.
 * Initial analysis-delay frames return `null`.
 *
 * @param {object} [options] Maintained profile options.
 * @param {BufferPool} [bufferPool] Reusable state, frame, and scratch storage.
 * @returns {Function} One-frame encoder.
 */
export function encode(options = {}, bufferPool = new BufferPool()) {
  const context = createEncoderContext(options, bufferPool)
  return pipe(
    context,
    validateAndScaleFrame,
    beginEncoderFrame,
    analyze,
    allocate,
    quantize,
    delayEncoderFrame,
    pack,
    commitEncoderFrame,
    detachOutput
  )
}
