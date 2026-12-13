<p align="center">
  <img src="docs/images/banner.webp" alt="foxban: free real-time Kanban for Cloudflare. A cartoon fox drags a card across a Kanban board." width="100%" />
</p>

# foxban

foxban is a Kanban board that you run on your own Cloudflare account. When a teammate moves a card, you see it move right away. The free Cloudflare plan is enough for a small team.

**[Try the demo](https://demo.foxban.app)** · [Deploy your own](#deploy) · [Run and update it](docs/self-hosting.md) · [Help build it](#help-build-it)

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/live-still.webp" />
  <img src="docs/images/live.webp" alt="The same board on two screens. Mira drags a card from Doing to Done, and it moves on Theo's screen too. Then Theo drags it back, and it moves on Mira's." width="100%" />
</picture>
</p>

The demo runs in your browser, with no account. Your changes stay in your browser, and nobody else sees them.

## What you get

- **Live boards.** You drag cards between columns, and everyone on the board sees it.
- **Cards that hold the work.** Notes, pictures, checklists, due dates and comments.
- **A private space.** People join by invite only.
- **GitHub on your cards, if you want it.** Cards show their branches and pull requests, and can make them. [Set it up](docs/self-hosting.md#github).
- **Room for coding agents.** They can read and change boards through an [MCP endpoint](docs/mcp.md).

![A foxban board called Launch week with three columns: To do, Doing and Done. Cards show their type, key, priority, labels, due date, checklist progress and the person they belong to.](docs/images/screenshot.webp)

## Deploy

You need a Cloudflare account with R2, its file storage, turned on:

- **The free plan works.** One catch: someone who keeps guessing passwords from a few networks can use up its daily database writes, and then nobody can sign in until midnight UTC.
- **Turn on R2 first.** Go to **R2 Object Storage** in the Cloudflare dashboard and start the $0 plan. Cloudflare asks for a payment method for this, but small use is free. If you skip this, the deploy fails when it makes the file storage.

Then pick one of two ways. [The Deploy button](#the-deploy-button) is the fastest start. [Your computer](#from-your-computer) is better if you want to run one command when you update.

### The Deploy button

<a href="https://deploy.workers.cloudflare.com/?url=https://github.com/kitsupanic/foxban" target="_blank" rel="noopener"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" /></a>

1. Click the button. It opens Cloudflare.
2. Sign in. Link your GitHub or GitLab account to Cloudflare when it asks. Cloudflare makes a copy of foxban in that account.
3. When it asks for `ADMIN_EMAILS`, type your email.
4. Click **Deploy**. Wait for it to finish.
5. Open the link that it shows you. Then go to [Your first login](#your-first-login).

The button sets up everything that foxban needs. This includes the database (D1) and the file storage for pictures (R2).

### From your computer

You also need [Node.js](https://nodejs.org) 22.18 or newer and [pnpm](https://pnpm.io).

Get the code and install it:

```bash
git clone https://github.com/kitsupanic/foxban.git
```

```bash
cd foxban && pnpm install
```

Sign in to Cloudflare:

```bash
pnpm exec wrangler login
```

Make your settings file. Copy the example file:

```bash
cp .env.deploy.example .env.deploy
```

Open `.env.deploy` and set `ADMIN_EMAILS` to your email. You can leave the rest as it is, or read about the other [settings](docs/self-hosting.md#settings).

Deploy:

```bash
pnpm run deploy
```

The first time, this makes the database and the file storage for you. At the end, it shows the link to your foxban. Then go to [Your first login](#your-first-login).

Your `.env.deploy` file stays on your computer. Git does not send it anywhere.

### Your first login

1. Open your foxban.
2. Click **Sign up**. Use the email that you put in `ADMIN_EMAILS`.
3. Pick a password.

> [!WARNING]
> Sign up right after you deploy. foxban does not check that an email is really yours. Until you sign up, whoever types an address from `ADMIN_EMAILS` on the sign-up page gets that admin account.

You are now an admin. An admin can make invite links. Send an invite link to each person who should join. Nobody can sign up without one, except admins. A link works once, and stops working 7 days after you make it.

Next: [add more admins](docs/self-hosting.md#more-than-one-admin), [change settings](docs/self-hosting.md#settings), [connect GitHub](docs/self-hosting.md#github) or [update foxban](docs/self-hosting.md#updating). Does foxban say that it has no admin yet? [Here is the fix](docs/self-hosting.md#no-admin-yet).

## How it is built

- **API:** [Hono](https://hono.dev) on Cloudflare Workers. Each board is one Durable Object with its own SQLite, and it talks to browsers over hibernating WebSockets.
- **Web:** a React single-page app built with Vite.
- **Storage:** D1 for users, sessions and board metadata, R2 for attachments. Card data lives only in the board's Durable Object.
- **Agents:** an [MCP endpoint](docs/mcp.md) lets coding agents read and change boards.

[docs/architecture.md](docs/architecture.md) shows how foxban works, and [docs/decisions/](docs/decisions/) says why it works that way.

## Help build it

Read [CONTRIBUTING.md](CONTRIBUTING.md) to run foxban on your computer and send a change. [AGENTS.md](AGENTS.md) has the rules for coding agents, and they help people too. Found a security bug? Read [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).

foxban is not made by Cloudflare, and Cloudflare does not support it.
