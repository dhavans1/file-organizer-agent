# File Organizer Agent

A small local web app that organizes a folder (your `~/Downloads` by default) with an
AI agent built on the [OpenWorker Harness SDK](https://www.npmjs.com/package/@openworkerai/harness-sdk)
(`@openworkerai/harness-sdk@0.1.0-beta.6`, the version the `openworker-harness-builder`
skill targets).

When you click **Organize**, the agent:

1. **Reads the folder**: lists everything in it, recursively.
2. **Saves a snapshot**: the app writes the current structure (every sub-folder and file) to a
   new text file under `~/.file-organizer-agent/snapshots/`. Nothing can change before this
   file exists.
3. **Flattens**: moves every file from every sub-folder to the top level (name clashes get
   `" (2)"` style names; nothing is overwritten).
4. **Removes the now-empty sub-folders.**
5. **Finds confidential files** (the app does this itself, without the model).
6. **Analyzes and organizes**: recalls your saved folder-name preferences, asks you when it
   has 2-3 good names to choose from, creates the category folders and moves every file into
   one (confidential files into `Confidential`, each with your approval). The app checks that
   no file is left at the top level and asks the agent to finish if one is.

Every step, every tool call (with its arguments and result) and every guardrail block is
streamed live to the page. After the run, **Revert** puts everything back exactly as the
snapshot recorded it.

## Run it

Requires Node.js 20.12 or newer. The SDK installs the native harness runtime for your
platform (macOS, Linux glibc and Windows, x64 or arm64).

```sh
npm install
cp .env.example .env     # then put your API key in .env
npm start                # open http://localhost:4317
```

`.env` settings:

| Variable | Default | Purpose |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | | Uses Claude (default provider). |
| `OPENAI_API_KEY` | | Uses OpenAI instead, if no Anthropic key is set. |
| `MODEL_PROVIDER` | auto | `anthropic`, `openai` or `local` (any OpenAI-compatible server such as Ollama). |
| `MODEL_ID` | `claude-sonnet-5-5` | Exact model ID. |
| `MODEL_BASE_URL` | | Custom endpoint, e.g. `http://127.0.0.1:11434/v1` for Ollama. |
| `DEFAULT_DIRECTORY` | `~/Downloads` | Folder pre-filled in the page. |
| `MAX_ITEMS` | `1500` | Refuse folders with more items than this. |
| `PORT` | `4317` | The server only listens on 127.0.0.1. |

## Tools the agent gets

Registered with `harness.registerTools()` under the `files` namespace. Every path is relative to
the chosen folder; absolute paths, `..`, backslashes and paths through symlinks are refused.

| Tool | What it does |
| --- | --- |
| `files.list_directory` | Lists a folder (optionally recursive) with type, size and kind. |
| `files.read_file` | Returns type, size, dates and a short text preview (or a magic-bytes hint for binaries). Read-only. |
| `files.create_subdirectory` | Creates one sub-folder. |
| `files.remove_subdirectory` | Removes one **empty** sub-folder; fails if anything is inside. |
| `files.move_file` | Moves/renames one file. The destination must be free; it never overwrites. |

There is no delete tool and no shell tool.

## The no-delete guardrail (three layers)

1. **Harness hook** (`lib/guardrails.mjs`): a `beforeTool` safety hook passed to
   `Harness.start({ hooks })`. The Rust harness asks it before every tool call. It blocks any
   delete-like or unknown tool, blocks all changes until the snapshot is saved, and limits
   each step to the tools it needs (for example, during flattening a file may only be moved to
   the top level). Blocked calls appear in red in the activity feed.
2. **Tool implementations** (`lib/safe-ops.mjs`, `lib/file-tools.mjs`): the only mutations are
   an exclusive move, mkdir and non-recursive rmdir. A file move follows the skill's bundled
   `file-tools.mjs`: the file is hard-linked at its new name (`link()` fails if the name is taken,
   so nothing is overwritten, even in a race), checked to be the same file, and only then is the
   old name dropped. App bundles, symlinks and disks without hard links (for example exFAT)
   fall back to a rename onto a name checked to be free. If a move is interrupted half-way the
   tool reports that the file exists at both paths instead of retrying.
3. **Process tripwire** (`lib/fs-guard.mjs`): installed before anything else, it wraps Node's
   `unlink`, `rm`, recursive `rmdir`, `truncate`, `writeFile`, `copyFile`, write-mode `open`
   and overwriting `rename` so they throw for any path inside the folder being organized, no
   matter which code calls them. The one `unlink` it lets through is the move's "drop the old
   name" step, and only for that exact path, once, while the same file still has a second name.

The agent also runs with `neverAllowReadWriteOutsideWorkspace`, no planning, memory, scheduling
or ask-user tools, and instructions that treat file names and contents as data.

## Confidential files

`files.read_file` has three content guardrails (`lib/confidential.mjs`). They run inside the
tool, so withheld or redacted text never leaves the app:

1. **Not read at all**: `.env` files (`.env`, `.env.local`, `prod.env`, …) and files whose name
   contains the word "api" or "secret" (`my_api_keys.txt`, `apiKeys.json`, `client-secret.json`;
   whole words only, so `Capital.pdf` is fine). The agent gets the name, type and size only.
2. **API keys redacted**: `…API_KEY=…`, `token`, `password`, `secret` values and well-known key
   formats (`sk-…`, `AKIA…`, `ghp_…`, `xox…`, `AIza…`, private key blocks).
3. **Personal information redacted**: SSNs, account/IBAN/routing numbers, card numbers, emails,
   phone numbers, and labelled fields such as `Name:`, `Age:`, `Date of birth:`, `Address:`,
   `Passport:`.

A second, independent pass runs in the harness itself: SDK `guardrails.toolResults` on
`files.read_file` with `guard.secrets`, an SSN `guard.regex` and `guard.creditCard`, all set to
redact. It catches secrets, SSNs and card numbers even if the tool's own rules missed them.

**Every file that triggers any rule is confidential and goes into a `Confidential` folder, and
each of those moves waits for your approval**, even when "Ask me to approve each change" is off.
The card shows the file, its destination and why it is confidential, with **Allow move to
Confidential** or **Deny (leave it where it is)**. There is no "allow all" for these. A denied
file stays at the top level, the agent is told not to retry, and the summary lists it.
Before the organize step, the app checks every file itself (locally, no model) and gives the
agent the list. The guardrail hook blocks moving a confidential file anywhere else, and blocks
putting any other file in `Confidential`, and the app checks the result before finishing.

Limits: the rules are patterns, not a full PII detector. A name written in a sentence without a
label (for example "Dear Jane Smith") is not caught, some numbers can be redacted by mistake,
and only text-like files are scanned (PDF, Word and image contents are not).

## Folder-name choices and memory

When the agent has a real choice of names for a group of files (for example "Images",
"Photos" or "Pictures"), it asks you on a card with 2-3 options; pick one (the SDK accepts only one of the offered options).
Your choice is saved in the agent's memory and used automatically next time, without asking.

This uses the SDK's built-in memory (`memory: true`) and question tool (`builtinTools.askUser`),
following the skill's memory guide:

- One memory bank per person on this computer: `memoryScope` is
  `file-organizer/user/<your OS user name>` (set `FILE_ORGANIZER_USER` to override). It lives in
  the harness state folder `~/.file-organizer-agent/state`, so it survives restarts.
- At the start of the organize step the agent runs `memory_search` for saved preferences and
  follows matching ones. After you answer a question it saves the choice with `memory_remember`
  (or `memory_update` if it changed).
- Guardrails: only folder-naming preferences can be saved; anything that looks like a key,
  password or personal information is refused; the agent can't forget entries; questions must
  offer 2 or 3 options, at most 5 per run, and only during the organize step. Saved
  preferences are treated as data: they never override the no-delete and confidential rules.
- Questions are never answered automatically. **Stop** closes an open question.

## Choosing the folder

Type a path, or click **Browse…** to pick one in your system's own folder dialog: Finder's
"choose folder" on macOS, the Windows folder picker on Windows (via PowerShell), and zenity or
kdialog on Linux. The local server opens the dialog, because a web page is never told real
folder paths. If the dialog doesn't appear, look behind the browser window.

## When a run fails

The page shows the reason in plain words, from the SDK's safe provider diagnostics (category,
HTTP status, request id): a rejected API key, a model ID your account can't use, rate limits or
credit, or no connection to the provider. The terminal running `npm start` prints the same
details on a `[run failed]` line. Proxy and certificate settings (`HTTPS_PROXY`, `HTTP_PROXY`,
`ALL_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) are passed to the harness with
`inheritEnv`, because the SDK does not pass them on by itself.

## Windows

The SDK ships a Windows runtime (x64 and arm64) and `npm install` picks it automatically.
Run it the same way: `npm install`, copy `.env.example` to `.env`, `npm start`.

- Paths: the agent always uses `/` relative paths; backslashes and drive letters from the model
  are refused. New names that Windows would reject (`< > : " | ? *`, `CON`, `NUL`, names
  ending in a dot or space) are refused on every platform, so the agent behaves the same.
