/**
 * Quota alerts through a Discord webhook (figs, 2026-12-09: "make it webhook post here … then
 * the other princes can raise alarm"). The room's agents answer a webhook's post in a way they
 * don't answer the ear bot's own message, so an ear's `quotaAlert.webhookUrlFile` names a file
 * holding a webhook URL, and the daemon posts its quota lines there, with the bot's own send as
 * the fallback (daemon.ts, `postQuotaLine`).
 *
 * The URL is a secret: whoever has it can post as the webhook. It is read from its file at each
 * post, kept nowhere, and never put in a log, the stored state, ear_status or an error; at most
 * its label (`webhook:` and the first digits of its id) is. The file must be a regular file, not
 * a symlink, owned by the daemon's user, mode 0600, and outside any git checkout, or it is
 * refused and the bot posts instead. "Outside" is judged where the file really is (🩸 on
 * #207): the opened file must be the one its resolved path names (device and inode), no
 * directory from it up to / may hold a `.git` (a checkout or a linked worktree), whether by the
 * name given or the resolved one, and every directory above it must be owned by the daemon's
 * user or root and not writable by group or others unless sticky, so nobody else can swap a
 * directory on the way to it.
 *
 * Before every POST the daemon reads the webhook object itself (`webhookChannel`, a GET of the
 * same URL) and posts only when its `channel_id` is the alert's chat (🩸 on #207); nothing is
 * cached, since a webhook can be moved to another channel while its URL stays the same.
 * Otherwise nothing is posted to the webhook. A move between that GET and its POST (about a
 * round trip) is not caught before the POST; the POST's reply is checked and logged
 * (`quota_alert.webhook_other_channel`), and the next line's GET then refuses the webhook.
 * One POST per line; each request is bounded by
 * QUOTA_WEBHOOK_TIMEOUT_MS on the daemon's timers, with `allowed_mentions` naming exactly the
 * configured users and never a role or @everyone. No redirects are followed.
 */
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { QuotaFetch } from "./quota.ts";
import type { Timers } from "./types.ts";

export const QUOTA_WEBHOOK_TIMEOUT_MS = 5_000;
const MAX_FILE_BYTES = 4_096;
/** Discord's own hosts. A `.invalid` host can never resolve (RFC 2606): a test's fake URL. */
const HOSTS = new Set([
  "discord.com",
  "discordapp.com",
  "canary.discord.com",
  "ptb.discord.com",
]);
const WEBHOOK_URL =
  /^https:\/\/([a-z0-9.-]{1,253})\/api\/(?:v\d{1,2}\/)?webhooks\/(\d{1,25})\/([A-Za-z0-9_-]{1,200})$/u;

/** A webhook that could not be used. Its message is a fixed reason: never the URL. */
export class WebhookError extends Error {
  public readonly reason: string;
  /**
   * True when nothing can have been posted: a check that stopped the POST, or a definitive
   * HTTP answer to it. False once the POST was handed to fetch and no answer came (a timeout,
   * an abort, any network rejection): it may have posted (🌫 on #207).
   */
  public readonly definite: boolean;

  public constructor(reason: string, definite = true) {
    super(`quota webhook: ${reason}`);
    this.name = "WebhookError";
    this.reason = reason;
    this.definite = definite;
  }
}

export interface QuotaWebhook {
  /** The secret URL. Only ever passed to the POST. */
  url: string;
  /** What may be shown of it: `webhook:` and up to six digits of its id. */
  label: string;
}

/** `dir` and every directory above it, up to /. */
function upFrom(dir: string): string[] {
  const dirs: string[] = [];
  let at = dir;
  for (;;) {
    dirs.push(at);
    const up = dirname(at);
    if (up === at) return dirs;
    at = up;
  }
}

/** Whether `dir` or a directory above it holds a `.git`: a checkout's, or a linked worktree's file. */
function checkoutAbove(dir: string): boolean {
  return upFrom(dir).some((at) => existsSync(join(at, ".git")));
}

/** Test seams: what happens between the steps, to prove the checks hold across them. */
export interface ReadWebhookSeams {
  /** After the file is opened, before its resolved path is compared with it. */
  afterOpen?: () => void;
}

