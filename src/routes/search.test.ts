import { handleSearch } from "./search.ts";

Deno.test("search maps YouTube Music upstream failures to a retryable gateway error", async () => {
  const request = new Request("https://api.example.test/api/search?q=house%20of%20mem&filter=songs&fallback=0");
  const params = new URLSearchParams({
    q: "house of mem",
    filter: "songs",
    fallback: "0",
    region: "US",
  });

  const response = await handleSearch(
    request,
    params,
    {
      search: async () => {
        throw new Error("upstream unavailable");
      },
    } as never,
    {} as never,
  );

  if (response.status !== 502) {
    throw new Error(`Expected 502, received ${response.status}`);
  }

  const body = await response.json() as Record<string, unknown>;
  if (body["code"] !== "YOUTUBE_MUSIC_UPSTREAM_ERROR") {
    throw new Error("Expected a structured YouTube Music upstream error code");
  }
  if (body["retryable"] !== true) {
    throw new Error("Expected upstream failure to be marked retryable");
  }
});
