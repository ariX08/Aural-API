import { getDailyClientVersion } from "./ytmusic.ts";

Deno.test("builds WEB_REMIX client version from the UTC date", () => {
  // 23:30 at UTC-05:00 is already the next day in UTC.
  const result = getDailyClientVersion(new Date("2026-12-26T23:30:00-05:00"));
  if (result.version !== "1.20261227.01.00" || result.source !== "utc-date") {
    throw new Error("Expected the UTC date to determine the client version.");
  }
});

Deno.test("never converts the Unix epoch into a client version", () => {
  const result = getDailyClientVersion(new Date(0));
  if (result.version !== "1.20261226.01.00" || result.source !== "pinned-fallback") {
    throw new Error("Expected the pinned fallback for an epoch clock.");
  }
});

Deno.test("uses the pinned fallback for an invalid date", () => {
  const result = getDailyClientVersion(new Date(Number.NaN));
  if (result.version !== "1.20261226.01.00" || result.source !== "pinned-fallback") {
    throw new Error("Expected the pinned fallback for an invalid clock.");
  }
});

Deno.test("rejects implausibly future runtime dates", () => {
  const result = getDailyClientVersion(new Date("2101-01-01T00:00:00Z"));
  if (result.version !== "1.20261226.01.00" || result.source !== "pinned-fallback") {
    throw new Error("Expected the pinned fallback for an implausibly future clock.");
  }
});
