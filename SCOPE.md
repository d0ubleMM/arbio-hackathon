# Arbio Buildweek · Repository handoff

## Scope

| Owner | Work |
| --- | --- |
| Main session | TypeScript contracts, case engine, data, adapters, server, web app and scenario tests. Coordinate changes to shared contracts here. |
| Repository infrastructure (this handoff) | Private GitHub repository, collaborator access, GitHub Actions and checks that keep local configuration and runtime data out of Git. Files owned here are `.github/workflows/checks.yml`, `tests/infrastructure/repository.test.ts` and this handoff. |
| Live inspection session | The separate `live/` project. |

## From a fresh checkout

Requires Git and Node.js 24 or newer. From the repository root:

```sh
git clone https://github.com/d0ubleMM/arbio-hackathon.git
cd arbio-hackathon
npm ci
npm run typecheck
npm test
```

These checks run without partner credentials. The root package uses a committed npm lockfile and disables dependency install scripts. CI runs the TypeScript checks and Vitest on pushes and pull requests, and builds the web app once its entry point and Vite configuration are checked in.

Use `.env.example` as the configuration reference. Keep local credentials in `.env` and generated case data in `var/`. A checkout contains the files committed to its branch. Consult the current source tree before starting a module from the architecture brief.
