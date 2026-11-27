export class ApiError extends Error {
  constructor(
    public readonly service: string,
    public readonly status: number,
    public readonly path: string,
    public readonly body: unknown
  ) {
    super(`${service} ${path} returned HTTP ${status}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
  }
}

export async function requestJson(
  service: string,
  baseUrl: string,
  path: string,
  init: RequestInit,
  timeoutMs = 15000
): Promise<{ status: number; body: unknown }> {
  const url = new URL(path, baseUrl).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`${service} ${path} timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  // Tevalis: 204 means valid empty data, not an error.
  if (res.status === 204) return { status: 204, body: null };

  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (!res.ok) throw new ApiError(service, res.status, path, body);
  return { status: res.status, body };
}
