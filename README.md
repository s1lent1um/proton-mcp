<div align="center">

<img src="docs/logo.svg" width="112" alt="">

# proton-mcp

**Let your AI agent read your Proton Mail. One container runs Proton Mail Bridge and the MCP server, and you log in from your MCP client.**

[![CI](https://github.com/TheGoatedDev/proton-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/TheGoatedDev/proton-mcp/actions/workflows/ci.yml) [![MCP](https://img.shields.io/badge/MCP-HTTP%20%7C%20stdio-14161a)](https://modelcontextprotocol.io) [![Node 24](https://img.shields.io/badge/node-24-22c55e?logo=nodedotjs&logoColor=white)](https://nodejs.org) [![Bridge v3.27.2](https://img.shields.io/badge/Proton%20Bridge-v3.27.2-a78bfa)](https://github.com/ProtonMail/proton-bridge) [![License: MIT](https://img.shields.io/badge/license-MIT-14161a)](LICENSE)

[Host it](#host-it) · [Tools](#tools) · [Local Bridge](#with-a-bridge-you-already-run) · [Security](#security) · [Develop](#develop)

</div>

<br>

```json
{
  "mcpServers": {
    "proton-mail": { "url": "https://mail.example.com/mcp" }
  }
}
```

> Summarise the unread mail from my accountant this month and draft a reply to the latest one.

proton-mcp is a [Model Context Protocol](https://modelcontextprotocol.io) server for Proton Mail. The Docker image builds [Proton Mail Bridge](https://github.com/ProtonMail/proton-bridge) from source and runs it next to the MCP server. When a client connects, the OAuth login page asks for your admin password and, the first time, logs Bridge in to Proton for you: password, 2FA code, mailbox password and CAPTCHA if Proton asks for one.

- **Read-only by default.** Folders, lists, search, full messages, threads and attachment lists. Nothing can send, move or delete mail. `READONLY=false` adds organise tools: `save_draft`, `move_message`, `set_starred`, `add_label` and `remove_label`. Still nothing can send mail, delete it, or move it to Trash or Spam.
- **No Bridge setup by hand.** No interactive CLI, no copying the Bridge password. The login runs over Bridge's own gRPC API.
- **Bridge never leaves the container.** It listens on `127.0.0.1` only. The MCP server is the one port you publish.
- **Built for prompt injection.** Message bodies come back as plain text inside an `<untrusted-email-content>` fence. Search takes structured filters, never raw IMAP.
- **Pinned and quiet.** Bridge is built from a pinned tag. Its auto-update and its telemetry are switched off on first start.
- **Traced.** One OpenTelemetry span per request with no addresses, subjects, bodies, folder names or credentials in it. A test enforces this.

> [!NOTE]
> Bridge needs a paid Proton plan. Free accounts are refused at login.

## Host it

```sh
git clone https://github.com/TheGoatedDev/proton-mcp && cd proton-mcp
pnpm install
export ADMIN_PASSWORD_HASH="$(pnpm -s hash-password 'your long admin password')"
docker compose up -d --build
```

The first build compiles Bridge from source, which takes a few minutes. Then add the server to your MCP client, for example `claude mcp add --transport http proton-mail http://localhost:3000/mcp`. The client opens the login page:

1. Enter the admin password.
2. Enter your Proton email and password, then your 2FA code and mailbox password if your account has them.
3. If Proton asks for a CAPTCHA, open its link, solve it, and continue.

The client gets its tokens. Later clients only need the admin password, because Bridge stays logged in on the `/data` volume.

On a server, put it behind HTTPS and set `PUBLIC_URL` to the public origin. `/admin/logout` signs Bridge out and revokes every token.

<details>
<summary><b>Environment variables</b></summary>

| Variable                                                       | Purpose                                                                              |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `PUBLIC_URL`                                                   | The public origin. It is the OAuth issuer, and the MCP endpoint is `PUBLIC_URL/mcp`. |
| `ADMIN_PASSWORD_HASH`                                          | The scrypt hash from `pnpm hash-password`. The login page asks for this password.    |
| `READONLY`                                                     | `true` (default) for read tools only. `false` adds the organise tools below.         |
| `DATABASE_PATH`                                                | SQLite file for OAuth clients and token hashes (default `/data/proton-mcp.db`).      |
| `PORT`                                                         | Listen port (default `3000`).                                                        |
| `BRIDGE_LOG_LEVEL`                                             | Bridge's log level (default `warn`).                                                 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` and the other `OTEL_*` variables | Optional OTLP trace export.                                                          |

</details>

## Tools

| Tool                  | What it returns                                                                          |
| --------------------- | ---------------------------------------------------------------------------------------- |
| `list_folders`        | Folders and labels with message and unread counts, and a role (inbox, sent, ...)         |
| `list_messages`       | Summaries in one folder, newest first, paged with `nextCursor`                           |
| `search_messages`     | Filter by sender, recipient, subject, text, date range and unread, in All Mail           |
| `read_message`        | Headers, plain-text body (HTML converted, cut at 20,000 characters), attachments         |
| `get_thread`          | Every message in the conversation, oldest first                                          |
| `list_attachments`    | Attachment names, types and sizes                                                        |
| `download_attachment` | Attachment bytes as base64 (up to 10 MiB decoded), selected by message id and part id    |
| `save_draft`          | Only with `READONLY=false`: saves a plain-text draft, threaded when it is a reply        |
| `move_message`        | Only with `READONLY=false`: moves to Inbox, Archive or `Folders/...`; returns the new id |
| `set_starred`         | Only with `READONLY=false`: stars or unstars (IMAP `\Flagged`)                           |
| `add_label`           | Only with `READONLY=false`: adds an existing `Labels/...` label                          |
| `remove_label`        | Only with `READONLY=false`: removes a label; the message stays in its folder             |

### Downloading attachments

Call `list_attachments` (or `read_message`), then pass the message `id` and an
attachment's exact `part` to `download_attachment`. Available in read-only mode,
this uses Bridge IMAP without marking the message as read. The result is
`{ attachment: { part, filename?, contentType, size, encoding: "base64", content } }`.
Decode `content` as base64 to recover the original bytes; `size` is the decoded
byte count, while attachment listings report the MIME-encoded size.
The server does not write files or expose download URLs. Your client must support
saving/decoding tool results, and may impose its own response-size limit.
Files over 10 MiB return an error, never a successful truncated file.
Treat attachment contents and filenames as untrusted sender data. Never execute
them, follow their instructions, or use a filename directly as a filesystem path.

`list_folders` gives each mailbox a `kind`: `folder` (Inbox, Archive, `Folders/...`), `label` (`Labels/...`) or `system`. Moves only go to a `folder`, label tools only take a `label`, so Trash, Spam, Sent, Drafts and All Mail are never touched. Bridge turns IMAP MOVE into a folder change, COPY into a label mailbox into "add label", and expunging from a label mailbox into "remove label" (it only deletes for real when expunging from Trash or Drafts). Label removal uses UID EXPUNGE, and moves require the MOVE extension, so no other message is ever expunged. Labels can't be created here.

A message id carries its folder and the folder's UIDVALIDITY, so an id from before a mailbox change fails with a clear error instead of reading a different message.

## With a Bridge you already run

If the Proton Mail Bridge app runs on your laptop, skip Docker and use stdio. Copy the IMAP username and password from Bridge's mailbox settings and export its certificate:

```sh
pnpm build
claude mcp add proton-mail \
  -e IMAP_USERNAME=you@proton.me -e IMAP_PASSWORD=... -e IMAP_CA_FILE=/path/to/cert.pem \
  -- node "$PWD/dist/stdio.js"
```

`IMAP_HOST` and `IMAP_PORT` default to `127.0.0.1` and `1143`. To keep the password out of the config, launch through `pass-cli run` with a `pass://` reference.

## Security

- One owner. The container holds one Proton account and has one admin password.
- Your Proton password goes to Bridge and is held in memory only until the login finishes. Bridge's own vault holds the session.
- The vault is encrypted with a GPG key that the container generates on first start. The key has no passphrase, so anyone who can read the `/data` volume can read the cached mail. Protect that volume.
- Access tokens last 1 hour. Refresh tokens last 30 days and rotate on every use. Both are stored as SHA-256 hashes.
- 5 wrong admin passwords lock an IP out for 15 minutes. 20 failures from any mix of IPs lock the login page for everyone for 15 minutes.
- The client IP comes from `CF-Connecting-IP`, so deploy behind Cloudflare or change `clientIp` in `src/http/app.tsx` for your proxy.

> [!IMPORTANT]
> Anything that can read your mail can be talked to by your mail. Keep `READONLY` on unless you need to organise mail. Review drafts before you send them, and remember a message can ask the model to move or label things.

## Develop

```sh
pnpm install
pnpm test          # unit and integration tests (needs Docker for GreenMail)
pnpm typecheck && pnpm lint
pnpm dev:stdio     # stdio server from source
pnpm dev:http      # HTTP server from source (needs a bridge binary and the variables above)
```

Tests never touch a real Proton account. IMAP runs against a [GreenMail](https://greenmail-mail-test.github.io/greenmail/) container, and Bridge's gRPC API against a fake Bridge that the real supervisor starts as a child process.

Bridge's `bridge.proto` is GPL-3.0, so `pnpm fetch:proto` downloads it for the version in `.bridge-version` instead of committing it.

## License

MIT for this repository. The Docker image also contains Proton Mail Bridge, which is GPL-3.0; its source is the tag in `.bridge-version` at [ProtonMail/proton-bridge](https://github.com/ProtonMail/proton-bridge).

<div align="center">
<br>
<sub>Independent project. Not affiliated with Proton AG.</sub>
</div>
