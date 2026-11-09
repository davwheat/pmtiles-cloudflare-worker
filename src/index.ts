import { env } from 'cloudflare:workers';
import { Compression, EtagMismatch, PMTiles, RangeResponse, ResolvedValueCache, Source, TileType } from './shared2';
import { pmtiles_path, tileJSON, tile_path } from './shared';
import { createOriginMatcher } from './cors';

const getAllowedOrigin = createOriginMatcher(env.ALLOWED_ORIGINS);

// Browsers get a shorter lifetime than the edge because /__purge-cache can't reach them, so after an archive swap they
// show old tiles for no longer than BROWSER_CACHE_MAX_AGE. Cloudflare reads CDN-Cache-Control first; browsers ignore it.
const CACHE_CONTROL_HEADER = `public, max-age=${env.BROWSER_CACHE_MAX_AGE || 3600}`;

const CDN_CACHE_CONTROL_HEADER = `public, max-age=${env.CACHE_MAX_AGE || 86400}`;

const PURGE_PATH = '/__purge-cache';

const SPRITE_PATHS = new Set(['sprite.json', 'sprite@2x.json', 'sprite.png', 'sprite@2x.png']);

class KeyNotFoundError extends Error {}

async function nativeDecompress(buf: ArrayBuffer, compression: Compression): Promise<ArrayBuffer> {
  if (compression === Compression.None || compression === Compression.Unknown) {
    return buf;
  }
  if (compression === Compression.Gzip) {
    const stream = new Response(buf).body;
    const result = stream?.pipeThrough(new DecompressionStream('gzip'));
    return new Response(result).arrayBuffer();
  }
  throw Error('Compression method not supported');
}

const CACHE = new ResolvedValueCache(25, undefined, nativeDecompress);

class R2Source implements Source {
  archiveName: string;

  constructor(archiveName: string) {
    this.archiveName = archiveName;
  }

  getKey() {
    return this.archiveName;
  }

  async getBytes(offset: number, length: number, signal?: AbortSignal, etag?: string): Promise<RangeResponse> {
    const resp = await env.BUCKET.get(pmtiles_path(this.archiveName, env.PMTILES_PATH), {
      range: { offset: offset, length: length },
      onlyIf: { etagMatches: etag },
    });
    if (!resp) {
      throw new KeyNotFoundError('Archive not found');
    }

    const o = resp as R2ObjectBody;

    if (!o.body) {
      throw new EtagMismatch();
    }

    const a = await o.arrayBuffer();
    return {
      data: a,
      etag: o.etag,
      cacheControl: o.httpMetadata?.cacheControl,
      expires: o.httpMetadata?.cacheExpiry?.toISOString(),
    };
  }
}

const PMTILES_BY_NAME = new Map<string, PMTiles>();
const MAX_PMTILES_INSTANCES = 50;

function getPMTiles(name: string): PMTiles {
  let p = PMTILES_BY_NAME.get(name);
  if (p) {
    PMTILES_BY_NAME.delete(name);
    PMTILES_BY_NAME.set(name, p);
    return p;
  }
  p = new PMTiles(new R2Source(name), CACHE, nativeDecompress);
  PMTILES_BY_NAME.set(name, p);
  if (PMTILES_BY_NAME.size > MAX_PMTILES_INSTANCES) {
    const lru = PMTILES_BY_NAME.keys().next().value;
    if (lru !== undefined) PMTILES_BY_NAME.delete(lru);
  }
  return p;
}

function tileEtag(archiveEtag: string | undefined, suffix: string): string | undefined {
  return archiveEtag ? `"${archiveEtag}/${suffix}"` : undefined;
}

