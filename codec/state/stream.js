/** Directional ATRAC3plus frame-state publication. */

import { copyDecoderState, publishDecoderState } from './decoder/image.js'
import { copyEncoderState, publishEncoderState } from './encoder.js'

/**
 * Rotate accepted frame syntax histories after all signal kernels succeed.
 *
 * @param {object} context Pipeline ownership context.
 * @returns {Function} History rotation stage.
 */
function rotateDecoderHistory(context) {
  const decoder = context.bufferPool.decoder
  const { topology } = decoder.state
  return (frame) => {
    for (let unit = 0; unit < topology.codingUnitCount; unit++) {
      const channels = topology.codingUnitChannels[unit]
      for (let ordinal = 0; ordinal < channels.length; ordinal++) {
        decoder.frame.channelBlocks[channels.at(ordinal)].rotateAfterSynthesis()
      }
    }
    return frame
  }
}

/**
 * Capture all ported ATRAC3plus state into detached storage before analysis.
 *
 * @param {object} context Pipeline ownership context.
 * @returns {Function} Transaction capture stage.
 */
export function beginEncoderFrame(context) {
  return (frame) => {
    copyEncoderState(
      context.bufferPool.encoder.state,
      context.bufferPool.encoder.frame,
      context.bufferPool.encoder.state.topology
    )
    frame.analysisStates = context.bufferPool.encoder.frame.analysisChannels
    frame.channelBlocks = context.bufferPool.encoder.frame.channelBlocks
    frame.sharedCodingUnits = context.bufferPool.encoder.frame.sharedCodingUnits
    frame.intensityCodingUnits =
      context.bufferPool.encoder.frame.intensityCodingUnits
    return frame
  }
}

/**
 * Consume one successful analyzed frame before stream output becomes visible.
 *
 * @param {object} context Pipeline ownership context.
 * @returns {Function} Analysis delay stage.
 */
export function delayEncoderFrame(context) {
  const delay = context.bufferPool.encoder.state.analysisToStreamDelay
  return (frame) => {
    frame.analysisDelayed = delay.consumeAfterAllocation()
    return frame
  }
}

/**
 * Publish frame histories only after delay acceptance or successful packing.
 *
 * @param {object} context Pipeline ownership context.
 * @returns {Function} Atomic commit stage.
 */
export function commitEncoderFrame(context) {
  const encoder = context.bufferPool.encoder
  return (frame) => {
    if (frame.committed) {
      throw new Error('ATRAC3plus frame was already committed')
    }
    if (!frame.analysisDelayed && !(frame.output instanceof Uint8Array)) {
      throw new Error(
        'ATRAC3plus frame cannot commit before successful packing'
      )
    }
    publishEncoderState(encoder.state, encoder.frame)
    encoder.state.lastAllocationAttempts = frame.allocationAttempts
    frame.committed = true
    return frame
  }
}

/**
 * Capture persistent syntax and history into the detached transaction.
 *
 * @param {object} context Pipeline ownership context.
 * @returns {Function} Transaction capture stage.
 */
export function beginDecoderFrame(context) {
  const decoder = context.bufferPool.decoder
  return (frame) => {
    copyDecoderState(decoder.state, decoder.frame, decoder.state.topology)
    return frame
  }
}

/**
 * Atomically publish the accepted decoder frame into persistent state.
 *
 * @param {object} context Pipeline ownership context.
 * @returns {Function} State publication stage.
 */
export function commitDecoderFrame(context) {
  const decoder = context.bufferPool.decoder
  const rotateHistory = rotateDecoderHistory(context)
  return (frame) => {
    rotateHistory(frame)
    publishDecoderState(decoder.state, decoder.frame)
    return frame
  }
}
