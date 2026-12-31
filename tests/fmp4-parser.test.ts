import { describe, expect, it } from 'vitest';
import {
  combineInitAndMedia,
  extractInitSegmentBytes,
  inspectMp4Chunk,
  parseInitSegment,
  parseMediaSegment,
  type InitSegmentInfo,
} from '@/audio/fmp4-parser';

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function writeAscii(target: Uint8Array, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    target[offset + i] = str.charCodeAt(i);
  }
}

function makeBox(type: string, ...payloads: Uint8Array[]): Uint8Array {
  const body = concatBytes(...payloads);
  const out = new Uint8Array(8 + body.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength, false);
  writeAscii(out, 4, type);
  out.set(body, 8);
  return out;
}

function makeLargeBox(type: string, ...payloads: Uint8Array[]): Uint8Array {
  const body = concatBytes(...payloads);
  const total = 16 + body.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 1, false); // largesize indicator
  writeAscii(out, 4, type);
  view.setUint32(8, Math.floor(total / 4294967296), false);
  view.setUint32(12, total >>> 0, false);
  out.set(body, 16);
  return out;
}

function makeFullBox(
  type: string,
  version: number,
  flags: number,
  payload: Uint8Array
): Uint8Array {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return makeBox(type, header, payload);
}

function makeTkhd(version: 0 | 1, trackId: number): Uint8Array {
  if (version === 0) {
    const body = new Uint8Array(16);
    const view = new DataView(body.buffer);
    view.setUint32(8, trackId, false); // creation(4) + mod(4) -> trackId at +8
    return makeFullBox('tkhd', 0, 3, body);
  }
  const body = new Uint8Array(24);
  const view = new DataView(body.buffer);
  view.setUint32(16, trackId, false); // creation(8) + mod(8) -> trackId at +16
  return makeFullBox('tkhd', 1, 3, body);
}

function makeMdhd(version: 0 | 1, timescale: number): Uint8Array {
  if (version === 0) {
    const body = new Uint8Array(16);
    const view = new DataView(body.buffer);
    view.setUint32(8, timescale, false); // creation(4) + mod(4) -> timescale at +8
    return makeFullBox('mdhd', 0, 0, body);
  }
  const body = new Uint8Array(28);
  const view = new DataView(body.buffer);
  view.setUint32(16, timescale, false); // creation(8) + mod(8) -> timescale at +16
  return makeFullBox('mdhd', 1, 0, body);
}

function makeHdlr(handlerType: string): Uint8Array {
  const body = new Uint8Array(20);
  writeAscii(body, 4, handlerType); // pre_defined(4) + handler_type(4)
  return makeFullBox('hdlr', 0, 0, body);
}

function makeTrex(trackId: number, defaultSampleDuration: number): Uint8Array {
  const body = new Uint8Array(20);
  const view = new DataView(body.buffer);
  view.setUint32(0, trackId, false);
  view.setUint32(4, 1, false); // default_sample_description_index
  view.setUint32(8, defaultSampleDuration, false);
  return makeFullBox('trex', 0, 0, body);
}

function makeTfhd(
  trackId: number,
  options?: {
    baseDataOffset?: number;
    sampleDescriptionIndex?: number;
    defaultSampleDuration?: number;
  }
): Uint8Array {
  let flags = 0;
  const parts: Uint8Array[] = [];

  const trackBuf = new Uint8Array(4);
  new DataView(trackBuf.buffer).setUint32(0, trackId, false);
  parts.push(trackBuf);

  if (options?.baseDataOffset !== undefined) {
    flags |= 0x000001;
    const b = new Uint8Array(8);
    const v = new DataView(b.buffer);
    v.setUint32(0, Math.floor(options.baseDataOffset / 4294967296), false);
    v.setUint32(4, options.baseDataOffset >>> 0, false);
    parts.push(b);
  }
  if (options?.sampleDescriptionIndex !== undefined) {
    flags |= 0x000002;
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, options.sampleDescriptionIndex, false);
    parts.push(b);
  }
  if (options?.defaultSampleDuration !== undefined) {
    flags |= 0x000008;
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, options.defaultSampleDuration, false);
    parts.push(b);
  }

  return makeFullBox('tfhd', 0, flags, concatBytes(...parts));
}

