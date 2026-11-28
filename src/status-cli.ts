// `frond-ear status`: the daemon's status as JSON, as a CLI client of its `status` request.
import { request as daemonRequest, type CliRequest } from "./client.ts";

export interface StatusIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  env: NodeJS.ProcessEnv;
  /** One exchange with the daemon; the real client by default. */
  request?: (message: CliRequest) => Promise<{ ok: boolean; text: string }>;
}

export async function runStatus(
  _argv: string[],
  io: StatusIo,
): Promise<number> {
  const ask =
    io.request ?? ((message: CliRequest) => daemonRequest(message, io.env));
  const result = await ask({ type: "status" });
  io.stdout.write(`${result.text}\n`);
  return 0;
}
