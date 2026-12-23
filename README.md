# TechBite

TechBite is a static technology-learning site for GitHub Pages. The Digest keeps its historical entries and reads current items from `data/news.json`.

## Technology discovery and approval

Manage searches built-in technology definitions, locally approved custom tabs, and the checked-in news feed. Online results are suggestions, not verified claims: a GitHub repository lookup confirms that a repository exists, not that its owner is the product vendor. No source is tracked until a user selects and approves it. Approvals and preferences stay in `tt-prefs` in browser localStorage.

Use **Export approved configuration** to copy JSON, then review and manually update `data/approved-technologies.json` in the repository. This app never writes to GitHub. Do not copy website/documentation URLs into scheduled collection unless they are actual RSS/Atom feeds or supported GitHub Releases API URLs:

- RSS/Atom feed: select `RSS/Atom feed` and use the feed endpoint.
- GitHub release API: use `https://api.github.com/repos/OWNER/REPOSITORY/releases` and select `GitHub releases`.
- Before enabling an RSS host, review it and add its exact hostname to `CUSTOM_SOURCE_HOSTS` in `scripts/update-news.py`. GitHub Releases API host is already permitted.

The scheduled updater validates the committed configuration and only fetches explicitly supported feeds. Invalid configuration stops the update without replacing the existing news file. To import a configuration in the browser, paste the complete JSON into Manage; the complete file is validated before any local changes are made.

## Optional Cloudflare Worker discovery

Local search, manual review, source approval, and JSON export work without a Worker, account, API key, or paid service. To enable online discovery:

1. Create a Cloudflare Workers account on its free plan. Copy `worker/wrangler.example.toml` to `worker/wrangler.toml`, set `ALLOWED_ORIGIN` to the exact GitHub Pages origin (origin only, no path), and deploy with `wrangler deploy --config worker/wrangler.toml`. Do not commit credentials or the private configuration.
2. Set `GEMINI_API_KEY` only if you choose to use Gemini classification: `wrangler secret put GEMINI_API_KEY`. The key is optional and is never placed in the browser. Without it, keyword classification is used.
3. After deployment, set the `technology-discovery-endpoint` meta value in `index.html` to the Worker base URL. Discovery calls only the fixed GitHub repository-search API; it never fetches a caller-supplied URL.

The Worker checks the exact configured CORS origin, request size and input shape, applies a per-isolate rate limit, bounds upstream response sizes, and reports upstream/quota failures without fabricating a result. Cloudflare's free quotas and GitHub's unauthenticated API quota apply. Do not enable a paid Cloudflare plan or API use automatically.

## Dynamic news feed and tests

The GitHub Actions workflow runs every six hours and can also be started manually. It fetches official RSS/Atom feeds and public release/security APIs without paid services or API keys. Run locally with:

```text
python scripts/update-news.py
python -m unittest discover -s tests -v
node --test tests/technology-discovery.test.cjs tests/technology-discovery-worker.test.mjs
npm ci
npx playwright install chromium
npm run test:ui
```

The workflow commits `data/news.json` only when it changes. If every news source fails, the updater leaves the existing feed unchanged.

The browser tests run against a local static server and use a mocked Claude host bridge to test lesson generation without credentials. A separate offline test verifies that Learn displays its expected unavailable message when opened outside a Claude-enabled view. GitHub Actions runs the unit and browser suites on pushes and pull requests.
