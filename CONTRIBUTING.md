# Contributing to Lingo AI

Thank you for your interest in contributing to **Lingo AI (灵果)**!

## Local Development

Requirements: **Node.js 20+** and **npm**.

```bash
npm install

# Terminal 1: Backend API & MCP server (http://127.0.0.1:3100)
npm run dev:server

# Terminal 2: Vite frontend dev server (http://127.0.0.1:5173)
npm run dev:client
```

When `DATABASE_URL` is unset, Lingo AI uses an embedded SQLite database persisted at `data/lingo.sqlite` with zero external services required.

## Running Checks Before Opening a PR

```bash
npx tsc --noEmit -p tsconfig.json
npx tsc --noEmit -p tsconfig.server.json
npm run build
npm test
```

`npm test` runs all 32 end-to-end suites (in an isolated temporary directory so local `data/lingo.sqlite` stays untouched), covering prototype hosting, gateway sandboxing, JS-rendered panorama extraction, pin reviews, AI triage, RBAC + TOTP admin console, Remote MCP, independent `lgs_` share-link source pulling, and persisted canvas layouts.

## Pull Request Guidelines

- Keep PRs focused and include regression tests in `server/test-e2e.ts` for backend or security changes.
- Preserve bilingual (`zh` / `en`) UI copy in `src/i18n.ts`.
- Never commit `.env`, `data/`, private keys, or real domains/credentials.
- By contributing, you agree that your contributions will be licensed under the [MIT License](./LICENSE).