/** Reads and checks the webhook URL file. Throws WebhookError with a fixed reason. */
export function readWebhookUrl(
  file: string,
  uid: number = typeof process.getuid === "function" ? process.getuid() : -1,
  seams: ReadWebhookSeams = {},
): QuotaWebhook {
  if (checkoutAbove(dirname(file))) {
    throw new WebhookError("webhook URL file is inside a git checkout");
  }
  let fd: number;
  try {
    fd = openSync(
      file,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (error) {
    throw new WebhookError(
      (error as NodeJS.ErrnoException).code === "ELOOP"
        ? "webhook URL file is a symlink"
        : "no readable webhook URL file",
    );
  }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new WebhookError("webhook URL file is not a regular file");
    }
    if (stat.uid !== uid) {
      throw new WebhookError(
        "webhook URL file is not owned by the daemon's user",
      );
    }
    if ((stat.mode & 0o777) !== 0o600) {
      throw new WebhookError("webhook URL file is not mode 0600");
    }
    if (stat.size > MAX_FILE_BYTES) {
      throw new WebhookError("webhook URL file is too large");
    }
    seams.afterOpen?.();
    // Where the file really is: its resolved path must name the very file opened, and that
    // place is what is judged, so a symlinked directory can't carry it into a checkout.
    let real: string;
    try {
      real = realpathSync(file);
      const there = lstatSync(real);
      if (there.dev !== stat.dev || there.ino !== stat.ino) {
        throw new WebhookError("webhook URL file changed while it was checked");
      }
    } catch (error) {
      if (error instanceof WebhookError) throw error;
      throw new WebhookError("webhook URL file changed while it was checked");
    }
    if (checkoutAbove(dirname(real))) {
      throw new WebhookError("webhook URL file is inside a git checkout");
    }
    for (const dir of upFrom(dirname(real))) {
      let mode: number;
      let owner: number;
      try {
        const at = lstatSync(dir);
        mode = at.mode;
        owner = at.uid;
      } catch {
        throw new WebhookError("webhook URL file changed while it was checked");
      }
      if (owner !== uid && owner !== 0) {
        throw new WebhookError(
          "a directory above the webhook URL file is owned by another user",
        );
      }
      if ((mode & 0o022) !== 0 && (mode & 0o1000) === 0) {
        throw new WebhookError(
          "a directory above the webhook URL file is writable by group or others",
        );
      }
    }
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    text = buffer.subarray(0, length).toString("utf8").trim();
  } finally {
    closeSync(fd);
  }
  const match = WEBHOOK_URL.exec(text);
  const host = match?.[1];
  if (
    !match ||
    host === undefined ||
    !(HOSTS.has(host) || host.endsWith(".invalid"))
  ) {
    throw new WebhookError(
      "webhook URL file does not hold a Discord webhook URL",
    );
  }
  return {
    url: text,
    label: `webhook:${match[2]!.slice(0, 6)}`,
  };
}

const CHANNEL_ID = /^\d{1,25}$/u;

/**
 * The channel a webhook posts in, read from Discord (a GET of the webhook's own URL, which
 * needs no other credential) before anything is posted to it. Throws WebhookError: `binding
 * check HTTP <status>`, `binding check timed out`, `binding check failed`, or `binding check
 * reply unreadable`. The reply (which carries the webhook's token) is read for `channel_id`
 * alone and kept nowhere.
 */
export async function webhookChannel(options: {
  webhook: QuotaWebhook;
  fetch: QuotaFetch;
  timers: Timers;
  timeoutMs?: number;
}): Promise<string> {
  const controller = new AbortController();
  const timer = options.timers.setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? QUOTA_WEBHOOK_TIMEOUT_MS,
  );
  try {
    let response: Response;
    try {
      response = await options.fetch(options.webhook.url, {
        method: "GET",
        headers: { "User-Agent": "frond-ear-quota" },
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      throw new WebhookError(
        controller.signal.aborted
          ? "binding check timed out"
          : "binding check failed",
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new WebhookError(`binding check HTTP ${response.status}`);
    }
    let channel: unknown;
    try {
      channel = ((await response.json()) as { channel_id?: unknown })
        ?.channel_id;
    } catch {
      throw new WebhookError(
        controller.signal.aborted
          ? "binding check timed out"
          : "binding check reply unreadable",
      );
    }
    if (typeof channel !== "string" || !CHANNEL_ID.test(channel)) {
      throw new WebhookError("binding check reply unreadable");
    }
    return channel;
  } finally {
    options.timers.clearTimeout(timer);
  }
}

/** The name the post shows: within Discord's 80, and never a name Discord refuses. */
export function webhookUsername(ear: string): string | undefined {
  const name = `frond-ear quota · ${ear}`.slice(0, 80);
  return /discord|clyde/iu.test(name) ? undefined : name;
}

/**
 * One POST of one line to the webhook, waited for (`?wait=true`), so a 2xx means Discord made
 * the message. Throws WebhookError: `HTTP <status>` (definite: Discord answered, nothing was
 * posted), or `timed out` / `request failed` (not definite: the POST was handed to fetch and
 * may have posted). A 2xx whose reply can't then be read is taken as posted, with no message id.
 * Returns the message id and the channel Discord says it posted in, when it says.
 */
export async function postWebhook(options: {
  webhook: QuotaWebhook;
  content: string;
  users: readonly string[];
  username: string | undefined;
  fetch: QuotaFetch;
  timers: Timers;
  timeoutMs?: number;
}): Promise<{ channelId: string | undefined; messageId: string | undefined }> {
  const controller = new AbortController();
  const timer = options.timers.setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? QUOTA_WEBHOOK_TIMEOUT_MS,
  );
  try {
    let response: Response;
    try {
      response = await options.fetch(`${options.webhook.url}?wait=true`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "frond-ear-quota",
        },
        body: JSON.stringify({
          content: options.content,
          allowed_mentions: { parse: [], users: [...options.users] },
          ...(options.username !== undefined
            ? { username: options.username }
            : {}),
        }),
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      // Handed to fetch, and no answer: it may have posted, whatever the rejection says.
      throw new WebhookError(
        controller.signal.aborted ? "timed out" : "request failed",
        false,
      );
    }
    if (!response.ok) {
      // The body is Discord's, unread: nothing of it is kept or shown.
      await response.body?.cancel().catch(() => {});
      throw new WebhookError(`HTTP ${response.status}`);
    }
    const id = (v: unknown) =>
      typeof v === "string" && CHANNEL_ID.test(v) ? v : undefined;
    try {
      const body = (await response.json()) as {
        id?: unknown;
        channel_id?: unknown;
      };
      return { channelId: id(body?.channel_id), messageId: id(body?.id) };
    } catch {
      // Posted (2xx), but the answer can't be read; nothing to check it against.
      return { channelId: undefined, messageId: undefined };
    }
  } finally {
    options.timers.clearTimeout(timer);
  }
}