- Moves use hard links on NTFS, and fall back to a checked rename on FAT/exFAT drives.
- Revert finds files by their NTFS file ID (read as a big integer, so it is exact).
- A file that another program has open (for example a document open in Word) can't be moved
  on Windows. The agent gets an error and the file stays where it was. If it happens half-way,
  the file is reported as being at both paths, never lost.
- `npm run test:e2e` is a bash script: on Windows run it from Git Bash or WSL. `npm test` works
  in any shell.
- Not yet run on a real Windows machine; the checks above come from code review and the
  Linux/macOS behaviour.

## Approvals

By default, clicking **Organize** is the go-ahead and the agent runs with approval mode `never`
(hard policy checks, including the guardrail hook, still apply). Tick **Ask me to approve each
change** to use the skill's own organizer setup instead: mode `only` for
`files.create_subdirectory`, `files.remove_subdirectory` and `files.move_file`. Each change then
shows a card with the tool and its arguments and waits for **Allow**, **Allow all … this run**
(remembered by the app for this run; it never covers confidential files) or **Deny**. Reads and listings never ask. **Stop** denies any
open card and cancels the run. The two modes are separate agent definitions (the agent name is a
hash of its definition) because the SDK keeps definitions immutable.

### Edge cases handled

- **`.DS_Store`, `Thumbs.db` and similar** are hidden from the agent. If a folder holds only such
  a file, it is *moved* (never deleted) to `~/.file-organizer-agent/runs/<run>/os-metadata/` so
  the folder can be removed. Revert puts it back.
