/**
 * YouTube Music API - Core class
 * Handles search, browse, and player requests to YouTube Music's internal API
 */

import { parseSearchResults, parseSuggestions, parseMusicItem, parseTwoRowItem } from "./ytmusic-parser.ts";
import { fetchUpstreamText, UpstreamServiceError } from "../helpers/upstream.ts";

type YouTubeMusicClientConfig = {
  apiKey: string;
  clientVersion: string;
  visitorData?: string;
  expiresAt: number;
};

const YTMUSIC_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:88.0) Gecko/20100101 Firefox/88.0";
const YTMUSIC_ORIGIN = "https://music.youtube.com";

// This is the currently published WEB_REMIX key used by ytmusicapi.
// The live page configuration below takes precedence whenever it is available.
const FALLBACK_YTMUSIC_API_KEY = "AIzaSyC9XL3ZjWddXya6X74dJoCTL-WEYFDNX30";

export class YTMusic {
  private baseURL = "https://music.youtube.com/youtubei/v1";
  private apiKey = FALLBACK_YTMUSIC_API_KEY;
  private clientConfigCache: YouTubeMusicClientConfig | null = null;
  private clientConfigPromise: Promise<YouTubeMusicClientConfig> | null = null;
  private context = {
    client: {
      hl: "en",
      gl: "US",
      clientName: "WEB_REMIX",
      clientVersion: this.getDefaultClientVersion(),
      platform: "DESKTOP",
      utcOffsetMinutes: 0,
    },
  };
  private responseCache = new Map<string, { value: any; freshUntil: number; staleUntil: number }>();
  private inFlightRequests = new Map<string, Promise<any>>();
  private activeRequests = 0;
  private requestWaiters: Array<() => void> = [];

  // ─── Search ───────────────────────────────────────────────

  async search(query: string, filter?: string, continuationToken?: string, _ignoreSpelling = false, region?: string, language?: string) {
    const normalizedQuery = query.normalize("NFC");
    const filterParams = this.getFilterParams(filter);

    const params: any = continuationToken
      ? { continuation: continuationToken }
      : filterParams
        ? { query: normalizedQuery, params: filterParams }
        : { query: normalizedQuery };

    const context = (region || language)
      ? { client: { ...this.context.client, gl: region || this.context.client.gl, hl: language || this.context.client.hl } }
      : this.context;

    const data = await this.makeRequestWithContext("search", params, context);
    return parseSearchResults(data);
  }

  async getSearchSuggestions(query: string): Promise<string[]> {
    const data = await this.makeRequest("music/get_search_suggestions", { input: query.normalize("NFC") });
    return parseSuggestions(data);
  }

  // ─── Player ───────────────────────────────────────────────

  async getSong(videoId: string) {
    const data = await this.makeRequest("player", { videoId });
    const details = data?.videoDetails || {};
    return {
      videoId: details.videoId,
      title: details.title,
      author: details.author,
      lengthSeconds: details.lengthSeconds,
      thumbnail: details.thumbnail?.thumbnails?.[0]?.url,
    };
  }

  // ─── Browse: Album ────────────────────────────────────────

