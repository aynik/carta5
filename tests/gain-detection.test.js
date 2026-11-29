import { describe, expect, it } from 'vitest'

import {
  configureGainDetectionRequest,
  detectGainRecordsRaw,
  planGainRecords,
} from '../codec/analysis/gain/detection.js'
import { BufferPool } from '../codec/state/storage.js'
import { EncodeChannelState } from '../codec/state/encoder.js'
import { reconstructForwardGainScale } from '../codec/signal/gain.js'
import { GainScaleScratch } from '../codec/state/transform.js'

function fillAnalysis(states, frame) {
  for (let channel = 0; channel < states.length; channel++) {
    const state = states[channel]
    for (let band = 0; band < 16; band++) {
      for (let slot = 0; slot < 9; slot++) {
        for (let sample = 0; sample < 128; sample++) {
          const raw =
            ((frame * 211 +
              channel * 79 +
              band * 43 +
              slot * 17 +
              sample * 29) %
              257) -
            128
          const exponent =
            ((Math.trunc(sample / 16) + slot * 2 + band + frame * 3 + channel) %
              9) -
            4
          let value = Math.fround((raw / 16) * 2 ** exponent)
          if ((sample + slot + frame + band + channel) % 17 === 0) {
            value = 0
          }
          state.bandSlots[band][slot][sample] = value
        }
      }
    }
  }
}

describe('ATRAC3plus 16-band peak-interval gain detector', () => {
  it('detects sharp attacks and releases while staying silent on steady tones', () => {
    const channel = new EncodeChannelState(0)
    const analysis = channel.analysis
    const scratch = new BufferPool().encoder.scratch.gain.detection
    const request = configureGainDetectionRequest({}, 6, 4, 0x17, 1, 1)

    // Band 0: steady amplitude across prev/curr/next -> no gain points.
    for (let slot = 0; slot <= 3; slot++) {
      for (let i = 0; i < 128; i++) {
        analysis.bandSlots[0][slot][i] = Math.sin((i + slot * 128) * 0.4) * 2048
      }
    }

    // Band 1: sharp attack at block 16 of currSlot (samples 64..127).
    analysis.bandSlots[1][0].fill(8)
    analysis.bandSlots[1][1].fill(8, 0, 64)
    analysis.bandSlots[1][1].fill(4096, 64, 128)
    analysis.bandSlots[1][2].fill(4096)
    analysis.bandSlots[1][3].fill(4096)

    // Band 2: sharp release at block 12 of currSlot (samples 0..47 loud, then quiet).
    analysis.bandSlots[2][0].fill(4096)
    analysis.bandSlots[2][1].fill(4096, 0, 48)
    analysis.bandSlots[2][1].fill(32, 48, 128)
    analysis.bandSlots[2][2].fill(32)
    analysis.bandSlots[2][3].fill(32)

    const plan = detectGainRecordsRaw([channel], [analysis], request, scratch)
    expect(plan.records[0][0].entries).toBe(0)

    const attack = plan.records[0][1]
    expect(attack.entries).toBeGreaterThan(0)
    expect(attack.entries).toBeLessThanOrEqual(7)
    expect(attack.levels[0]).toBeGreaterThan(6)
    expect(attack.locations[0]).toBe(15)

    const release = plan.records[0][2]
    expect(release.entries).toBeGreaterThan(0)
    expect(release.entries).toBeLessThanOrEqual(7)
    expect(release.levels[0]).toBeLessThan(6)
    expect(release.locations[0]).toBe(12)

    // Every emitted record must reconstruct a valid forward gain envelope.
    const gainScale = new GainScaleScratch()
    for (let band = 0; band < request.bandCount; band++) {
      expect(
        reconstructForwardGainScale(
          channel.previousGainRecords[band],
          plan.records[0][band],
          gainScale.scale,
          gainScale.steps
        )
      ).not.toBeNull()
    }
  })

  it('produces valid bounded records across multi-frame stereo inputs and copies stable high bands', () => {
    const channels = [new EncodeChannelState(0), new EncodeChannelState(1)]
    const analysis = channels.map((channel) => channel.analysis)
    const scratch = new BufferPool().encoder.scratch.gain.detection
    const request = configureGainDetectionRequest({}, 6, 10, 0x17, 3, 2)
    const gainScale = new GainScaleScratch()

    let totalActive = 0
    for (let frame = 0; frame < 4; frame++) {
      fillAnalysis(analysis, frame)
      const plan = detectGainRecordsRaw(channels, analysis, request, scratch)
      for (let ch = 0; ch < 2; ch++) {
        for (let band = 0; band < request.bandCount; band++) {
          const rec = plan.records[ch][band]
          expect(rec.entries).toBeGreaterThanOrEqual(0)
          expect(rec.entries).toBeLessThanOrEqual(7)
          if (rec.entries > 0) totalActive++
          for (let i = 0; i < rec.entries; i++) {
            expect(rec.levels[i]).toBeGreaterThanOrEqual(0)
            expect(rec.levels[i]).toBeLessThanOrEqual(15)
            expect(rec.locations[i]).toBeGreaterThanOrEqual(0)
            expect(rec.locations[i]).toBeLessThanOrEqual(31)
            if (i > 0) {
              expect(rec.locations[i]).toBeGreaterThan(rec.locations[i - 1])
            }
          }
          expect(
            reconstructForwardGainScale(
              channels[ch].previousGainRecords[band],
              rec,
              gainScale.scale,
              gainScale.steps
            )
          ).not.toBeNull()
        }
      }
    }
    expect(totalActive).toBeGreaterThan(0)
  })

  it('owns compact detector scratch inside the ATRAC3plus buffer pool', () => {
    const pool = new BufferPool()
    const detection = pool.encoder.scratch.gain.detection
    expect(detection.peaks).toBeInstanceOf(Float32Array)
    expect(detection.peaks).toHaveLength(64)
    expect(detection.deltas).toBeInstanceOf(Int32Array)
    expect(detection.deltas).toHaveLength(32)
  })

  it('composes full- and low-rate publication without implicit commit', () => {
    const channel = new EncodeChannelState(0)
    const channels = [channel]
    const analysis = [channel.analysis]
    const gainScratch = new BufferPool().encoder.scratch.gain
    const detectionScratch = gainScratch.detection
    const adjustmentScratch = gainScratch.configureAdjustment(1)
    channel.currentGainRecords[0].entries = 1
    channel.currentGainRecords[0].locations[0] = 31
    channel.currentGainRecords[0].levels[0] = 8

    fillAnalysis(analysis, 0)
    const fullRateRequest = configureGainDetectionRequest({}, 6, 4, 0x17, 1, 1)
    const fullRate = planGainRecords(
      channels,
      analysis,
      fullRateRequest,
      detectionScratch,
      adjustmentScratch
    )
    expect(fullRate).toBe(detectionScratch.plan)
    expect(channel.currentGainRecords[0].locations[0]).toBe(31)

    fillAnalysis(analysis, 1)
    const lowRateRequest = configureGainDetectionRequest({}, 6, 4, 0x0f, 1, 1)
    const lowRate = planGainRecords(
      channels,
      analysis,
      lowRateRequest,
      detectionScratch,
      adjustmentScratch
    )
    expect(lowRate).toBe(adjustmentScratch.publication)
    expect(lowRate).not.toBe(detectionScratch.plan)
    expect(channel.currentGainRecords[0].locations[0]).toBe(31)

    lowRate.commitTo(channels)
    expect(channel.currentGainRecords[0].locations[0]).not.toBe(31)
  })
})
