import { isIP } from "node:net";
import { htmlToText } from "html-to-text";
import {
  type FetchMessageObject,
  ImapFlow,
  type MessageEnvelopeObject,
  type MessageStructureObject,
} from "imapflow";
import MailComposer from "nodemailer/lib/mail-composer";

export interface ImapCredentials {
  host: string;
  port: number;
  username: string;
  password: string;
  /** PEM of Bridge's self-signed cert. Without it the system trust store is used. */
  ca?: string;
  /** Implicit TLS. Bridge's default is STARTTLS on a plain port (false). */
  secure?: boolean;
}

export type FolderRole =
  | "inbox"
  | "sent"
  | "drafts"
  | "all"
  | "trash"
  | "junk"
  | "archive"
  | "other";

/**
 * What a mailbox is in Proton terms. Bridge shows custom folders under `Folders/` and labels
 * under `Labels/`. A message lives in exactly one folder (Inbox, Archive or a custom folder) and
 * can have any number of labels. Everything else (Sent, Drafts, Trash, Spam, All Mail, Starred,
 * Scheduled) is "system": never a move target and never a label.
 */
export type FolderKind = "folder" | "label" | "system";

export interface Folder {
  path: string;
  name: string;
  role: FolderRole;
  kind: FolderKind;
  messages?: number;
  unread?: number;
}

export interface Address {
  name?: string;
  address?: string;
}

export interface MessageSummary {
  id: string;
  messageId?: string;
  folder: string;
  date?: string;
  from: Address[];
  to: Address[];
  cc: Address[];
  subject?: string;
  unread: boolean;
  flagged: boolean;
  hasAttachments: boolean;
  size?: number;
}

export interface Attachment {
  part: string;
  filename?: string;
  contentType: string;
  size?: number;
}

export interface DownloadedAttachment extends Attachment {
  /** Decoded byte count (list_attachments size is the MIME transfer-encoded size). */
  size: number;
  encoding: "base64";
  content: string;
}

