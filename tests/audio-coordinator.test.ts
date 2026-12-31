// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AudioCoordinator,
  type Fmp4SegmentPayload,
} from '@/content/audio-coordinator';
import { BILI_AUTOSUB_BRIDGE_SOURCE } from '@/shared/types';

function createMockVideo(initialTime = 0, paused = false, playbackRate = 1): HTMLVideoElement {
  const video = document.createElement('video');
  let curTime = initialTime;
  let isPaused = paused;
  let rate = playbackRate;

  Object.defineProperty(video, 'currentTime', {
    get: () => curTime,
    set: (v: number) => {
      curTime = v;
    },
    configurable: true,
  });
  Object.defineProperty(video, 'paused', {
    get: () => isPaused,
    configurable: true,
  });
  Object.defineProperty(video, 'playbackRate', {
    get: () => rate,
    set: (v: number) => {
      rate = v;
    },
    configurable: true,
  });
  (video as unknown as { __setPaused: (p: boolean) => void }).__setPaused = (p: boolean) => {
    isPaused = p;
  };
  return video;
}

function emitMseSegment(
  segmentId: string,
  startTimeSec: number,
  durationSec: number,
  byteSize = 256
): void {
  const bytes = new Uint8Array(byteSize);
  bytes[0] = 0x66;
  const event = new MessageEvent('message', {
    source: window,
    data: {
      source: BILI_AUTOSUB_BRIDGE_SOURCE,
      direction: 'main-to-content',
      type: 'MSE_AUDIO_SEGMENT',
      segmentId,
      mimeType: 'audio/mp4;codecs="mp4a.40.2"',
      fmp4Buffer: bytes.buffer,
      startTimeSec,
      durationSec,
      timescale: 48000,
    },
  });
  window.dispatchEvent(event);
}

