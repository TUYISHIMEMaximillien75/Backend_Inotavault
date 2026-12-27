import { Injectable, Logger } from '@nestjs/common';

export interface YouTubeSearchResult {
  videoId: string;
  title: string;
  channel: string;
  duration: string;
  views: string;
  published: string;
  thumbnail: string;
  url: string;
  descriptionSnippet?: string;
}

const YOUTUBE_TIMEOUT_MS = 9000;

@Injectable()
export class YouTubeSearchService {
  private readonly logger = new Logger(YouTubeSearchService.name);

  async search(
    rawQuery: string,
    limit = 5,
    artistHint?: string,
  ): Promise<YouTubeSearchResult[]> {
    const query = rawQuery.trim();
    if (!query) return [];

    const maxResults = Math.max(1, Math.min(5, Math.floor(limit) || 5));

    const apiKey = process.env.YOUTUBE_API_KEY?.trim();
    if (apiKey) {
      const apiResults = await this.searchViaDataApi(query, maxResults, apiKey);
      if (apiResults.length > 0) {
        return apiResults;
      }
    }

    let results = await this.searchViaWebPage(query, maxResults);

    // If combining title + artist was too narrow, top up with the base query without artistHint
    const hint = artistHint?.trim();
    if (results.length < 3 && hint && query.toLowerCase().includes(hint.toLowerCase())) {
      const fallbackQuery = query
        .replace(new RegExp(hint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), '')
        .replace(/\s+/g, ' ')
        .trim();

      if (fallbackQuery && fallbackQuery.toLowerCase() !== query.toLowerCase()) {
        const extra = await this.searchViaWebPage(fallbackQuery, maxResults);
        const seen = new Set(results.map((r) => r.videoId));
        for (const item of extra) {
          if (seen.has(item.videoId)) continue;
          results.push(item);
          seen.add(item.videoId);
          if (results.length >= maxResults) break;
        }
      }
    }

    return results.slice(0, maxResults);
  }