function makeTfdt(version: 0 | 1, decodeTime: number): Uint8Array {
  if (version === 0) {
    const body = new Uint8Array(4);
    new DataView(body.buffer).setUint32(0, decodeTime >>> 0, false);
    return makeFullBox('tfdt', 0, 0, body);
  }
  const body = new Uint8Array(8);
  const view = new DataView(body.buffer);
  view.setUint32(0, Math.floor(decodeTime / 4294967296), false);
  view.setUint32(4, decodeTime >>> 0, false);
  return makeFullBox('tfdt', 1, 0, body);
}

function makeTrun(options: {
  sampleCount: number;
  dataOffset?: number;
  firstSampleFlags?: number;
  sampleDurations?: number[];
  sampleSizes?: number[];
  sampleFlags?: number[];
  sampleCtos?: number[];
}): Uint8Array {
  let flags = 0;
  const parts: Uint8Array[] = [];

  const countBuf = new Uint8Array(4);
  new DataView(countBuf.buffer).setUint32(0, options.sampleCount, false);
  parts.push(countBuf);

  if (options.dataOffset !== undefined) {
    flags |= 0x000001;
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, options.dataOffset, false);
    parts.push(b);
  }
  if (options.firstSampleFlags !== undefined) {
    flags |= 0x000004;
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, options.firstSampleFlags, false);
    parts.push(b);
  }

  const hasDur = Boolean(options.sampleDurations);
  const hasSize = Boolean(options.sampleSizes);
  const hasFlags = Boolean(options.sampleFlags);
  const hasCto = Boolean(options.sampleCtos);

  if (hasDur) flags |= 0x000100;
  if (hasSize) flags |= 0x000200;
  if (hasFlags) flags |= 0x000400;
  if (hasCto) flags |= 0x000800;

  if (hasDur || hasSize || hasFlags || hasCto) {
    for (let i = 0; i < options.sampleCount; i++) {
      if (hasDur) {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, options.sampleDurations![i], false);
        parts.push(b);
      }
      if (hasSize) {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, options.sampleSizes![i], false);
        parts.push(b);
      }
      if (hasFlags) {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, options.sampleFlags![i], false);
        parts.push(b);
      }
      if (hasCto) {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, options.sampleCtos![i], false);
        parts.push(b);
      }
    }
  }

  return makeFullBox('trun', 0, flags, concatBytes(...parts));
}

function makeFtyp(): Uint8Array {
  const payload = new Uint8Array(12);
  writeAscii(payload, 0, 'iso5');
  writeAscii(payload, 8, 'dash');
  return makeBox('ftyp', payload);
}

