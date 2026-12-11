# Hosting Agent Board in the cloud (#16549)

Research for #16549 (task #16565). Research only: no code, config or infrastructure was changed.
Researched 2026-12-10, and vendor pages were read that day. Each claim links its source.
**(inference)** marks a conclusion of ours that no source states. **(unverified)** marks a figure
that is not on a primary page.

## Answer first

**Put everything that runs on the Mac today on one small Linux VM in the cloud:** `board serve`,
`gateway serve`, the runner and its Claude Code and Codex sessions, and cloudflared. Keep Neon as
the database, in the VM's region. Give the VM its secrets through a 1Password service account. The
Mac becomes a client. It reaches the board over Tailscale, HQ runs in the VM's Rex server and the Mac's
Rex app shows it, and the Mac can run its own runner while it is awake.

| Piece | Recommendation | Monthly cost | Owner call |
|---|---|---|---|
| 1. Board + gateway | On the VM, both on loopback, as on the Mac today. The gateway is published by the same Cloudflare Tunnel, now run on the VM. The board is reachable only over Tailscale | VM: Hetzner CX23 **€5.99** (2 vCPU, 4 GB, EU) or a US VM; Tunnel $0 | Region (EU, cheapest, or US) |
| 1b. Database | **Neon Launch**, which the board already uses (`config.toml:21`), in the VM's region, direct URL | **~$19** (always on at 0.25 CU), already paid today | Whether a personal board stays in the SuppCo Neon org |
| 2. Runner + sessions | The runner on the VM with `--host rex` (a Rex server on the VM). Claude Code signs in with `claude setup-token` and Codex with `auth.json`, both on the owner's own subscriptions. The Mac runner joins when awake. Cloud agents (Devin, Claude cloud) are an addition, through the gateway | subscriptions as today | Accept the subscription terms risk (§2) |
| 3. Secrets | A **1Password service account** limited to a new vault `Agent Board Server`, with its token in a root-only file on the VM, kept out of sessions' environment (see Security). The runner already reads every `op://` value once at start | $0 (included in the subscription) | Create the vault and the service account |
| Tunnel now? | **Yes.** The tunnel's DNS record, credentials file and ingress rules move to the VM unchanged; only the service install differs | $0 | A domain on Cloudflare |

The new cost is the VM: about **$7/month** in the EU (€5.99), or ~$24–35 for a 4 GB VM in the US
(DigitalOcean $24, Hetzner CPX21 €32.49). Neon Launch (~$19 always on) is already paid today. All
in, about **$27/month** in the EU.

## 0. What has to move, from the code

| Runs on the Mac now | Needs | Source |
|---|---|---|
| `board serve` | A long-lived Bun process (`Bun.serve`) that runs Board's timers itself (scheduled posts, lease expiry), with a `pg.Pool` to Postgres and attachments in a folder (`fsBlob`) | `packages/board-server/src/index.ts:2-13,193-197`; README, "One database is one board" |
| `gateway serve` | A Bun process on `:8790` in front of the board on loopback | docs/gateway.md |
| The runner and its sessions | `claude` / `codex` / `devin` processes, git clones and worktrees, a host (Rex or headless) | README, "Run agents on a machine"; `packages/host-headless/src/index.ts` |
| Secrets | `op://` values, read once by the runner and handed out over `op.sock` | `packages/cli/src/opShare.ts`; commit f2bbb24e5 |
| Database | **Already Neon, on Launch** ("Launch plan, SuppCo org"): `[board].databaseUrl = "op://Personal/Agent Board/DATABASE_URL"` | `~/.config/agent-board/config.toml:21-23` |
| Attachments | Nothing is stored yet: `~/.local/state/agent-board/files` does not exist | `ls ~/.local/state/agent-board` |
| Backups | `board backup` (`pg_dump -Fc`). The latest dump is **4.4 MB** | `~/.local/state/agent-board/backups` |

