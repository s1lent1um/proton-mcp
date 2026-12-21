import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMailClient, encodeId, MAX_ATTACHMENT_BYTES } from "./client.ts";

const imap = vi.hoisted(() => ({
  connect: vi.fn(),
  on: vi.fn(),
  getMailboxLock: vi.fn(),
  fetchOne: vi.fn(),
  download: vi.fn(),
  release: vi.fn(),
  mailbox: { uidValidity: 42n },
  usable: true,
}));

vi.mock("imapflow", () => ({
  ImapFlow: class {
    constructor() {
      Object.assign(this, imap);
    }
  },
}));

const id = encodeId("INBOX", 42n, 7);
const makeMail = () =>
  createMailClient(async () => ({ host: "localhost", port: 1143, username: "u", password: "p" }));

beforeEach(() => {
  vi.resetAllMocks();
  imap.getMailboxLock.mockResolvedValue({ release: imap.release });
  imap.fetchOne.mockResolvedValue({
    uid: 7,
    bodyStructure: {
      type: "multipart/mixed",
      childNodes: [
        { part: "1", type: "text/plain" },
        {
          part: "2",
          type: "application/octet-stream",
          disposition: "attachment",
          dispositionParameters: { filename: "../untrusted.bin" },
          size: 100,
        },
      ],
    },
  });
});

describe("attachment downloads", () => {
  it("preserves binary bytes and uses a read-only lock, UID and bounded decoded download", async () => {
    const bytes = Buffer.from([0, 255, 128, 13, 10, 1]);
    imap.download.mockResolvedValue({
      content: Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]),
    });
    expect(await makeMail().downloadAttachment(id, "2")).toEqual({
      part: "2",
      filename: "../untrusted.bin",
      contentType: "application/octet-stream",
      size: bytes.length,
      encoding: "base64",
      content: bytes.toString("base64"),
    });
    expect(imap.getMailboxLock).toHaveBeenCalledWith("INBOX", { readOnly: true });
    expect(imap.fetchOne).toHaveBeenCalledWith("7", expect.any(Object), { uid: true });
    expect(imap.download).toHaveBeenCalledWith("7", "2", {
      uid: true,
      decodeText: false,
      maxBytes: MAX_ATTACHMENT_BYTES + 1,
    });
    expect(imap.release).toHaveBeenCalledOnce();
  });

  it("does not mistake the MIME encoded size for the decoded limit", async () => {
    const message = await imap.fetchOne();
    message.bodyStructure.childNodes[1].size = MAX_ATTACHMENT_BYTES * 2;
    imap.download.mockResolvedValue({
      content: Readable.from([Buffer.alloc(MAX_ATTACHMENT_BYTES)]),
    });
    const result = await makeMail().downloadAttachment(id, "2");
    expect(result.size).toBe(MAX_ATTACHMENT_BYTES);
    expect(Buffer.from(result.content, "base64")).toEqual(Buffer.alloc(MAX_ATTACHMENT_BYTES));
  });

  it("accepts empty attachments", async () => {
    imap.download.mockResolvedValue({ content: Readable.from([]) });
    expect(await makeMail().downloadAttachment(id, "2")).toMatchObject({ size: 0, content: "" });
  });

  it("rejects oversized content instead of returning a truncated success", async () => {
    imap.download.mockResolvedValue({
      content: Readable.from([Buffer.alloc(MAX_ATTACHMENT_BYTES), Buffer.from([0])]),
    });
    await expect(makeMail().downloadAttachment(id, "2")).rejects.toMatchObject({
      code: "too_large",
    });
    expect(imap.release).toHaveBeenCalledOnce();
  });

  it.each(["1", "3", "2.MIME", "", "../file"])("rejects non-attachment part %j", async (part) => {
    await expect(makeMail().downloadAttachment(id, part)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(imap.download).not.toHaveBeenCalled();
    expect(imap.release).toHaveBeenCalledOnce();
  });

  it("rejects stale ids before downloading", async () => {
    await expect(
      makeMail().downloadAttachment(encodeId("INBOX", 1n, 7), "2"),
    ).rejects.toMatchObject({
      code: "stale_id",
    });
    expect(imap.fetchOne).not.toHaveBeenCalled();
    expect(imap.download).not.toHaveBeenCalled();
    expect(imap.release).toHaveBeenCalledOnce();
  });

  it("rejects malformed ids before connecting", async () => {
    await expect(makeMail().downloadAttachment("bad", "2")).rejects.toMatchObject({
      code: "bad_id",
    });
    expect(imap.connect).not.toHaveBeenCalled();
  });

  it("reports missing messages and missing download content", async () => {
    imap.download.mockResolvedValue({});
    await expect(makeMail().downloadAttachment(id, "2")).rejects.toMatchObject({
      code: "not_found",
    });
    imap.fetchOne.mockResolvedValue(false);
    await expect(makeMail().downloadAttachment(id, "2")).rejects.toMatchObject({
      code: "not_found",
    });
    expect(imap.download).toHaveBeenCalledOnce();
    expect(imap.release).toHaveBeenCalledTimes(2);
  });

  it("propagates stream errors and releases the mailbox lock", async () => {
    imap.download.mockResolvedValue({
      content: Readable.from(
        (async function* () {
          yield Buffer.from("partial");
          throw new Error("connection lost");
        })(),
      ),
    });
    await expect(makeMail().downloadAttachment(id, "2")).rejects.toThrow("connection lost");
    expect(imap.release).toHaveBeenCalledOnce();
  });
});