  extractVideoId(input: string): string | null {
    const trimmed = (input || '').trim();
    if (!trimmed) return null;
    if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
    const match = trimmed.match(
      /(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/,
    );
    return match?.[1] || null;
  }

  async getVideoDescription(videoIdOrUrl: string): Promise<string> {
    const videoId = this.extractVideoId(videoIdOrUrl);
    if (!videoId) return '';

    const apiKey = process.env.YOUTUBE_API_KEY?.trim();
    if (apiKey) {
      const apiDesc = await this.getDescriptionViaDataApi(videoId, apiKey);
      if (apiDesc) return apiDesc;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), YOUTUBE_TIMEOUT_MS);

    try {
      const res = await fetch(
        `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`,
        {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept-Language': 'en-US,en;q=0.9',
          },
          signal: controller.signal,
        },
      );
      if (!res.ok) return '';

      const html = await res.text();
      const match = html.match(/"shortDescription":"((?:\\.|[^"\\])*)"/);
      if (!match?.[1]) return '';

      const decoded = JSON.parse(`"${match[1]}"`);
      return this.cleanDescription(decoded);
    } catch (err: any) {
      this.logger.warn(
        `YouTube description fetch failed (${videoId}): ${err?.message || err}`,
      );
      return '';
    } finally {
      clearTimeout(timer);
    }
  }

  async findBestDescription(query: string, artistHint?: string): Promise<string> {
    const results = await this.search(query, 3, artistHint);
    for (const item of results) {
      const full = await this.getVideoDescription(item.videoId);
      if (full) return full;
      if (item.descriptionSnippet) {
        const cleaned = this.cleanDescription(item.descriptionSnippet);
        if (cleaned) return cleaned;
      }
    }
    return '';
  }

  private async getDescriptionViaDataApi(
    videoId: string,
    apiKey: string,
  ): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), YOUTUBE_TIMEOUT_MS);

    try {
      const url = new URL('https://www.googleapis.com/youtube/v3/videos');
      url.searchParams.set('part', 'snippet');
      url.searchParams.set('id', videoId);
      url.searchParams.set('key', apiKey);

      const res = await fetch(url.toString(), { signal: controller.signal });
      if (!res.ok) return '';
      const data: any = await res.json();
      const raw = data?.items?.[0]?.snippet?.description;
      return typeof raw === 'string' ? this.cleanDescription(raw) : '';
    } catch {
      return '';
    } finally {
      clearTimeout(timer);
    }
  }

  private cleanDescription(raw: string): string {
    const cleaned = (raw || '')
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (!cleaned) return '';
    return cleaned.length > 1200 ? `${cleaned.slice(0, 1197).trimEnd()}...` : cleaned;
  }

  private async searchViaDataApi(
    query: string,
    maxResults: number,
    apiKey: string,
  ): Promise<YouTubeSearchResult[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), YOUTUBE_TIMEOUT_MS);

    try {
      const url = new URL('https://www.googleapis.com/youtube/v3/search');
      url.searchParams.set('part', 'snippet');
      url.searchParams.set('type', 'video');
      url.searchParams.set('maxResults', String(maxResults));
      url.searchParams.set('q', query);
      url.searchParams.set('key', apiKey);

      const res = await fetch(url.toString(), { signal: controller.signal });
      if (!res.ok) {
        this.logger.warn(`YouTube Data API returned ${res.status}; falling back to web search`);
        return [];
      }

      const data: any = await res.json();
      const items: any[] = Array.isArray(data?.items) ? data.items : [];

      return items
        .map((item): YouTubeSearchResult | null => {
          const videoId = item?.id?.videoId;
          const snippet = item?.snippet;
          if (typeof videoId !== 'string' || !videoId) return null;

          const thumbnail =
            snippet?.thumbnails?.high?.url ||
            snippet?.thumbnails?.medium?.url ||
            snippet?.thumbnails?.default?.url ||
            `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

          return {
            videoId,
            title: this.decodeHtmlEntities(String(snippet?.title || '')),
            channel: this.decodeHtmlEntities(String(snippet?.channelTitle || '')),
            duration: '',
            views: '',
            published:
              typeof snippet?.publishedAt === 'string'
                ? snippet.publishedAt.slice(0, 10)
                : '',
            thumbnail,
            url: `https://www.youtube.com/watch?v=${videoId}`,
          };
        })
        .filter((x): x is YouTubeSearchResult => Boolean(x))
        .slice(0, maxResults);
    } catch (err: any) {
      this.logger.warn(`YouTube Data API search failed: ${err?.message || err}`);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  private async searchViaWebPage(
    query: string,
    maxResults: number,
  ): Promise<YouTubeSearchResult[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), YOUTUBE_TIMEOUT_MS);

    try {
      const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en`;
      const res = await fetch(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: controller.signal,
      });

      if (!res.ok) {
        this.logger.warn(`YouTube web search returned HTTP ${res.status}`);
        return [];
      }

      const html = await res.text();
      const match = html.match(/var ytInitialData = (\{.+?\});<\/script>/s);
      if (!match?.[1]) {
        this.logger.warn('YouTube search page did not include ytInitialData');
        return [];
      }

      const data = JSON.parse(match[1]);
      const sections: any[] =
        data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
          ?.sectionListRenderer?.contents || [];

      const results: YouTubeSearchResult[] = [];
      const seen = new Set<string>();

      for (const section of sections) {
        const items: any[] = section?.itemSectionRenderer?.contents || [];
        for (const item of items) {
          const v = item?.videoRenderer;
          const videoId = v?.videoId;
          if (typeof videoId !== 'string' || !videoId || seen.has(videoId)) continue;

          const title = Array.isArray(v?.title?.runs)
            ? v.title.runs.map((r: any) => r?.text || '').join('').trim()
            : String(v?.title?.simpleText || '').trim();
          if (!title) continue;

          const channel = Array.isArray(v?.ownerText?.runs)
            ? v.ownerText.runs.map((r: any) => r?.text || '').join('').trim()
            : Array.isArray(v?.longBylineText?.runs)
              ? v.longBylineText.runs.map((r: any) => r?.text || '').join('').trim()
              : '';

          const duration = String(v?.lengthText?.simpleText || '').trim();
          const views = String(v?.shortViewCountText?.simpleText || '').trim();
          const published = String(v?.publishedTimeText?.simpleText || '').trim();

          const thumbnails: any[] = Array.isArray(v?.thumbnail?.thumbnails)
            ? v.thumbnail.thumbnails
            : [];
          const thumbnail =
            thumbnails[thumbnails.length - 1]?.url ||
            `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

          const snippetRuns: any[] =
            v?.detailedMetadataSnippets?.[0]?.snippetText?.runs || [];
          const descriptionSnippet = Array.isArray(snippetRuns)
            ? snippetRuns.map((r: any) => r?.text || '').join('').trim()
            : '';

          seen.add(videoId);
          results.push({
            videoId,
            title,
            channel,
            duration,
            views,
            published,
            thumbnail,
            url: `https://www.youtube.com/watch?v=${videoId}`,
            ...(descriptionSnippet ? { descriptionSnippet } : {}),
          });

          if (results.length >= maxResults) return results;
        }
      }

      return results;
    } catch (err: any) {
      this.logger.warn(`YouTube web search failed: ${err?.message || err}`);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  private decodeHtmlEntities(input: string): string {
    return input
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
  }
}
