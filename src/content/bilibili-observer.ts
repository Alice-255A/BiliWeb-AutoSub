import { BILI_AUTOSUB_BRIDGE_SOURCE, type MainToContentMessage } from '../shared/types';

export interface BilibiliPlayerRefs {
  container: HTMLElement;
  videoArea: HTMLElement;
  controlBarRight: HTMLElement;
  nativeSubtitleBtn: HTMLElement | null;
  video: HTMLVideoElement | null;
  videoKey: string;
  hasNativeSubtitle: boolean;
}

export interface BilibiliObserverCallbacks {
  onPlayerUpdate?: (refs: BilibiliPlayerRefs) => void;
  onVideoChanged?: (videoKey: string, refs: BilibiliPlayerRefs | null) => void;
}

export interface BilibiliObserverOptions {
  pollIntervalMs?: number;
  debounceMs?: number;
  root?: Document | HTMLElement;
  getHref?: () => string;
}

const NATIVE_TRACK_ITEM_SELECTOR = '.bpx-player-ctrl-subtitle-language-item';
const NATIVE_CLOSE_SWITCH_SELECTOR =
  '.bpx-player-ctrl-subtitle-close-switch, [data-lan="off"], [data-lan="close"]';

/**
 * Checks whether an element is a real native Bilibili subtitle language option
 * (excluding close switches and our injected AutoSub panel).
 */
export function isNativeSubtitleTrackItem(el: Element): boolean {
  if (el.closest('.bili-autosub-panel')) return false;
  if (el.matches(NATIVE_CLOSE_SWITCH_SELECTOR)) return false;
  if (el.closest('.bpx-player-ctrl-subtitle-close-switch')) return false;
  return el.matches(NATIVE_TRACK_ITEM_SELECTOR);
}

/**
 * Checks whether a real native subtitle button contains at least one native track item.
 */
export function detectHasNativeSubtitle(nativeSubtitleBtn: HTMLElement | null): boolean {
  if (!nativeSubtitleBtn) return false;
  const items = nativeSubtitleBtn.querySelectorAll(NATIVE_TRACK_ITEM_SELECTOR);
  for (const item of items) {
    if (isNativeSubtitleTrackItem(item)) {
      return true;
    }
  }
  return false;
}

