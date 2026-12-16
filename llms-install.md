# Installing Automata in Cline

Automata is a **remote** MCP server (streamable HTTP). There is nothing to
install, clone or build: Cline connects to a URL and sends a connector token in
an `Authorization` header. Do not run `npm install`, `npx` or `docker` for this
server.

## 1. The user gets a connector token

Ask the user to do this in their browser; it cannot be done from Cline, and
the token must never be guessed or invented.

1. Sign up at <https://mcp.getautomata.app/signup> (free plan available).
2. Create a connection: **PostgreSQL database**, **WhatsApp account**,
   **Telegram account** or **Email (IMAP)**, and finish its setup (paste the
   connection string, scan the QR code, or enter the IMAP app password).
3. On the connection's page press **New token**, choose an expiry and a scope
   (which tables, chats or folders, and which tools), and create it.
4. Copy the token (it starts with `wamcp_` and is shown once) and the
   connection's MCP URL from the **How to connect** dialog, **Other** tab.
   It looks like `https://mcp.getautomata.app/mcp/<connection id>`.

Each token reaches exactly one connection. To connect several, repeat for each
and add one server entry per connection.

## 2. Add the server to Cline

Add this to `cline_mcp_settings.json` under `mcpServers`, replacing the URL and
token with the ones the user copied:

```json
{
  "mcpServers": {
    "automata": {
      "type": "streamableHttp",
      "url": "https://mcp.getautomata.app/mcp/<connection id>",
      "headers": {
        "Authorization": "Bearer wamcp_..."
      },
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

`"type": "streamableHttp"` is required: without it Cline falls back to the
legacy SSE transport. Automata speaks streamable HTTP.

Or, with the Cline CLI:

```bash
cline mcp add automata https://mcp.getautomata.app/mcp/<connection id> \
  --transport http --header "Authorization: Bearer wamcp_..." --yes
```

Use a distinct name per connection (for example `automata-db`,
`automata-whatsapp`).

## 3. Check it works

Call the status tool for the connection's kind:

- PostgreSQL: `get-database-info`, then `list-tables`
- WhatsApp: `get-connection-status`
- Telegram: `get-telegram-status`
- Email: `get-mailbox-status`

A `401` means the token is wrong, expired or revoked, or does not belong to the
connection in the URL: ask the user to create a new token. A `403` or `429`
that mentions a plan limit or rate limit is about usage, not the setup.

Leave `autoApprove` empty for tools that send messages or write data
(`send-text-message`, `send-telegram-message`, `run-statement`,
`create-email-draft` and the image sends), so each one is confirmed.

## Self-hosted

On a self-hosted Automata the steps are the same; use the deployment's own
address instead of `https://mcp.getautomata.app`. Running a deployment is
covered in [docs/self-hosting.md](docs/self-hosting.md).

Tool reference: <https://www.getautomata.app/docs/reference/mcp-tools>
