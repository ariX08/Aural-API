/** Shared timeout, retry and error handling for external music providers. */

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export class UpstreamServiceError extends Error {
  readonly provider: string;
  readonly status?: number;

  constructor(provider: string, message: string, status?: number, cause?: unknown) {
    super(message);
    this.name = "UpstreamServiceError";
    this.provider = provider;
    this.status = status;
    if (cause !== undefined) this.cause = cause;
  }
}

export type UpstreamTextResult = {
  status: number;
  contentType: string;
  body: string;
};

export async function fetchUpstreamText(
  url: string,
  init: RequestInit = {},
  options: { provider: string; timeoutMs?: number; retries?: number; includeErrorBody?: boolean },
): Promise<UpstreamTextResult> {
  const timeoutMs = options.timeoutMs ?? 9_000;
  const retries = options.retries ?? 1;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { ...init, signal: controller.signal });
      const body = await response.text();
      if (!response.ok) {
        // Keep a short provider response preview in server logs. This is opt-in
        // because some upstream responses may contain request-specific data.
        const contentType = response.headers.get("content-type") || "unknown";
        const preview = options.includeErrorBody
          ? body.replace(/[\\r\\n\\t]+/g, " ").replace(/\\s{2,}/g, " ").slice(0, 320)
          : "";
        const diagnostic = preview
          ? ` (${contentType}; response: ${preview})`
          : ` (${contentType})`;
        const failure = new UpstreamServiceError(
          options.provider,
          `${options.provider} returned HTTP ${response.status}${diagnostic}`,
          response.status,
        );
        if (attempt < retries && RETRYABLE_STATUS.has(response.status)) {
          lastError = failure;
        } else {
          throw failure;
        }
      } else {
        return {
          status: response.status,
          contentType: response.headers.get("content-type") || "unknown",
          body,
        };
      }
    } catch (error) {
      if (error instanceof UpstreamServiceError) {
        if (!(attempt < retries && error.status != null && RETRYABLE_STATUS.has(error.status))) {
          throw error;
        }
        lastError = error;
      } else {
        lastError = error;
        if (attempt === retries) {
          throw new UpstreamServiceError(
            options.provider,
            `${options.provider} request failed or timed out`,
            undefined,
            error,
          );
        }
      }
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < retries) {
      await new Promise((resolve) => setTimeout(resolve, 180 * (attempt + 1)));
    }
  }

  throw lastError instanceof UpstreamServiceError
    ? lastError
    : new UpstreamServiceError(options.provider, `${options.provider} request failed`, undefined, lastError);
}