  async getAlbum(browseId: string) {
    const data = await this.makeRequest("browse", { browseId });

    const singleColumn = data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents;
    const twoColumnPrimary = data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents;
    const twoColumnSecondary = data?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents?.sectionListRenderer?.contents;

    let title = "", artist = "", thumbnail = "", year = "";

    const oldHeader = data?.header?.musicDetailHeaderRenderer ||
      data?.header?.musicImmersiveHeaderRenderer ||
      data?.header?.musicVisualHeaderRenderer;

    if (oldHeader) {
      title = oldHeader.title?.runs?.[0]?.text;
      const subtitleRuns = oldHeader.subtitle?.runs || oldHeader.straplineTextOne?.runs || [];
      artist = subtitleRuns.find((r: any) => r.navigationEndpoint)?.text || subtitleRuns[0]?.text;
      thumbnail = oldHeader.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.slice(-1)[0]?.url ||
        oldHeader.thumbnail?.croppedSquareThumbnailRenderer?.thumbnail?.thumbnails?.slice(-1)[0]?.url;
    }

    const primaryContents = twoColumnPrimary || singleColumn || [];
    for (const section of primaryContents) {
      if (section.musicResponsiveHeaderRenderer) {
        const h = section.musicResponsiveHeaderRenderer;
        title = h.title?.runs?.[0]?.text || title;
        const subtitleRuns = h.straplineTextOne?.runs || h.subtitle?.runs || [];
        artist = subtitleRuns.find((r: any) => r.navigationEndpoint)?.text || subtitleRuns[0]?.text || artist;
        thumbnail = h.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.slice(-1)[0]?.url || thumbnail;
        for (const run of (h.subtitle?.runs || [])) {
          const yearMatch = run.text?.match(/\d{4}/);
          if (yearMatch) year = yearMatch[0];
        }
      }
      if (section.musicDescriptionShelfRenderer) {
        const subHeader = section.musicDescriptionShelfRenderer.subheader?.runs?.[0]?.text || "";
        const yearMatch = subHeader.match(/\d{4}/);
        if (yearMatch && !year) year = yearMatch[0];
      }
    }

    const trackContents = twoColumnSecondary || singleColumn || [];
    const tracks: any[] = [];
    for (const section of trackContents) {
      for (const item of (section.musicShelfRenderer?.contents || [])) {
        const parsed = parseMusicItem(item.musicResponsiveListItemRenderer);
        if (parsed) tracks.push(parsed);
      }
    }

    return { browseId, title, artist, thumbnail, year, trackCount: tracks.length, tracks };
  }

  // ─── Browse: Artist ───────────────────────────────────────

  async getArtist(browseId: string) {
    const data = await this.makeRequest("browse", { browseId });
    const header = data?.header?.musicImmersiveHeaderRenderer || data?.header?.musicVisualHeaderRenderer || {};
    const contents = data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];

    const topSongs: any[] = [], albums: any[] = [], singles: any[] = [], videos: any[] = [];

    for (const section of contents) {
      const shelf = section.musicShelfRenderer;
      const carousel = section.musicCarouselShelfRenderer;

      if (shelf) {
        const t = shelf.title?.runs?.[0]?.text?.toLowerCase() || "";
        if (t.includes("song")) {
          for (const item of (shelf.contents || [])) {
            const parsed = parseMusicItem(item.musicResponsiveListItemRenderer);
            if (parsed) topSongs.push(parsed);
          }
        }
      }

      if (carousel) {
        const t = carousel.header?.musicCarouselShelfBasicHeaderRenderer?.title?.runs?.[0]?.text?.toLowerCase() || "";
        const items = (carousel.contents || []).map((item: any) => parseTwoRowItem(item.musicTwoRowItemRenderer)).filter(Boolean);
        if (t.includes("album")) albums.push(...items);
        else if (t.includes("single")) singles.push(...items);
        else if (t.includes("video")) videos.push(...items);
      }
    }

