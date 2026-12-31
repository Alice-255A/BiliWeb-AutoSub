import { normalizeLanguageCode } from '../shared/languages';
import type {
  SubtitleCue,
  SubtitleDisplayMode,
  TranslationEngineUsed,
} from '../shared/types';

export interface CueTranslationUpdate {
  id: string;
  translatedText: string;
  targetLang: string;
  engine: TranslationEngineUsed;
}

function normalizeCueText(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function computeOverlapRatio(a: SubtitleCue, b: SubtitleCue): number {
  const overlapStart = Math.max(a.startTime, b.startTime);
  const overlapEnd = Math.min(a.endTime, b.endTime);
  const overlap = Math.max(0, overlapEnd - overlapStart);
  if (overlap <= 0) return 0;

  const durA = Math.max(0.05, a.endTime - a.startTime);
  const durB = Math.max(0.05, b.endTime - b.startTime);
  return overlap / Math.min(durA, durB);
}

function computeTextSimilarity(normA: string, normB: string): number {
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  if (normA.includes(normB) || normB.includes(normA)) {
    return Math.min(normA.length, normB.length) / Math.max(normA.length, normB.length);
  }

  // Character bigram Jaccard similarity for short chunk-boundary overlaps
  const toBigrams = (s: string): Set<string> => {
    const set = new Set<string>();
    if (s.length < 2) {
      set.add(s);
      return set;
    }
    for (let i = 0; i < s.length - 1; i++) {
      set.add(s.slice(i, i + 2));
    }
    return set;
  };

  const setA = toBigrams(normA);
  const setB = toBigrams(normB);
  let intersection = 0;
  for (const bg of setA) {
    if (setB.has(bg)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function isDuplicateOrReplacement(existing: SubtitleCue, incoming: SubtitleCue): boolean {
  if (existing.id === incoming.id) return true;

  const normExisting = normalizeCueText(existing.originalText);
  const normIncoming = normalizeCueText(incoming.originalText);
  const overlapRatio = computeOverlapRatio(existing, incoming);
  const startDiff = Math.abs(existing.startTime - incoming.startTime);
  const endDiff = Math.abs(existing.endTime - incoming.endTime);

  // Identical text within a genuinely overlapping chunk boundary
  if (normExisting && normExisting === normIncoming) {
    if (overlapRatio > 0) {
      return true;
    }
  }

  // Re-transcribed identical/near-identical time span
  if (overlapRatio >= 0.75 && startDiff <= 0.6 && endDiff <= 0.6) {
    return true;
  }

  // Overlapping ASR chunk window where one text is a truncated/revised version of the other
  if (overlapRatio >= 0.5) {
    if (
      normExisting &&
      normIncoming &&
      (normExisting.includes(normIncoming) ||
        normIncoming.includes(normExisting) ||
        computeTextSimilarity(normExisting, normIncoming) >= 0.5)
    ) {
      return true;
    }
  }

  return false;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

export function formatSrtTimestamp(seconds: number): string {
  const safeSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const totalMs = Math.round(safeSeconds * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hrs = Math.floor(totalMin / 60);
  return `${pad2(hrs)}:${pad2(min)}:${pad2(sec)},${pad3(ms)}`;
}

export class TimelineStore {
  private videoKey: string;
  private cues: SubtitleCue[] = [];
  private indexById = new Map<string, number>();
  private maxBufferedTime = 0;
  private maxCueDuration = 0;

  constructor(videoKey = '') {
    this.videoKey = videoKey;
  }

  reset(videoKey: string): void {
    this.videoKey = videoKey;
    this.cues = [];
    this.indexById.clear();
    this.maxBufferedTime = 0;
    this.maxCueDuration = 0;
  }

  getVideoKey(): string {
    return this.videoKey;
  }

  upsertCues(incoming: SubtitleCue[]): void {
    if (!incoming || incoming.length === 0) return;

    let changed = false;

    for (const raw of incoming) {
      const trimmedOriginal = raw.originalText?.trim() ?? '';
      if (!trimmedOriginal) continue;

      if (this.videoKey && raw.videoKey && raw.videoKey !== this.videoKey) {
        continue;
      }
      if (!this.videoKey && raw.videoKey) {
        this.videoKey = raw.videoKey;
      }

      const startTime = Number.isFinite(raw.startTime) ? Math.max(0, raw.startTime) : 0;
      const endTime = Number.isFinite(raw.endTime)
        ? Math.max(startTime + 0.05, raw.endTime)
        : startTime + 1;

      const normalizedDetected = normalizeLanguageCode(raw.detectedLang);
      const normalizedTarget = raw.targetLang
        ? normalizeLanguageCode(raw.targetLang)
        : undefined;

      const sanitized: SubtitleCue = {
        ...raw,
        videoKey: raw.videoKey || this.videoKey,
        startTime,
        endTime,
        originalText: trimmedOriginal,
        detectedLang: normalizedDetected,
        translatedText: raw.translatedText?.trim() || undefined,
        targetLang:
          normalizedTarget && normalizedTarget !== 'unknown'
            ? normalizedTarget
            : raw.targetLang,
      };

      const matchingIndices: number[] = [];
      for (let i = 0; i < this.cues.length; i++) {
        if (isDuplicateOrReplacement(this.cues[i], sanitized)) {
          matchingIndices.push(i);
        }
      }

      if (matchingIndices.length === 0) {
        this.cues.push(sanitized);
        changed = true;
        continue;
      }

      // Preserve existing translation if incoming lacks one and original text matches
      if (!sanitized.translatedText) {
        for (const idx of matchingIndices) {
          const prev = this.cues[idx];
          if (
            prev.translatedText &&
            normalizeCueText(prev.originalText) === normalizeCueText(sanitized.originalText)
          ) {
            sanitized.translatedText = prev.translatedText;
            sanitized.targetLang = prev.targetLang;
            sanitized.translationEngine = prev.translationEngine;
            break;
          }
        }
      }

      // Check if an existing cue is strictly newer and more complete for same/contained text
      let shouldSkipIncoming = false;
      if (matchingIndices.length === 1) {
        const existing = this.cues[matchingIndices[0]];
        if (
          existing.id !== sanitized.id &&
          existing.createdAt > sanitized.createdAt &&
          existing.originalText.length >= sanitized.originalText.length
        ) {
          shouldSkipIncoming = true;
        }
      }

      if (shouldSkipIncoming) continue;

      // Remove matched duplicates from back to front and insert incoming
      for (let k = matchingIndices.length - 1; k >= 0; k--) {
        this.cues.splice(matchingIndices[k], 1);
      }
      this.cues.push(sanitized);
      changed = true;
    }

    if (changed) {
      this.rebuildSortedIndex();
    }
  }

  applyTranslations(
    updates: CueTranslationUpdate[],
    expectedTargetLang?: string
  ): void {
    if (!updates || updates.length === 0) return;
    const expectedNorm = expectedTargetLang
      ? normalizeLanguageCode(expectedTargetLang)
      : null;

    for (const update of updates) {
      const idx = this.indexById.get(update.id);
      if (idx === undefined) continue;

      const normTarget = normalizeLanguageCode(update.targetLang);
      // Ignore stale translations belonging to a previous target language
      if (
        expectedNorm &&
        expectedNorm !== 'unknown' &&
        expectedNorm !== 'auto' &&
        normTarget !== 'unknown' &&
        normTarget !== expectedNorm
      ) {
        continue;
      }

      const cue = this.cues[idx];
      const trimmed = update.translatedText.trim();

      cue.translatedText = trimmed;
      cue.targetLang = normTarget !== 'unknown' ? normTarget : update.targetLang;
      cue.translationEngine = update.engine;
    }
  }

  getActiveCues(currentTimeSec: number, toleranceSec = 0): SubtitleCue[] {
    if (!Number.isFinite(currentTimeSec) || this.cues.length === 0) {
      return [];
    }

    const tol = Math.max(0, Number.isFinite(toleranceSec) ? toleranceSec : 0);
    const upperStartBound = currentTimeSec + tol;

    // Binary search for the rightmost cue with startTime <= currentTimeSec + tol
    let lo = 0;
    let hi = this.cues.length - 1;
    let rightIdx = -1;

    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.cues[mid].startTime <= upperStartBound) {
        rightIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (rightIdx < 0) return [];

    const activeReversed: SubtitleCue[] = [];
    for (let i = rightIdx; i >= 0; i--) {
      const cue = this.cues[i];
      if (cue.startTime + this.maxCueDuration + tol < currentTimeSec) {
        break;
      }
      if (cue.endTime + tol >= currentTimeSec) {
        activeReversed.push(cue);
      }
    }

    activeReversed.reverse();
    return activeReversed;
  }

  getCuesNeedingTranslation(
    targetLang: string,
    preferredEngine?: 'auto' | 'chrome-builtin' | 'local-nllb'
  ): SubtitleCue[] {
    const normalizedTarget = normalizeLanguageCode(targetLang);
    if (normalizedTarget === 'unknown' || normalizedTarget === 'auto') {
      return [];
    }

    return this.cues.filter((cue) => {
      const normalizedDetected = normalizeLanguageCode(cue.detectedLang);
      if (normalizedDetected === 'unknown' || normalizedDetected === 'auto') {
        return false;
      }
      if (normalizedDetected === normalizedTarget) {
        return false;
      }
      const engineMatches =
        !preferredEngine ||
        preferredEngine === 'auto' ||
        cue.translationEngine === preferredEngine;
      const hasMatchingTranslation =
        Boolean(cue.translatedText && cue.translatedText.trim().length > 0) &&
        normalizeLanguageCode(cue.targetLang) === normalizedTarget &&
        engineMatches;
      return !hasMatchingTranslation;
    });
  }

  getAllCues(): SubtitleCue[] {
    return this.cues.slice();
  }

  getMaxBufferedTime(): number {
    return this.maxBufferedTime;
  }

  exportSrt(displayMode: SubtitleDisplayMode): string {
    if (this.cues.length === 0) return '';

    const blocks: string[] = [];
    let sequence = 1;

    for (const cue of this.cues) {
      const original = cue.originalText.trim();
      const translated = cue.translatedText?.trim() ?? '';

      let body = original;
      if (displayMode === 'translated') {
        body = translated || original;
      } else if (displayMode === 'bilingual') {
        if (translated && translated !== original) {
          body = `${translated}\n${original}`;
        } else {
          body = original;
        }
      }

      if (!body) continue;

      const start = formatSrtTimestamp(cue.startTime);
      const end = formatSrtTimestamp(cue.endTime);
      blocks.push(`${sequence}\n${start} --> ${end}\n${body}`);
      sequence++;
    }

    return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
  }

  private rebuildSortedIndex(): void {
    this.cues.sort(
      (a, b) =>
        a.startTime - b.startTime ||
        a.endTime - b.endTime ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id)
    );

    this.indexById.clear();
    let maxEnd = 0;
    let maxDur = 0;

    for (let i = 0; i < this.cues.length; i++) {
      const cue = this.cues[i];
      this.indexById.set(cue.id, i);
      if (cue.endTime > maxEnd) maxEnd = cue.endTime;
      const dur = cue.endTime - cue.startTime;
      if (dur > maxDur) maxDur = dur;
    }

    this.maxBufferedTime = maxEnd;
    this.maxCueDuration = maxDur;
  }
}
