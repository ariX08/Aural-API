/**
 * Discovery Service
 * Trending music, radio mixes, top artists/tracks by country
 */

import { YTMusic } from "./ytmusic.ts";
import { LastFM, getTopArtists as lastfmTopArtists, getTopTracks as lastfmTopTracks } from "./lastfm.ts";

function getCountryName(country: string): string {
  const names: Record<string, string> = {
    IN: "India", US: "United States", GB: "United Kingdom", CA: "Canada",
    AU: "Australia", NZ: "New Zealand", JP: "Japan", KR: "South Korea",
    DE: "Germany", FR: "France", BR: "Brazil", MX: "Mexico", ES: "Spain",
    IT: "Italy", ID: "Indonesia", PH: "Philippines", PK: "Pakistan",
    BD: "Bangladesh", NG: "Nigeria", ZA: "South Africa", SG: "Singapore",
  };
  return names[country.toUpperCase()] || country;
}

type FeedCacheEntry = { value: any; expiresAt: number; staleUntil: number };
const feedCache = new Map<string, FeedCacheEntry>();
const feedInflight = new Map<string, Promise<any>>();

async function cachedFeed(
  key: string,
  ttlMs: number,
  staleMs: number,
  load: () => Promise<any>,
) {
  const now = Date.now();
  const cached = feedCache.get(key);
  if (cached && now < cached.expiresAt) return cached.value;
  const current = feedInflight.get(key);
  if (current) return current;

  const request = load();
  feedInflight.set(key, request);
  try {
    const value = await request;
    const useful = value && value.success !== false &&
      (Array.isArray(value.tracks) ? value.tracks.length > 0 :
        Array.isArray(value.artists) ? value.artists.length > 0 : true);
    if (useful) {
      feedCache.set(key, {
        value,
        expiresAt: Date.now() + ttlMs,
        staleUntil: Date.now() + ttlMs + staleMs,
      });
      while (feedCache.size > 80) {
        const oldest = feedCache.keys().next().value;
        if (typeof oldest !== "string") break;
        feedCache.delete(oldest);
      }
    }
    return value;
  } catch (error) {
    if (cached && Date.now() < cached.staleUntil) {
      console.warn("[Aural API] serving stale discovery feed", key);
      return cached.value;
    }
    throw error;
  } finally {
    if (feedInflight.get(key) === request) feedInflight.delete(key);
  }
}

export async function getTrendingMusic(country = "United States", ytmusic?: YTMusic) {
  const countryCode = country.toUpperCase();
  const countryLabel = getCountryName(country);
  return cachedFeed(`trending:${countryCode}`, 10 * 60_000, 60 * 60_000, async () => {
    if (!ytmusic) return { success: false, error: "Music search is unavailable", tracks: [] };
    const queries = [
      `trending songs in ${countryLabel}`,
      countryCode === "IN" ? "popular Indian music hits" : `top music hits ${countryLabel}`,
    ];
    const outcomes = await Promise.allSettled(
      queries.map((query) => ytmusic.search(query, "songs", undefined, false, countryCode)),
    );
    const allTracks: any[] = [];
    const seenIds = new Set<string>();
    for (const outcome of outcomes) {
      if (outcome.status !== "fulfilled") continue;
      for (const track of outcome.value.results || []) {
        if (!track.videoId || seenIds.has(track.videoId)) continue;
        seenIds.add(track.videoId);
        allTracks.push({
          name: track.title,
          artist: track.artists?.map((artist: any) => artist.name).join(", "),
          videoId: track.videoId,
          thumbnail: track.thumbnails?.[0]?.url,
          duration: track.duration,
        });
        if (allTracks.length >= 30) break;
      }
    }
    if (allTracks.length > 0) {
      return { success: true, country: countryLabel, tracks: allTracks };
    }
    const failed = outcomes.some((outcome) => outcome.status === "rejected");
    return {
      success: false,
      error: failed ? "Music discovery is temporarily unavailable" : "No trending tracks were returned",
      tracks: [],
      retryable: failed,
    };
  });
}

export async function getRadio(videoId: string, ytmusic: YTMusic) {
  try {
    const data = await ytmusic.getWatchPlaylist(videoId, undefined, true, false, 50);
    if (data.tracks && data.tracks.length > 0) {
      return { success: true, seedVideoId: videoId, tracks: data.tracks };
    }
    return { success: false, error: "Could not generate radio" };
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

export async function getTopArtists(country?: string, limit = 20, ytmusic?: YTMusic) {
  try {
    if (country && ytmusic) {
      const searchQueries = [
        `${country}n artist`, `${country}n singer`, `${country}n rapper`,
        `${country}n musician`, `artist from ${country}`, `singer from ${country}`,
      ];

      const allArtists: any[] = [];
      const seenIds = new Set<string>();

      for (const query of searchQueries) {
        if (allArtists.length >= limit) break;
        const results = await ytmusic.search(query, "artists");
        if (results.results) {
          for (const a of results.results) {
            if (a.browseId && !seenIds.has(a.browseId)) {
              seenIds.add(a.browseId);
              allArtists.push({ name: a.title, browseId: a.browseId, thumbnail: a.thumbnails?.[0]?.url });
            }
            if (allArtists.length >= limit) break;
          }
        }
      }

      if (allArtists.length > 0) {
        return { success: true, country, artists: allArtists.slice(0, limit) };
      }
    }

    // Fallback to Last.fm global
    return await lastfmTopArtists(undefined, limit);
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

export async function getTopTracks(country?: string, limit = 20, ytmusic?: YTMusic) {
  try {
    if (country && ytmusic) {
      const searchQueries = [
        `${country}n music`, `${country}n songs`, `${country}n rap`,
        `${country}n hits 2026`, `music from ${country}`, `songs from ${country}`,
      ];

      const allTracks: any[] = [];
      const seenIds = new Set<string>();

      for (const query of searchQueries) {
        if (allTracks.length >= limit) break;
        const results = await ytmusic.search(query, "songs");
        if (results.results) {
          for (const t of results.results) {
            if (t.videoId && !seenIds.has(t.videoId)) {
              seenIds.add(t.videoId);
              allTracks.push({
                name: t.title,
                artist: t.artists?.map((a: any) => a.name).join(", "),
                videoId: t.videoId,
                thumbnail: t.thumbnails?.[0]?.url,
                duration: t.duration,
              });
            }
            if (allTracks.length >= limit) break;
          }
        }
      }

      if (allTracks.length > 0) {
        return { success: true, country, tracks: allTracks.slice(0, limit) };
      }
    }

    // Fallback to Last.fm global
    return await lastfmTopTracks(undefined, limit);
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

export async function getSimilarTracks(title: string, artist: string, limit: string, youtubeSearch: any) {
  const similar = await LastFM.getSimilarTracks(title, artist, limit);
  if ("error" in similar) return { error: (similar as any).error };

  const ytResults = await Promise.all(
    (similar as any[]).map(async (t: any) => {
      const r = await youtubeSearch.searchVideos(`${t.title} ${t.artist}`);
      return r.results[0] || null;
    })
  );
  return ytResults.filter(Boolean);
}
