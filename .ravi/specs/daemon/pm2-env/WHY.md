# Daemon PM2 Environment / WHY

## Why a list of allowed names

PM2 keeps the environment of a started process in its registration and in `dump.pm2`, in plain text. Ravi used to
hand PM2 its whole environment, so the values loaded from `<state dir>/.env` and the credentials exported in the
operator's shell were on disk next to the process list.

The first fix (#1442) blanked, by name, every key the `.env` file held, and carried the names of the loaded keys in
`RAVI_ENV_FILE_KEYS` through every child so the filter still knew them after the file changed. Six rounds of review kept
finding another child that lost the names (a job, a provider, a Ravi App) or a name a provider received after the
filter. Each child was a new boundary to protect.

A list of allowed names protects the one boundary that matters: what reaches PM2. Ravi filters caller-supplied values
by name for its managed PM2 calls; `buildPm2Env` also sends its context keys empty; PM2 constructs the stored
registration from that input. It does not depend on where a value came from or on what an intermediate process
recorded.

## What it costs

A setting exported only in the shell, not in `.env` and not on the list, no longer reaches the daemon. On the
operator's machine at the change, the names that would stop arriving were credentials no Ravi code reads and shell
tool settings (Homebrew, pyenv, nvm, Warp); the scheduled shell jobs read none of them. Settings belong in `.env`,
which the daemon reloads at boot.
