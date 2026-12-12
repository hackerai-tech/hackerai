# Test account sessions

Use one dedicated test account on each real plan (Free, Pro and Ultra). A human
signs in once per tier **for each origin**. Agents can then switch between saved
sessions in that checkout. This tool never creates users, changes a plan, or
needs the password variables used by the automated E2E suite.

## Set up the checkout

Run `pnpm install --frozen-lockfile` and `pnpm exec playwright install chromium`
from the repository root. Capture needs a desktop. Load and verify run headless.

- **Local** defaults to `http://localhost:3000`. Use a development backend with
  the test identities, real entitlements and a matching WorkOS callback. Start
  the app as described in the [project setup](../../README.md). Without Stripe,
  the setup default `SELF_HOSTED_PLAN=pro` makes an unpaid account report Pro.
  Remove the override and restart Next before capturing a real Free account.
- **Preview** uses the existing HTTPS Vercel branch alias. Check the deployment,
  backend and WorkOS callback for this branch. Put the clean alias from Vercel
  in this checkout's ignored `.env.e2e`. Replace the example below. A deployment
  URL changes on each build, and the production domain is out of scope.

```dotenv
HACKERAI_PREVIEW_URL=https://hackerai-git-qa-branch-hackerai.vercel.app
HACKERAI_LOCAL_URL=http://localhost:3000
```

The account selector also reads `TEST_FREE_TIER_USER`, `TEST_PRO_TIER_USER`
and `TEST_ULTRA_TIER_USER` from `.env.e2e`. Set these to the expected test
email addresses for this checkout if they differ from the repository defaults. Shell variables of the same
name take precedence. Check the resolved target without a browser, accounts,
state files or network requests.

```bash
pnpm test:account load local free --dry-run
pnpm test:account capture preview all --dry-run
```

## Capture

```bash
pnpm test:account capture local all
```

`all` opens separate windows in sequence for Free, Pro and Ultra. In each
window, sign in to the requested account and select its organization if needed.
Wait for the terminal to report success. The window closes automatically.
For just one tier, replace `all` with `free`, `pro` or `ultra`.

For self-hosted testing with unpaid identities, capture one tier at a time
instead of using `all`. Without Stripe, set `SELF_HOSTED_PLAN=free`, restart
Next and run `pnpm test:account capture local free`. Repeat with
`SELF_HOSTED_PLAN=ultra` and `pnpm test:account capture local ultra`.
Restart Next with the matching setting before verifying, loading or switching
tiers. The setting applies to all unpaid accounts on the server. Saved sessions
select the identity, and paid entitlements take precedence over the setting.

For protected Preview, supply **one** of the following inputs once for the
batch. Use a private Git Bash terminal with shell tracing off. The prompts
hide input and the subshells discard it on exit.

With a [Vercel Share link](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/sharable-links)
for exactly the configured alias, open the app's sign-in flow from the shared page.

```bash
(
  read -rsp 'Preview Share link> ' HACKERAI_PREVIEW_SHARE_URL
  echo
  export HACKERAI_PREVIEW_SHARE_URL
  pnpm test:account capture preview all
)
```

With a project [automation secret](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation),
the tool requests a protection cookie on the alias before opening sign-in.

```bash
(
  read -rsp 'Preview automation secret> ' VERCEL_AUTOMATION_BYPASS_SECRET
  echo
  export VERCEL_AUTOMATION_BYPASS_SECRET
  pnpm test:account capture preview all
)
```

The save includes the alias's protection and app cookies. It excludes other
sites' sign-in cookies. No Share link or automation secret is needed for load
or verify. Keep those inputs out of arguments, shell history, chat and files.

## Verify and switch

```bash
pnpm test:account verify preview pro
pnpm test:account load preview pro
```

Keep the load process running. From a second terminal in the same checkout,
run the exact `pnpm exec playwright cli attach ...` command it prints. Use the
printed `-s=...` session name on subsequent commands. For example, `tab-list`
should show the signed-in app in the existing tab. The binding is local to
Playwright and opens no network debugging port.

Detach with the printed command and stop the loader with Ctrl+C. Then select
a different state and attach using its new name.

```bash
pnpm test:account switch preview ultra
# After detaching and stopping the loader
pnpm test:account switch local free
```

`switch` is an alias for `load`. Run only one command per environment and
tier at a time. Each command checks the app's existing `GET /api/entitlements`
and verifies the signed-in email in the account menu before saving any state. A provisional answer,
wrong tier or failed sign-in stops the command before an agent can attach.

## Expiry and rotation

If verify reports expiry, repeat capture for the affected pair, e.g.
`pnpm test:account capture local pro`. For Preview, repeat the protected
capture above with the affected tier. Verify again. A new hostname or port
also needs fresh capture. For temporary service errors, retry verify later.

Treat `.test-secrets/<environment>-<tier>.json` as a working login. Keep the
checkout private. Never print, upload, force-add or copy the files between
worktrees. Playwright CLI snapshots in `.playwright-cli/` may also contain
private information. Both directories are ignored by Git. To retire a login,
stop its loader, revoke the session through the account provider and delete
the corresponding file. Rotate any exposed Preview access separately.

Run `pnpm exec jest --runInBand scripts/__tests__/test-accounts.test.ts`
for the account-free regression tests.
