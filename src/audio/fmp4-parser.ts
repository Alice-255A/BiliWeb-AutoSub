export interface InitSegmentInfo {
  timescale: number;
  defaultSampleDuration: number;
  trackId: number;
}

export interface MediaSegmentInfo {
  baseMediaDecodeTime: number;
  hasTfdt: boolean;
  startTimeSec: number;
  durationSec: number;
}

export type Mp4ChunkKind = 'init' | 'media' | 'combined' | 'unknown';

export interface Mp4ChunkInfo {
  kind: Mp4ChunkKind;
  boxes: string[];
}

interface Mp4Box {
  type: string;
  offset: number;
  headerSize: number;
  payloadStart: number;
  end: number;
  size: number;
}

function isPrintableAscii(byte: number): boolean {
  return byte >= 0x20 && byte <= 0x7e;
}

function readUint64(view: DataView, offset: number): number {
  const hi = view.getUint32(offset, false);
  const lo = view.getUint32(offset + 4, false);
  return hi * 4294967296 + lo;
}

function readFlags24(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2];
}

function iterateBoxes(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number
): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let offset = start;

  while (offset + 8 <= end) {
    const size32 = view.getUint32(offset, false);
    const c0 = bytes[offset + 4];
    const c1 = bytes[offset + 5];
    const c2 = bytes[offset + 6];
    const c3 = bytes[offset + 7];

    if (
      !isPrintableAscii(c0) ||
      !isPrintableAscii(c1) ||
      !isPrintableAscii(c2) ||
      !isPrintableAscii(c3)
    ) {
      break;
    }

    const type = String.fromCharCode(c0, c1, c2, c3);
    let headerSize = 8;
    let boxSize = size32;

    if (size32 === 1) {
      if (offset + 16 > end) {
        break;
      }
      const size64 = readUint64(view, offset + 8);
      if (!Number.isFinite(size64) || size64 < 16) {
        break;
      }
      headerSize = 16;
      boxSize = size64;
    } else if (size32 === 0) {
      boxSize = end - offset;
    } else if (size32 < 8) {
      break;
    }

    if (type === 'uuid') {
      if (boxSize < headerSize + 16 || offset + headerSize + 16 > end) {
        break;
      }
      headerSize += 16;
    }

    const boxEnd = offset + boxSize;
    if (boxEnd > end || boxEnd <= offset) {
      break;
    }

    boxes.push({
      type,
      offset,
      headerSize,
      payloadStart: offset + headerSize,
      end: boxEnd,
      size: boxSize,
    });

    offset = boxEnd;
  }

  return boxes;
}

function createDataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Inspects top-level ISO BMFF boxes in a chunk and classifies it as
 * 'init', 'media', 'combined', or 'unknown'.
 */
export function inspectMp4Chunk(bytes: Uint8Array): Mp4ChunkInfo {
  if (!bytes || bytes.byteLength < 8) {
    return { kind: 'unknown', boxes: [] };
  }

  const view = createDataView(bytes);
  const topBoxes = iterateBoxes(bytes, view, 0, bytes.byteLength);
  const boxes = topBoxes.map((b) => b.type);

  const hasMoov = boxes.includes('moov');
  const hasMoof = boxes.includes('moof');

  let kind: Mp4ChunkKind = 'unknown';
  if (hasMoov && hasMoof) {
    kind = 'combined';
  } else if (hasMoov) {
    kind = 'init';
  } else if (hasMoof) {
    kind = 'media';
  }

  return { kind, boxes };
}

/**
 * Extracts only the initialization boxes (ftyp + moov) from an init or combined chunk.
 */
export function extractInitSegmentBytes(bytes: Uint8Array): Uint8Array | null {
  if (!bytes || bytes.byteLength < 8) return null;
  const view = createDataView(bytes);
  const topBoxes = iterateBoxes(bytes, view, 0, bytes.byteLength);

  const initBoxes = topBoxes.filter(
    (b) => b.type === 'ftyp' || b.type === 'moov'
  );
  if (!initBoxes.some((b) => b.type === 'moov')) {
    return null;
  }

  let totalLength = 0;
  for (const box of initBoxes) {
    totalLength += box.end - box.offset;
  }

  const out = new Uint8Array(totalLength);
  let cursor = 0;
  for (const box of initBoxes) {
    const slice = bytes.subarray(box.offset, box.end);
    out.set(slice, cursor);
    cursor += slice.byteLength;
  }
  return out;
}

