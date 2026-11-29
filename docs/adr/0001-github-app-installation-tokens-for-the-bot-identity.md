# GitHub App installation tokens for the Bot Identity

The Bot Identity may be a GitHub App as well as a bot user's personal token. The operator gives the plugin the App ID and the path to the App's private key; each Poll exchanges the key for a short-lived installation token scoped to the target repository, and that token serves both `gh` and `git push`. The key is read from a file only, never from the environment or `config.json`, and a token and an App configured together is an error. If the exchange fails, the Poll fails; the plugin never falls back to the operator's own `gh` login, which would publish as a human.

## Considered Options

- **SSH private key / deploy key:** covers `git push` and `git fetch` only. PRs, labels and PR polling go through `gh` and the REST API, so a token would still be needed and the plugin would hold two credentials.
- **Personal token only (the earlier design):** a long-lived secret in config or environment, owned by a separate bot user account.

## Consequences

- An App's login is `{slug}[bot]`, and installation tokens cannot call `GET /user`; the integration check reads the login from `GET /app` instead.
- The token lasts one hour and is cached in memory, so a looping watcher exchanges the key about once an hour.
