# Jui Naturals

Static storefront with a small `/api/state` endpoint backed by Cloudflare Workers KV.

## Build locally

Requires Node.js. The build copies only `index.html` to `dist/`, keeping deployment files and the Pages `functions/` source out of the public static assets.

```sh
npm run build
```

## Deploy as a Cloudflare Worker

The repository includes `wrangler.jsonc` and `worker.js`. The Wrangler config binds the existing KV namespace to `JUINATURALS`; this name must match `env.JUINATURALS` in the Worker and `functions/api/state.js`.

1. In Cloudflare, connect this GitHub repository (`juinaturals/juinaturals`, branch `main`) as a Worker and use the repository root.
2. Set the build command to `npm run build` and the deploy command to `npx wrangler deploy`.
3. Add a Worker secret named `ADMIN_PIN`.
4. Verify the KV binding is `JUINATURALS` and points to namespace ID `5656cfd5807844e294e2f4fab131ef3b`.
5. Deploy. Test `/` and `/api/state` on the Worker URL before attaching a custom domain.

For a local deployment, authenticate with `npx wrangler login`, set the secret with `npx wrangler secret put ADMIN_PIN`, then run `npm run build` and `npx wrangler deploy`.

## Deploy as Cloudflare Pages (alternative)

The repository also has a Pages Function at `functions/api/state.js`.

1. Create a Pages project connected to this repository and branch `main`.
2. Set the build command to `npm run build` and the build output directory to `dist`.
3. In the Pages project's production environment settings, add a KV binding named `JUINATURALS` pointing to the existing namespace ID above, and add an `ADMIN_PIN` secret. Configure preview bindings/secrets too if you use preview deployments.
4. Deploy and test `/` and `/api/state` on the Pages `pages.dev` URL.

You may deploy both Worker and Pages to their separate default hostnames for testing; they can share the same KV namespace, but set `ADMIN_PIN` on each deployment. Attach a production custom domain to only one of them to avoid route conflicts. The Pages Function and Worker implement the same API.

Never commit the `ADMIN_PIN` value. The KV binding name (`JUINATURALS`) is the name used by application code; it is separate from the namespace ID.
