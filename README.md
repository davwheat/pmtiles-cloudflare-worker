# Protomaps on Cloudflare

See installation and configuration instructions at [Protomaps Docs: Deploy on Cloudflare](https://protomaps.com/docs/cdn/cloudflare)

## Development

### Web Console (basic)

Generate the Workers script using `npm run build` and copy `dist/index.js` to the editor.

### Wrangler (advanced)

The `preview_bucket_name` value in `wrangler.toml` should be changed to your bucket used for development.

Run `npm run start` to serve your Worker at http://localhost:8787. The cache isn't active in development.

## Caching

Responses are cached by [Workers Cache](https://developers.cloudflare.com/workers/cache/) for the number of seconds in the `CACHE_MAX_AGE` setting. Cached requests don't run the Worker or read from R2. Browsers cache responses for the shorter `BROWSER_CACHE_MAX_AGE` setting, because purging the Workers Cache doesn't clear browser caches.

If a sprite or font object in R2 has its own `Cache-Control` metadata, that value is used for both the edge and browsers instead.

### Clearing the cache

Each deploy starts with an empty cache. Zone-level purges from the Cloudflare dashboard don't clear Workers Cache.

To clear the cache without deploying, for example after you replace a `.pmtiles` archive, send a `POST` request to the purge endpoint:

```
curl -X POST https://WORKER_HOSTNAME/__purge-cache
```

Replace `WORKER_HOSTNAME` with the hostname that serves the Worker.

## Adding permitted origins

Add the origin to the `ALLOWED_ORIGINS` array in the `wrangler.toml` file, under the group that it belongs to. Then run `npx wrangler types` to update the `worker-configuration.d.ts` file.

Each entry is a scheme and host, with a port if it isn't the default, for example `http://localhost:3000`. Trailing slashes and letter case are ignored.

To permit every subdomain of a domain, use a `*` wildcard, for example `https://*.example.com`. The wildcard matches one or more subdomain levels, so it permits `https://a.b.example.com`, but it doesn't permit `https://example.com` itself. To permit any origin, use a single `"*"` entry.
