import { createConnection, createServer } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";

function canListen(port: number, host?: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolvePromise(false));
    server.listen({ port, exclusive: true, ...(host !== undefined ? { host } : {}) }, () => {
      server.close(() => resolvePromise(true));
    });
  });
}

/**
 * True when nothing listens on the port (milestone 6 design 7.3): a listener binds and closes on
 * `127.0.0.1` and on the unspecified address.
 */
export async function isPortFree(port: number): Promise<boolean> {
  if (!(await canListen(port, "127.0.0.1"))) return false;
  return canListen(port);
}

/** True when a TCP connection to `host:port` is accepted within `timeoutMs`. */
export function accepts(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let done = false;
    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolvePromise(value);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** The non-internal IPv4 addresses of this machine. */
export function externalIpv4(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string[] {
  const out: string[] = [];
  for (const list of Object.values(interfaces)) {
    for (const info of list ?? []) {
      // Node 18.0-18.3 reported the family as a number.
      const family = info.family as string | number;
      if (!info.internal && (family === "IPv4" || family === 4)) out.push(info.address);
    }
  }
  return out;
}

/**
 * The loopback check (milestone 6 design 7.3, step 6): tries a connection to the port on every
 * non-internal IPv4 address of the machine. `checked` is empty when the machine has none (the
 * check is skipped); `answered` names the first address where something accepted it, which means
 * the app listens beyond loopback. A TCP connection is enough: an app that accepts one there is
 * reachable from the network whatever protocol it speaks.
 */
export async function answersOnOtherAddress(
  port: number,
  options: { addresses?: string[]; timeoutMs?: number } = {},
): Promise<{ checked: string[]; answered?: string }> {
  const checked = options.addresses ?? externalIpv4();
  for (const address of checked) {
    if (await accepts(address, port, options.timeoutMs)) return { checked, answered: address };
  }
  return { checked };
}