function parseTkhdTrackId(
  bytes: Uint8Array,
  view: DataView,
  box: Mp4Box
): number | null {
  const p = box.payloadStart;
  const len = box.end - p;
  if (len < 16) return null;

  const version = bytes[p];
  if (version === 0) {
    return view.getUint32(p + 12, false);
  }
  if (version === 1) {
    if (len < 24) return null;
    return view.getUint32(p + 20, false);
  }
  return null;
}

function parseMdhdTimescale(
  bytes: Uint8Array,
  view: DataView,
  box: Mp4Box
): number | null {
  const p = box.payloadStart;
  const len = box.end - p;
  if (len < 16) return null;

  const version = bytes[p];
  if (version === 0) {
    return view.getUint32(p + 12, false);
  }
  if (version === 1) {
    if (len < 24) return null;
    return view.getUint32(p + 20, false);
  }
  return null;
}

function parseHdlrType(bytes: Uint8Array, box: Mp4Box): string | null {
  const p = box.payloadStart;
  const len = box.end - p;
  if (len < 12) return null;
  const c0 = bytes[p + 8];
  const c1 = bytes[p + 9];
  const c2 = bytes[p + 10];
  const c3 = bytes[p + 11];
  if (
    !isPrintableAscii(c0) ||
    !isPrintableAscii(c1) ||
    !isPrintableAscii(c2) ||
    !isPrintableAscii(c3)
  ) {
    return null;
  }
  return String.fromCharCode(c0, c1, c2, c3);
}

interface ParsedTrex {
  trackId: number;
  defaultSampleDuration: number;
}

function parseTrex(view: DataView, box: Mp4Box): ParsedTrex | null {
  const p = box.payloadStart;
  const len = box.end - p;
  if (len < 16) return null;
  const trackId = view.getUint32(p + 4, false);
  const defaultSampleDuration = view.getUint32(p + 12, false);
  return { trackId, defaultSampleDuration };
}

/**
 * Parses an fMP4 init segment (or combined segment) to extract timescale,
 * trackId, and defaultSampleDuration from moov -> trak/mvex.
 */
export function parseInitSegment(bytes: Uint8Array): InitSegmentInfo | null {
  if (!bytes || bytes.byteLength < 8) return null;

  const view = createDataView(bytes);
  const topBoxes = iterateBoxes(bytes, view, 0, bytes.byteLength);
  const moov = topBoxes.find((b) => b.type === 'moov');
  if (!moov) return null;

  const moovChildren = iterateBoxes(bytes, view, moov.payloadStart, moov.end);

  interface TrackCandidate {
    trackId: number;
    timescale: number;
    isAudio: boolean;
  }

  const candidates: TrackCandidate[] = [];

  for (const child of moovChildren) {
    if (child.type !== 'trak') continue;
    const trakChildren = iterateBoxes(bytes, view, child.payloadStart, child.end);

    let trackId = 0;
    let timescale = 0;
    let isAudio = false;

    for (const tc of trakChildren) {
      if (tc.type === 'tkhd') {
        const parsedId = parseTkhdTrackId(bytes, view, tc);
        if (parsedId !== null) {
          trackId = parsedId;
        }
      } else if (tc.type === 'mdia') {
        const mdiaChildren = iterateBoxes(bytes, view, tc.payloadStart, tc.end);
        for (const mc of mdiaChildren) {
          if (mc.type === 'mdhd') {
            const parsedTs = parseMdhdTimescale(bytes, view, mc);
            if (parsedTs !== null) {
              timescale = parsedTs;
            }
          } else if (mc.type === 'hdlr') {
            const handlerType = parseHdlrType(bytes, mc);
            if (handlerType === 'soun') {
              isAudio = true;
            }
          }
        }
      }
    }

    if (timescale > 0) {
      candidates.push({ trackId, timescale, isAudio });
    }
  }

  if (candidates.length === 0) return null;

  // Prefer explicit audio track ('soun') if multiple tracks exist
  const selected = candidates.find((c) => c.isAudio) ?? candidates[0];

  // Parse moov -> mvex -> trex for defaultSampleDuration
  const trexList: ParsedTrex[] = [];
  const mvex = moovChildren.find((b) => b.type === 'mvex');
  if (mvex) {
    const mvexChildren = iterateBoxes(bytes, view, mvex.payloadStart, mvex.end);
    for (const mc of mvexChildren) {
      if (mc.type === 'trex') {
        const trex = parseTrex(view, mc);
        if (trex) {
          trexList.push(trex);
        }
      }
    }
  }

  let defaultSampleDuration = 0;
  let trackId = selected.trackId;
  if (trexList.length > 0) {
    const matchingTrex =
      (trackId > 0 ? trexList.find((t) => t.trackId === trackId) : undefined) ??
      trexList[0];
    defaultSampleDuration = matchingTrex.defaultSampleDuration;
    if (trackId === 0) {
      trackId = matchingTrex.trackId;
    }
  }

  return {
    timescale: selected.timescale,
    defaultSampleDuration,
    trackId,
  };
}

