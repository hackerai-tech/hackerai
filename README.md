<p align="center">
  <a href="https://hackerai.co/">
    <img src="public/icon-512x512.png" width="150" alt="HackerAI Logo">
  </a>
</p>

<h1 align="center">HackerAI</h1>

<h2 align="center">Your AI-Powered Penetration Testing Assistant</h2>

<div align="center">

[![License](https://img.shields.io/badge/License-Apache%202.0%20with%20Commercial%20Restrictions-red.svg)](LICENSE)
[![Website](https://img.shields.io/badge/Website-hackerai.co-2d3748.svg)](https://hackerai.co)

</div>

## Getting started

Coding agents should start with [AGENTS.md](AGENTS.md).

### Prerequisites

The required services below run HackerAI in Ask mode. Everything else is
optional and can be added later. Self-hosted installs can opt into an
unbilled plan. [`.env.local.example`](.env.local.example)
groups every variable the same way.

**Required:**

- [WorkOS](https://workos.com/) - Sign-in and user management
- [Convex](https://www.convex.dev/) - Database and backend (or run it locally
  with `pnpm run dev:local`, no account needed)
- [OpenRouter](https://openrouter.ai/) - AI model provider

**Fewer refusals (optional, recommended):**

Standard models refuse some offensive-security requests. Without these, HackerAI
still works, but expect more refused or watered-down answers.

- [OpenAI](https://platform.openai.com/) - Moderation that recognises security
  requests and adds HackerAI's authorized-engagement context
- [Inference.net](https://inference.net/) - Security-tuned model for requests
  standard models may refuse. Access to its cyber model must be requested from
  Inference.net, and it only routes on deployed Preview or Production
  environments (see below)

**Optional features:**

- [Trigger.dev](https://trigger.dev/) - Agent mode. Paid plans, including the
  default Pro plan, open in Agent mode on first visit; switch to Ask mode until
  this is set up
- [E2B](https://e2b.dev/) - Cloud sandbox for Agent mode
- [Centrifugo](docker/centrifugo/) - Local sandbox relay, so Agent mode can run
  commands on your machine instead of E2B
- [Amazon S3](https://aws.amazon.com/s3/) - File uploads and files Agent mode saves
- [Stripe](https://stripe.com/) - Selling plans. Only needed to work on billing
- [Perplexity](https://perplexity.ai/) - Web search
- [Jina AI](https://jina.ai/reader) - Web URL content retrieval
- [Redis](https://redis.io/) - Stream resumption
- [Upstash Redis](https://upstash.com/) - Rate limiting
- [PostHog](https://posthog.com/) - Analytics and feature flags

#### Plans

Without Stripe, billing controls are hidden. To give users an unbilled
plan on a self-hosted install, set `SELF_HOSTED_MODE=true` and
`SELF_HOSTED_PLAN` to `free`, `pro`, `pro-plus` or `ultra` in the app,
worker and Convex environments. Existing self-hosted installs must also
opt in. A missing or invalid plan grants no paid access.

Set `SELF_HOSTED_MODE=false` everywhere before enabling billing. Once
`STRIPE_SECRET_KEY` is set, `SELF_HOSTED_PLAN` is ignored and plans come
only from WorkOS entitlements that WorkOS syncs from Stripe. Set this up only
when you are working on billing:

1. In Stripe test mode, create the plan prices with the lookup keys and amounts
   that `/api/subscribe` checks (for example `pro-monthly-plan`), and attach a
   Stripe Entitlements feature whose lookup key matches a slug in
   [`lib/auth/entitlements.ts`](lib/auth/entitlements.ts) (for example
   `pro-plan`).
2. Connect Stripe in the WorkOS dashboard so the entitlements reach the
   session token.
3. Set the `STRIPE_*` variables in `.env.local` and on Convex, forward webhooks
   with `stripe listen --forward-to`, then subscribe through the app.
   For Team Extra Usage, send both `checkout.session.completed` and
   `checkout.session.async_payment_succeeded` to `/api/team/extra-usage/webhook`.

### Clone the repo

```bash
git clone https://github.com/hackerai-tech/hackerai.git
```

### Navigate to the project directory

```bash
cd hackerai
```

### Install dependencies

```bash
pnpm install
```

`pnpm typecheck` and `pnpm build` check the project with TypeScript 7 (`typescript-build`); `pnpm typecheck` checks both the root `tsconfig.json` and `packages/local/tsconfig.json`, and `pnpm build` generates Next.js route types before compilation. TypeScript 6 remains installed as `typescript` for ESLint, Convex tooling, and `pnpm typecheck:ts6`. Build and typecheck scripts resolve `typescript-build` explicitly rather than relying on the shared `tsc` executable name. Vercel Preview retains its existing separate CI typecheck. Running `next build` directly retains Next's built-in TypeScript 6 check.

### Run the setup script

```bash
pnpm run setup
```

The script asks for the required keys first; press enter to skip the optional
ones. It writes `.env.local` from `.env.local.example`, so you can fill in
optional sections later.

The Inference.net security model only routes requests on deployed Vercel and
Trigger.dev Preview or Production environments. There, set `INFERENCE_API_KEY`
in Vercel and Trigger.dev and enable the `inference_cyber_v1` PostHog flag. Local
development and requests without both keep the selected model with HackerAI's
usual authorization context. Every model provider must use zero data retention.

### Start the development server

This runs both Next.js and Convex dev servers:

```bash
pnpm run dev
```

Or run them separately in two terminals:

```bash
pnpm run dev:next
pnpm run dev:convex
```

### Run the Trigger.dev worker

Agent mode runs the agent loop on a [Trigger.dev](https://trigger.dev/) task.
To use the agent locally:

1. Create a project at https://cloud.trigger.dev and copy your **dev** secret
   key (`tr_dev_…`) into `.env.local` as `TRIGGER_SECRET_KEY`.
2. In the Trigger.dev dashboard → your project → **Environment Variables**,
   add the env vars the task needs to run (these live on the worker, not on
   Vercel): `NEXT_PUBLIC_CONVEX_URL`, `CONVEX_SERVICE_ROLE_KEY`, and
   `OPENROUTER_API_KEY`. Add the optional keys you use, such as
   `OPENAI_API_KEY`, `AWS_S3_*` for Agent file storage, `E2B_API_KEY` for cloud
   Agent execution, `PERPLEXITY_API_KEY` and `JINA_API_KEY`. The `.env.local.example`
   file marks each variable the worker needs with `[Trigger]`.
3. Start the worker in a third terminal:

   ```bash
   pnpm dev:trigger
   ```

   This starts the default Trigger.dev worker used by local Agent requests.
   To start an explicitly routed Trigger.dev branch instead, set a stable
   branch name with
   `TRIGGER_DEV_BRANCH=my-local-agent pnpm dev:trigger`. Only use that override
   when the request path is configured to target the same Trigger.dev branch.
