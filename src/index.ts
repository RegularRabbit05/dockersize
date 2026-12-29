export interface Env {
  ASSETS: Fetcher;
}

const DOCKER_MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

interface ParsedImage {
  registry: string;
  repository: string;
  reference: string;
  authHost: string;
}

interface PlatformSize {
  os: string;
  architecture: string;
  variant?: string;
  digest: string;
  configBytes: number;
  layerBytes: number;
  topLayerBytes: number;
  totalCompressedBytes: number;
  layerCount: number;
}

interface ManifestJson {
  mediaType?: string;
  manifests?: Array<{
    digest: string;
    platform?: { architecture?: string; os?: string; variant?: string };
  }>;
  config?: { size?: number };
  layers?: Array<{ size?: number }>;
}

function isDigest(ref: string): boolean {
  return /^sha256:[a-f0-9]{64}$/i.test(ref);
}

function parseImageRef(raw: string): ParsedImage {
  const input = raw.trim();
  const slashIdx = input.indexOf("/");
  let registry = "registry-1.docker.io";
  let authHost = "https://auth.docker.io/token";
  let rest = input;

  if (
    slashIdx > 0 &&
    (input.slice(0, slashIdx).includes(".") ||
      input.slice(0, slashIdx).includes(":") ||
      input.slice(0, slashIdx) === "localhost")
  ) {
    registry = input.slice(0, slashIdx);
    rest = input.slice(slashIdx + 1);
  }

  let reference = "latest";
  const digestIdx = rest.indexOf("@");
  const lastColon = rest.lastIndexOf(":");
  const lastSlash = rest.lastIndexOf("/");

  if (digestIdx !== -1) {
    reference = rest.slice(digestIdx + 1);
    rest = rest.slice(0, digestIdx);
  } else if (lastColon > lastSlash) {
    reference = rest.slice(lastColon + 1);
    rest = rest.slice(0, lastColon);
  }

  if (registry === "registry-1.docker.io" && !rest.includes("/")) {
    rest = `library/${rest}`;
  }

  if (registry === "ghcr.io") {
    authHost = "https://ghcr.io/token";
  }

  return { registry, repository: rest, reference, authHost };
}

function parseBearerChallenge(header: string | null): {
  realm?: string;
  service?: string;
  scope?: string;
} {
  if (!header) return {};
  const match = (key: string) =>
    header.match(new RegExp(`${key}="([^"]+)"`))?.[1];
  return {
    realm: match("realm"),
    service: match("service"),
    scope: match("scope"),
  };
}

function cacheRequestForManifest(img: ParsedImage, accept: string): Request {
  const url = `https://cache.worker.internal/v2/${encodeURIComponent(
    img.registry
  )}/${img.repository}/manifests/${img.reference}`;
  return new Request(url, { headers: { Accept: accept } });
}