describe('AudioCoordinator MSE sliding-window scheduler', () => {
  const coordinators: AudioCoordinator[] = [];

  afterEach(() => {
    while (coordinators.length > 0) {
      coordinators.pop()?.destroy();
    }
  });

  it('paces a 21-segment burst (00:00..01:42 like BV12c2LzDEwF) and drains every segment past 00:51 without drops', async () => {
    const dispatched: Fmp4SegmentPayload[] = [];
    const coord = new AudioCoordinator({
      onFmp4Segment: (seg) => dispatched.push(seg),
      onPcmChunk: vi.fn(),
      onAudioModeChange: vi.fn(),
    });
    coordinators.push(coord);

    const video = createMockVideo(0, false);
    coord.attachVideo(video, 'video:BV12c2LzDEwF:p1');
    await coord.setActive(true, 'auto');

    // Burst all 21 prebuffered segments at once (simulating late-enable / replay / fast DASH buffer)
    const segDur = 5.0155;
    for (let i = 0; i < 21; i++) {
      const start = Number((i * segDur).toFixed(3));
      const dur = i === 20 ? 1.83 : segDur;
      emitMseSegment(`mse-1-${i + 1}-${Math.round(start * 1000)}`, start, dur);
    }

    // Must pace in-flight dispatch to 4 instead of blasting all 21 into offscreen
    expect(dispatched).toHaveLength(4);
    expect(dispatched.map((d) => Math.round(d.startTimeSec))).toEqual([0, 5, 10, 15]);

    // Settle every dispatched job (fast WebGPU ~400ms each) and verify all 21 drain smoothly!
    const completedStarts: number[] = [];
    let cursor = 0;
    while (cursor < dispatched.length) {
      const job = dispatched[cursor++];
      completedStarts.push(Number(job.startTimeSec.toFixed(2)));
      coord.handleMseJobSettled(job.segmentKey, job.jobId, 'done', 400);
    }

    expect(completedStarts).toHaveLength(21);
    // Segments past 00:51 (50.16s .. 100.31s) must all be transcribed!
    expect(completedStarts.filter((t) => t >= 50)).toHaveLength(11);
    expect(coord.getContiguousBufferedUntilSec(0)).toBeGreaterThan(101);
  });

  it('recovers cancelled and skipped segments on seek and rewind without permanent blackouts', async () => {
    const dispatched: Fmp4SegmentPayload[] = [];
    const coord = new AudioCoordinator({
      onFmp4Segment: (seg) => dispatched.push(seg),
      onPcmChunk: vi.fn(),
      onAudioModeChange: vi.fn(),
    });
    coordinators.push(coord);

    const video = createMockVideo(0, false);
    coord.attachVideo(video, 'video:BV12c2LzDEwF:p1');
    await coord.setActive(true, 'auto');

    for (let i = 0; i < 16; i++) {
      emitMseSegment(`mse-1-${i + 1}`, i * 5, 5);
    }
    expect(dispatched).toHaveLength(4); // 0, 5, 10, 15

    // Simulate seek forward to 55s: offscreen cancels 0, 5, 10, 15
    const cancelledKeys = dispatched.map((d) => d.segmentKey);
    video.currentTime = 55;
    coord.handleSeek(55);
    coord.handleSeekSettled(55, cancelledKeys);

    // Next dispatched jobs must cover 55s+ immediately!
    const afterSeek = dispatched.slice(4);
    expect(afterSeek).toHaveLength(4);
    expect(afterSeek.map((d) => d.startTimeSec)).toEqual([55, 60, 65, 70]);

    // Simulate video advancing to 64s so offscreen skips stale seg 55 while completing 60, 65, 70
    video.currentTime = 64;
    coord.handleMseJobSettled(afterSeek[0].segmentKey, afterSeek[0].jobId, 'skipped');
    coord.handleMseJobSettled(afterSeek[1].segmentKey, afterSeek[1].jobId, 'done', 450);
    coord.handleMseJobSettled(afterSeek[2].segmentKey, afterSeek[2].jobId, 'done', 450);
    coord.handleMseJobSettled(afterSeek[3].segmentKey, afterSeek[3].jobId, 'done', 450);

    // Drain remaining 75s
    const job75 = dispatched.find((d) => d.startTimeSec === 75);
    expect(job75).toBeDefined();
    coord.handleMseJobSettled(job75!.segmentKey, job75!.jobId, 'done', 450);

    // Now user rewinds back to 0:00 — cancelled 0..15 MUST still be recoverable!
    const beforeRewindLen = dispatched.length;
    video.currentTime = 0;
    coord.handleSeek(0);
    coord.handleSeekSettled(0, []);

    const afterRewind = dispatched.slice(beforeRewindLen);
    expect(afterRewind.map((d) => d.startTimeSec)).toEqual([0, 5, 10, 15]);

    // And if user seeks back to 55s later, skipped seg 55 is STILL recoverable!
    const rewindKeys = afterRewind.map((d) => d.segmentKey);
    const beforeSeek55Len = dispatched.length;
    video.currentTime = 55;
    coord.handleSeek(55);
    coord.handleSeekSettled(55, rewindKeys);
    expect(dispatched.slice(beforeSeek55Len).map((d) => d.startTimeSec)).toContain(55);
  });

  it('ignores stale settlement from an older jobId when a newer dispatch is already in flight', async () => {
    const dispatched: Fmp4SegmentPayload[] = [];
    const coord = new AudioCoordinator({
      onFmp4Segment: (seg) => dispatched.push(seg),
      onPcmChunk: vi.fn(),
      onAudioModeChange: vi.fn(),
    });
    coordinators.push(coord);

    const video = createMockVideo(0, false);
    coord.attachVideo(video, 'video:BV1race:p1');
    await coord.setActive(true, 'auto');

    emitMseSegment('seg-0', 0, 5);
    expect(dispatched).toHaveLength(1);
    const firstJob = dispatched[0];

    // Seek settles cancellation synchronously, then immediately re-dispatches seg-0 with a NEW jobId
    coord.handleSeekSettled(0, [firstJob.segmentKey]);
    expect(dispatched).toHaveLength(2);
    const secondJob = dispatched[1];
    expect(secondJob.jobId).not.toBe(firstJob.jobId);

    // Late async 'cancelled' push from firstJob must NOT revert secondJob or spawn a 3rd duplicate
    coord.handleMseJobSettled(firstJob.segmentKey, firstJob.jobId, 'cancelled');
    expect(dispatched).toHaveLength(2);
  });

  it('leads ahead of playhead on slow WASM backends while playing, and transcribes exact playhead when paused', async () => {
    const dispatched: Fmp4SegmentPayload[] = [];
    const coord = new AudioCoordinator({
      onFmp4Segment: (seg) => dispatched.push(seg),
      onPcmChunk: vi.fn(),
      onAudioModeChange: vi.fn(),
    });
    coordinators.push(coord);

    const video = createMockVideo(0, false);
    coord.attachVideo(video, 'video:BV1wasm:p1');
    await coord.setActive(true, 'auto');

    for (let i = 0; i < 12; i++) {
      emitMseSegment(`seg-${i}`, i * 5, 5);
    }
    // Initial dispatch before speed measurement: 4 in-flight (0, 5, 10, 15)
    expect(dispatched).toHaveLength(4);

    // Simulate slow WASM inference (~6000ms per 5s segment) and playhead advancing to 23s
    video.currentTime = 23;
    for (const j of dispatched.slice()) {
      coord.handleMseJobSettled(j.segmentKey, j.jobId, 'done', 6000);
    }

    // With ewmaAsrSec = 6s (lead = 7.2s -> 23 + 7.2 = 30.2s):
    // - Segments [20..25] & [25..30] end <= 30.2 (would mostly/fully expire before WASM finishes!)
    // - Segment [30..35] ends at 35 > 30.2 -> dispatched first so it lands BEFORE 30s plays!
    // - Slow backend caps concurrent in-flight to 1 to avoid stale queue lag!
    const slowDispatched = dispatched.slice(4);
    expect(slowDispatched).toHaveLength(1);
    expect(slowDispatched.map((d) => d.startTimeSec)).toEqual([30]);

    // If user pauses at 23s and the slot frees up, lead drops to 0 so [20..25] transcribes immediately!
    (video as unknown as { __setPaused: (p: boolean) => void }).__setPaused(true);
    coord.handleMseJobSettled(slowDispatched[0].segmentKey, slowDispatched[0].jobId, 'done', 6000);
    expect(dispatched[dispatched.length - 1].startTimeSec).toBe(20);
  });

  it('computes contiguous bufferedUntilSec accurately without masking gaps', async () => {
    const dispatched: Fmp4SegmentPayload[] = [];
    const coord = new AudioCoordinator({
      onFmp4Segment: (seg) => dispatched.push(seg),
      onPcmChunk: vi.fn(),
      onAudioModeChange: vi.fn(),
    });
    coordinators.push(coord);

    const video = createMockVideo(0, false);
    coord.attachVideo(video, 'video:BV1gap:p1');
    await coord.setActive(true, 'auto');

    // Segments 0..5, 5..10, and far-away 95..100 (with gap 10..95)
    emitMseSegment('s0', 0, 5);
    emitMseSegment('s1', 5, 5);
    emitMseSegment('s19', 95, 5);

    for (const j of dispatched.slice()) {
      coord.handleMseJobSettled(j.segmentKey, j.jobId, 'done', 300);
    }

    // Contiguous frontier from playhead=0 is 10s, NOT 100s!
    expect(coord.getContiguousBufferedUntilSec(0)).toBe(10);
    // From playhead=96s, contiguous frontier is 100s
    expect(coord.getContiguousBufferedUntilSec(96)).toBe(100);
  });
});