    return {
      browseId,
      name: header.title?.runs?.[0]?.text,
      description: header.description?.runs?.[0]?.text,
      thumbnail: header.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.slice(-1)[0]?.url,
      subscribers: header.subscriptionButton?.subscribeButtonRenderer?.subscriberCountText?.runs?.[0]?.text,
      topSongs, albums, singles, videos,
    };
  }

  async getArtistSummary(artistId: string, country = "US") {
    const data = await this.makeRequestWithContext(
      "browse",
      { browseId: artistId },
      { client: { ...this.context.client, gl: country } },
    );

    const header = data?.header?.musicImmersiveHeaderRenderer || data?.header?.musicVisualHeaderRenderer;
    const contents = data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];

    let playlistId = null;
    for (const item of contents) {
      if (item.musicShelfRenderer?.title?.runs?.[0]?.text === "Top songs") {
        playlistId = item.musicShelfRenderer.contents?.[0]?.musicResponsiveListItemRenderer?.flexColumns?.[0]
          ?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.playlistId;
        break;
      }
    }

    let recommendedArtists = null;
    for (const item of contents) {
      const headerTitle = item.musicCarouselShelfRenderer?.header?.musicCarouselShelfBasicHeaderRenderer?.title?.runs?.[0]?.text;
      if (headerTitle === "Fans might also like") {
        recommendedArtists = (item.musicCarouselShelfRenderer.contents || []).map((it: any) => ({
          name: it.musicTwoRowItemRenderer?.title?.runs?.[0]?.text,
          browseId: it.musicTwoRowItemRenderer?.navigationEndpoint?.browseEndpoint?.browseId,
          thumbnail: it.musicTwoRowItemRenderer?.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails?.[0]?.url,
        }));
        break;
      }
    }

    return {
      artistName: header?.title?.runs?.[0]?.text,
      artistAvatar: header?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.[0]?.url,
      playlistId,
      recommendedArtists,
    };
  }

  // ─── Browse: Playlist ─────────────────────────────────────

  async getPlaylist(playlistId: string) {
    const browseId = `VL${playlistId.replace(/^VL/, "")}`;
    const data = await this.makeRequest("browse", { browseId });

    const primaryContents = data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
    let title = "", author = "", description = "", thumbnail = "";

    for (const section of primaryContents) {
      if (section.musicResponsiveHeaderRenderer) {
        const h = section.musicResponsiveHeaderRenderer;
        title = h.title?.runs?.[0]?.text || "";
        const subtitleRuns = h.straplineTextOne?.runs || [];
        author = subtitleRuns.find((r: any) => r.navigationEndpoint)?.text || subtitleRuns[0]?.text || "";
        description = h.description?.musicDescriptionShelfRenderer?.description?.runs?.[0]?.text || "";
        thumbnail = h.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.slice(-1)[0]?.url || "";
      }
    }

    const oldHeader = data?.header?.musicDetailHeaderRenderer ||
      data?.header?.musicEditablePlaylistDetailHeaderRenderer?.header?.musicDetailHeaderRenderer;
    if (oldHeader && !title) {
      title = oldHeader.title?.runs?.[0]?.text || "";
      const subtitleRuns = oldHeader.subtitle?.runs || [];
      author = subtitleRuns.find((r: any) => r.navigationEndpoint)?.text || subtitleRuns[0]?.text || "";
      thumbnail = oldHeader.thumbnail?.croppedSquareThumbnailRenderer?.thumbnail?.thumbnails?.slice(-1)[0]?.url ||
        oldHeader.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.slice(-1)[0]?.url || "";
    }

    const secondaryContents = data?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents?.sectionListRenderer?.contents || [];
    const tracks: any[] = [];

    for (const section of secondaryContents) {
      if (section.musicPlaylistShelfRenderer) {
        for (const item of (section.musicPlaylistShelfRenderer.contents || [])) {
          const parsed = parseMusicItem(item.musicResponsiveListItemRenderer);
          if (parsed) tracks.push(parsed);
        }
      }
      if (section.musicShelfRenderer) {
        for (const item of (section.musicShelfRenderer.contents || [])) {
          const parsed = parseMusicItem(item.musicResponsiveListItemRenderer);
          if (parsed) tracks.push(parsed);
        }
      }
    }

    if (tracks.length === 0) {
      const singleColumn = data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
      for (const section of singleColumn) {
        if (section.musicShelfRenderer) {
          for (const item of (section.musicShelfRenderer.contents || [])) {
            const parsed = parseMusicItem(item.musicResponsiveListItemRenderer);
            if (parsed) tracks.push(parsed);
          }
        }
      }
    }

    return { playlistId: playlistId.replace(/^VL/, ""), title, author, description, thumbnail, trackCount: tracks.length, tracks };
  }

  // ─── Browse: Charts & Moods ───────────────────────────────

  async getCharts(country?: string) {
    const data = await this.makeRequest("browse", { browseId: "FEmusic_charts", formData: { selectedValues: [country || "US"] } });
    return this.parseChartsData(data);
  }

  async getMoodCategories() {
    const data = await this.makeRequest("browse", { browseId: "FEmusic_moods_and_genres" });
    return this.parseMoodsData(data);
  }

  async getMoodPlaylists(categoryId: string) {
    const data = await this.makeRequest("browse", { browseId: categoryId });
    const contents = data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
    const playlists: any[] = [];
    for (const section of contents) {
      for (const item of (section.musicShelfRenderer?.contents || [])) {
        const parsed = parseMusicItem(item.musicResponsiveListItemRenderer);
        if (parsed) playlists.push(parsed);
      }
    }
    return playlists;
  }

  // ─── Watch Playlist & Related ─────────────────────────────

  async getWatchPlaylist(videoId?: string, playlistId?: string, radio = false, shuffle = false, limit = 25) {
    const data = await this.makeRequest("next", { videoId, playlistId, radio, shuffle });
    const contents = data?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer?.watchNextTabbedResultsRenderer
      ?.tabs?.[0]?.tabRenderer?.content?.musicQueueRenderer?.content?.playlistPanelRenderer?.contents || [];

    const tracks = contents.map((item: any) => {
      const video = item.playlistPanelVideoRenderer;
      if (!video) return null;
      return { videoId: video.videoId, title: video.title?.runs?.[0]?.text, author: video.shortBylineText?.runs?.[0]?.text, thumbnail: video.thumbnail?.thumbnails?.[0]?.url };
    }).filter(Boolean);

    return { tracks: tracks.slice(0, limit) };
  }

  async getRelated(videoId: string) {
    const data = await this.makeRequestWithContext(
      "next",
      { videoId },
      { client: { clientName: "WEB", clientVersion: "2.20251013.01.00", hl: "en", gl: "US" } },
    );

    const secondaryResults = data?.contents?.twoColumnWatchNextResults?.secondaryResults?.secondaryResults?.results || [];
    const results: any[] = [];

    for (const item of secondaryResults) {
      if (item.lockupViewModel) {
        const lockup = item.lockupViewModel;
        const metadata = lockup.metadata?.lockupMetadataViewModel;
        const contentImage = lockup.contentImage?.collectionThumbnailViewModel?.primaryThumbnail?.thumbnailViewModel;
        const vid = lockup.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.videoId || lockup.contentId;
        if (vid) {
          results.push({
            videoId: vid,
            title: metadata?.title?.content,
            artist: metadata?.metadata?.contentMetadataViewModel?.metadataRows?.[0]?.metadataParts?.[0]?.text?.content,
            thumbnail: contentImage?.image?.sources?.[0]?.url,
            duration: metadata?.metadata?.contentMetadataViewModel?.metadataRows?.[0]?.metadataParts?.[2]?.text?.content,
          });
        }
      } else if (item.compactVideoRenderer) {
        const video = item.compactVideoRenderer;
        const durationText = video.lengthText?.simpleText || "";
        let durationSeconds = 0;
        if (durationText) {
          const parts = durationText.split(":").map((p: string) => parseInt(p) || 0);
          if (parts.length === 2) durationSeconds = parts[0] * 60 + parts[1];
          else if (parts.length === 3) durationSeconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
        }
        if (video.videoId && !(durationSeconds > 0 && durationSeconds <= 60)) {
          results.push({
            videoId: video.videoId,
            title: video.title?.simpleText || video.title?.runs?.[0]?.text,
            artist: video.shortBylineText?.runs?.[0]?.text,
            thumbnail: video.thumbnail?.thumbnails?.[0]?.url,
            duration: durationText,
          });
        }
      }
    }

    return results.slice(0, 20);
  }

  // ─── Private: HTTP ────────────────────────────────────────

  private async makeRequest(endpoint: string, params: any) {
    return this.requestJson(endpoint, params, this.context);
  }

  private async makeRequestWithContext(endpoint: string, params: any, context: any) {
    return this.requestJson(endpoint, params, context);
  }

  private getCachePolicy(endpoint: string, params: any): { ttlMs: number; staleMs: number } {
    if (endpoint === "search") return { ttlMs: 45_000, staleMs: 5 * 60_000 };
    if (endpoint === "music/get_search_suggestions") return { ttlMs: 20_000, staleMs: 90_000 };
    if (endpoint === "player") return { ttlMs: 10 * 60_000, staleMs: 30 * 60_000 };
    if (endpoint === "browse") {
      return params?.browseId === "FEmusic_charts"
        ? { ttlMs: 8 * 60_000, staleMs: 45 * 60_000 }
        : { ttlMs: 4 * 60_000, staleMs: 30 * 60_000 };
    }
    return { ttlMs: 0, staleMs: 0 };
  }

  private async withRequestSlot<T>(run: () => Promise<T>): Promise<T> {
    if (this.activeRequests >= 4) {
      await new Promise<void>((resolve) => this.requestWaiters.push(resolve));
    } else {
      this.activeRequests += 1;
    }

    try {
      return await run();
    } finally {
      const next = this.requestWaiters.shift();
      if (next) next();
      else this.activeRequests -= 1;
    }
  }

  private getDefaultClientVersion(): string {
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    return `1.${date}.01.00`;
  }

  private extractYtConfig(html: string): Record<string, any> {
    const merged: Record<string, any> = {};
    const matches = html.matchAll(/ytcfg\.set\s*\(\s*(\{[\s\S]*?\})\s*\)\s*;/g);

    for (const match of matches) {
      try {
        const config = JSON.parse(match[1]);
        if (config && typeof config === "object" && !Array.isArray(config)) {
          Object.assign(merged, config);
          if (typeof merged.INNERTUBE_API_KEY === "string") return merged;
        }
      } catch {
        // Ignore non-JSON ytcfg calls and continue looking for the main config.
      }
    }

    // Some page variants expose the values in serialized config without a ytcfg.set wrapper.
    const apiKey = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/)?.[1];
    const clientVersion = html.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/)?.[1];
    const visitorData = html.match(/"VISITOR_DATA"\s*:\s*"([^"]+)"/)?.[1];

    return {
      ...merged,
      ...(apiKey ? { INNERTUBE_API_KEY: apiKey } : {}),
      ...(clientVersion ? { INNERTUBE_CLIENT_VERSION: clientVersion } : {}),
      ...(visitorData ? { VISITOR_DATA: visitorData } : {}),
    };
  }

  private async getClientConfig(): Promise<YouTubeMusicClientConfig> {
    const now = Date.now();
    if (this.clientConfigCache && now < this.clientConfigCache.expiresAt) {
      return this.clientConfigCache;
    }
    if (this.clientConfigPromise) return this.clientConfigPromise;

    const fallback: YouTubeMusicClientConfig = {
      apiKey: this.apiKey,
      clientVersion: this.getDefaultClientVersion(),
      expiresAt: now + 6 * 60 * 60 * 1000,
    };

    const pending = (async (): Promise<YouTubeMusicClientConfig> => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4_500);
      try {
        const response = await fetch(YTMUSIC_ORIGIN, {
          method: "GET",
          headers: {
            "Accept": "text/html,application/xhtml+xml",
            "User-Agent": YTMUSIC_USER_AGENT,
          },
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`YouTube Music homepage returned HTTP ${response.status}`);
        }

        const html = await response.text();
        const config = this.extractYtConfig(html);
        const apiKey = typeof config.INNERTUBE_API_KEY === "string" && config.INNERTUBE_API_KEY.length > 10
          ? config.INNERTUBE_API_KEY
          : null;
        if (!apiKey) {
          throw new Error("YouTube Music homepage did not expose INNERTUBE_API_KEY");
        }

        const clientVersion =
          typeof config.INNERTUBE_CLIENT_VERSION === "string" && config.INNERTUBE_CLIENT_VERSION.length > 5
            ? config.INNERTUBE_CLIENT_VERSION
            : this.getDefaultClientVersion();
        const visitorData = typeof config.VISITOR_DATA === "string" && config.VISITOR_DATA.length > 5
          ? config.VISITOR_DATA
          : undefined;

        const refreshed: YouTubeMusicClientConfig = {
          apiKey,
          clientVersion,
          ...(visitorData ? { visitorData } : {}),
          expiresAt: Date.now() + 6 * 60 * 60 * 1000,
        };
        this.clientConfigCache = refreshed;
        this.apiKey = apiKey;
        console.info("[Aural API] refreshed YouTube Music client config", {
          clientVersion,
          visitorDataAvailable: Boolean(visitorData),
        });
        return refreshed;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn("[Aural API] YouTube Music client config refresh failed; using cached/default config", detail);
        if (this.clientConfigCache) {
          const staleFallback = { ...this.clientConfigCache, expiresAt: Date.now() + 5 * 60 * 1000 };
          this.clientConfigCache = staleFallback;
          return staleFallback;
        }
        const temporaryFallback = { ...fallback, expiresAt: Date.now() + 5 * 60 * 1000 };
        this.clientConfigCache = temporaryFallback;
        return temporaryFallback;
      } finally {
        clearTimeout(timeout);
      }
    })();

    this.clientConfigPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.clientConfigPromise === pending) this.clientConfigPromise = null;
    }
  }

  private async requestJson(endpoint: string, params: any, context: any): Promise<any> {
    const policy = this.getCachePolicy(endpoint, params);
    const key = JSON.stringify([endpoint, context, params]);
    const now = Date.now();
    const cached = this.responseCache.get(key);
    if (cached && now < cached.freshUntil) return cached.value;

    const inFlight = this.inFlightRequests.get(key);
    if (inFlight) return inFlight;

    const request = this.withRequestSlot(async () => {
      const clientConfig = await this.getClientConfig();
      const requestContext = context?.client?.clientName === "WEB_REMIX"
        ? {
            ...context,
            client: { ...context.client, clientVersion: clientConfig.clientVersion },
          }
        : context;
      const url = `${this.baseURL}/${endpoint}?key=${encodeURIComponent(clientConfig.apiKey)}`;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Accept": "*/*",
        "Origin": YTMUSIC_ORIGIN,
        "User-Agent": YTMUSIC_USER_AGENT,
      };
      if (clientConfig.visitorData) headers["X-Goog-Visitor-Id"] = clientConfig.visitorData;

      const result = await fetchUpstreamText(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ context: requestContext, ...params }),
      }, {
        provider: "YouTube Music",
        timeoutMs: 9_500,
        retries: 1,
        includeErrorBody: true,
      });

      let data: any;
      try {
        data = JSON.parse(result.body);
      } catch (cause) {
        throw new UpstreamServiceError(
          "YouTube Music",
          `YouTube Music returned invalid JSON (${result.contentType})`,
          result.status,
          cause,
        );
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new UpstreamServiceError("YouTube Music", "YouTube Music returned an unexpected response shape", result.status);
      }
      if (data.error) {
        const upstreamCode = data.error.code ?? "unknown";
        const upstreamMessage = data.error.message ?? "provider error";
        throw new UpstreamServiceError(
          "YouTube Music",
          `YouTube Music API error ${upstreamCode}: ${String(upstreamMessage).slice(0, 160)}`,
          result.status,
        );
      }
      return data;
    });

    this.inFlightRequests.set(key, request);
    try {
      const value = await request;
      if (policy.ttlMs > 0) {
        this.responseCache.set(key, {
          value,
          freshUntil: Date.now() + policy.ttlMs,
          staleUntil: Date.now() + policy.ttlMs + policy.staleMs,
        });
        while (this.responseCache.size > 240) {
          const oldest = this.responseCache.keys().next().value;
          if (typeof oldest !== "string") break;
          this.responseCache.delete(oldest);
        }
      }
      return value;
    } catch (error) {
      if (cached && Date.now() < cached.staleUntil) {
        console.warn("[Aural API] serving stale YouTube Music response", endpoint);
        return cached.value;
      }
      throw error;
    } finally {
      if (this.inFlightRequests.get(key) === request) this.inFlightRequests.delete(key);
    }
  }

  // ─── Private: Filters ─────────────────────────────────────

  private getFilterParams(filter?: string): string | undefined {
    if (!filter) return undefined;
    // Current WEB_REMIX search filters. YouTube periodically rotates these
    // opaque filter parameters; stale values can return empty or invalid tabs.
    const filterMap: Record<string, string> = {
      songs: "EgWKAQIIAWoMEA4QChADEAQQCRAF",
      videos: "EgWKAQIQAWoMEA4QChADEAQQCRAF",
      albums: "EgWKAQIYAWoMEA4QChADEAQQCRAF",
      artists: "EgWKAQIgAWoMEA4QChADEAQQCRAF",
      playlists: "Eg-KAQwIABAAGAAgACgBMABqChAEEAMQCRAFEAo%3D",
      community_playlists: "EgeKAQQoAEABagwQDhAKEAMQBBAJEAU%3D",
      featured_playlists: "EgeKAQQoADgBagwQDhAKEAMQBBAJEAU%3D",
    };
    return filterMap[filter] || undefined;
  }

  // ─── Private: Charts/Moods parsing ────────────────────────

  private parseChartsData(data: any) {
    const results: any[] = [];
    const contents = data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
    for (const section of contents) {
      if (section.musicCarouselShelfRenderer) {
        const title = section.musicCarouselShelfRenderer?.header?.musicCarouselShelfBasicHeaderRenderer?.title?.runs?.[0]?.text;
        const items = (section.musicCarouselShelfRenderer?.contents || []).map((item: any) => parseTwoRowItem(item.musicTwoRowItemRenderer || item.musicResponsiveListItemRenderer)).filter(Boolean);
        if (title && items.length) results.push({ title, items });
      }
      if (section.musicShelfRenderer) {
        const title = section.musicShelfRenderer?.title?.runs?.[0]?.text;
        const items = (section.musicShelfRenderer?.contents || []).map((item: any) => parseMusicItem(item.musicResponsiveListItemRenderer)).filter(Boolean);
        if (title && items.length) results.push({ title, items });
      }
    }
    return results;
  }

  private parseMoodsData(data: any) {
    const results: any[] = [];
    const contents = data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
    for (const section of contents) {
      if (section.gridRenderer) {
        const items = (section.gridRenderer?.items || []).map((item: any) => {
          const nav = item.musicNavigationButtonRenderer;
          if (!nav) return null;
          return { title: nav.buttonText?.runs?.[0]?.text, browseId: nav.clickCommand?.browseEndpoint?.browseId, color: nav.solid?.leftStripeColor };
        }).filter(Boolean);
        if (items.length) results.push({ title: "Moods & Genres", items });
      }
      if (section.musicCarouselShelfRenderer) {
        const title = section.musicCarouselShelfRenderer?.header?.musicCarouselShelfBasicHeaderRenderer?.title?.runs?.[0]?.text;
        const items = (section.musicCarouselShelfRenderer?.contents || []).map((item: any) => {
          const nav = item.musicNavigationButtonRenderer;
          if (!nav) return null;
          return { title: nav.buttonText?.runs?.[0]?.text, browseId: nav.clickCommand?.browseEndpoint?.browseId, color: nav.solid?.leftStripeColor };
        }).filter(Boolean);
        if (title && items.length) results.push({ title, items });
      }
    }
    return results;
  }
}