function parsePageParam(params: URLSearchParams): number {
  const raw = params.get('p');
  if (!raw) return 1;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

/**
 * Extracts a stable video key for Bilibili video, bangumi, playlist, and cheese URLs.
 */
export function extractBilibiliVideoKey(urlStr: string): string {
  let url: URL;
  try {
    url = new URL(urlStr, 'https://www.bilibili.com');
  } catch {
    return urlStr.trim();
  }

  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const params = url.searchParams;

  // 1. Standard video pages: /video/BV... or /video/av... (+ ?p=N)
  const videoMatch = pathname.match(/^\/video\/(BV[0-9A-Za-z]+|av\d+)/i);
  if (videoMatch) {
    const id = videoMatch[1];
    const page = parsePageParam(params);
    return `video:${id}:p${page}`;
  }

  // 2. Bangumi / anime / documentary: /bangumi/play/ep... or ss...
  const bangumiMatch = pathname.match(/^\/bangumi\/play\/((?:ep|ss)\d+)/i);
  if (bangumiMatch) {
    return `bangumi:${bangumiMatch[1].toLowerCase()}`;
  }

  // 3. Playlist / watchlater / medialist: /list/... with bvid (or oid)
  if (pathname.startsWith('/list/')) {
    const bvid = params.get('bvid')?.trim();
    if (bvid) {
      const page = parsePageParam(params);
      return `list:${bvid}:p${page}`;
    }
    const oid = params.get('oid')?.trim();
    if (oid) {
      const page = parsePageParam(params);
      return `list:oid${oid}:p${page}`;
    }
  }

  // 4. Cheese / courses: /cheese/play/ep... or ss...
  const cheeseMatch = pathname.match(/^\/cheese\/play\/((?:ep|ss)\d+)/i);
  if (cheeseMatch) {
    return `cheese:${cheeseMatch[1].toLowerCase()}`;
  }

  // 5. Fallback: pathname + search
  return `${pathname}${url.search}`;
}

function isDanmakuOrOwnMutation(mutation: MutationRecord): boolean {
  const target = mutation.target;
  if (!(target instanceof Element)) return false;

  if (
    target.closest('.bili-autosub-panel') ||
    target.closest('.bili-autosub-overlay') ||
    target.closest('.bpx-player-dm-wrap') ||
    target.closest('.bili-danmaku-x-wrap')
  ) {
    return true;
  }

  return false;
}

export class BilibiliObserver {
  private readonly callbacks: BilibiliObserverCallbacks;
  private readonly pollIntervalMs: number;
  private readonly debounceMs: number;
  private readonly root: Document | HTMLElement;
  private readonly getHref: () => string;

  private mutationObserver: MutationObserver | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private destroyed = false;

  private lastVideoKey = '';
  private lastRefs: BilibiliPlayerRefs | null = null;
  private lastNativeCtrlCount = -1;

  constructor(
    callbacks: BilibiliObserverCallbacks,
    options: BilibiliObserverOptions = {}
  ) {
    this.callbacks = callbacks;
    this.pollIntervalMs = options.pollIntervalMs ?? 600;
    this.debounceMs = options.debounceMs ?? 100;
    this.root = options.root ?? document;
    this.getHref = options.getHref ?? (() => window.location.href);
  }

  start(): void {
    if (this.started || this.destroyed) return;
    this.started = true;

    this.lastVideoKey = extractBilibiliVideoKey(this.getHref());
    this.performScan(false);

    const observeTarget =
      this.root instanceof Document
        ? this.root.body ?? this.root.documentElement
        : this.root;

    if (observeTarget && typeof MutationObserver !== 'undefined') {
      this.mutationObserver = new MutationObserver((mutations) => {
        if (this.destroyed) return;
        const hasRelevant = mutations.some((m) => !isDanmakuOrOwnMutation(m));
        if (!hasRelevant) return;
        this.scheduleScan();
      });

      this.mutationObserver.observe(observeTarget, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'data-lan'],
      });
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('popstate', this.handleNavigation);
      window.addEventListener('hashchange', this.handleNavigation);
      window.addEventListener('message', this.handleBridgeMessage);
      this.pollTimer = setInterval(this.handleNavigation, this.pollIntervalMs);
    }
  }

  getCurrentRefs(): BilibiliPlayerRefs | null {
    return this.lastRefs;
  }

  scanNow(): BilibiliPlayerRefs | null {
    return this.performScan(true);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.started = false;

    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
      this.mutationObserver = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('popstate', this.handleNavigation);
      window.removeEventListener('hashchange', this.handleNavigation);
      window.removeEventListener('message', this.handleBridgeMessage);
    }

    this.lastRefs = null;
  }

  private readonly handleBridgeMessage = (event: MessageEvent): void => {
    if (this.destroyed || event.source !== window) return;
    const msg = event.data as MainToContentMessage | null | undefined;
    if (
      msg &&
      typeof msg === 'object' &&
      msg.source === BILI_AUTOSUB_BRIDGE_SOURCE &&
      msg.direction === 'main-to-content' &&
      msg.type === 'URL_CHANGED'
    ) {
      this.handleNavigation();
    }
  };

  private readonly handleNavigation = (): void => {
    if (this.destroyed) return;
    const currentKey = extractBilibiliVideoKey(this.getHref());
    if (currentKey !== this.lastVideoKey) {
      this.performScan(true);
    }
  };

  private scheduleScan(): void {
    if (this.debounceTimer !== null) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (!this.destroyed) {
        this.performScan(true);
      }
    }, this.debounceMs);
  }

  private queryPlayerRefs(videoKey: string): BilibiliPlayerRefs | null {
    const container =
      this.root.querySelector<HTMLElement>('.bpx-player-container') ??
      this.root.querySelector<HTMLElement>('.bilibili-player-area');

    if (!container) return null;

    const videoArea =
      container.querySelector<HTMLElement>('.bpx-player-video-area') ??
      this.root.querySelector<HTMLElement>('.bpx-player-video-area');

    const controlBarRight =
      container.querySelector<HTMLElement>('.bpx-player-control-bottom-right') ??
      this.root.querySelector<HTMLElement>('.bpx-player-control-bottom-right');

    if (!videoArea || !controlBarRight) return null;

    const nativeSubtitleBtn =
      controlBarRight.querySelector<HTMLElement>(
        '.bpx-player-ctrl-btn.bpx-player-ctrl-subtitle:not(.bili-autosub-synthetic)'
      ) ??
      controlBarRight.querySelector<HTMLElement>(
        '.bpx-player-ctrl-subtitle:not(.bili-autosub-synthetic)'
      ) ??
      container.querySelector<HTMLElement>(
        '.bpx-player-ctrl-btn.bpx-player-ctrl-subtitle:not(.bili-autosub-synthetic)'
      ) ??
      container.querySelector<HTMLElement>(
        '.bpx-player-ctrl-subtitle:not(.bili-autosub-synthetic)'
      );

    const video =
      videoArea.querySelector<HTMLVideoElement>('video') ??
      container.querySelector<HTMLVideoElement>('video');

    const hasNativeSubtitle = detectHasNativeSubtitle(nativeSubtitleBtn);

    return {
      container,
      videoArea,
      controlBarRight,
      nativeSubtitleBtn,
      video,
      videoKey,
      hasNativeSubtitle,
    };
  }

  private performScan(allowVideoChangeEvent: boolean): BilibiliPlayerRefs | null {
    const currentKey = extractBilibiliVideoKey(this.getHref());
    const refs = this.queryPlayerRefs(currentKey);
    const videoChanged = allowVideoChangeEvent && currentKey !== this.lastVideoKey;

    if (videoChanged) {
      this.lastVideoKey = currentKey;
      this.lastRefs = refs;
      this.callbacks.onVideoChanged?.(currentKey, refs);
      if (refs) {
        this.callbacks.onPlayerUpdate?.(refs);
      }
      return refs;
    }

    if (!refs) {
      this.lastRefs = null;
      this.lastNativeCtrlCount = -1;
      return null;
    }

    let nativeCtrlCount = 0;
    for (const child of Array.from(refs.controlBarRight.children)) {
      if (!child.classList.contains('bili-autosub-synthetic')) {
        nativeCtrlCount++;
      }
    }

    const prev = this.lastRefs;
    const refsChanged =
      !prev ||
      prev.container !== refs.container ||
      prev.videoArea !== refs.videoArea ||
      prev.controlBarRight !== refs.controlBarRight ||
      prev.nativeSubtitleBtn !== refs.nativeSubtitleBtn ||
      prev.video !== refs.video ||
      prev.videoKey !== refs.videoKey ||
      prev.hasNativeSubtitle !== refs.hasNativeSubtitle ||
      this.lastNativeCtrlCount !== nativeCtrlCount;

    this.lastVideoKey = currentKey;
    this.lastRefs = refs;
    this.lastNativeCtrlCount = nativeCtrlCount;

    if (refsChanged) {
      this.callbacks.onPlayerUpdate?.(refs);
    }

    return refs;
  }
}