interface ParsedTfhd {
  trackId: number;
  defaultSampleDuration?: number;
}

function parseTfhd(
  bytes: Uint8Array,
  view: DataView,
  box: Mp4Box
): ParsedTfhd | null {
  const p = box.payloadStart;
  const len = box.end - p;
  if (len < 8) return null;

  const flags = readFlags24(bytes, p + 1);
  const trackId = view.getUint32(p + 4, false);

  let cursor = p + 8;
  // 0x000001: base-data-offset-present (8 bytes)
  if ((flags & 0x000001) !== 0) {
    cursor += 8;
  }
  // 0x000002: sample-description-index-present (4 bytes)
  if ((flags & 0x000002) !== 0) {
    cursor += 4;
  }

  let defaultSampleDuration: number | undefined;
  // 0x000008: default-sample-duration-present (4 bytes)
  if ((flags & 0x000008) !== 0) {
    if (cursor + 4 > box.end) {
      return { trackId };
    }
    defaultSampleDuration = view.getUint32(cursor, false);
  }

  return { trackId, defaultSampleDuration };
}

function parseTfdt(
  bytes: Uint8Array,
  view: DataView,
  box: Mp4Box
): number | null {
  const p = box.payloadStart;
  const len = box.end - p;
  if (len < 8) return null;

  const version = bytes[p];
  if (version === 0) {
    return view.getUint32(p + 4, false);
  }
  if (version === 1) {
    if (len < 12) return null;
    return readUint64(view, p + 4);
  }
  return null;
}

function parseTrunDurationTicks(
  bytes: Uint8Array,
  view: DataView,
  box: Mp4Box,
  fallbackSampleDuration: number
): number | null {
  const p = box.payloadStart;
  const len = box.end - p;
  if (len < 8) return null;

  const flags = readFlags24(bytes, p + 1);
  const sampleCount = view.getUint32(p + 4, false);

  let cursor = p + 8;
  // 0x000001: data-offset-present (4 bytes)
  if ((flags & 0x000001) !== 0) {
    cursor += 4;
  }
  // 0x000004: first-sample-flags-present (4 bytes)
  if ((flags & 0x000004) !== 0) {
    cursor += 4;
  }

  if (cursor > box.end) return null;

  const hasDuration = (flags & 0x000100) !== 0;
  const hasSize = (flags & 0x000200) !== 0;
  const hasFlags = (flags & 0x000400) !== 0;
  const hasCto = (flags & 0x000800) !== 0;

  if (!hasDuration) {
    return sampleCount * Math.max(0, fallbackSampleDuration);
  }

  const perSampleBytes =
    4 + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);

  let totalTicks = 0;
  for (let i = 0; i < sampleCount; i++) {
    if (cursor + perSampleBytes > box.end) {
      break;
    }
    totalTicks += view.getUint32(cursor, false);
    cursor += perSampleBytes;
  }

  return totalTicks;
}

