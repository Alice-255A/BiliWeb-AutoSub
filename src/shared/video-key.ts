function parsePageParam(params: URLSearchParams): number {
  const raw = params.get('p');
  if (!raw) return 1;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

/**
 * Extracts a stable canonical video key for Bilibili video, bangumi, playlist,
 * medialist, cheese, and fallback URLs, ignoring ephemeral tracking params
 * (e.g. spm_id_from, vd_source, t, hash).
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

  // 1. Standard video pages: /video/BV..., /s/video/BV..., or /video/av... (+ ?p=N)
  const videoMatch = pathname.match(/^(?:\/s)?\/video\/(BV[0-9A-Za-z]+|av\d+)/i);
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

  // 3. Playlist / watchlater / medialist: /list/... or /medialist/play/...
  if (pathname.startsWith('/list/') || pathname.startsWith('/medialist/play/')) {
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
