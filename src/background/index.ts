import { normalizeLanguageCode } from '@/shared/languages';
import { loadSettings, mergeSettings, saveSettings } from '@/shared/settings';
import type { ActiveTabState, EngineStatus, RuntimeMessage } from '@/shared/types';
import { extractBilibiliVideoKey } from '@/shared/video-key';

const OFFSCREEN_URL = 'offscreen.html';

interface TabRuntimeRecord {
  videoKey: string;
  title: string;
  hasNativeSubtitle: boolean;
  status: EngineStatus;
  updatedAt: number;
}

const tabRecords = new Map<number, TabRuntimeRecord>();
let creatingOffscreen: Promise<void> | null = null;

function isBilibiliVideoUrl(url?: string): boolean {
  if (!url) return false;
  return /^https:\/\/www\.bilibili\.com\/(video|s\/video|bangumi\/play|list|medialist\/play|cheese\/play|festival)\//.test(
    url
  );
}

function getNormalizedBrowserLanguage(): string {
  const raw =
    typeof chrome !== 'undefined' && chrome.i18n?.getUILanguage
      ? chrome.i18n.getUILanguage()
      : 'zh-CN';
  return normalizeLanguageCode(raw);
}

async function hasOffscreenDocument(): Promise<boolean> {
  if (!chrome.runtime.getContexts) return false;
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) return;

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = (async () => {
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: [
          chrome.offscreen.Reason.WORKERS,
          chrome.offscreen.Reason.AUDIO_PLAYBACK,
        ],
        justification:
          'Run local Whisper ONNX ASR and offline translation workers with WebGPU/WASM and Web Audio decoding',
      });
    } catch (err) {
      // Handle race where another call created the document right before us
      if (!(await hasOffscreenDocument())) {
        throw err;
      }
    } finally {
      creatingOffscreen = null;
    }
  })();

  await creatingOffscreen;
}

async function forwardToTab(tabId: number | undefined, message: RuntimeMessage): Promise<void> {
  if (typeof tabId !== 'number') return;
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // Tab may have navigated or closed; ignore gracefully
  }
}

function cancelTabOffscreenJobs(tabId: number): void {
  hasOffscreenDocument()
    .then((exists) => {
      if (exists) {
        chrome.runtime
          .sendMessage({
            type: 'CANCEL_VIDEO_JOBS',
            target: 'offscreen',
            tabId,
          } satisfies RuntimeMessage)
          .catch(() => {});
      }
    })
    .catch(() => {});
}