/**
 * Parses an fMP4 media segment (moof -> traf -> tfhd/tfdt/trun) to compute
 * exact baseMediaDecodeTime, startTimeSec, and durationSec.
 */
export function parseMediaSegment(
  bytes: Uint8Array,
  initInfo: InitSegmentInfo | null
): MediaSegmentInfo | null {
  if (!bytes || bytes.byteLength < 8) return null;

  const view = createDataView(bytes);
  const topBoxes = iterateBoxes(bytes, view, 0, bytes.byteLength);
  const moofBoxes = topBoxes.filter((b) => b.type === 'moof');
  if (moofBoxes.length === 0) return null;

  const effectiveInit = initInfo ?? parseInitSegment(bytes);
  const targetTrackId = effectiveInit?.trackId ?? 0;

  let firstBaseDecodeTime: number | null = null;
  let totalDurationTicks = 0;
  let foundValidTraf = false;

  for (const moof of moofBoxes) {
    const moofChildren = iterateBoxes(bytes, view, moof.payloadStart, moof.end);
    const trafBoxes = moofChildren.filter((b) => b.type === 'traf');
    if (trafBoxes.length === 0) continue;

    interface TrafParsed {
      trackId: number;
      tfdt: number | null;
      durationTicks: number;
      hasTrun: boolean;
    }

    const parsedTrafs: TrafParsed[] = [];

    for (const traf of trafBoxes) {
      const trafChildren = iterateBoxes(bytes, view, traf.payloadStart, traf.end);
      let tfhd: ParsedTfhd | null = null;
      let tfdt: number | null = null;
      const trunBoxes: Mp4Box[] = [];

      for (const tc of trafChildren) {
        if (tc.type === 'tfhd') {
          tfhd = parseTfhd(bytes, view, tc);
        } else if (tc.type === 'tfdt') {
          tfdt = parseTfdt(bytes, view, tc);
        } else if (tc.type === 'trun') {
          trunBoxes.push(tc);
        }
      }

      const defaultDur =
        tfhd?.defaultSampleDuration ?? effectiveInit?.defaultSampleDuration ?? 0;

      let trafDurationTicks = 0;
      let hasTrun = false;
      for (const trun of trunBoxes) {
        const ticks = parseTrunDurationTicks(bytes, view, trun, defaultDur);
        if (ticks !== null) {
          trafDurationTicks += ticks;
          hasTrun = true;
        }
      }

      if (tfdt !== null || hasTrun) {
        parsedTrafs.push({
          trackId: tfhd?.trackId ?? 0,
          tfdt,
          durationTicks: trafDurationTicks,
          hasTrun,
        });
      }
    }

    if (parsedTrafs.length === 0) continue;

    const chosen =
      targetTrackId > 0
        ? parsedTrafs.find((t) => t.trackId === targetTrackId)
        : parsedTrafs[0];
    if (!chosen) continue;

    foundValidTraf = true;
    if (firstBaseDecodeTime === null && chosen.tfdt !== null) {
      firstBaseDecodeTime = chosen.tfdt;
    }
    totalDurationTicks += chosen.durationTicks;
  }

  if (!foundValidTraf) return null;

  const hasTfdt = firstBaseDecodeTime !== null;
  const baseMediaDecodeTime = firstBaseDecodeTime ?? 0;
  const timescale =
    effectiveInit && effectiveInit.timescale > 0 ? effectiveInit.timescale : 0;

  return {
    baseMediaDecodeTime,
    hasTfdt,
    startTimeSec: timescale > 0 ? baseMediaDecodeTime / timescale : 0,
    durationSec: timescale > 0 ? totalDurationTicks / timescale : 0,
  };
}

/**
 * Concatenates an fMP4 init segment and a media segment into a single standalone buffer.
 */
export function combineInitAndMedia(
  init: Uint8Array,
  media: Uint8Array
): Uint8Array {
  const combined = new Uint8Array(init.byteLength + media.byteLength);
  combined.set(init, 0);
  combined.set(media, init.byteLength);
  return combined;
}
