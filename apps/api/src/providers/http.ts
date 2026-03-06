export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    url: string,
  ) {
    super(`HTTP ${status} from ${new URL(url).host}${new URL(url).pathname}`);
  }
}

export interface RequestOptions {
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  retries?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function retryable(error: unknown): boolean {
  if (error instanceof HttpError) return error.status === 429 || error.status >= 500;
  return true;
}

export async function requestJson<T>(fetchImpl: typeof fetch, url: string, options: RequestOptions): Promise<T> {
  const attempts = (options.retries ?? 0) + 1;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(url, {
        method: options.method,
        headers: { Accept: "application/json", ...options.headers },
        body: options.body,
        signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
      });
      const text = await response.text();
      let body: unknown = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      if (!response.ok) throw new HttpError(response.status, body, url);
      return body as T;
    } catch (error) {
      lastError = error;
      if (attempt === attempts || !retryable(error)) break;
      await sleep(Math.min(250 * 2 ** (attempt - 1), 2_000) + Math.random() * 100);
    }
  }
  throw lastError;
}