chrome.tabs.onRemoved.addListener((tabId) => {
  tabRecords.delete(tabId);
  cancelTabOffscreenJobs(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Full page reload or cross-page navigation on an existing tab must immediately
  // cancel stale offscreen ASR/translation jobs even if the SW restarted and lost tabRecords.
  // Skip same-video history.replaceState query-param updates (e.g. Bilibili's ?vd_source=...)
  // where changeInfo.url is set and resolves to the exact same canonical videoKey.
  if (changeInfo.status === 'loading') {
    const prev = tabRecords.get(tabId);
    if (changeInfo.url && prev?.videoKey) {
      const nextVideoKey = extractBilibiliVideoKey(changeInfo.url);
      if (nextVideoKey && nextVideoKey === prev.videoKey) {
        return;
      }
    }
    const hadRecord = tabRecords.delete(tabId);
    if (hadRecord || changeInfo.url || isBilibiliVideoUrl(tab?.url)) {
      cancelTabOffscreenJobs(tabId);
    }
  }
});

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || !('type' in message)) {
    return false;
  }

  // Messages targeted directly at the offscreen document must NOT be claimed here
  if ('target' in message && message.target === 'offscreen') {
    return false;
  }

  switch (message.type) {
    case 'ENSURE_OFFSCREEN': {
      ensureOffscreenDocument()
        .then(() => sendResponse({ ok: true }))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      return true;
    }

    case 'GET_BROWSER_LANGUAGE': {
      const rawLocale = chrome.i18n?.getUILanguage?.() ?? 'zh-CN';
      sendResponse({
        browserLanguage: normalizeLanguageCode(rawLocale),
        rawLocale,
      });
      return false;
    }

    case 'CONTENT_HEARTBEAT': {
      const tabId = sender.tab?.id;
      if (typeof tabId === 'number') {
        tabRecords.set(tabId, {
          videoKey: message.videoKey,
          title: message.title,
          hasNativeSubtitle: message.hasNativeSubtitle,
          status: message.status,
          updatedAt: Date.now(),
        });
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'ENGINE_STATUS_PUSH': {
      if (typeof message.tabId === 'number') {
        const prev = tabRecords.get(message.tabId);
        if (prev) {
          if (message.videoKey && prev.videoKey && message.videoKey !== prev.videoKey) {
            return false;
          }
          prev.status = {
            ...prev.status,
            ...message.status,
          };
          prev.updatedAt = Date.now();
          void forwardToTab(message.tabId, message);
        } else if (message.videoKey) {
          // MV3 Service Worker may have restarted and cleared in-memory tabRecords;
          // still forward video-scoped status pushes to the content script (which verifies videoKey).
          void forwardToTab(message.tabId, message);
        }
      }
      return false;
    }

    case 'AUDIO_DECODE_FAILED_PUSH': {
      if (typeof message.tabId === 'number') {
        void forwardToTab(message.tabId, message);
      }
      return false;
    }

    case 'MSE_JOB_SETTLED_PUSH': {
      if (typeof message.tabId === 'number') {
        void forwardToTab(message.tabId, message);
      }
      return false;
    }

    case 'CUES_READY_PUSH': {
      if (typeof message.tabId === 'number') {
        const prev = tabRecords.get(message.tabId);
        if (prev && (!prev.videoKey || prev.videoKey === message.videoKey)) {
          prev.status = {
            ...prev.status,
            ...(message.detectedLanguage && message.detectedLanguage !== 'unknown'
              ? { detectedLanguage: message.detectedLanguage }
              : {}),
            ...(typeof message.bufferedUntilSec === 'number'
              ? {
                  bufferedUntilSec: Math.max(
                    prev.status.bufferedUntilSec ?? 0,
                    message.bufferedUntilSec
                  ),
                }
              : {}),
          };
        }
        void forwardToTab(message.tabId, message);
      }
      return false;
    }

    case 'TRANSLATED_CUES_PUSH': {
      void forwardToTab(message.tabId, message);
      return false;
    }

    case 'OFFSCREEN_REQUEST_PAGE_TRANSLATE': {
      if (typeof message.tabId !== 'number') {
        sendResponse({ ok: false, error: 'Missing tabId for page translation bridge' });
        return false;
      }
      chrome.tabs
        .sendMessage(message.tabId, {
          type: 'CONTENT_TRANSLATE_ON_PAGE',
          requestId: message.requestId,
          sourceLang: message.sourceLang,
          targetLang: message.targetLang,
          text: message.text,
        } satisfies RuntimeMessage)
        .then((res) => sendResponse(res))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      return true;
    }

    case 'POPUP_UPDATE_SETTINGS': {
      saveSettings(message.patch)
        .then((settings) => sendResponse({ ok: true, settings }))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      return true;
    }

    case 'OPEN_OPTIONS_PAGE': {
      chrome.runtime.openOptionsPage();
      sendResponse({ ok: true });
      return false;
    }

    case 'GET_ACTIVE_TAB_STATE': {
      (async () => {
        const [tab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        const settings = await loadSettings();
        const browserLanguage = getNormalizedBrowserLanguage();
        const isVideo = isBilibiliVideoUrl(tab?.url);

        if (!isVideo || typeof tab?.id !== 'number') {
          const fallbackState: ActiveTabState = {
            isBilibiliVideo: false,
            browserLanguage,
            status: { phase: 'idle' },
            settings,
          };
          sendResponse(fallbackState);
          return;
        }

        let record = tabRecords.get(tab.id);
        try {
          const live = (await chrome.tabs.sendMessage(tab.id, {
            type: 'CONTENT_GET_STATE',
          } satisfies RuntimeMessage)) as
            | {
                videoKey: string;
                title: string;
                hasNativeSubtitle: boolean;
                status: EngineStatus;
              }
            | undefined;
          if (live && live.status) {
            record = { ...live, updatedAt: Date.now() };
            tabRecords.set(tab.id, record);
          }
        } catch {
          // Content script may still be initializing; fall back to cached record
        }

        const state: ActiveTabState = {
          isBilibiliVideo: true,
          tabId: tab.id,
          title: record?.title || tab.title || 'Bilibili 视频',
          videoKey: record?.videoKey,
          hasNativeSubtitle: record?.hasNativeSubtitle,
          browserLanguage,
          status: record?.status ?? { phase: 'idle' },
          settings,
        };
        sendResponse(state);
      })().catch((err) =>
        sendResponse({
          isBilibiliVideo: false,
          browserLanguage: getNormalizedBrowserLanguage(),
          status: {
            phase: 'error',
            errorMessage: err instanceof Error ? err.message : String(err),
          },
          settings: mergeSettings(),
        })
      );
      return true;
    }

    default:
      return false;
  }
});