async function fetchManifestCached(
  img: ParsedImage,
  ctx: ExecutionContext,
  accept = DOCKER_MANIFEST_ACCEPT,
  token?: string
): Promise<{
  res: Response;
  token?: string;
  cacheHit: boolean;
}> {
  const cache = caches.default;
  const cacheKey = cacheRequestForManifest(img, accept);

  if (!token) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return { res: cached, token, cacheHit: true };
    }
  }

  const url = `https://${img.registry}/v2/${img.repository}/manifests/${img.reference}`;
  const headers: Record<string, string> = { Accept: accept };
  if (token) headers.Authorization = `Bearer ${token}`;

  let res = await fetch(url, { headers });
  if (res.status === 401) {
    const challenge = parseBearerChallenge(res.headers.get("WWW-Authenticate"));
    const realm = challenge.realm ?? img.authHost;
    const authUrl = new URL(realm);
    if (challenge.service) authUrl.searchParams.set("service", challenge.service);
    authUrl.searchParams.set(
      "scope",
      challenge.scope ?? `repository:${img.repository}:pull`
    );

    const tokenRes = await fetch(authUrl.toString());
    if (!tokenRes.ok) return { res: tokenRes, token, cacheHit: false };

    const tokenData = (await tokenRes.json()) as {
      token?: string;
      access_token?: string;
    };
    token = tokenData.token ?? tokenData.access_token;

    res = await fetch(url, {
      headers: {
        Accept: accept,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
  }

  if (res.ok && !token) {
    const ttlHeaders = new Headers(res.headers);
    const digest = res.headers.get("Docker-Content-Digest");
    if (digest) ttlHeaders.set("X-Manifest-Digest", digest);

    ttlHeaders.set(
      "Cache-Control",
      isDigest(img.reference)
        ? "public, max-age=31536000, immutable"
        : "public, s-maxage=300, max-age=60"
    );

    const toStore = new Response(res.clone().body, {
      status: res.status,
      statusText: res.statusText,
      headers: ttlHeaders,
    });
    ctx.waitUntil(cache.put(cacheKey, toStore));
  }

  return { res, token, cacheHit: false };
}

function summarizeManifest(
  manifest: ManifestJson,
  digest: string,
  platform?: { architecture?: string; os?: string; variant?: string }
): PlatformSize {
  const configBytes = manifest.config?.size ?? 0;
  const layers = manifest.layers ?? [];
  const layerBytes = layers.reduce((sum, l) => sum + (l.size ?? 0), 0);
  const topLayerBytes = layers.at(-1)?.size ?? 0;

  return {
    os: platform?.os ?? "unknown",
    architecture: platform?.architecture ?? "unknown",
    ...(platform?.variant ? { variant: platform.variant } : {}),
    digest,
    configBytes,
    layerBytes,
    topLayerBytes,
    totalCompressedBytes: configBytes + layerBytes,
    layerCount: layers.length,
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let idx = 0;

  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current]);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return results;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname !== "/api/fetch") {
      const indexUrl = new URL("/index.html", request.url);
      const res = await env.ASSETS.fetch(
        new Request(indexUrl.toString(), { method: "GET" })
      );
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    }

    if (request.method !== "POST") {
      return Response.json(
        { error: "Send a POST request with the container name as plain text." },
        { status: 405 }
      );
    }

    const rawName = (await request.text()).trim();
    if (!rawName) {
      return Response.json({ error: "Empty body." }, { status: 400 });
    }

    const img = parseImageRef(rawName);
    const root = await fetchManifestCached(img, ctx);
    if (!root.res.ok) {
      return Response.json(
        { error: "Failed to fetch manifest", status: root.res.status, image: img },
        { status: root.res.status }
      );
    }

    const rootDigest =
      root.res.headers.get("X-Manifest-Digest") ??
      root.res.headers.get("Docker-Content-Digest") ??
      "unknown";
    const rootManifest = (await root.res.json()) as ManifestJson;

    if (!Array.isArray(rootManifest.manifests)) {
      const single = summarizeManifest(rootManifest, rootDigest);
      const key = `${single.os}/${single.architecture}`;
      return Response.json({
        input: rawName,
        cache: { rootHit: root.cacheHit },
        resolved: { ...img, digest: rootDigest, isIndex: false },
        architectures: { [key]: single },
      });
    }

    const entries = rootManifest.manifests.filter(
      (m) => m.platform?.os !== "unknown" && m.platform?.architecture !== "unknown"
    );

    let childHits = 0;
    const summaries = await mapWithConcurrency(entries, 6, async (entry) => {
      const child = await fetchManifestCached(
        { ...img, reference: entry.digest },
        ctx,
        DOCKER_MANIFEST_ACCEPT,
        root.token
      );
      if (child.cacheHit) childHits++;

      if (!child.res.ok) {
        return {
          key: `${entry.platform?.os ?? "unknown"}/${entry.platform?.architecture ?? "unknown"}${entry.platform?.variant ? `/${entry.platform.variant}` : ""}`,
          error: { status: child.res.status, digest: entry.digest },
        };
      }
      const childManifest = (await child.res.json()) as ManifestJson;
      const summary = summarizeManifest(
        childManifest,
        entry.digest,
        entry.platform
      );
      const key = `${summary.os}/${summary.architecture}${summary.variant ? `/${summary.variant}` : ""}`;
      return { key, summary };
    });

    const architectures: Record<string, PlatformSize> = {};
    const errors: Record<string, unknown> = {};

    for (const item of summaries) {
      if ("summary" in item && item.summary) {
        architectures[item.key] = item.summary;
      } else if ("error" in item) {
        errors[item.key] = item.error;
      }
    }

    return Response.json({
      input: rawName,
      cache: {
        rootHit: root.cacheHit,
        platformHits: childHits,
        platformTotal: entries.length,
      },
      resolved: { ...img, digest: rootDigest, isIndex: true },
      architectures,
      ...(Object.keys(errors).length ? { errors } : {}),
    });
  },
};