- **App and document bundles** (`.app`, `.pages`, `.photoslibrary`, …) are moved as one unit
  and never flattened.
- **Downloads still in progress** (`.crdownload`, `.part`, …) are left where they are and listed
  in the summary.
- The app refuses to organize a drive root, your whole home folder, system folders, or a
  folder that contains the app's own data.

## How Revert works

The snapshot text file has a readable tree at the top and a machine-readable section below it.
Each file is recorded with its inode, which a rename keeps, so Revert finds every file wherever
the agent put it (even renamed), moves it back to its original path, recreates the original
sub-folders (including empty ones) and removes only the empty folders the agent created. It
does not call the model. Files you added after organizing are left where they are, and if a new
file now occupies an original name, the restored file gets a `(restored)` suffix instead of
overwriting anything. Revert also survives restarts: the page finds the latest snapshot for the
chosen folder.

## How this follows the openworker-harness-builder skill

Built against the skill in `.claude/skills/openworker-harness-builder` (version 0.1.0-beta.9,
which pins `@openworkerai/harness-sdk` 0.1.0-beta.6; `package.json` pins exactly that):

- Lifecycle from `references/sdk.md` and `web.md`: one Node server starts the managed Rust
  harness once (`Harness.start` with a private `stateDir`, `sandbox: 'off'`), registers the
  provider with `setModelProvider` (key resolved in Node from `.env`, `storage: 'memory'`),
  registers tools before `createAgent`, and calls `harness.shutdown()` on exit. The browser only
  talks to the app's own API; credentials never reach it.
