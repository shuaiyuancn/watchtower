# Watchtower working instructions

## Ownership

Claude is the only coder on this repo and owns the work from change to production. Do not stop to ask for a review, a merge approval, or a deploy approval. For each change:

1. Branch from `origin/main`. Never commit to `main` directly.
2. Implement the change and run the tests listed under Commands.
3. Review your own diff before you merge. Look for correctness bugs, security problems in generated PowerShell and bash, and anything that could leave a client stopped. Fix what you find and push.
4. Open a pull request that is ready for review, with a body that says what was tested and what was not.
5. Wait for all three CI jobs (`backend`, `client` and `client-macos`) to pass. `client-macos` is skipped when a pull request changes nothing under `client/` and not `.github/workflows/ci.yml`; a skipped `client-macos` counts as passed.
6. Squash-merge with `gh pr merge <n> --squash --delete-branch`.
7. Confirm the deploy is live, then report what you verified and what is still untested.

Ask first for anything destructive or hard to undo that falls outside this flow: deleting data or the Railway volume, rotating secrets, force-pushing, or running the installer or uninstaller on a real PC.

## Deploy

- Railway deploys the backend from `main` on every push. The live URL is `https://watchtower-production-3b1e.up.railway.app`.
- Check a backend deploy by fetching an endpoint the change touched, for example `/api/install.ps1`, and looking for the new behaviour.
- Every push to `main` also runs `release-client.yml`, which builds `watchtower.exe` and `watchtower-macos-arm64` in two independent jobs and publishes both, each with a `.sha256` file, to the same GitHub Release. Installed Windows and Mac clients update themselves from that release within about 30 minutes (a Mac installed before #36 keeps a 6-hour check until `install.sh` is rerun on it), so a merge to `main` ships the client to real devices even when only the backend changed.

## Commands

```bash
npm run test:backend        # Vitest, from the repo root
npm run build:backend       # backend and dashboard build, as CI runs it
cd client && cargo test     # Rust client tests (Windows)
```

## Installer scripts

The install and uninstall scripts are TypeScript template strings in `backend/src/routes/api.ts`. Inside them, double every backslash, escape backticks, and avoid PowerShell's `${var}` form because the template would interpolate it. After editing, request the script from a test server and parse it with `[System.Management.Automation.Language.Parser]::ParseInput` to catch syntax errors. Read the file as UTF-8, because the scripts contain emoji.

The macOS bash scripts (`install.sh`, `uninstall.sh`, the helper and the removal script) are template strings in `backend/src/routes/macos-scripts.ts`, under the same rules: double backslashes, no backticks, and never bash's `${var}` form (write `$var` or `"$var"`). Request them from a test server and check each with `bash -n`; `backend/src/__tests__/macos-scripts.test.ts` does this.

Any query value or header embedded in a script must be reduced to an allowlist of characters first, as `user` is. In bash, embedded values go inside single quotes.

## Agent skills

### Issue tracker

Issues live in GitHub Issues on shuaiyuancn/watchtower, managed with `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage labels, each named after its role. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