What matters for the choice is that the board needs a process that keeps running, since its timers
live in it, and the runner needs a whole Linux machine: git, a shell, the agent CLIs and enough RAM
for up to 4 sessions (`--max 4`). Only a VM fits the runner (inference). Once there is a VM, the
board and the gateway cost nothing extra on it, and they keep the loopback layout docs/gateway.md
was built around.

## 1. Board + gateway

| | A. On the runner's VM | B. A container host (Fly.io / Render / Railway) | C. Cloudflare Workers / Containers | D. Vercel function |
|---|---|---|---|---|
| Cost | $0 extra on the VM | Fly: shared-cpu-1x 256 MB **$2.19**, 512 MB $3.69 in `iad`, volume $0.15/GB ([Fly pricing](https://docs.fly.io/about/pricing)). Render: **$7** per 512 MB service + $0.25/GB disk; the free tier sleeps after 15 min and has no disk ([Render pricing](https://render.com/pricing), [free](https://render.com/docs/free)). Railway: Hobby **$5** with $5 of usage included, ~$10/GB-RAM-month ([Railway pricing](https://railway.com/pricing)) | Workers Paid $5 minimum ([pricing](https://developers.cloudflare.com/workers/platform/pricing/)) | $0 Hobby |
| Fits `board serve` as written | yes, unchanged | yes, as a Docker image of the CLI | **no**: Workers isn't Bun and has no `Bun.serve` ([Node compat](https://developers.cloudflare.com/workers/runtime-apis/nodejs/)). Containers sleep after an idle timeout and "all disk is ephemeral by default" ([architecture](https://developers.cloudflare.com/containers/platform-details/architecture/)), which kills in-process timers | **no**: per our own design doc, timers need Vercel Queues and a second route (`docs/design/board-postgres.html`, "Where does the board server run?") |
| Board private? | yes: loopback, plus Tailscale for the Mac | needs a private network or a public URL behind token auth | the Workers VPC beta, or public | public |
| Still need a VM for the runner? | — | **yes**: two places to run, deploy and watch | yes | yes |

- **Why not go back to Cloudflare.** The board left Workers and Durable Objects in #8409 so that it
  would be one Bun process on Postgres instead of a Worker, Durable Objects and R2 (commit 24ad97adf,
  "Remove the Cloudflare layer"; `docs/design/board-postgres.html`). Going back would mean porting
  `board serve` again, and the runner would still need a machine.
- **B is only worth it if the runner stays off the cloud.** Then Fly (~$5–8 for two small machines
  and a 1 GB volume) is the cheapest fit. With a runner VM it only adds a second place to deploy and
  watch.
- **The VM.**
  - **Hetzner** ([cost-optimized](https://www.hetzner.com/cloud/cost-optimized/), [regular](https://www.hetzner.com/cloud/regular-performance/)):
    - CX23 has 2 vCPU, 4 GB and 40 GB disk for €5.99. It is in the EU only (Nuremberg, Helsinki). CX22 is gone.
    - The US regions (Ashburn, Hillsboro) list CPX plans only: CPX11 2 GB **€17.99**, and the
      cheapest 4 GB is CPX21 (3 vCPU, 80 GB) at **€32.49**.
    - Every plan read "currently unavailable" on the day (re-checked 2026-12-10), so check in the console.
    - Prices rose on 2026-04-01 and 2026-06-15 ([statement](https://www.hetzner.com/pressroom/statement-price-adjustment/), [June](https://www.hetzner.com/pressroom/standardization-and-price-adjustment-of-our-server-products/)).
  - **DigitalOcean's** smallest droplet is $4 for 512 MiB ([droplets](https://www.digitalocean.com/pricing/droplets)), which is too small for agent sessions. Its 4 GiB Basic droplet is **$24** (2 vCPU, 80 GiB), a
    US option at about the price of Hetzner's CPX21.
  - **Size.** 4 GB is the floor for `--max 4` sessions plus `bun test` (inference). Start with `--max 2` and watch memory.
- **Neon in the VM's region.** Neon measures ~5–10 ms per query within a region
  ([regional latency](https://neon.com/demos/regional-latency)); across the Atlantic expect ~80–100 ms
  (inference). An EU VM means moving the Neon project to an EU region. At 4.4 MB that is a
  `pg_dump`/`pg_restore` of seconds (the steps in docs/research/gateway.md §2).
- **Neon plan.** On Free, compute suspends after 5 minutes idle and this can't be turned off; the
  plan includes 100 CU-hours a month ([pricing](https://neon.com/pricing),
  [scale to zero](https://neon.com/docs/introduction/scale-to-zero)). The runner's polling keeps the
  compute on: 0.25 CU × 730 h ≈ 183 CU-h, so Free runs out mid-month. Launch is $0.106/CU-h with
  no monthly minimum, about **$19/month** always on, plus $0.35/GB-month storage; paid plans can
  turn scale-to-zero off. The board is already on Launch, so this is not a new cost.
  *Cheaper alternative:* Postgres 18 on the VM itself ($0) with nightly
  dumps copied off the box. That is one more thing to run, against the owner's wish for a hosted
  database.
- **Blobs.** Keep `fsBlob` on the VM disk. Nothing is stored yet, and `board backup` should then tar
  the folder too. Moving to R2 (10 GB free, free egress; [R2 pricing](https://developers.cloudflare.com/r2/pricing/))
  needs a new adapter. Defer it until attachments are used.
- **Publishing.**
  - The gateway keeps the Cloudflare Tunnel, with the same `config.yml`, as a systemd service
    (`cloudflared service install` on Linux).
  - The board gets no public hostname. The Mac's CLI, the Rex palette and `needs-you` reach it
    over Tailscale.
  - `board serve` listens on 127.0.0.1 whatever the VM's `[board]` url says (since #16776; before,
    a url that wasn't loopback made it listen on **0.0.0.0**, which on a VM with a public IP put the
    board on the internet). It listens wider only when `[board] hostname` is set, as the gateway does
    with `[gateway] hostname`. Two ways to reach it from the tailnet: keep the default and publish
    the port with `tailscale serve` (inference; the Mac's url is then
    `https://<vm>.<tailnet>.ts.net/api/board`), or set `[board] hostname` to the VM's Tailscale
    address. Never set it to `0.0.0.0` on the VM. Add a provider firewall that drops all inbound but
    Tailscale as a second guard.

## 2. Runner + agent sessions

| | A. Runner on the VM | B. Cloud agents through the gateway | C. Hybrid (A + the Mac runner when awake) |
|---|---|---|---|
| Cost | the VM, plus subscriptions as today | Claude cloud sessions: "no separate charge for the cloud VM", they count toward plan limits ([on the web](https://code.claude.com/docs/en/claude-code-on-the-web)). Devin: Pro $20, Max $200, Teams $80 ([pricing](https://devin.ai/pricing)). Codex cloud draws from the same ChatGPT allowance ([pricing](https://learn.chatgpt.com/docs/pricing)) | A |
| Standing orchestrator / leads | yes | no: these are one-shot sessions without a runner | yes, on the VM |
| Triggered by | the runner's claim loop | per bot: `claude --cloud "task"`, routines (`POST …/routines/<id>/fire`, at most hourly on a schedule, 30 API fires/hour; research preview, [routines](https://code.claude.com/docs/en/routines)), Devin `POST /v3/organizations/{org}/sessions` ([API](https://docs.devin.ai/api-reference/overview)), Codex cloud has **no public API** (unverified, [issue](https://github.com/openai/codex/issues/24777)) | runner |
| Needs | the gateway only for B | a public gateway (the Tunnel) and bot tokens; the network allowlist must include the gateway host ([cloud environments](https://code.claude.com/docs/en/cloud-environments)) | `working_directory.<machine>` set for each machine |

**Subscription auth on a server.**
- **Claude Code.** `claude setup-token` makes a one-year OAuth token "for CI pipelines, scripts,
  or other environments where interactive browser login isn't available", used as
  `CLAUDE_CODE_OAUTH_TOKEN`, on Pro, Max or Ultra ([authentication](https://code.claude.com/docs/en/authentication)).
  - The Consumer Terms forbid "automated or non-human means… except… where we otherwise
    explicitly permit it" ([consumer terms](https://www.anthropic.com/legal/consumer-terms)).
  - The Claude Code legal page allows "an end user… signing in to the unmodified Claude Code
    binary with their own Claude subscription". It says plan limits "assume ordinary, individual
    usage", and that Agent SDK use should take an API key ([legal](https://code.claude.com/docs/en/legal-and-compliance)).
  - **Reading:** the runner starts the real `claude` binary for its one owner, which is what the
    docs promote. Running many unattended sessions around the clock tests "ordinary, individual
    usage", so watch the weekly limits (inference, not a ruling).
- **Codex.** `codex login --device-auth`, or copy `~/.codex/auth.json` ("treat it like a
  password"). OpenAI says "API keys are still the recommended default for automation"
  ([auth](https://learn.chatgpt.com/docs/auth)). Same risk profile as Claude.
- **Devin.** The existing `devin-cloud` harness already runs in Devin's VM. It needs only the
  public gateway (config.toml `[harnesses.devin-cloud]` comment).

**What breaks or changes with A.**
- **Rex HQ map, palette and needs-you.**
  - Rex can run a server on another machine (`rex server install ssh://HOST`) and drive it with
    `rex -S <host>` (`rex skill show`, "hosts"). Sessions would then live in the VM's Rex and keep
    running when the Mac disconnects.
  - `rex server install ssh://HOST` installs Rex on a remote machine and "only supports Linux
    today" (`rex skill show`, "Install Rex via SSH"), so a Linux VM is the supported case.
    `--host headless` remains the fallback, with logs in `~/.local/state/agent-board/sessions`.
  - The palette reads the board, so it works from the Mac over Tailscale. The HQ map does not move
    for free: it reads sessions from the local Rex server and switches with `rex do session.select`
    (`packages/cli/src/commands/map.ts:2,64`), with no `-S`. Run HQ itself in the VM's Rex and view
    it from the Mac's Rex app, or the map shows only the Mac's sessions.
- **Hooks.** Claude Code hooks and the CLI config live in `~/.claude` and `~/.config/agent-board`,
  so copy them to the VM. The dotfiles repo (`config.toml` is a stow link) can provide both.
- **Worktrees and repo access.**
  - Clones go under `~/agent-board/work/<project>`.
  - Use a GitHub deploy key per repo, or a fine-grained token limited to the owner's repos, so that
    agents can `git push origin main`. This is a new credential on the VM; the owner's SSH key stays
    on the Mac.
  - `working_directory.<machine>` must be set for the VM's machine name.
- **Backups.** `board backup` runs from a systemd timer in place of the launchd plist. Copy the
  dumps off the VM (R2, or pull them to the Mac). Neon Launch also keeps history, 1 day by default and up to 7
  ([history window](https://neon.com/docs/postgres/backup-restore/history-window)).
- **Two runners.** The README allows one runner per machine and many machines. The Mac's
  config.toml should `serve` only roles the VM does not, or none, so that the standing
  orchestrator lives in one place (inference).

## 3. Secrets without 1Password prompts

| | A. 1Password service account | B. Platform or plain secret file | C. Doppler |
|---|---|---|---|
| Cost | included, up to 100 accounts, Individual/Families too ([secrets automation](https://www.1password.dev/secrets-automation)) | $0 | free Developer plan, 3 users ([pricing](https://www.doppler.com/pricing)) |
| How | `OP_SERVICE_ACCOUNT_TOKEN` set, then `op read` with no prompt ([get started](https://www.1password.dev/service-accounts/get-started.md)) | a root-only `EnvironmentFile` or systemd credential; `$NAME` values in config.toml | its CLI injects env |
| Catch | **can't read the Personal vault**: "You can't grant a service account access to your built-in Personal, Private, or Employee vault, or your default Shared vault". Move the board secrets to a new vault and change the `op://Personal/Agent Board/…` references. Limit on Individual/Families: 1,000 reads/hour per token and **1,000 requests/day per account** ([rate limits](https://www.1password.dev/service-accounts/rate-limits.md)) | secrets on disk with no rotation story; config.toml diverges from the Mac's | a second secret store |

**Recommend A.**
- The runner already reads every `op://` value in config.toml once at start and shares them over
  `op.sock` (commits f2bbb24e5, 6a957e06d). Sessions never run `op` (test/session-op.test.ts).
  So a restart costs a handful of reads, far under 1,000 a day.
- The service account token is the one secret on the VM's disk. Give it read-only access to the
  new vault alone.
- Fly secrets ([Fly secrets](https://docs.fly.io/apps/secrets)) matter only if you pick 1B.

## Security

- **Public surface.** Only the gateway is public, as today, behind its bot tokens, its rate limit
  and the tunnel's 404 catch-all (docs/gateway.md). The board is on loopback and Tailscale only. The
  VM's SSH should also be on Tailscale only, with no public port 22 (inference: best practice, not
  a source).
- **What leaking the VM exposes:**
  - the service account vault;
  - the Claude and Codex subscription tokens;
  - the GitHub push credential;
  - the Neon URL.

  So scope each one: a dedicated vault, deploy keys per repo, and a gateway board token without
  `main`.
- **Every session can read every secret on the VM.** Sessions run as the runner's user and
  inherit its environment (`packages/host-headless/src/index.ts:131`). `op.sock` is mode 0600 for
  that same user, and "sessions never run `op`" is an environment check (`inSession`,
  `packages/cli/src/opRef.ts:30`), not a boundary. So:
  - an `OP_SERVICE_ACCOUNT_TOKEN` in the runner's environment reaches every session, and a
    "root-only file" doesn't help once the runner has loaded it;
  - the Claude and Codex tokens, the GitHub push credential and the Neon URL are all readable by
    any agent running `--permission-mode auto`, including one reading text a cloud bot posted
    through the public gateway (prompt injection).

  Minimum: the runner drops `OP_SERVICE_ACCOUNT_TOKEN` from session environments (a code change),
  and the vault holds only what the VM needs. Real isolation means sessions under a separate Unix
  user from the runner, `board serve` and the gateway. The VM is smaller than the Mac's home folder,
  but it is not a sandbox (inference).

## Phased plan

1. **Now (Mac still the host):** finish the Cloudflare Tunnel (docs/gateway.md) so that cloud bots
   can work. Neon is already on Launch (config.toml); decide
   whether it stays in the SuppCo org. Nothing here is wasted, because
   the tunnel moves to the VM as is.
2. **The VM:**
   - Create the VM in Neon's region. Move Neon if the VM is in the EU.
   - Install Tailscale, Bun, the agent-board CLI, Postgres 18 client tools (`pg_dump` 18 for `board
     backup`, e.g. PGDG's `postgresql-client-18`), `claude`, `codex`, `git` and cloudflared.
   - Create the 1Password service account and its vault.
   - Run `board serve`, `gateway serve`, the runner and cloudflared as systemd services, and the
     backup on a timer.
   - Stop the Mac's `board serve` and gateway, point the Mac's `url` at the VM over Tailscale and
     move cloudflared's connector to the VM.
3. **The sessions:**
   - Run `claude setup-token` and Codex sign-in on the VM.
   - Install a Rex server on the VM, or use `--host headless`.
   - Set `working_directory.<vm>` per project and add deploy keys.
   - Move the orchestrator and leads to the VM runner. The Mac runner serves contributors only when
     awake, or nothing.
4. **Later, optional:** dispatch some tasks to Claude cloud sessions or Devin through the gateway,
   and add R2 for attachments once there are any.

## Not settled

- Hetzner availability: every plan showed "currently unavailable" on 2026-12-10.
- How much a 24/7 runner draws against Claude Max/Ultra weekly limits: not measured.
- Whether Devin Pro/Max include the sessions API (the docs name Teams and Enterprise), and the
  dates of Anthropic's 2026 third-party-harness changes (secondary sources only).
- Whether the pg `Pool` reconnects cleanly after a Neon suspend. That matters only if
  scale-to-zero stays on.