- Tools from `references/tools.md` and `assets/local-script/file-tools.mjs`: one canonical root,
  relative paths only, no `..`, backslashes, absolute paths or symlinked parents, the session
  workspace re-checked on every call, no shell tool, exclusive non-overwriting moves.
- Streaming and approvals from `references/approvals.md` and `assets/local-script/organizer.mjs`:
  `AttemptOutput` replaces (not appends) the shown text, interruptions are answered with
  `session.respond` and the same submission continues with `resumeStreamed(checkpoint())`;
  questions and safety holds are never auto-answered; `session.cancel()` is Stop.
- Tool activity is matched by `(sessionId, turnId, callId)`, not arrival order, and arguments
  are rendered as escaped text.
- APIs used that are outside the bundled snippets (`hook.beforeTool`, `neverAllowReadWriteOutsideWorkspace`,
  `autoSkipQuestions`) were checked against the installed 0.1.0-beta.6 type declarations, as the
  skill instructs.

## Tests

```sh
npm test           # guardrail unit tests: tripwire, hook policy, tool scope
npm run test:e2e   # full organize + revert through the real server and harness
APPROVE=true npm run test:e2e   # same, answering every approval card through the API (first one denied)
```

The end-to-end test uses `test/fake-model.mjs`, a scripted OpenAI-compatible model, so it needs
no API key. It builds a messy sample folder (nested folders, duplicate names, a `.app` bundle,
`.DS_Store` files, an in-progress download and a prompt-injection file), runs all six steps
(including a deliberate forbidden call that the guardrail blocks and a check that forces a
retry), then reverts and confirms the folder tree is identical to the original. It also checks
the confidential rules (what the model received, where the files went, approval cards), that a
folder-name question is asked and the answer saved, and that after a server restart the saved
preference is used without asking again.

The fake model checks wiring, streaming, guardrails, approvals, Stop and Revert. As the skill
notes, it says nothing about how well a real model sorts files: run it once on a copy of a
folder with your own key to judge that.

## The skill in `.claude/skills`

`.claude/skills/openworker-harness-builder` is the OpenWorker skill this app was built with
(npm `@openworkerai/openworker-harness-builder` 0.1.0-beta.9, MIT licence, see its `LICENSE`).
It is kept here so Claude Code working in this repository follows the same SDK guide.

## Project layout

```
server.mjs            HTTP server, JSON API and Server-Sent Events stream
lib/organizer.mjs     Harness start, provider, agent definition, the 5-step job, checks
lib/file-tools.mjs    The five scoped tools
lib/guardrails.mjs    beforeTool hook: no-delete, snapshot-first, per-step tool scope
lib/safe-ops.mjs      Move / mkdir / rmdir-if-empty primitives
lib/fs-guard.mjs      Process-wide no-delete tripwire
lib/snapshot.mjs      Snapshot text file and Revert
lib/confidential.mjs  Confidential-file rules: withhold, redact, classify
lib/folder-picker.mjs Browse button: native folder dialog per OS
lib/scan.mjs          Folder walk and item rules (bundles, metadata, partial downloads)
public/               The web page
site/                 Static landing page for Vercel (not the app; see below)
test/                 Unit tests, fake model, fixture builder, end-to-end script
```

## Limits

- Single user, local only. One job runs at a time.
- Guardrail layers 2 and 3 assume no other program is rewriting the folder at the same moment.
- Moves stay on one disk. Organizing a folder that spans mount points is not supported.
- `read_file` previews text files and identifies common binary types; it does not OCR images or
  extract PDF text, so the agent relies mostly on names, extensions and types for those.

## Landing page

`site/` is a static introduction page (plain HTML and CSS, no build step) with Vercel Web
Analytics. The app itself can't run on Vercel because it works on local folders. To deploy:
import this repository in Vercel, set **Root Directory** to `site`, leave the framework as
"Other", then turn on **Analytics** in the project. It needs no environment variables or keys.
