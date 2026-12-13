# Running your foxban

For the person who looks after a foxban: admins, settings, GitHub and updates. To set one up, start with [Deploy](../README.md#deploy).

[Admins](#admins) · [Settings](#settings) · [GitHub](#github) · [Updating](#updating)

## Admins

### More than one admin

`ADMIN_EMAILS` can hold more than one email. Put commas between them. Write each full address, like `you@example.com,boss@example.com`. A pattern such as `*@example.com` does nothing: foxban skips it. Each admin should sign up soon after the deploy, for the reason in [Your first login](../README.md#your-first-login). Before you add an email to the list later, check that no account already uses it: a member can change their own email to any address that nobody uses yet, and gets admin once you list it. For an admin to change their email, add the new address to the list first (foxban refuses the change otherwise), and remove the old one afterwards: until you do, nobody can sign up with the old address, not even with an invite. foxban remembers every address an admin changed away from: to list one of those again for a new admin, first delete it from the `released_emails` table in D1.

### "No admin yet"

Does foxban say that it has no admin yet? Then `ADMIN_EMAILS` is not set. Set it in Cloudflare (**Workers → foxban → Settings → Variables and Secrets**), and then sign up again.

> [!IMPORTANT]
> Pick the type **Secret**. If you pick **Text**, the next deploy wipes it out.

## Settings

You set these in `.env.deploy`. Only `ADMIN_EMAILS` is needed.

| Name                      | What it does                                                                                                                                                       | If you leave it out                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| `ADMIN_EMAILS`            | Full emails of the people who are admins, with commas between them. No `*@` patterns.                                                                              | You must set this one. Deploy stops without it. |
| `WORKER_NAME`             | The name of your foxban in Cloudflare.                                                                                                                             | `foxban`                                        |
| `D1_DATABASE_NAME`        | The name of the database.                                                                                                                                          | The same as `WORKER_NAME`                       |
| `R2_BUCKET_NAME`          | The name of the file storage for pictures.                                                                                                                         | `WORKER_NAME` and then `-attachments`           |
| `CUSTOM_DOMAIN`           | Your own web address, like `board.example.com`. The domain must be on your Cloudflare account.                                                                     | You get a `workers.dev` address.                |
| `RATE_LIMIT_NAMESPACE_ID` | A number that must be different for each foxban on one Cloudflare account. foxban uses this number and the next one, so keep them 2 apart: `1001`, `1003`, `1005`. | `1001`                                          |

`.env.deploy.example` has the full list, with notes.

> [!CAUTION]
> Be careful when you change a name later. A new name makes a new, empty foxban. Your old boards stay under the old name.

## GitHub

You do not need this. foxban works without GitHub.

### What it does

- **See GitHub work on cards.** A branch or pull request that has the card's key in its name, title or text shows on that card. The key looks like `KR-42`. It updates in seconds, with no reload.
- **Work from a card.** Make a branch or a pull request from a card. Link a pull request by hand when it has no key.
- **Sign in with GitHub.** Link your GitHub account in **Profile**. Then your GitHub picture shows up as your picture, and you can use **Log in with GitHub**. Your email and password keep working.

With an invite link, a new person can also sign up with GitHub. An account made that way has no password. Set one in **Profile**. Then you can also disconnect GitHub or change your email.

### Set it up

An admin does this once:

1. Open **GitHub** in the account menu.
2. Press **Create GitHub App**. GitHub asks you to confirm, and then sends you back to foxban.
3. Press **Install on repos** and pick the repos.

Those repos are now connected for everyone, on all boards. You do not need to set anything in your environment or in GitHub. foxban keeps the App's secrets for you.

> [!IMPORTANT]
> The first deploy makes a key to protect the App's secrets. Do not change that key. If you do, the App stops working, and you must make it again.

## Updating

Each update can change the database. You do not need to do anything for that. Every deploy updates the database for you before the new code goes live. Read [CHANGELOG.md](../CHANGELOG.md) first: it says when an update needs anything else from you.

- **Deploy button:** your copy of foxban is a repo in your GitHub or GitLab account. It is a copy, not a fork, so there is no sync button for it. Pull the new code from this repo into your copy, and push it. Cloudflare deploys each push on its own:

  ```bash
  git pull https://github.com/kitsupanic/foxban.git main && git push
  ```

- **From your computer:** run `git pull && pnpm install && pnpm run deploy`.