// Deliberately unauthenticated: a purge only costs a temporary rise in R2 reads while the cache refills.
async function purgeCache(ctx: ExecutionContext): Promise<Response> {
  if (!ctx.cache) return new Response('Workers Cache is not enabled', { status: 501 });

  const result = await ctx.cache.purge({ purgeEverything: true });
  return Response.json(result, {
    status: result.success ? 200 : 502,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export default {
  async fetch(request: Request, _env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === PURGE_PATH) return purgeCache(ctx);
    if (request.method !== 'GET') return new Response(undefined, { status: 405 });

    const allowedOrigin = getAllowedOrigin(request.headers.get('Origin'));

    const respond = (body: BodyInit | null | undefined, headers: Headers, status: number) => {
      if (!headers.has('Cache-Control')) headers.set('Cache-Control', CACHE_CONTROL_HEADER);
      if (!headers.has('CDN-Cache-Control')) headers.set('CDN-Cache-Control', CDN_CACHE_CONTROL_HEADER);
      if (allowedOrigin) headers.set('Access-Control-Allow-Origin', allowedOrigin);
      // Workers Cache stores one copy per Origin value, so a copy with one origin's CORS header is never served to
      // another origin. Every response must keep this header.
      headers.set('Vary', 'Origin');
      return new Response(body, { headers, status });
    };

    const serveBucketObject = async (notFoundMessage: string, headersFor: (o: R2Object) => Record<string, string>) => {
      const bucketKey = decodeURIComponent(url.pathname).slice(1);
      const o = await env.BUCKET.get(bucketKey);
      if (!o) {
        return new Response(notFoundMessage, { status: 404 });
      }

      const headers = new Headers(headersFor(o));
      const storedCacheControl = o.httpMetadata?.cacheControl;
      if (storedCacheControl) {
        headers.set('Cache-Control', storedCacheControl);
        headers.set('CDN-Cache-Control', storedCacheControl);
      }
      headers.set('ETag', o.httpEtag);

      return respond(o.body, headers, 200);
    };

    if (SPRITE_PATHS.has(url.pathname.split('/').pop() || '')) {
      const fallbackType = url.pathname.endsWith('.json') ? 'application/json' : 'image/png';
      return serveBucketObject('Sprites not found', (o) => ({
        'Content-Type': o.httpMetadata?.contentType || fallbackType,
      }));
    }

    if (url.pathname.startsWith('/font/')) {
      return serveBucketObject('Font not found', () => ({
        'Content-Type': 'application/x-protobuf',
        // Fonts are stored pre-gzipped in the bucket.
        'Content-Encoding': 'gzip',
      }));
    }

    const { ok, name, tile, ext } = tile_path(url.pathname);

    if (ok) {
      const headers = new Headers();
      const p = getPMTiles(name);
      try {
        const pHeader = await p.getHeader();

        if (!tile) {
          headers.set('Content-Type', 'application/json');
          const etag = tileEtag(pHeader.etag, 'tilejson');
          if (etag) headers.set('ETag', etag);

          const t = tileJSON(pHeader, await p.getMetadata(), env.PUBLIC_HOSTNAME || url.hostname, name);

          return respond(JSON.stringify(t), headers, 200);
        }

        if (tile[0] < pHeader.minZoom || tile[0] > pHeader.maxZoom) {
          return respond(undefined, headers, 404);
        }

        for (const pair of [
          [TileType.Mvt, 'mvt'],
          [TileType.Png, 'png'],
          [TileType.Jpeg, 'jpg'],
          [TileType.Webp, 'webp'],
          [TileType.Avif, 'avif'],
          [TileType.Mlt, 'mlt'],
        ]) {
          if (pHeader.tileType === pair[0] && ext !== pair[1]) {
            if (pHeader.tileType === TileType.Mvt && ext === 'pbf') {
              // allow this for now. Eventually we will delete this in favor of .mvt
              continue;
            }
            return respond(`Bad request: requested .${ext} but archive has type .${pair[1]}`, headers, 400);
          }
        }

        const tiledata = await p.getZxy(tile[0], tile[1], tile[2]);

        switch (pHeader.tileType) {
          case TileType.Mvt:
            headers.set('Content-Type', 'application/x-protobuf');
            break;
          case TileType.Png:
            headers.set('Content-Type', 'image/png');
            break;
          case TileType.Jpeg:
            headers.set('Content-Type', 'image/jpeg');
            break;
          case TileType.Webp:
            headers.set('Content-Type', 'image/webp');
            break;
          case TileType.Avif:
            headers.set('Content-Type', 'image/avif');
            break;
          case TileType.Mlt:
            headers.set('Content-Type', 'application/vnd.maplibre-tile');
            break;
        }

        const etag = tileEtag(pHeader.etag, `${tile[0]}/${tile[1]}/${tile[2]}`);
        if (etag) headers.set('ETag', etag);

        if (tiledata) {
          return respond(tiledata.data, headers, 200);
        }
        return respond(undefined, headers, 204);
      } catch (e) {
        if (e instanceof KeyNotFoundError) {
          return respond('Archive not found', headers, 404);
        }
        throw e;
      }
    }

    return new Response('Invalid URL', { status: 404 });
  },
};
