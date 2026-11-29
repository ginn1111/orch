# Project-level operator configuration in an untracked `.ginflow/.env.local`

The operator may set the plugin's settings, including the GitHub credential, per repository in `<repo>/.ginflow/.env.local` (`KEY=value` lines, the same names as the environment variables, never `GINFLOW_REPO`). It beats the environment, which beats the plugin's `config.json`. This overrides the earlier rule that nothing of the operator's sits inside the repository, so the file must stay out of git: the plugin warns when a file holding credentials is readable by others or not ignored by git, the integration check never copies it into the sandbox, and `.gitignore` lists it.

A project file that sets any credential key supplies the whole credential and replaces the environment's and `config.json`'s, so a token and a GitHub App from different sources never mix; a token and an App inside the one file is still an error.

## Considered Options

- **`<repo>/.git/ginflow/config.json`:** never tracked, absent from worktrees, and already the state directory. It was the safer home; the operator chose a `.env`-style file inside `.ginflow/` for familiarity.
- **A file in the working tree outside `.ginflow/`:** same exposure, no benefit.

## Consequences

- `.ginflow/` is read from git at the shaped commit; `.env.local` is never part of that and is never read from git.
- The Implementer, Reviewer and Scribe run in worktrees that do not contain the file, but a worker started in the main checkout can read it. The credential rule that CAO and workers never receive the token holds only for the environment the plugin passes them, not for what a process can read from disk.
