# Silent Notes for Zotero

Ask **GPT** (default) or **Claude Code** about a highlight, figure, text selection or note. The answer is saved in Zotero with the source excerpt, page link, model name and a `gpt` or `claude` tag. Standalone items get a related note.

## Set up GPT with Codex CLI

1. Install the [Codex CLI](https://developers.openai.com/codex/cli/). In a terminal run `codex login status`. If needed, run `codex login` and choose ChatGPT.
2. Install [Silent Notes 0.7.2](https://github.com/Albus1446/silent-notes/releases/latest/download/claude-code-zotero.xpi) in Zotero 7 through 11.0.x. Choose **Tools → Silent Notes – Codex login status…** (工具 → Silent Notes – Codex 登录状态…) to check the CLI login without sending a prompt.
3. Optionally choose **Tools → Silent Notes – Test GPT connection…** (工具 → Silent Notes – 测试 GPT 连接…). Confirm to send a fixed request for OK. This uses your Codex allowance and never includes Zotero content or creates a note.
4. Type `@gpt 用中文解释这段话` in an annotation comment, or select text and choose **Ask GPT**.

The plugin checks for a [ChatGPT login](https://learn.chatgpt.com/docs/auth) before every GPT request. If the CLI reports another login mode or no login, it stops before sending your question. The plugin has no API key settings and leaves any key saved by older versions untouched. It never reads that key or changes your Codex login.

Silent Notes uses [codex exec](https://learn.chatgpt.com/docs/non-interactive-mode) with the standard `~/.codex` home for login, an empty temporary working directory, temporary SQLite and log directories, and a read-only sandbox. It skips the user config and disables shell execution, hooks, plugins, apps, web search and WebSocket transport. The CLI receives the prompt on standard input. Only the final answer goes into the note.

## Ask a question

- Start an annotation comment or a note with `@gpt` or `@claude`, followed by your question. After four seconds without edits, the plugin sends it to that provider. A saved answer changes the marker to `#gpt` or `#claude`. After an error, edit the question to retry.
- **Right-click an annotation in the reader** and choose **Ask GPT** or **Ask Claude Code**.
- **Select text in the reader** and choose **Ask GPT** or **Ask Claude**.
- **Right-click a library item** and choose **Ask GPT** or **Ask Claude Code**. This works for a paper with annotations, an annotated attachment or a note.
- Press **⌘⇧E** on macOS or **Ctrl+Shift+E** on other platforms to ask GPT by default. An explicit marker takes priority over the shortcut setting. Conflicting markers or menu choices stop the request.
- Claude uses your existing signed-in `claude` CLI and works independently of the Codex login. Failed requests never switch providers.

A request includes bibliographic metadata, the selected text, annotations or notes, and any associated figure or ink images. GPT receives images through `--image`. Claude uses its Read tool. Only use content you intend to share with the provider.

## Settings

In Zotero’s Config Editor, search for `extensions.claude-code.`. All names below use that prefix.

| Setting | Default | Purpose |
| --- | --- | --- |
| `defaultProvider` | `gpt` | Set to `claude` to switch the shortcut and unmarked requests. |
| `gptFastMode` | `false` | Request priority service for supported Codex models. Enabling this may increase usage. |
| `gptModel` | `gpt-6.3-astra` | GPT model available to your Codex account. |
| `codexBinary` | Auto-detect | Absolute path to the trusted Codex executable. |
| `binary`, `model`, `allowedTools` | Existing Claude settings | Apply to Claude only. |
| `shortcutKey` | `E` | Key used with Cmd/Ctrl and Shift. |
| `defaultPrompt`, `answerStyle` | Bundled prompt and style | Shared by both providers. |

Automatic CLI discovery covers common macOS and Unix install locations. The Codex integration was tested with CLI 0.177.4.

### Troubleshooting

- **Sign-in** — Run `codex login status` and confirm that it says `Logged in using ChatGPT`. Silent Notes uses the standard home directory. A terminal with a custom `CODEX_HOME` may use a different login.
- **Unsupported model** — Set `extensions.claude-code.gptModel` to a model available in your Codex account.
- **Usage limit** — Check Codex usage and reset times. The plugin leaves failed questions untouched.
- **CLI startup** — On macOS, the plugin resolves the npm launcher to its native executable to prevent premature termination (exit code `-9`). For custom installations set `extensions.claude-code.codexBinary` to the absolute path of the native executable.

The plugin logs fixed Codex error categories. Raw CLI output may include private prompts or account details and is never added to these diagnostics.

## Development

Run `node --test` for offline plugin tests. Run `SILENT_NOTES_TEST_CODEX="$(command -v codex)" node --test` to include the real CLI with a mocked login check, isolated empty home and a loopback HTTP server. The test uses synthetic text and an image and verifies that no credentials are sent.

Build locally with `zip -q silent-notes.xpi manifest.json bootstrap.js prefs.js`. The separate `./release.sh <version>` command publishes a GitHub release.
