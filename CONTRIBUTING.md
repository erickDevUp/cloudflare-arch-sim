# Contributing

Thanks for helping with the Cloudflare architecture simulator. Work is
branch-and-PR based; npm publication stays manual with the maintainer (2FA).

## Setup

```bash
git fetch origin
git switch -c feat/<short-name> origin/main
npm ci            # Node 18+; installs root + MCP-workspace deps
npm run build     # regenerates dist/cloudflare-arch-sim.html
npm test
```

## Rules that keep the repo coherent

- **One source of truth each:** prices/plans only in `src/pricing.js` (keep
  `src/catalog.js` price fields in parity; the test suite checks this and it
  needs verified sources + an `asOf` bump), default scenario only in
  `scenario.json`, node types/ranges only in `src/catalog.js`.
- **`dist/` is generated.** Never hand-edit it; run `npm run build` and commit
  the result with your source change.
- **No duplicated simulation math.** Browser (`window.SIM_API`) and MCP share
  `src/agent-api.js`, `src/headless-service.js`, `src/engine.js` and
  `src/pricing.js`. If a behavior exists in one host, it must hold in the other.
- **Preserve unknown scenario data.** Edits must round-trip unknown fields,
  params and node types losslessly; `window.SIM_API` v1 fails closed.
- **UI copy is English**; Cloudflare spend and external/model spend stay separate.
- Keep the change scoped: code + its tests + docs together, no unrelated edits.

## Verification loop (before opening the PR)

```bash
npm run typecheck
npm run lint
npm test
npm run build && npm run check:dist
npm run pack:check
npm run pack:check --workspace cloudflare-arch-sim-mcp   # for MCP changes
npm run dev -- --port 8788                               # smoke / + /scenario, then stop
git diff --check
```

For UI changes, also open the page (Orca browser per `docs/agent-playbook.md`)
at desktop and 390px widths and check the console. For MCP changes, the SDK
client test in `packages/mcp/test/` is the protocol proof — stdout must stay
protocol-only.

## Opening a PR

Push your branch and open a PR against `main` describing what changed, why,
and which tests you ran. Do not merge it yourself and do not publish to npm.
See `docs/agent-playbook.md` for per-area change recipes and failure recovery,
and `AGENTS.md` for the project map and simulator invariants.
