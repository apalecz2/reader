# AI clean-up

The free rules (page numbers, URLs, note markers, abbreviations) always run. For the AI pass there are
two ways; neither needs an API key in the reader.

## Your own AI chat (default)

In the Clean-up panel: **Use your own AI chat instead…** gives you a prompt to paste into any AI chat
(Claude, ChatGPT, Gemini…) with the book attached. Paste the reply back and its proposals become marks
to accept or reject. Works with any provider and any subscription you already have.

## claude-runner

If you run a claude-runner service (a small server that owns a Claude sign-in and runs prompts for
other apps over HTTP), the reader can run clean-ups itself as background jobs with progress.

On the claude-runner side, add a profile `reader-clean` with no tools (`tools: ""`), then
`python add_client.py reader --profiles reader-clean`. On the reader's side:

```sh
cd deploy
mkdir -p secrets && printf '%s' '<the key add_client.py printed>' > secrets/claude_runner_key
docker compose -f compose.yml -f compose.claude-runner.yml up -d
```

[compose.claude-runner.yml](../../deploy/compose.claude-runner.yml) expects claude-runner on an external
docker network named `services` at `http://claude-runner:8000`; edit it if yours differs. The app then
offers **Claude Haiku** and **Claude Sonnet**. To offer other profiles, put a JSON list in a file and set
`READER_PROFILES` to its path ([configuration.md](configuration.md)).
