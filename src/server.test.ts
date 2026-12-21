import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { type MailClient, MailError } from "./mail/client.ts";
import { createMcpServer, MailUnavailableError, type ServerOptions } from "./server.ts";

const fakeMail = (over: Partial<MailClient> = {}): MailClient =>
  ({
    listFolders: async () => [
      { path: "INBOX", name: "INBOX", role: "inbox", kind: "folder", messages: 1, unread: 0 },
    ],
    roleOf: async () => "inbox",
    listMessages: async () => ({ items: [] }),
    searchMessages: async (p) => ({ items: [], nextCursor: p.cursor }),
    readMessage: async () => {
      throw new MailError("stale_id", "This message id is out of date.");
    },
    getThread: async () => [],
    listAttachments: async () => [],
    saveDraft: async () => ({}),
    moveMessage: async (id, folder) => ({ id: `${id}-moved`, folder, moved: true }),
    setStarred: async (_id, starred) => ({ starred }),
    addLabel: async () => ({ changed: true }),
    removeLabel: async () => ({ changed: true }),
    close: async () => undefined,
    ...over,
  }) as MailClient;

export async function connect(getMail: ServerOptions["getMail"], readonly?: boolean) {
  const server = createMcpServer({ getMail, transport: "stdio", readonly });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }) as Promise<{
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
      content: { type: string; text: string }[];
    }>;
  return { client, call };
}

describe("MCP tools", () => {
  it("exposes the seven read tools, all read-only", async () => {
    const { client } = await connect(() => fakeMail());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "download_attachment",
      "get_thread",
      "list_attachments",
      "list_folders",
      "list_messages",
      "read_message",
      "search_messages",
    ]);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "read_message")?.description).toMatch(/untrusted/);
  });

  it("returns structured results", async () => {
    const { call } = await connect(() => fakeMail());
    const r = await call("list_folders");
    expect(r.structuredContent).toEqual({
      folders: [
        { path: "INBOX", name: "INBOX", role: "inbox", kind: "folder", messages: 1, unread: 0 },
      ],
    });
  });

  it("downloads bytes in readonly mode without changing metadata", async () => {
    const attachment = {
      part: "2",
      filename: "../invoice.pdf",
      contentType: "application/pdf",
      size: 3,
      encoding: "base64" as const,
      content: "AP+A",
    };
    const calls: unknown[] = [];
    const { call } = await connect(() =>
      fakeMail({
        downloadAttachment: async (id, part) => {
          calls.push([id, part]);
          return attachment;
        },
      }),
    );
    const r = await call("download_attachment", { id: "1.2.SU5CT1g", part: "2" });
    expect(r.structuredContent).toEqual({ attachment });
    expect(JSON.parse(r.content[0]?.text ?? "")).toEqual({ attachment });
    expect(calls).toEqual([["1.2.SU5CT1g", "2"]]);
    for (const part of ["", "0", "2.MIME", "1] BODY[]", "../file", "1.".repeat(100)]) {
      expect((await call("download_attachment", { id: "1.2.SU5CT1g", part })).isError).toBe(true);
    }
    expect(calls).toHaveLength(1);
  });

  it("returns attachment refusals as tool errors", async () => {
    const { call } = await connect(() =>
      fakeMail({
        downloadAttachment: async () => {
          throw new MailError("too_large", "Attachment exceeds the 10 MiB download limit.");
        },
      }),
    );
    const r = await call("download_attachment", { id: "1.2.SU5CT1g", part: "2" });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain("10 MiB");
    expect(r.structuredContent).toBeUndefined();
  });

  it("turns mail errors into tool errors the model can read", async () => {
    const { call } = await connect(() => fakeMail());
    const r = await call("read_message", { id: "1.2.SU5CT1g" });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/out of date/);
  });

  it("explains when Bridge is not ready", async () => {
    const { call } = await connect(() => {
      throw new MailUnavailableError("Proton Mail Bridge is still syncing your mailbox.");
    });
    const r = await call("list_folders");
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/still syncing/);
  });

  it("rejects bad input before it reaches IMAP", async () => {
    const { call } = await connect(() => fakeMail());
    const r = await call("list_messages", { limit: 500 });
    expect(r.isError).toBe(true);
  });
});

const WRITE_TOOLS = ["add_label", "move_message", "remove_label", "save_draft", "set_starred"];

describe("write tools", () => {
  it("are absent unless READONLY=false", async () => {
    const { client } = await connect(() => fakeMail());
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const w of WRITE_TOOLS) expect(names).not.toContain(w);
  });

  it("READONLY=false adds exactly the organise tools: no send, no delete", async () => {
    const { client } = await connect(() => fakeMail(), false);
    const { tools } = await client.listTools();
    const writes = tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name);
    expect(writes.sort()).toEqual(WRITE_TOOLS);
    for (const t of tools) {
      expect(t.annotations?.destructiveHint ?? false).toBe(false);
      expect(t.name).not.toMatch(/send|delete|trash|expunge|create_label/);
    }
  });

  it("passes arguments through and returns results", async () => {
    const calls: unknown[] = [];
    const { call } = await connect(
      () =>
        fakeMail({
          moveMessage: async (id, folder) => {
            calls.push(["move", id, folder]);
            return { id: "new", folder, moved: true };
          },
          setStarred: async (id, starred) => {
            calls.push(["star", id, starred]);
            return { starred };
          },
          addLabel: async (id, label) => {
            calls.push(["add", id, label]);
            return { changed: true };
          },
          removeLabel: async (id, label) => {
            calls.push(["remove", id, label]);
            return { changed: false };
          },
        }),
      false,
    );
    expect(
      (await call("move_message", { id: "1.2.SU5CT1g", folder: "Folders/Work" })).structuredContent,
    ).toEqual({ id: "new", folder: "Folders/Work", moved: true });
    expect(
      (await call("set_starred", { id: "1.2.SU5CT1g", starred: true })).structuredContent,
    ).toEqual({ starred: true });
    expect(
      (await call("add_label", { id: "1.2.SU5CT1g", label: "Labels/X" })).structuredContent,
    ).toEqual({ changed: true });
    expect(
      (await call("remove_label", { id: "1.2.SU5CT1g", label: "Labels/X" })).structuredContent,
    ).toEqual({ changed: false });
    expect(calls).toEqual([
      ["move", "1.2.SU5CT1g", "Folders/Work"],
      ["star", "1.2.SU5CT1g", true],
      ["add", "1.2.SU5CT1g", "Labels/X"],
      ["remove", "1.2.SU5CT1g", "Labels/X"],
    ]);
  });

  it("turns refusals into tool errors", async () => {
    const { call } = await connect(
      () =>
        fakeMail({
          moveMessage: async () => {
            throw new MailError(
              "not_allowed",
              "Messages can only be moved to Inbox, Archive or a custom folder",
            );
          },
        }),
      false,
    );
    const r = await call("move_message", { id: "1.2.SU5CT1g", folder: "Trash" });
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/only be moved/);
  });
});
