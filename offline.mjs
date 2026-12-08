/**
 * Test setup file: a connection or name lookup no double answers fails the test instead of reaching the network.
 * Loopback and Unix sockets stay open. MSW with onUnhandledRequest: "error" (landmines' strict-msw) answers HTTP on
 * top of this; this catches what MSW never sees: raw sockets, TLS and DNS.
 *
 * @cc [label:security] offline-suite
 * Every TCP and TLS connection in the test process passes net.Socket.prototype.connect, and every lookup*, resolve*
 * and reverse function on dns and dns.promises, named ESM imports included, passes the guard. Only lookup* lets a
 * loopback name through; resolve* and reverse always query a DNS server, so they always refuse. A dns.Resolver
 * instance and child processes are not covered; double them at their boundary.
 */
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const LOCAL = new Set(["localhost", "127.0.0.1", "::1"]);

function refuse(what) {
  throw new Error(
    `a test reached for the network: ${what}; answer it with a double at the boundary (MSW for HTTP)`,
  );
}

/** The host a connect call dials, or null for a Unix socket path. */
function host(args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  if (typeof first === "object" && first !== null)
    return first.path ? null : (first.host ?? "localhost");
  if (typeof first === "string" && !/^\d+$/.test(first)) return null;
  return typeof second === "string" ? second : "localhost";
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const target = host(args);
  if (target !== null && !LOCAL.has(target)) refuse(`connect ${target}`);
  return connect.apply(this, args);
};

for (const api of [dns, dns.promises]) {
  for (const name of Object.keys(api).filter((key) => /^(lookup|resolve|reverse)/.test(key))) {
    const real = api[name];
    const hostsFile = name.startsWith("lookup");
    api[name] = function guardedDns(hostname, ...rest) {
      if (!hostsFile || !LOCAL.has(hostname)) refuse(`${name} ${hostname}`);
      return real.call(this, hostname, ...rest);
    };
  }
}
syncBuiltinESMExports();
