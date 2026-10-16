// In-memory cache for Live Score Viewer

export const viewerCache = new Map<string, { data: any; timestamp: number }>();
export const VIEWER_CACHE_TTL = 3 * 1000; // 3 detik TTL cache API

export function invalidateViewerCache(categorySlug?: string, eventSlug?: string) {
  if (!categorySlug || categorySlug.toUpperCase() === "ALL") {
    viewerCache.clear();
    return;
  }
  const key = categorySlug.toLowerCase().trim();
  if (eventSlug) {
    viewerCache.delete(`${eventSlug.toLowerCase().trim()}:${key}`);
  } else {
    // Invalidate all variants with this category slug
    for (const k of viewerCache.keys()) {
      if (k === key || k.endsWith(`:${key}`)) {
        viewerCache.delete(k);
      }
    }
  }
}
