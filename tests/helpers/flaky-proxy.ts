/**
 * Proxy TCP de teste, posto entre um processo e o Postgres ou o RabbitMQ, para
 * quebrar a rede de propósito, sem toxiproxy nem container a mais:
 *
 * - `cut()`: derruba as conexões abertas com RST e recusa as novas até
 *   `heal()`. É o banco ou o broker reiniciando, ou um failover;
 * - `pause()`: para de entregar, nos dois sentidos, sem fechar nada: os bytes
 *   ficam guardados e saem no `resume()`. É a partição, o processo congelado:
 *   do outro lado ninguém percebe nada, só o silêncio — e depois tudo chega
 *   atrasado de uma vez.
 */

import net from "node:net";

type Pair = { client: net.Socket; upstream: net.Socket };
type Held = { to: net.Socket; data: Buffer };

export type FlakyProxy = {
  port: number;
  /** A mesma URL, apontando para o proxy. */
  route: (url: string) => string;
  cut: () => void;
  heal: () => void;
  pause: () => void;
  resume: () => void;
  /** Conexões que passaram pelo proxy desde que ele subiu. */
  connections: () => number;
  close: () => Promise<void>;
};

export async function startFlakyProxy(target: { host: string; port: number }): Promise<FlakyProxy> {
  const pairs = new Set<Pair>();
  let held: Held[] = [];
  let state: "up" | "down" | "paused" = "up";
  let total = 0;

  const forward = (to: net.Socket, data: Buffer) => {
    if (state === "paused") held.push({ to, data });
    else if (!to.destroyed) to.write(data);
  };

  const server = net.createServer((client) => {
    if (state === "down") {
      client.resetAndDestroy();
      return;
    }
    total += 1;
    const upstream = net.connect(target.port, target.host);
    const pair = { client, upstream };
    pairs.add(pair);
    const drop = () => {
      pairs.delete(pair);
      if (!client.destroyed) client.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    client.on("data", (data: Buffer) => forward(upstream, data));
    upstream.on("data", (data: Buffer) => forward(client, data));
    client.on("close", drop);
    upstream.on("close", drop);
    client.on("error", drop);
    upstream.on("error", drop);
  });

  const cut = () => {
    state = "down";
    held = [];
    for (const { client, upstream } of pairs) {
      client.resetAndDestroy();
      upstream.resetAndDestroy();
    }
    pairs.clear();
  };

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;

  return {
    port,
    route(url) {
      const parsed = new URL(url);
      parsed.hostname = "127.0.0.1";
      parsed.port = String(port);
      return parsed.toString();
    },
    cut,
    heal() {
      state = "up";
    },
    pause() {
      state = "paused";
    },
    resume() {
      state = "up";
      const pending = held;
      held = [];
      for (const { to, data } of pending) if (!to.destroyed) to.write(data);
    },
    connections: () => total,
    async close() {
      cut();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Host e porta de uma URL de conexão (postgres://, amqp://). */
export function endpointOf(url: string, defaultPort: number): { host: string; port: number } {
  const parsed = new URL(url);
  return { host: parsed.hostname, port: parsed.port ? Number(parsed.port) : defaultPort };
}
