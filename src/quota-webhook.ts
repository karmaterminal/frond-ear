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
 * refused and the bot posts instead.
 *
 * One POST per line, bounded by QUOTA_WEBHOOK_TIMEOUT_MS on the daemon's timers, with
 * `allowed_mentions` naming exactly the configured users and never a role or @everyone. No
 * redirects are followed.
 */
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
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

  public constructor(reason: string) {
    super(`quota webhook: ${reason}`);
    this.name = "WebhookError";
    this.reason = reason;
  }
}

export interface QuotaWebhook {
  /** The secret URL. Only ever passed to the POST. */
  url: string;
  /** What may be shown of it: `webhook:` and up to six digits of its id. */
  label: string;
}

/** The first directory at or above `dir` that holds a `.git`, if any. */
function checkoutAbove(dir: string): boolean {
  let at = dir;
  for (;;) {
    if (existsSync(join(at, ".git"))) return true;
    const up = dirname(at);
    if (up === at) return false;
    at = up;
  }
}

/** Reads and checks the webhook URL file. Throws WebhookError with a fixed reason. */
export function readWebhookUrl(
  file: string,
  uid: number = typeof process.getuid === "function" ? process.getuid() : -1,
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
  return { url: text, label: `webhook:${match[2]!.slice(0, 6)}` };
}

/** The name the post shows: within Discord's 80, and never a name Discord refuses. */
export function webhookUsername(ear: string): string | undefined {
  const name = `frond-ear quota · ${ear}`.slice(0, 80);
  return /discord|clyde/iu.test(name) ? undefined : name;
}

/**
 * One POST of one line to the webhook, waited for (`?wait=true`), so a 2xx means Discord made
 * the message. Throws WebhookError: `HTTP <status>`, `timed out` or `request failed`.
 * Returns the channel Discord says it posted in, when it says.
 */
export async function postWebhook(options: {
  webhook: QuotaWebhook;
  content: string;
  users: readonly string[];
  username: string | undefined;
  fetch: QuotaFetch;
  timers: Timers;
  timeoutMs?: number;
}): Promise<{ channelId: string | undefined }> {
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
      throw new WebhookError(
        controller.signal.aborted ? "timed out" : "request failed",
      );
    }
    if (!response.ok) {
      // The body is Discord's, unread: nothing of it is kept or shown.
      await response.body?.cancel().catch(() => {});
      throw new WebhookError(`HTTP ${response.status}`);
    }
    let channelId: string | undefined;
    try {
      const body = (await response.json()) as { channel_id?: unknown };
      channelId =
        typeof body?.channel_id === "string" ? body.channel_id : undefined;
    } catch {
      // Posted (2xx), but the answer can't be read; nothing to check it against.
      channelId = undefined;
    }
    return { channelId };
  } finally {
    options.timers.clearTimeout(timer);
  }
}