describe('fmp4-parser', () => {
  it('inspects init, media, combined, unknown, and 64-bit largesize chunks', () => {
    const ftyp = makeFtyp();
    const moov = makeBox(
      'moov',
      makeBox('trak', makeTkhd(0, 1), makeBox('mdia', makeMdhd(0, 48000)))
    );
    const moof = makeBox(
      'moof',
      makeBox('traf', makeTfhd(1), makeTfdt(0, 0), makeTrun({ sampleCount: 10 }))
    );
    const mdat = makeLargeBox('mdat', new Uint8Array([1, 2, 3, 4, 5, 6]));

    expect(inspectMp4Chunk(concatBytes(ftyp, moov))).toEqual({
      kind: 'init',
      boxes: ['ftyp', 'moov'],
    });

    expect(inspectMp4Chunk(concatBytes(moof, mdat))).toEqual({
      kind: 'media',
      boxes: ['moof', 'mdat'],
    });

    expect(inspectMp4Chunk(concatBytes(ftyp, moov, moof, mdat))).toEqual({
      kind: 'combined',
      boxes: ['ftyp', 'moov', 'moof', 'mdat'],
    });

    expect(inspectMp4Chunk(ftyp)).toEqual({
      kind: 'unknown',
      boxes: ['ftyp'],
    });
  });

  it('handles size=0 to-EOF boxes and non-zero byteOffset subarrays', () => {
    const moof = makeBox(
      'moof',
      makeBox('traf', makeTfhd(1), makeTfdt(0, 48000), makeTrun({ sampleCount: 10 }))
    );
    // Construct an mdat with size === 0 extending to end of buffer
    const mdatZero = new Uint8Array(12);
    new DataView(mdatZero.buffer).setUint32(0, 0, false);
    writeAscii(mdatZero, 4, 'mdat');
    mdatZero.set([9, 8, 7, 6], 8);

    const media = concatBytes(moof, mdatZero);
    // Embed inside a larger buffer with leading padding
    const padded = new Uint8Array(24 + media.byteLength);
    padded.set(media, 24);
    const slice = padded.subarray(24);

    expect(inspectMp4Chunk(slice)).toEqual({
      kind: 'media',
      boxes: ['moof', 'mdat'],
    });

    const parsed = parseMediaSegment(slice, {
      timescale: 48000,
      defaultSampleDuration: 1024,
      trackId: 1,
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.startTimeSec).toBeCloseTo(1.0, 6);
    expect(parsed!.durationSec).toBeCloseTo((10 * 1024) / 48000, 6);
  });

  it('parses v0 and v1 init segments including trackId, timescale, and trex defaultSampleDuration', () => {
    const initV0 = concatBytes(
      makeFtyp(),
      makeBox(
        'moov',
        makeBox(
          'trak',
          makeTkhd(0, 2),
          makeBox('mdia', makeHdlr('soun'), makeMdhd(0, 48000))
        ),
        makeBox('mvex', makeTrex(2, 1024))
      )
    );

    expect(parseInitSegment(initV0)).toEqual({
      timescale: 48000,
      defaultSampleDuration: 1024,
      trackId: 2,
    });

    const initV1 = concatBytes(
      makeFtyp(),
      makeBox(
        'moov',
        makeBox(
          'trak',
          makeTkhd(1, 5),
          makeBox('mdia', makeHdlr('soun'), makeMdhd(1, 44100))
        ),
        makeBox('mvex', makeTrex(5, 1024))
      )
    );

    expect(parseInitSegment(initV1)).toEqual({
      timescale: 44100,
      defaultSampleDuration: 1024,
      trackId: 5,
    });
  });

  it('selects audio (soun) track when multiple tracks exist in moov', () => {
    const multiTrackInit = concatBytes(
      makeFtyp(),
      makeBox(
        'moov',
        makeBox(
          'trak',
          makeTkhd(0, 1),
          makeBox('mdia', makeHdlr('vide'), makeMdhd(0, 90000))
        ),
        makeBox(
          'trak',
          makeTkhd(0, 2),
          makeBox('mdia', makeHdlr('soun'), makeMdhd(0, 48000))
        ),
        makeBox('mvex', makeTrex(1, 3000), makeTrex(2, 1024))
      )
    );

    expect(parseInitSegment(multiTrackInit)).toEqual({
      timescale: 48000,
      defaultSampleDuration: 1024,
      trackId: 2,
    });
  });

  it('parses v0 and v1 (64-bit) tfdt, tfhd defaultSampleDuration override, and trun per-sample durations', () => {
    const initInfo: InitSegmentInfo = {
      timescale: 48000,
      defaultSampleDuration: 1024,
      trackId: 1,
    };

    // Case 1: v1 64-bit tfdt > 2^32 (100,000s * 48,000 = 4,800,000,000 ticks)
    // plus tfhd overriding default_sample_duration to 960 with base_data_offset & sample_desc_idx present
    const decodeTime64 = 4800000000;
    const media64 = concatBytes(
      makeBox(
        'moof',
        makeBox(
          'traf',
          makeTfhd(1, {
            baseDataOffset: 123456,
            sampleDescriptionIndex: 1,
            defaultSampleDuration: 960,
          }),
          makeTfdt(1, decodeTime64),
          makeTrun({ sampleCount: 50 })
        )
      ),
      makeBox('mdat', new Uint8Array(16))
    );

    const parsed64 = parseMediaSegment(media64, initInfo);
    expect(parsed64).not.toBeNull();
    expect(parsed64!.baseMediaDecodeTime).toBe(decodeTime64);
    expect(parsed64!.startTimeSec).toBeCloseTo(100000, 6);
    expect(parsed64!.durationSec).toBeCloseTo((50 * 960) / 48000, 6); // 1.0s

    // Case 2: trun with explicit per-sample durations + sizes + flags + cto + dataOffset + firstSampleFlags
    const mediaPerSample = concatBytes(
      makeBox(
        'moof',
        makeBox(
          'traf',
          makeTfhd(1),
          makeTfdt(0, 240000), // 5.0s at 48kHz
          makeTrun({
            sampleCount: 4,
            dataOffset: 128,
            firstSampleFlags: 0x02000000,
            sampleDurations: [1024, 1024, 2048, 1024],
            sampleSizes: [200, 210, 220, 230],
            sampleFlags: [0, 0, 0, 0],
            sampleCtos: [0, 0, 0, 0],
          }),
          makeTrun({
            sampleCount: 2,
            sampleDurations: [4096, 2784],
          })
        )
      ),
      makeBox('mdat', new Uint8Array(16))
    );

    const parsedVar = parseMediaSegment(mediaPerSample, initInfo);
    expect(parsedVar).not.toBeNull();
    expect(parsedVar!.baseMediaDecodeTime).toBe(240000);
    expect(parsedVar!.startTimeSec).toBeCloseTo(5.0, 6);
    expect(parsedVar!.durationSec).toBeCloseTo(12000 / 48000, 6); // 0.25s
  });

  it('combines init and media segments into a valid standalone combined fMP4 and extracts init bytes cleanly', () => {
    const init = concatBytes(
      makeFtyp(),
      makeBox(
        'moov',
        makeBox('trak', makeTkhd(0, 1), makeBox('mdia', makeMdhd(0, 48000))),
        makeBox('mvex', makeTrex(1, 1024))
      )
    );
    const media = concatBytes(
      makeBox(
        'moof',
        makeBox(
          'traf',
          makeTfhd(1),
          makeTfdt(0, 480000), // 10.0s
          makeTrun({ sampleCount: 100 })
        )
      ),
      makeBox('mdat', new Uint8Array(32))
    );

    const combined = combineInitAndMedia(init, media);
    expect(combined.byteLength).toBe(init.byteLength + media.byteLength);
    expect(inspectMp4Chunk(combined)).toEqual({
      kind: 'combined',
      boxes: ['ftyp', 'moov', 'moof', 'mdat'],
    });

    // parseMediaSegment auto-parses moov when initInfo is null on a combined buffer
    const mediaInfo = parseMediaSegment(combined, null);
    expect(mediaInfo).not.toBeNull();
    expect(mediaInfo!.startTimeSec).toBeCloseTo(10.0, 6);
    expect(mediaInfo!.durationSec).toBeCloseTo((100 * 1024) / 48000, 6);

    const extracted = extractInitSegmentBytes(combined);
    expect(extracted).not.toBeNull();
    expect(inspectMp4Chunk(extracted!)).toEqual({
      kind: 'init',
      boxes: ['ftyp', 'moov'],
    });
  });

  it('handles malformed, truncated, and adversarial buffers without throwing', () => {
    // Empty and short buffers
    expect(inspectMp4Chunk(new Uint8Array(0))).toEqual({ kind: 'unknown', boxes: [] });
    expect(inspectMp4Chunk(new Uint8Array([0, 0, 0, 4]))).toEqual({ kind: 'unknown', boxes: [] });
    expect(parseInitSegment(new Uint8Array(0))).toBeNull();
    expect(parseMediaSegment(new Uint8Array(0), null)).toBeNull();

    // All zeros
    const zeros = new Uint8Array(64);
    expect(inspectMp4Chunk(zeros)).toEqual({ kind: 'unknown', boxes: [] });
    expect(parseInitSegment(zeros)).toBeNull();

    // Invalid size < 8 (size = 4 with valid ASCII 4CC)
    const badSmallSize = new Uint8Array(16);
    new DataView(badSmallSize.buffer).setUint32(0, 4, false);
    writeAscii(badSmallSize, 4, 'moov');
    expect(inspectMp4Chunk(badSmallSize)).toEqual({ kind: 'unknown', boxes: [] });

    // Truncated box claiming huge size
    const truncated = new Uint8Array(16);
    new DataView(truncated.buffer).setUint32(0, 999999, false);
    writeAscii(truncated, 4, 'moov');
    expect(inspectMp4Chunk(truncated)).toEqual({ kind: 'unknown', boxes: [] });
    expect(parseInitSegment(truncated)).toBeNull();

    // Truncated largesize header (< 16 bytes)
    const truncLarge = new Uint8Array(12);
    new DataView(truncLarge.buffer).setUint32(0, 1, false);
    writeAscii(truncLarge, 4, 'mdat');
    expect(inspectMp4Chunk(truncLarge)).toEqual({ kind: 'unknown', boxes: [] });

    // Adversarial trun claiming 0xFFFFFFFF samples inside a tiny buffer
    const evilTrunBody = new Uint8Array(8);
    new DataView(evilTrunBody.buffer).setUint32(0, 0xffffffff, false);
    const evilMedia = makeBox(
      'moof',
      makeBox(
        'traf',
        makeTfhd(1),
        makeTfdt(0, 48000),
        makeFullBox('trun', 0, 0x000100, evilTrunBody)
      )
    );
    const parsedEvil = parseMediaSegment(evilMedia, {
      timescale: 48000,
      defaultSampleDuration: 1024,
      trackId: 1,
    });
    expect(parsedEvil).not.toBeNull();
    expect(parsedEvil!.startTimeSec).toBeCloseTo(1.0, 6);
    expect(Number.isFinite(parsedEvil!.durationSec)).toBe(true);
  });

  it('distinguishes explicit tfdt=0 from missing tfdt and ignores non-matching trackId trafs', () => {
    const audioInit: InitSegmentInfo = {
      timescale: 48000,
      defaultSampleDuration: 1024,
      trackId: 2,
    };

    // Segment with explicit tfdt === 0 (e.g. seeking back to 00:00)
    const segZero = makeBox(
      'moof',
      makeBox('traf', makeTfhd(2), makeTfdt(0, 0), makeTrun({ sampleCount: 10 }))
    );
    const parsedZero = parseMediaSegment(segZero, audioInit);
    expect(parsedZero).not.toBeNull();
    expect(parsedZero!.hasTfdt).toBe(true);
    expect(parsedZero!.baseMediaDecodeTime).toBe(0);
    expect(parsedZero!.startTimeSec).toBe(0);

    // Segment without tfdt box
    const segNoTfdt = makeBox(
      'moof',
      makeBox('traf', makeTfhd(2), makeTrun({ sampleCount: 10 }))
    );
    const parsedNoTfdt = parseMediaSegment(segNoTfdt, audioInit);
    expect(parsedNoTfdt).not.toBeNull();
    expect(parsedNoTfdt!.hasTfdt).toBe(false);

    // Video-only moof (trackId=1) must NOT silently fall back when audioInit targets trackId=2
    const videoOnlyMoof = makeBox(
      'moof',
      makeBox('traf', makeTfhd(1), makeTfdt(0, 900000), makeTrun({ sampleCount: 30 }))
    );
    expect(parseMediaSegment(videoOnlyMoof, audioInit)).toBeNull();
  });
});
