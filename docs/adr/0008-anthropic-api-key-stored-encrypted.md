# The Anthropic API key is stored encrypted in the database, set by an admin

Issue #40 first proposed reading the agent's API key from the server environment. We decided an admin sets it on the Admin screen instead, so whoever runs the schedule can turn the agent pass on without access to the server. The key is encrypted with a server secret from the environment before it is stored, is never returned by any API or export, and the screen only shows that a key is set and its last four characters.

## Considered Options

- **Environment variable only**: nothing secret in the database, but needs a redeploy to set or rotate, and the people running schedules usually can't do that.
- **Plain text in settings**: anyone with a database dump or an over-broad API response has the key.
- **Encrypted in the database, write-only** (chosen).

## Consequences

- The server needs its own secret in the environment to read the key; losing or changing that secret means an admin must enter the key again.
- Only admins may set, replace or clear the key.
