# pi-session-title

Auto-names each pi session from its first prompt and stores the name with
`pi.setSessionName()`, so the session selector (`/resume`) shows a short title
instead of the first message.

Fork of [djdembeck/pi-session-title](https://github.com/djdembeck/pi-session-title)
(MIT), updated for pi 1.12 and for providers that require session routing headers.

## What this fork changes

- Generates the title through `ctx.modelRegistry.complete()`. This resolves
  authentication, dynamic headers, and OpenCode's required `x-opencode-session`
  header. Upstream 1.1.0 called pi-ai compat `complete()` without a session id,
  which fails with `400 MissingSessionID` on `opencode-go` and yields no title.
- Default max output tokens is 400 instead of 30. Reasoning models spend the
  first output tokens on reasoning; at 30 they return no text.
- Failed or empty attempts retry once on the next prompt before giving up,
  instead of settling permanently on the first empty result.
- Interactive sessions generate the title in the background so the first prompt
  is not blocked. Print and JSON modes await the title before exiting.
- Sets the terminal title for named sessions without pi's `π - ` prefix
  (`<title> - <cwd>`).
- Targets `@earendil-works/pi-coding-agent` only (no oh-my-pi support).

## Install

```sh
pi install git:github.com/alexjx/pi-session-title
```

## Behavior

For the first prompt-like input in a session the extension:

1. Skips extension-sourced input and command-style input (`/`, `!`, `$`).
2. Skips when the session already has a name (for example from `--name` or `/name`).
3. Loads a prompt template if one exists.
4. Asks the current session model for a title (max 6 words by default).
5. Calls `pi.setSessionName(title)`.

Names are stored as `session_info` entries in the session file.

## Configuration

Configured with environment variables:

| Variable | Default | Description |
|---|---|---|
| `PI_TITLE_ENABLED` | `true` | Set to `false` to disable title generation |
| `PI_TITLE_TEMPLATE` | unset | Custom template path, relative to cwd or absolute |
| `PI_TITLE_MAX_INPUT` | `2000` | Maximum characters from the first prompt sent to the model |
| `PI_TITLE_MAX_TOKENS` | `400` | Maximum output tokens requested for the title |

Template variables: `{{firstMessage}}`, `{{cwd}}`, `{{timestamp}}`.

Template discovery order:

1. `PI_TITLE_TEMPLATE`
2. `.pi/prompts/title.md`
3. `.omp/prompts/title.md`
4. `~/.pi/agent/prompts/title.md`
5. `~/.omp/agent/prompts/title.md`
6. Built-in default template

## Development

```sh
npm install
npm run typecheck
npm test
```

## License

MIT. See [LICENSE](LICENSE).
