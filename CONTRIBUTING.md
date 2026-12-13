# Contributing to foxban

Thanks for helping. Small, focused pull requests are easiest to review.
Please follow our [code of conduct](CODE_OF_CONDUCT.md).

## Set up

You need Node.js 22.18 or newer and [pnpm](https://pnpm.io).

```bash
pnpm install
pnpm dev:api   # Worker on wrangler dev
pnpm dev:web   # Vite SPA
```

## Before you open a pull request

```bash
pnpm format
pnpm typecheck
pnpm test
```

UI changes should also pass the browser suite: `pnpm --filter @foxban/web test:e2e`.
See [docs/testing.md](docs/testing.md) for what each layer covers.

## How the project works

- Read [docs/architecture.md](docs/architecture.md) first, and the rules in [AGENTS.md](AGENTS.md).
  They apply to people too: board state lives only in the board's Durable Object, never in D1.
- A choice that is hard to undo gets an ADR in [docs/decisions/](docs/decisions/).
- Project words are defined in [GLOSSARY.md](GLOSSARY.md).
- Never commit instance values (emails, domains, Cloudflare ids). See ADR 0017. (Except the README demo link, ADR 0021.)

## Useful while you work

- Want a board with cards on it? While `pnpm dev:api` runs, `FOXBAN_SEED_PASSWORD=<a password> pnpm seed` loads the sample board through the API. The first run creates a local admin account with that password. To use your own local account, set `FOXBAN_SEED_EMAIL` too.
- Want to try the demo on your computer? Run `pnpm dev:demo`. `pnpm test:demo` runs its smoke test.

## Deploying the demo

This is for maintainers. The demo is a static build with no server behind it, deployed as a Worker that only serves files. A maintainer deploys it from their own machine; CI only runs checks (ADR 0022).

1. Sign in to Cloudflare once with `pnpm exec wrangler login`, or set `CLOUDFLARE_API_TOKEN` to a token that can edit Workers scripts and routes and read zones. Set `CLOUDFLARE_ACCOUNT_ID` too if you can see more than one account.
2. Run `pnpm test:demo` to check the demo works.
3. Run `DEMO_DOMAIN=demo.example.com pnpm run deploy:demo`. The domain must be on your Cloudflare account. Without `DEMO_DOMAIN` nothing deploys.

To try a deploy without uploading, add `-- --dry-run`.

## Security bugs

Please don't open a public issue. See [SECURITY.md](SECURITY.md).
