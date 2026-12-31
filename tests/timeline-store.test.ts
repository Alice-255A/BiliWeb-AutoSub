import { describe, expect, it } from 'vitest';
import {
  TimelineStore,
  formatSrtTimestamp,
} from '../src/content/timeline-store';
import type { SubtitleCue } from '../src/shared/types';

function makeCue(
  overrides: Partial<SubtitleCue> & {
    id: string;
    startTime: number;
    endTime: number;
    originalText: string;
  }
): SubtitleCue {
  return {
    videoKey: 'video:BV1xx411c7mD:p1',
    detectedLang: 'en',
    createdAt: 1000,
    ...overrides,
  };
}

describe('TimelineStore', () => {
  it('stores cues sorted by startTime and tracks videoKey & maxBufferedTime', () => {
    const store = new TimelineStore();
    store.reset('video:BV1test:p1');
    expect(store.getVideoKey()).toBe('video:BV1test:p1');
    expect(store.getMaxBufferedTime()).toBe(0);

    store.upsertCues([
      makeCue({
        id: 'c3',
        videoKey: 'video:BV1test:p1',
        startTime: 10,
        endTime: 13.5,
        originalText: 'Third sentence',
      }),
      makeCue({
        id: 'c1',
        videoKey: 'video:BV1test:p1',
        startTime: 1.2,
        endTime: 3.4,
        originalText: 'First sentence',
      }),
      makeCue({
        id: 'c2',
        videoKey: 'video:BV1test:p1',
        startTime: 5,
        endTime: 8.2,
        originalText: 'Second sentence',
      }),
    ]);

    const all = store.getAllCues();
    expect(all.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
    expect(store.getMaxBufferedTime()).toBe(13.5);
  });

  it('ignores cues belonging to a different videoKey and clears state on reset()', () => {
    const store = new TimelineStore('video:BV1A:p1');
    store.upsertCues([
      makeCue({
        id: 'ok',
        videoKey: 'video:BV1A:p1',
        startTime: 0,
        endTime: 2,
        originalText: 'Valid cue',
      }),
      makeCue({
        id: 'stale',
        videoKey: 'video:BV1B:p1',
        startTime: 2,
        endTime: 4,
        originalText: 'Stale cue from previous video',
      }),
    ]);

    expect(store.getAllCues().map((c) => c.id)).toEqual(['ok']);

    store.reset('video:BV1B:p1');
    expect(store.getVideoKey()).toBe('video:BV1B:p1');
    expect(store.getAllCues()).toEqual([]);
    expect(store.getMaxBufferedTime()).toBe(0);
  });

  it('merges/replaces overlapping duplicate cues while preserving distinct simultaneous cues', () => {
    const store = new TimelineStore('video:BV1dup:p1');

    // Initial chunk with truncated edge cue
    store.upsertCues([
      makeCue({
        id: 'chunk1-a',
        videoKey: 'video:BV1dup:p1',
        startTime: 1.0,
        endTime: 4.0,
        originalText: 'Speaker A line',
        translatedText: '说话人A台词',
        targetLang: 'zh-Hans',
        translationEngine: 'chrome-builtin',
        createdAt: 100,
      }),
      makeCue({
        id: 'chunk1-edge',
        videoKey: 'video:BV1dup:p1',
        startTime: 8.0,
        endTime: 10.2,
        originalText: 'Hello wor',
        createdAt: 100,
      }),
    ]);

    // Next overlapping chunk:
    // 1. Re-emits Speaker A with identical text (should preserve existing translation)
    // 2. Adds a distinct overlapping cue [2.2, 5.2] (should coexist with Speaker A)
    // 3. Replaces truncated chunk edge [8.0, 10.2] with full [8.0, 11.0]
    store.upsertCues([
      makeCue({
        id: 'chunk2-a-dup',
        videoKey: 'video:BV1dup:p1',
        startTime: 1.05,
        endTime: 4.05,
        originalText: 'Speaker A line',
        createdAt: 200,
      }),
      makeCue({
        id: 'chunk2-b-distinct',
        videoKey: 'video:BV1dup:p1',
        startTime: 2.2,
        endTime: 5.2,
        originalText: 'Completely different concurrent narration',
        createdAt: 200,
      }),
      makeCue({
        id: 'chunk2-edge-full',
        videoKey: 'video:BV1dup:p1',
        startTime: 8.0,
        endTime: 11.0,
        originalText: 'Hello world from Whisper',
        createdAt: 200,
      }),
    ]);

    const all = store.getAllCues();
    expect(all).toHaveLength(3);
    expect(all[0].id).toBe('chunk2-a-dup');
    expect(all[0].translatedText).toBe('说话人A台词');
    expect(all[1].id).toBe('chunk2-b-distinct');
    expect(all[2].id).toBe('chunk2-edge-full');
    expect(all[2].originalText).toBe('Hello world from Whisper');

    // Both concurrent cues are active at t=3.0
    const activeAt3 = store.getActiveCues(3.0);
    expect(activeAt3.map((c) => c.id)).toEqual([
      'chunk2-a-dup',
      'chunk2-b-distinct',
    ]);
  });

  it('finds active cues accurately via binary search including long cues and toleranceSec', () => {
    const store = new TimelineStore('video:BV1search:p1');
    const batch: SubtitleCue[] = [];

    // 200 sequential short cues [0..2], [3..5], [6..8], ...
    for (let i = 0; i < 200; i++) {
      batch.push(
        makeCue({
          id: `short-${i}`,
          videoKey: 'video:BV1search:p1',
          startTime: i * 3,
          endTime: i * 3 + 2,
          originalText: `Line ${i}`,
        })
      );
    }

    // Add a long spanning caption [50..85] to verify backward scan bound (maxCueDuration)
    batch.push(
      makeCue({
        id: 'long-span',
        videoKey: 'video:BV1search:p1',
        startTime: 50,
        endTime: 85,
        originalText: 'Long background title card',
      })
    );

    store.upsertCues(batch);

    // At t=70: short-23 is [69..71] and long-span is [50..85]
    expect(store.getActiveCues(70).map((c) => c.id)).toEqual([
      'long-span',
      'short-23',
    ]);

    // At t=2.05: gap between short-0 [0..2] and short-1 [3..5]
    expect(store.getActiveCues(2.05)).toEqual([]);
    // With toleranceSec=0.1, short-0 [0..2] is included
    expect(store.getActiveCues(2.05, 0.1).map((c) => c.id)).toEqual(['short-0']);

    // Out of bounds timestamps
    expect(store.getActiveCues(-1)).toEqual([]);
    expect(store.getActiveCues(9999)).toEqual([]);
  });

  it('tracks cues needing translation and applies translation updates cleanly', () => {
    const store = new TimelineStore('video:BV1tr:p1');
    store.upsertCues([
      makeCue({
        id: 'ja-1',
        videoKey: 'video:BV1tr:p1',
        startTime: 0,
        endTime: 2,
        originalText: 'こんにちは世界',
        detectedLang: 'ja',
      }),
      makeCue({
        id: 'zh-1',
        videoKey: 'video:BV1tr:p1',
        startTime: 2.5,
        endTime: 4.5,
        originalText: '你好世界',
        detectedLang: 'zh-CN',
      }),
      makeCue({
        id: 'en-1',
        videoKey: 'video:BV1tr:p1',
        startTime: 5,
        endTime: 7,
        originalText: 'Hello world',
        detectedLang: 'en',
      }),
      makeCue({
        id: 'unk-1',
        videoKey: 'video:BV1tr:p1',
        startTime: 7.5,
        endTime: 9,
        originalText: '...',
        detectedLang: 'unknown',
      }),
    ]);

    // zh-1 already matches zh-Hans, unk-1 is unknown -> only ja-1 and en-1 need translation
    expect(
      store.getCuesNeedingTranslation('zh-Hans').map((c) => c.id)
    ).toEqual(['ja-1', 'en-1']);

    store.applyTranslations([
      {
        id: 'ja-1',
        translatedText: '你好世界',
        targetLang: 'zh-CN',
        engine: 'chrome-builtin',
      },
    ]);

    // ja-1 now translated for zh-Hans (normalized from zh-CN)
    expect(
      store.getCuesNeedingTranslation('zh-Hans').map((c) => c.id)
    ).toEqual(['en-1']);

    // Switching target language to English requires translating ja-1 and zh-1 (en-1 already English)
    expect(store.getCuesNeedingTranslation('en').map((c) => c.id)).toEqual([
      'ja-1',
      'zh-1',
    ]);

    // Switching explicit engine preference requires retranslating cues translated by another engine
    expect(
      store.getCuesNeedingTranslation('zh-Hans', 'local-nllb').map((c) => c.id)
    ).toEqual(['ja-1', 'en-1']);
    expect(
      store.getCuesNeedingTranslation('zh-Hans', 'chrome-builtin').map((c) => c.id)
    ).toEqual(['en-1']);

    // Stale translation update for previous target language must NOT overwrite newer targetLang
    store.applyTranslations(
      [
        {
          id: 'ja-1',
          translatedText: 'STALE ENGLISH',
          targetLang: 'en',
          engine: 'local-nllb',
        },
      ],
      'zh-Hans'
    );
    expect(store.getAllCues().find((c) => c.id === 'ja-1')?.translatedText).toBe('你好世界');
  });

  it('preserves distinct consecutive identical short utterances with zero overlap', () => {
    const store = new TimelineStore('video:BV1short:p1');
    store.upsertCues([
      makeCue({
        id: 'ok-1',
        videoKey: 'video:BV1short:p1',
        startTime: 1.0,
        endTime: 1.5,
        originalText: 'Yes.',
      }),
      makeCue({
        id: 'ok-2',
        videoKey: 'video:BV1short:p1',
        startTime: 2.0,
        endTime: 2.5,
        originalText: 'Yes.',
      }),
    ]);
    expect(store.getAllCues().map((c) => c.id)).toEqual(['ok-1', 'ok-2']);
  });

  it('exports valid SRT for bilingual, translated, and original display modes', () => {
    expect(formatSrtTimestamp(0)).toBe('00:00:00,000');
    expect(formatSrtTimestamp(1.9996)).toBe('00:00:02,000');
    expect(formatSrtTimestamp(3661.5)).toBe('01:01:01,500');

    const store = new TimelineStore('video:BV1srt:p1');
    expect(store.exportSrt('bilingual')).toBe('');

    store.upsertCues([
      makeCue({
        id: 's1',
        videoKey: 'video:BV1srt:p1',
        startTime: 1.25,
        endTime: 3.5,
        originalText: 'Good morning',
        detectedLang: 'en',
      }),
      makeCue({
        id: 's2',
        videoKey: 'video:BV1srt:p1',
        startTime: 65.1,
        endTime: 68.005,
        originalText: 'Untranslated cue',
        detectedLang: 'en',
      }),
    ]);

    store.applyTranslations([
      {
        id: 's1',
        translatedText: '早上好',
        targetLang: 'zh-Hans',
        engine: 'local-nllb',
      },
    ]);

    const bilingual = store.exportSrt('bilingual');
    expect(bilingual).toBe(
      [
        '1',
        '00:00:01,250 --> 00:00:03,500',
        '早上好',
        'Good morning',
        '',
        '2',
        '00:01:05,100 --> 00:01:08,005',
        'Untranslated cue',
        '',
      ].join('\n')
    );

    const translated = store.exportSrt('translated');
    expect(translated).toBe(
      [
        '1',
        '00:00:01,250 --> 00:00:03,500',
        '早上好',
        '',
        '2',
        '00:01:05,100 --> 00:01:08,005',
        'Untranslated cue',
        '',
      ].join('\n')
    );

    const original = store.exportSrt('original');
    expect(original).toBe(
      [
        '1',
        '00:00:01,250 --> 00:00:03,500',
        'Good morning',
        '',
        '2',
        '00:01:05,100 --> 00:01:08,005',
        'Untranslated cue',
        '',
      ].join('\n')
    );
  });
});