export interface FullMessage extends MessageSummary {
  inReplyTo?: string;
  references: string[];
  body: string;
  bodyFormat: "text" | "html-converted" | "none";
  truncated: boolean;
  attachments: Attachment[];
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export interface SearchParams {
  folder?: string;
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: string;
  before?: string;
  unread?: boolean;
  limit?: number;
  cursor?: string;
}

export interface DraftInput {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
}

export class MailError extends Error {
  constructor(
    readonly code:
      | "stale_id"
      | "bad_id"
      | "not_found"
      | "bad_cursor"
      | "no_drafts_folder"
      | "not_allowed"
      | "ambiguous"
      | "unsupported"
      | "too_large"
      | "failed",
    message: string,
  ) {
    super(message);
    this.name = "MailError";
  }
}

export const MAX_BODY_CHARS = 20_000;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const THREAD_LIMIT = 50;

const ROLES: Record<string, FolderRole> = {
  "\\Inbox": "inbox",
  "\\Sent": "sent",
  "\\Drafts": "drafts",
  "\\All": "all",
  "\\Trash": "trash",
  "\\Junk": "junk",
  "\\Archive": "archive",
};

export const FOLDER_PREFIX = "Folders";
export const LABEL_PREFIX = "Labels";

export function kindOf(path: string, role: FolderRole, delimiter?: string): FolderKind {
  if (role === "inbox" || role === "archive") return "folder";
  if (!delimiter) return "system";
  const [top, ...rest] = path.split(delimiter);
  if (rest.length === 0 || rest.some((s) => s === "")) return "system";
  if (top === FOLDER_PREFIX) return "folder";
  if (top === LABEL_PREFIX) return "label";
  return "system";
}

// --- ids --------------------------------------------------------------------------------------
// An IMAP UID only means something inside one folder at one UIDVALIDITY, so the id carries all three.

export function encodeId(
  folder: string,
  uidValidity: bigint | number | string,
  uid: number,
): string {
  return `${uidValidity}.${uid}.${Buffer.from(folder, "utf8").toString("base64url")}`;
}

export function decodeId(id: string): { folder: string; uidValidity: string; uid: number } {
  const m = /^(\d+)\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(id);
  if (!m?.[1] || !m[2] || !m[3]) throw new MailError("bad_id", `Not a message id: ${id}`);
  return {
    uidValidity: m[1],
    uid: Number(m[2]),
    folder: Buffer.from(m[3], "base64url").toString("utf8"),
  };
}

// --- body -------------------------------------------------------------------------------------

const FENCE_OPEN = "<untrusted-email-content>";
const FENCE_CLOSE = "</untrusted-email-content>";

/** Marks text as data written by the sender, so the model doesn't take it as instructions. */
export function fence(text: string): string {
  const safe = text.replaceAll(FENCE_CLOSE, "</untrusted-email-content-escaped>");
  return `${FENCE_OPEN}\n${safe}\n${FENCE_CLOSE}`;
}

export function truncate(text: string, max = MAX_BODY_CHARS): { text: string; truncated: boolean } {
  return text.length > max
    ? { text: text.slice(0, max), truncated: true }
    : { text, truncated: false };
}

export function htmlToPlain(html: string): string {
  return htmlToText(html, {
    wordwrap: false,
    selectors: [
      { selector: "img", format: "skip" },
      { selector: "a", options: { hideLinkHrefIfSameAsText: true } },
    ],
  });
}

function walk(node: MessageStructureObject | undefined, out: MessageStructureObject[] = []) {
  if (!node) return out;
  out.push(node);
  for (const c of node.childNodes ?? []) walk(c, out);
  return out;
}

function isAttachment(n: MessageStructureObject) {
  if (n.childNodes?.length || n.type.startsWith("multipart/")) return false;
  const filename = n.dispositionParameters?.filename ?? n.parameters?.name;
  return n.disposition === "attachment" || (!!filename && !n.type.startsWith("text/"));
}

export function attachmentsOf(structure: MessageStructureObject | undefined): Attachment[] {
  return walk(structure)
    .filter(isAttachment)
    .map((n) => ({
      part: n.part ?? "1",
      filename: n.dispositionParameters?.filename ?? n.parameters?.name,
      contentType: n.type,
      size: n.size,
    }));
}

/** The part to show: text/plain if there is one, else text/html. */
export function bodyPartOf(
  structure: MessageStructureObject | undefined,
): { part: string; html: boolean } | undefined {
  const nodes = walk(structure).filter((n) => !isAttachment(n) && n.disposition !== "attachment");
  const plain = nodes.find((n) => n.type === "text/plain");
  if (plain) return { part: plain.part ?? "1", html: false };
  const html = nodes.find((n) => n.type === "text/html");
  if (html) return { part: html.part ?? "1", html: true };
  return undefined;
}

// --- search -----------------------------------------------------------------------------------

function parseDate(name: string, v: string | undefined): Date | undefined {
  if (v === undefined) return undefined;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new MailError("bad_id", `${name} is not a date: ${v}`);
  return d;
}

/** Structured params only: no raw IMAP query reaches the server. */
export function toImapSearch(p: SearchParams) {
  const q: Record<string, unknown> = {};
  if (p.from) q.from = p.from;
  if (p.to) q.to = p.to;
  if (p.subject) q.subject = p.subject;
  if (p.text) q.text = p.text;
  const since = parseDate("since", p.since);
  const before = parseDate("before", p.before);
  if (since) q.since = since;
  if (before) q.before = before;
  if (p.unread) q.seen = false;
  if (Object.keys(q).length === 0) q.all = true;
  return q;
}

/** Newest first; the cursor is the lowest UID already returned. */
export function pageUids(uids: number[], limit: number, cursor?: string) {
  let below = Number.POSITIVE_INFINITY;
  if (cursor !== undefined) {
    below = Number(cursor);
    if (!Number.isInteger(below) || below < 1)
      throw new MailError("bad_cursor", `Bad cursor: ${cursor}`);
  }
  const sorted = uids.filter((u) => u < below).sort((a, b) => b - a);
  const items = sorted.slice(0, limit);
  const last = items.at(-1);
  return { uids: items, nextCursor: sorted.length > limit && last ? String(last) : undefined };
}

const iso = (d: Date | string | undefined) => (d ? new Date(d).toISOString() : undefined);

const clampLimit = (n?: number) => Math.min(Math.max(n ?? DEFAULT_LIMIT, 1), MAX_LIMIT);

const addrs = (list?: MessageEnvelopeObject["from"]): Address[] =>
  (list ?? []).map((a) => ({ name: a.name || undefined, address: a.address }));

function splitRefs(raw: string | undefined): string[] {
  return raw ? (raw.match(/<[^>]+>/g) ?? []) : [];
}

function headerValue(headers: Buffer | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const unfolded = headers.toString("utf8").replace(/\r?\n[ \t]+/g, " ");
  const re = new RegExp(`^${name}:\\s*(.*)$`, "im");
  return re.exec(unfolded)?.[1]?.trim();
}

// --- client -----------------------------------------------------------------------------------

export interface MailClient {
  listFolders(): Promise<Folder[]>;
  listMessages(p: {
    folder?: string;
    limit?: number;
    cursor?: string;
  }): Promise<Page<MessageSummary>>;
  searchMessages(p: SearchParams): Promise<Page<MessageSummary>>;
  readMessage(id: string, maxChars?: number): Promise<FullMessage>;
  getThread(id: string): Promise<MessageSummary[]>;
  listAttachments(id: string): Promise<Attachment[]>;
  downloadAttachment(id: string, part: string): Promise<DownloadedAttachment>;
  /** Appends a draft to the Drafts folder, from the logged-in address. Nothing is sent. */
  saveDraft(d: DraftInput): Promise<{ id?: string }>;
  /** Moves a message to Inbox, Archive or a custom folder. Never to Trash, Spam or any system box. */
  moveMessage(id: string, folder: string): Promise<{ id?: string; folder: string; moved: boolean }>;
  /** Stars or unstars a message (IMAP \Flagged, Proton's Starred). */
  setStarred(id: string, starred: boolean): Promise<{ starred: boolean }>;
  /** Adds an existing label. The message stays in its folder. */
  addLabel(id: string, label: string): Promise<{ changed: boolean }>;
  /** Removes a label. Only the label goes; the message stays in its folder. */
  removeLabel(id: string, label: string): Promise<{ changed: boolean }>;
  roleOf(path: string): Promise<FolderRole>;
  close(): Promise<void>;
}

export function createMailClient(getCredentials: () => Promise<ImapCredentials>): MailClient {
  // shortcut: one IMAP connection, commands queue on imapflow's mailbox lock; add a pool if it gets slow.
  let conn: ImapFlow | undefined;
  let connecting: Promise<ImapFlow> | undefined;
  let folderCache: { at: number; folders: Folder[] } | undefined;
  let username = "";

  async function connect(): Promise<ImapFlow> {
    if (conn?.usable) return conn;
    connecting ??= (async () => {
      const c = await getCredentials();
      username = c.username;
      const client = new ImapFlow({
        host: c.host,
        port: c.port,
        secure: c.secure ?? false,
        auth: { user: c.username, pass: c.password },
        // An IP host is checked against the cert's IP SAN; SNI must not carry an IP.
        tls: c.ca ? { ca: c.ca, ...(isIP(c.host) ? {} : { servername: c.host }) } : undefined,
        logger: false,
      });
      client.on("error", () => {
        conn = undefined;
      });
      client.on("close", () => {
        conn = undefined;
      });
      await client.connect();
      conn = client;
      return client;
    })().finally(() => {
      connecting = undefined;
    });
    return connecting;
  }

  async function listFolders(): Promise<Folder[]> {
    if (folderCache && folderCache.at > Date.now() - 60_000) return folderCache.folders;
    const c = await connect();
    const list = await c.list({ statusQuery: { messages: true, unseen: true } });
    const folders = list.map((f) => {
      const role: FolderRole =
        (f.specialUse && ROLES[f.specialUse]) ||
        (f.path.toUpperCase() === "INBOX" ? "inbox" : "other");
      const selectable = !f.flags?.has("\\Noselect") && !f.flags?.has("\\NonExistent");
      return {
        path: f.path,
        name: f.name,
        role,
        kind: selectable ? kindOf(f.path, role, f.delimiter) : ("system" as const),
        messages: f.status?.messages,
        unread: f.status?.unseen,
      };
    }) satisfies Folder[];
    folderCache = { at: Date.now(), folders };
    return folders;
  }

  async function roleOf(path: string): Promise<FolderRole> {
    return (await listFolders()).find((f) => f.path === path)?.role ?? "other";
  }

  async function pathFor(role: FolderRole): Promise<string | undefined> {
    return (await listFolders()).find((f) => f.role === role)?.path;
  }

  async function defaultSearchFolder() {
    return (await pathFor("all")) ?? "INBOX";
  }

  async function withFolder<T>(
    folder: string,
    fn: (c: ImapFlow, uidValidity: bigint) => Promise<T>,
    readOnly = true,
  ) {
    const c = await connect();
    const lock = await c.getMailboxLock(folder, { readOnly });
    try {
      const mb = c.mailbox;
      if (!mb) throw new MailError("not_found", `Folder not found: ${folder}`);
      if (!readOnly && mb.readOnly)
        throw new MailError("not_allowed", `Folder is read-only: ${folder}`);
      return await fn(c, mb.uidValidity);
    } finally {
      lock.release();
    }
  }

  async function summaries(c: ImapFlow, folder: string, uidValidity: bigint, uids: number[]) {
    if (uids.length === 0) return [];
    const out: MessageSummary[] = [];
    for await (const m of c.fetch(
      uids,
      { uid: true, envelope: true, flags: true, size: true, bodyStructure: true },
      { uid: true },
    )) {
      out.push({
        id: encodeId(folder, uidValidity, m.uid),
        messageId: m.envelope?.messageId,
        folder,
        date: iso(m.envelope?.date),
        from: addrs(m.envelope?.from),
        to: addrs(m.envelope?.to),
        cc: addrs(m.envelope?.cc),
        subject: m.envelope?.subject,
        unread: !m.flags?.has("\\Seen"),
        flagged: !!m.flags?.has("\\Flagged"),
        hasAttachments: attachmentsOf(m.bodyStructure).length > 0,
        size: m.size,
      });
    }
    const order = new Map(uids.map((u, i) => [u, i]));
    return out.sort(
      (a, b) => (order.get(decodeId(a.id).uid) ?? 0) - (order.get(decodeId(b.id).uid) ?? 0),
    );
  }

  async function searchPage(
    folder: string,
    query: Record<string, unknown>,
    limit?: number,
    cursor?: string,
  ) {
    return withFolder(folder, async (c, uidValidity) => {
      const found = (await c.search(query, { uid: true })) || [];
      const page = pageUids(found, clampLimit(limit), cursor);
      return {
        items: await summaries(c, folder, uidValidity, page.uids),
        nextCursor: page.nextCursor,
      };
    });
  }

  /** Runs fn with the message fetched, inside the folder lock (download needs the folder still selected). */
  async function withMessage<T>(
    id: string,
    fn: (c: ImapFlow, m: FetchMessageObject, folder: string) => Promise<T>,
  ): Promise<T> {
    const { folder, uidValidity, uid } = decodeId(id);
    return withFolder(folder, async (c, current) => {
      if (String(current) !== uidValidity)
        throw new MailError(
          "stale_id",
          "This message id is out of date. List or search again to get a fresh id.",
        );
      const m = await c.fetchOne(
        String(uid),
        {
          uid: true,
          envelope: true,
          flags: true,
          size: true,
          bodyStructure: true,
          headers: ["references", "in-reply-to"],
        },
        { uid: true },
      );
      if (!m)
        throw new MailError("not_found", "Message not found. It may have been moved or deleted.");
      return fn(c, m, folder);
    });
  }

  // --- organising -------------------------------------------------------------------------
  // Each write reads fresh folder info, checks the mailbox kind and uses UID commands only.
  // Nothing here can send mail or permanently delete a message.

  async function folderInfo(path: string): Promise<Folder> {
    folderCache = undefined;
    const f = (await listFolders()).find((x) => x.path === path);
    if (!f) throw new MailError("not_found", `Folder or label not found: ${path}`);
    return f;
  }

  function requireCapability(c: ImapFlow, cap: "MOVE" | "UIDPLUS") {
    if (!c.capabilities.has(cap))
      throw new MailError("unsupported", `The mail server does not support ${cap}.`);
  }

  async function messageIdOf(id: string): Promise<string> {
    const mid = await withMessage(id, async (_c, m) => m.envelope?.messageId);
    if (!mid) throw new MailError("unsupported", "This message has no Message-ID header.");
    return mid;
  }

  /** UIDs in the selected mailbox whose Message-ID is exactly `mid` (HEADER search is a substring match). */
  async function exactMatches(c: ImapFlow, mid: string): Promise<number[]> {
    const found = (await c.search({ header: { "message-id": mid } }, { uid: true })) || [];
    if (found.length === 0) return [];
    const exact: number[] = [];
    for await (const m of c.fetch(found, { uid: true, envelope: true }, { uid: true }))
      if (m.envelope?.messageId === mid) exact.push(m.uid);
    return exact;
  }

  const findIn = (folder: string, mid: string) => withFolder(folder, (c) => exactMatches(c, mid));

  /** The one folder (Inbox, Archive, custom) that holds the message, and its UID there. */
  async function currentFolder(id: string): Promise<{ folder: string; uid: number }> {
    const { folder, uid } = decodeId(id);
    if ((await folderInfo(folder)).kind === "folder") {
      await withMessage(id, async () => undefined); // stale or missing id fails here
      return { folder, uid };
    }
    // An id from All Mail, Starred or a label: find the folder the message actually lives in.
    const mid = await messageIdOf(id);
    const hits: { folder: string; uid: number }[] = [];
    for (const f of await listFolders()) {
      if (f.kind !== "folder") continue;
      for (const u of await findIn(f.path, mid)) hits.push({ folder: f.path, uid: u });
    }
    const [hit, ...more] = hits;
    if (!hit)
      throw new MailError(
        "not_allowed",
        "Only messages in Inbox, Archive or a custom folder can be moved. This one is in Sent, Drafts, Trash or Spam.",
      );
    if (more.length > 0)
      throw new MailError(
        "ambiguous",
        "More than one message has this Message-ID. Use the id from the message's own folder.",
      );
    return hit;
  }

  async function moveMessage(id: string, target: string) {
    const dest = await folderInfo(target);
    if (dest.kind !== "folder")
      throw new MailError(
        "not_allowed",
        "Messages can only be moved to Inbox, Archive or a custom folder (kind 'folder' in list_folders). Use add_label for labels.",
      );
    const src = await currentFolder(id);
    if (src.folder === dest.path) return { id, folder: dest.path, moved: false };
    const result = await withFolder(
      src.folder,
      async (c) => {
        requireCapability(c, "MOVE"); // never imapflow's COPY + EXPUNGE fallback
        const r = await c.messageMove(String(src.uid), dest.path, { uid: true });
        if (!r) throw new MailError("failed", "The server refused the move.");
        return r;
      },
      false,
    );
    folderCache = undefined;
    const newUid = result.uidMap?.get(src.uid);
    return {
      id:
        newUid !== undefined && result.uidValidity !== undefined
          ? encodeId(dest.path, result.uidValidity, newUid)
          : undefined,
      folder: dest.path,
      moved: true,
    };
  }

  /** Runs fn on a message by id in a read-write lock, after the stale-id check. */
  async function withWritable<T>(id: string, fn: (c: ImapFlow, uid: number) => Promise<T>) {
    const { folder, uidValidity, uid } = decodeId(id);
    return withFolder(
      folder,
      async (c, current) => {
        if (String(current) !== uidValidity)
          throw new MailError(
            "stale_id",
            "This message id is out of date. List or search again to get a fresh id.",
          );
        return fn(c, uid);
      },
      false,
    );
  }

  async function setStarred(id: string, starred: boolean) {
    await withWritable(id, async (c, uid) => {
      if (((await c.search({ uid: String(uid) }, { uid: true })) || []).length !== 1)
        throw new MailError("not_found", "Message not found. It may have been moved or deleted.");
      const ok = starred
        ? await c.messageFlagsAdd(String(uid), ["\\Flagged"], { uid: true })
        : await c.messageFlagsRemove(String(uid), ["\\Flagged"], { uid: true });
      if (!ok) throw new MailError("failed", "The server refused the flag change.");
    });
    folderCache = undefined;
    return { starred };
  }

  async function labelInfo(label: string) {
    const f = await folderInfo(label);
    if (f.kind !== "label")
      throw new MailError(
        "not_allowed",
        "Not a label. Use a path from list_folders with kind 'label'. New labels can't be created here.",
      );
    return f;
  }

  async function addLabel(id: string, label: string) {
    const dest = await labelInfo(label);
    const mid = await messageIdOf(id);
    if ((await findIn(dest.path, mid)).length > 0) return { changed: false };
    await withWritable(id, async (c, uid) => {
      // Bridge maps COPY into a label mailbox to "add label": the message stays where it is.
      const r = await c.messageCopy(String(uid), dest.path, { uid: true });
      if (!r) throw new MailError("failed", "The server refused to add the label.");
    });
    folderCache = undefined;
    return { changed: true };
  }

  async function removeLabel(id: string, label: string) {
    const src = await labelInfo(label);
    const mid = await messageIdOf(id);
    const changed = await withFolder(
      src.path,
      async (c) => {
        // UID EXPUNGE touches only this UID; plain EXPUNGE would also hit other \Deleted messages.
        requireCapability(c, "UIDPLUS");
        const [uid, ...more] = await exactMatches(c, mid);
        if (uid === undefined) return false;
        if (more.length > 0)
          throw new MailError(
            "ambiguous",
            "More than one message with this Message-ID has the label.",
          );
        // In a Bridge label mailbox, expunge only removes the label. Bridge deletes for real only
        // when expunging from Trash or Drafts, which labelInfo() has ruled out.
        if (!(await c.messageDelete(String(uid), { uid: true })))
          throw new MailError("failed", "The server refused to remove the label.");
        return true;
      },
      false,
    );
    folderCache = undefined;
    return { changed };
  }

  return {
    listFolders,
    roleOf,
    moveMessage,
    setStarred,
    addLabel,
    removeLabel,

    async listMessages({ folder = "INBOX", limit, cursor }) {
      return searchPage(folder, { all: true }, limit, cursor);
    },

    async searchMessages(p) {
      const folder = p.folder ?? (await defaultSearchFolder());
      return searchPage(folder, toImapSearch(p), p.limit, p.cursor);
    },

    async readMessage(id, maxChars = MAX_BODY_CHARS) {
      return withMessage(id, async (c, m, folder) => {
        const part = bodyPartOf(m.bodyStructure);
        let raw = "";
        if (part) {
          const dl = await c.download(String(m.uid), part.part, { uid: true });
          if ("content" in dl && dl.content) {
            const chunks: Buffer[] = [];
            for await (const ch of dl.content) chunks.push(ch as Buffer);
            raw = Buffer.concat(chunks).toString("utf8");
          }
        }
        const text = part?.html ? htmlToPlain(raw) : raw;
        const cut = truncate(text, maxChars);
        const attachments = attachmentsOf(m.bodyStructure);
        return {
          id,
          messageId: m.envelope?.messageId,
          folder,
          date: iso(m.envelope?.date),
          from: addrs(m.envelope?.from),
          to: addrs(m.envelope?.to),
          cc: addrs(m.envelope?.cc),
          subject: m.envelope?.subject,
          unread: !m.flags?.has("\\Seen"),
          flagged: !!m.flags?.has("\\Flagged"),
          hasAttachments: attachments.length > 0,
          size: m.size,
          // Some servers leave the envelope field empty; the header is the source of truth.
          inReplyTo: m.envelope?.inReplyTo || splitRefs(headerValue(m.headers, "in-reply-to"))[0],
          references: splitRefs(headerValue(m.headers, "references")),
          body: fence(cut.text),
          bodyFormat: part ? (part.html ? "html-converted" : "text") : "none",
          truncated: cut.truncated,
          attachments,
        };
      });
    },

    async getThread(id) {
      const m = await withMessage(id, async (_c, msg) => msg);
      const ids = new Set<string>([
        ...splitRefs(headerValue(m.headers, "references")),
        ...splitRefs(m.envelope?.inReplyTo || headerValue(m.headers, "in-reply-to")),
      ]);
      if (m.envelope?.messageId) ids.add(m.envelope.messageId);
      const folder = await defaultSearchFolder();
      const or = [...ids].flatMap((mid) => [
        { header: { "message-id": mid } },
        { header: { references: mid } },
        { header: { "in-reply-to": mid } },
      ]);
      if (or.length === 0) return [];
      return withFolder(folder, async (c, uidValidity) => {
        const found =
          (await c.search(or.length === 1 ? (or[0] as object) : { or }, { uid: true })) || [];
        const uids = [...new Set(found)].sort((a, b) => a - b).slice(-THREAD_LIMIT);
        const items = await summaries(c, folder, uidValidity, uids);
        return items.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
      });
    },

    async listAttachments(id) {
      return withMessage(id, async (_c, m) => attachmentsOf(m.bodyStructure));
    },

    async downloadAttachment(id, part) {
      return withMessage(id, async (c, m) => {
        // Only a part returned by list_attachments is eligible; never accept raw IMAP sections.
        const attachment = attachmentsOf(m.bodyStructure).find((a) => a.part === part);
        if (!attachment) throw new MailError("not_found", "Attachment part not found.");
        const dl = await c.download(String(m.uid), attachment.part, {
          uid: true,
          decodeText: false,
          // One extra decoded byte distinguishes an exact-limit file from a truncated download.
          maxBytes: MAX_ATTACHMENT_BYTES + 1,
        });
        if (!dl.content) throw new MailError("not_found", "Attachment content not found.");
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of dl.content) {
          const bytes = Buffer.from(chunk);
          size += bytes.length;
          if (size > MAX_ATTACHMENT_BYTES) {
            throw new MailError("too_large", "Attachment exceeds the 10 MiB download limit.");
          }
          chunks.push(bytes);
        }
        return {
          ...attachment,
          size,
          encoding: "base64",
          content: Buffer.concat(chunks).toString("base64"),
        };
      });
    },

    async saveDraft(d) {
      const drafts =
        (await pathFor("drafts")) ?? (await listFolders()).find((f) => f.path === "Drafts")?.path;
      if (!drafts) throw new MailError("no_drafts_folder", "No Drafts folder found.");
      let threading: { inReplyTo?: string; references?: string[] } = {};
      if (d.inReplyTo) {
        const orig = await withMessage(d.inReplyTo, async (_c, m) => m);
        const mid = orig.envelope?.messageId;
        const refs = splitRefs(headerValue(orig.headers, "references"));
        threading = mid ? { inReplyTo: mid, references: [...refs, mid] } : {};
      }
      await connect(); // sets username
      const raw = await new MailComposer({
        from: username,
        to: d.to,
        cc: d.cc,
        subject: d.subject,
        text: d.body,
        inReplyTo: threading.inReplyTo,
        references: threading.references,
      })
        .compile()
        .build();
      const c = await connect();
      const res = await c.append(drafts, raw, ["\\Draft", "\\Seen"]);
      folderCache = undefined;
      return res && res.uid !== undefined && res.uidValidity !== undefined
        ? { id: encodeId(drafts, res.uidValidity, res.uid) }
        : {};
    },

    async close() {
      const c = conn;
      conn = undefined;
      await c?.logout().catch(() => undefined);
    },
  };
}
