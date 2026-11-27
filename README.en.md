[中文](README.md) · [English](README.en.md)

# Canvas

Standalone canvas frontend extracted from `glanderness/BeefTV` at commit `b3b6e2e380cb13cead3b7eb0d9c479a0f7125fad`, using React 19, TypeScript, Vite, Ant Design and Zustand.

The canvas implementation, built-in nodes, generation controls, assets, assistant, skills, workflows, storyboard, director, timeline, media tools and supporting routes are retained. Canvas data is served by the bundled Bun API backed by MySQL. Files use an OSS or S3-compatible provider.

Use Bun 1.3.11 or a compatible newer version:

```sh
bun install --frozen-lockfile
bun run db:init
bun run user:create
```

Configure an empty MySQL database and `CANVAS_SYSTEM_SECRET` using [.env.example](.env.example) before running the commands above. `user:create` prompts for the workspace account and stores the username and Argon2id password hash in MySQL. Run `bun run dev` to start the API and Vite together, then sign in at `http://127.0.0.1:3000/canvas`. For production, run `bun run build` and `bun run start` and publish the app over HTTPS. The browser retains editing drafts. Accounts load their encrypted model and storage settings from MySQL. Keep `CANVAS_SYSTEM_SECRET` when restoring the database to decrypt saved settings.

In Settings, choose Alibaba Cloud OSS or S3-compatible object storage for new assets, media processing outputs, and generation results. The browser signs writes directly. The configured HTTPS read address serves the files. See [storage setup](README.md#全局存储提供者).

Model catalogues and the underlying model transport request the configured provider directly, with no workspace relay. Providers must support browser CORS. The original generation queue, assistant execution and some advanced tools still use service APIs; the complete generation workflow has not yet been converted to browser execution. Optional tool services can be configured separately using `.env.example` or `window.__CANVAS_SERVICES__`. See [backend contracts](docs/backend-contract.md) and [extraction notes](docs/extraction.md).

Core extension points are `src/pages/canvas`, `src/components/canvas`, `src/lib/canvas`, `src/stores/canvas`, `src/services/api` and `src/services/canvas-host.ts`. All advanced media resources remain enabled. Dependency versions and checksums are retained, with registry URLs normalized to the official npm registry. The Vidstack patch is retained.

Original license and attribution files remain in `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.md`.
