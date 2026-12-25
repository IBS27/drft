// The Convex runtime provides process.env; declared here so this file
// also typechecks inside the web app's program (no node types there).
declare const process: { env: Record<string, string | undefined> };

// Provider and model for embedding-backed enrichment live here so changing
// them stays out of business logic. The provider is called with plain fetch:
// its SDK would put enrichment in the Node runtime, with its cold starts.
const EMBEDDINGS_URL = "https://api.openai.com/v1/embeddings";
const EMBEDDING_MODEL = "text-embedding-3-small"; // 1536 dims, pinned by the vector indexes

// Nothing re-runs a failed enrichment, so a passing failure is retried here.
const RETRY_DELAYS_MS = [2_000, 4_000];
const MAX_RETRY_AFTER_MS = 60_000;
// Per attempt, response body included. Generous: a page is 100 thoughts.
const ATTEMPT_TIMEOUT_MS = 60_000;

type Attempt =
  | { ok: true; body: string }
  | { ok: false; error: string; retry: boolean; retryAfterMs?: number };

// One embedding per text, in the order given. Errors carry only a status or
// an error name: provider and fetch messages can quote the request or the key.
export async function embedTexts(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY is not set on the Convex deployment (npx convex env set OPENAI_API_KEY ...)",
    );
  }
  const request = JSON.stringify({
    model: EMBEDDING_MODEL,
    input: texts,
    encoding_format: "float",
  });
  for (let retries = 0; ; retries++) {
    const attempt = await post(request, apiKey);
    if (attempt.ok) return inOrder(attempt.body, texts.length);
    if (!attempt.retry || retries === RETRY_DELAYS_MS.length) {
      throw new Error(
        `OpenAI embeddings failed after ${retries + 1} attempt(s): ${attempt.error}`,
      );
    }
    const delay = attempt.retryAfterMs ?? RETRY_DELAYS_MS[retries];
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

async function post(body: string, apiKey: string): Promise<Attempt> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUT_MS);
  try {
    const response = await fetch(EMBEDDINGS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body,
      signal: controller.signal,
    });
    if (response.ok) return { ok: true, body: await response.text() };
    const { status } = response;
    return {
      ok: false,
      error: `HTTP ${status}`,
      retry: status === 408 || status === 409 || status === 429 || status >= 500,
      retryAfterMs: retryAfterMs(response.headers),
    };
  } catch (error) {
    // No response, or its body broke off or timed out.
    return {
      ok: false,
      error: error instanceof Error ? error.name : "network error",
      retry: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

// How long the provider asks us to wait, unless that is unreasonably long.
function retryAfterMs(headers: Headers): number | undefined {
  let ms = parseFloat(headers.get("retry-after-ms") ?? "");
  if (Number.isNaN(ms)) {
    const retryAfter = headers.get("retry-after") ?? "";
    ms = parseFloat(retryAfter) * 1_000;
    if (Number.isNaN(ms)) ms = Date.parse(retryAfter) - Date.now();
  }
  return ms >= 0 && ms < MAX_RETRY_AFTER_MS ? ms : undefined;
}

// Each embedding names the input it belongs to; a missing one must not shift
// the rest onto the wrong thoughts.
function inOrder(body: string, count: number): number[][] {
  let data: { index: number; embedding: number[] }[] | undefined;
  try {
    data = (JSON.parse(body) as { data?: typeof data }).data;
  } catch {
    throw new Error("OpenAI embeddings response was not JSON");
  }
  const byIndex = new Map(data?.map((item) => [item.index, item.embedding]));
  const embeddings: number[][] = [];
  for (let i = 0; i < count; i++) {
    const embedding = byIndex.get(i);
    if (embedding) embeddings.push(embedding);
  }
  if (data?.length !== count || embeddings.length !== count) {
    throw new Error(
      `OpenAI returned ${data?.length ?? 0} embeddings that do not match ${count} texts`,
    );
  }
  return embeddings;
}
