import { getTrendingMusic } from "./discovery.ts";

Deno.test("trending resolves ISO country codes and runs only two parallel searches", async () => {
  const queries: string[] = [];
  const fakeYtMusic = {
    search: async (query: string, _filter?: string, _token?: string, _ignore?: boolean, region?: string) => {
      queries.push(query);
      if (region !== "IN") throw new Error("expected IN region");
      return {
        results: [{
          videoId: "abcdefghijk",
          title: "Test track",
          artists: [{ name: "Test artist" }],
          thumbnails: [{ url: "https://img.example/test.jpg" }],
          duration: "3:21",
        }],
      };
    },
  };

  const [first, second] = await Promise.all([
    getTrendingMusic("IN", fakeYtMusic as never),
    getTrendingMusic("IN", fakeYtMusic as never),
  ]);

  if (queries.length !== 2) {
    throw new Error(`Expected two upstream searches shared across requests, received ${queries.length}`);
  }
  if (queries.some((query) => query.includes("INn"))) {
    throw new Error("Trending query must not append a stray country suffix");
  }
  if (!queries.some((query) => query.toLowerCase().includes("india"))) {
    throw new Error("Expected India-localized trending query");
  }
  if (!first.success || !second.success || first.tracks[0]?.videoId !== "abcdefghijk") {
    throw new Error("Expected a successful normalized trending result");
  }
});

Deno.test("trending returns a structured unavailable result when all upstream searches fail", async () => {
  const fakeYtMusic = {
    search: async () => {
      throw new Error("provider down");
    },
  };

  const result = await getTrendingMusic("ZZ", fakeYtMusic as never);
  if (result.success !== false || result.retryable !== true || !Array.isArray(result.tracks)) {
    throw new Error("Expected a non-throwing retryable discovery result");
  }
});
