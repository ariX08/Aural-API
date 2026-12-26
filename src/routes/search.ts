/**
 * Search Routes
 * /api/search, /api/search/suggestions, /api/yt_search
 */

import { json, error } from "../helpers/response.ts";
import { detectRegionFromIP } from "../helpers/region.ts";
import type { YTMusic } from "../services/ytmusic.ts";
import type { YouTubeSearch } from "../services/youtube-search.ts";

export async function handleSearch(req: Request, searchParams: URLSearchParams, ytmusic: YTMusic, youtubeSearch: YouTubeSearch): Promise<Response> {
  const query = searchParams.get("q");
  const filter = searchParams.get("filter") || undefined;
  const continuationToken = searchParams.get("continuationToken") || undefined;
  const ignoreSpelling = searchParams.get("ignore_spelling") === "true";
  // Search results already contain YouTube Music video IDs. Keep the
  // heavier YouTube HTML lookup opt-in instead of slowing every song search.
  const withFallback = searchParams.get("fallback") === "1";

  let region = searchParams.get("region") || searchParams.get("gl") || undefined;
  let language = searchParams.get("language") || searchParams.get("hl") || undefined;

  if (!region) {
    const detected = await detectRegionFromIP(req);
    if (detected) { region = detected.country; if (!language) language = detected.language; }
  }

  if (!query && !continuationToken) return error("Missing 'q' or 'continuationToken'");

  let results: Awaited<ReturnType<YTMusic["search"]>>;
  try {
    results = await ytmusic.search(query || "", filter, continuationToken, ignoreSpelling, region, language);
  } catch (upstreamError) {
    const detail = upstreamError instanceof Error ? upstreamError.message : String(upstreamError);
    console.error("[Aural API] /api/search upstream failure", detail);
    // An upstream provider failure is a gateway error, not an application
    // crash. Keep provider internals in Workers logs, not in public responses.
    return json({
      error: "YouTube Music search is temporarily unavailable",
      code: "YOUTUBE_MUSIC_UPSTREAM_ERROR",
      retryable: true,
    }, 502);
  }

  // Add fallback YouTube IDs for songs
  if (withFallback && filter === "songs" && results.results?.length > 0) {
    const enhanced = await Promise.all(
      results.results.slice(0, 10).map(async (song: any) => {
        try {
          const ytResults = await youtubeSearch.searchVideos(`${song.title} ${song.artists?.[0]?.name || ""} official`);
          const alt = ytResults.results?.find((v: any) => v.channel?.name && !v.channel.name.includes("Topic") && v.id);
          if (alt) return { ...song, fallbackVideoId: alt.id, fallbackTitle: alt.title };
        } catch { /* skip */ }
        return song;
      })
    );
    results.results = [...enhanced, ...results.results.slice(10)];
  }

  return json({ query, filter, region, language, ...results });
}

export async function handleSearchSuggestions(searchParams: URLSearchParams, ytmusic: YTMusic, youtubeSearch: YouTubeSearch): Promise<Response> {
  const query = searchParams.get("q");
  if (!query) return error("Missing 'q'");
  const music = searchParams.get("music");
  const suggestions = music === "1" ? await ytmusic.getSearchSuggestions(query) : await youtubeSearch.getSuggestions(query);
  return json({ suggestions, source: music === "1" ? "youtube_music" : "youtube" });
}

export async function handleYTSearch(searchParams: URLSearchParams, youtubeSearch: YouTubeSearch): Promise<Response> {
  const query = searchParams.get("q");
  const filter = searchParams.get("filter") || "all";
  const continuationToken = searchParams.get("continuationToken") || undefined;

  if (!query && !continuationToken) return error("Missing 'q' or 'continuationToken'");

  const results: unknown[] = [];
  let nextToken: string | null = null;

  if (continuationToken) {
    if (filter === "videos") { const r = await youtubeSearch.searchVideos(null, continuationToken); results.push(...r.results); nextToken = r.continuationToken; }
    else if (filter === "channels") { const r = await youtubeSearch.searchChannels(null, continuationToken); results.push(...r.results); nextToken = r.continuationToken; }
    else if (filter === "playlists") { const r = await youtubeSearch.searchPlaylists(null, continuationToken); results.push(...r.results); nextToken = r.continuationToken; }
  } else if (query) {
    if (filter === "videos" || filter === "all") { const r = await youtubeSearch.searchVideos(query); results.push(...r.results); nextToken = r.continuationToken; }
    if (filter === "channels" || filter === "all") { const r = await youtubeSearch.searchChannels(query); results.push(...r.results); if (!nextToken) nextToken = r.continuationToken; }
    if (filter === "playlists" || filter === "all") { const r = await youtubeSearch.searchPlaylists(query); results.push(...r.results); if (!nextToken) nextToken = r.continuationToken; }
  }

  return json({ filter, query, results, continuationToken: nextToken });
}
