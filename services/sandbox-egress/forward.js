// 沙箱内的 egress 转发边车（pinned forwarding sidecar）。
//
// 为什么需要它：Node 内置 fetch/undici 完全忽略 HTTP_PROXY，Go/Python 各自为政，
// 想让"沙箱里的 agent 能上网且只能按策略上网"靠环境变量是不可能做全的。
// 这里的做法是"钉住目的地 + 强制转发"：
//   - 控制器把 egress 白名单里的域名写进 pod 的 hostAliases（全部指向 127.0.0.1）；
//   - 本边车在 pod 网络命名空间里监听 127.0.0.1:443 / :80；
//   - 沙箱内任何客户端（TLS 看 SNI，明文 HTTP 看 Host）连过来，都被这里接住，
//     再以 CONNECT 方式经"集中 egress 代理 + 本租约凭证"出网；
//   - 非白名单域名不写 hostAliases，DNS 解析到公网 IP 后由 NetworkPolicy 直接丢弃。
//
// 于是"能不能出网"这件事不依赖客户端是否支持代理，而由「hostAliases 钉住 +
// NetworkPolicy 只放 egress-proxy」两条硬约束保证；策略与审计仍然只有一份，
// 在集中代理 (services/sandbox-egress/server.js) 里。
//
// 不做 TLS MITM：只做 SNI 取目的地，字节原样桥接，客户端看到的仍是真实证书。

import net from "node:net";
import dns from "node:dns";

const LEASE_ENV = "WANXING_SANDBOX_LEASE_ID";
const PROXY_ENV = "WANXING_EGRESS_PROXY";
const PORTS_ENV = "WANXING_EGRESS_FORWARD_PORTS";

export function parseListenPorts(raw) {
  const list = String(raw ?? "443,80")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
  return list.length ? list : [443, 80];
}

// 从 TLS ClientHello 里取 SNI。只读第一段 record 里的 handshake，够用且不缓冲整包。
// 解析不出就返回 null（调用方 fail-closed）。
export function parseClientHelloSni(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 6) return null;
  // TLS record: type(1)=0x16 handshake, version(2), length(2)
  if (buf[0] !== 0x16) return null;
  const recLen = buf.readUInt16BE(3);
  const recEnd = Math.min(buf.length, 5 + recLen);
  let p = 5;
  if (p + 4 > recEnd) return null;
  // handshake: type(1)=0x01 client_hello, length(3)
  if (buf[p] !== 0x01) return null;
  const hsLen = buf.readUIntBE(p + 1, 3);
  const hsEnd = Math.min(recEnd, p + 4 + hsLen);
  p += 4;
  // client_version(2)
  if (p + 2 + 32 > hsEnd) return null;
  p += 2 + 32; // legacy_version + random
  if (p >= hsEnd) return null;
  const sidLen = buf[p];
  p += 1 + sidLen;
  if (p + 2 > hsEnd) return null;
  const csLen = buf.readUInt16BE(p);
  p += 2 + csLen;
  if (p >= hsEnd) return null;
  const compLen = buf[p];
  p += 1 + compLen;
  if (p + 2 > hsEnd) return null;
  const extTotal = buf.readUInt16BE(p);
  p += 2;
  const extEnd = Math.min(hsEnd, p + extTotal);
  while (p + 4 <= extEnd) {
    const type = buf.readUInt16BE(p);
    const len = buf.readUInt16BE(p + 2);
    const body = p + 4;
    if (body + len > extEnd) break;
    if (type === 0x0000) {
      // server_name list
      let q = body + 2;
      const listEnd = body + len;
      while (q + 3 <= listEnd) {
        const nameType = buf[q];
        const nameLen = buf.readUInt16BE(q + 1);
        q += 3;
        if (q + nameLen > listEnd) break;
        if (nameType === 0) return buf.toString("ascii", q, q + nameLen).toLowerCase();
        q += nameLen;
      }
      return null;
    }
    p = body + len;
  }
  return null;
}

// 明文 HTTP：只读头部，取 Host（可能带端口）。
export function parseHttpHost(buf) {
  const head = buf.toString("latin1");
  const idx = head.indexOf("\r\n");
  if (idx < 0) return null;
  const m = /(?:^|\r\n)host:[ \t]*([^\r\n]+)/i.exec(head.slice(0, idx + 400));
  if (!m) return null;
  const raw = m[1].trim();
  const portMatch = /^([^:]+):(\d+)$/.exec(raw);
  if (portMatch) return { host: portMatch[1].toLowerCase(), port: Number(portMatch[2]) };
  return { host: raw.toLowerCase(), port: 80 };
}

function readPeek(socket, bytes = 4096, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      socket.removeListener("data", onData);
      socket.removeListener("error", onErr);
      socket.removeListener("close", onErr);
      socket.pause();
      resolve(v);
    };
    const onData = (chunk) => finish(chunk);
    const onErr = () => finish(null);
    socket.once("data", onData);
    socket.once("error", onErr);
    socket.once("close", onErr);
    const timer = setTimeout(() => finish(null), timeoutMs);
    if (timer.unref) timer.unref();
    socket._wxPeekTimer = timer;
  }).then((chunk) => {
    if (socket._wxPeekTimer) {
      clearTimeout(socket._wxPeekTimer);
      delete socket._wxPeekTimer;
    }
    return chunk ? Buffer.from(chunk) : null;
  });
}

export function createForwarder({
  leaseId,
  proxy,
  listenPorts = [443, 80],
  host = "127.0.0.1",
  log = () => {},
  proxyAuthHeader = null,
} = {}) {
  if (!leaseId) throw new Error("forwarder: leaseId required");
  if (!proxy) throw new Error("forwarder: proxy required");
  const [proxyHost, proxyPortRaw] = String(proxy).replace(/^https?:\/\//, "").split(":");
  const proxyPort = Number(proxyPortRaw || 3128);
  const auth = proxyAuthHeader || `Bearer ${leaseId}`;

  function tunnel(client, target, port) {
    const up = net.connect({ host: proxyHost, port: proxyPort });
    let settled = false;
    const fail = (why) => {
      if (settled) return;
      settled = true;
      log(`egress deny tunnel ${target}:${port}: ${why}`);
      client.destroy();
      up.destroy();
    };
    up.on("connect", () => {
      up.write(`CONNECT ${target}:${port} HTTP/1.1\r\nHost: ${target}:${port}\r\nProxy-Authorization: ${auth}\r\n\r\n`);
    });
    let buf = Buffer.alloc(0);
    up.on("data", (chunk) => {
      if (settled) return;
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) {
        if (buf.length > 8192) fail("proxy header too large");
        return;
      }
      const head = buf.toString("latin1", 0, idx);
      const status = Number((/^HTTP\/1\.[01] (\d{3})/.exec(head) ?? [])[1]);
      if (status !== 200) {
        settled = true;
        log(`egress deny ${target}:${port}: proxy ${status || "?"}`);
        client.destroy();
        up.destroy();
        return;
      }
      settled = true;
      up.removeAllListeners("data");
      const rest = buf.subarray(idx + 4);
      // 之前 peek 到的首包字节要补回给上游
      if (client._wxPeeked) up.write(client._wxPeeked);
      if (rest.length) client.unshift(rest);
      client.pipe(up);
      up.pipe(client);
      client.resume();
      log(`egress allow ${target}:${port}`);
    });
    up.on("error", (err) => fail(err.code || err.message));
    client.on("error", () => up.destroy());
    client.on("close", () => up.destroy());
    up.on("close", () => {
      if (!settled) fail("proxy closed");
      else client.destroy();
    });
  }

  async function onConn(socket, listenPort) {
    const peeked = await readPeek(socket);
    if (!peeked || !peeked.length) {
      socket.destroy();
      return;
    }
    socket._wxPeeked = peeked;
    if (listenPort === 443 || peeked[0] === 0x16) {
      const sni = parseClientHelloSni(peeked);
      if (!sni) {
        log(`egress deny: no SNI on :${listenPort}`);
        socket.destroy();
        return;
      }
      tunnel(socket, sni, 443);
      return;
    }
    const parsed = parseHttpHost(peeked);
    if (!parsed) {
      log("egress deny: no Host header");
      socket.destroy();
      return;
    }
    tunnel(socket, parsed.host, parsed.port || 80);
  }

  const servers = [];
  function listen() {
    return Promise.all(
      listenPorts.map(
        (port) =>
          new Promise((resolve, reject) => {
            const srv = net.createServer((s) => onConn(s, port));
            srv.on("error", reject);
            srv.listen(port, host, () => {
              log(`sandbox egress forwarder listening on ${host}:${port} -> proxy ${proxyHost}:${proxyPort} (lease ${leaseId})`);
              resolve(srv);
            });
            servers.push(srv);
          }),
      ),
    );
  }
  function close() {
    for (const s of servers) s.close();
  }
  return { listen, close, servers };
}

// dns 只用于测试里解析 host 占位，生产路径不解析 DNS（目的地由 SNI/Host 给出）。
export const _internals = { dns };

const isMain = process.argv[1] && /sandbox-egress\/forward\.js$/.test(process.argv[1]);
if (isMain) {
  const leaseId = process.env[LEASE_ENV];
  const proxy = process.env[PROXY_ENV];
  const ports = parseListenPorts(process.env[PORTS_ENV]);
  const log = (msg) => console.log(`[sandbox-egress-forward] ${msg}`);
  if (!leaseId || !proxy) {
    console.error(`[sandbox-egress-forward] ${LEASE_ENV} / ${PROXY_ENV} required — refusing to start (fail-closed)`);
    process.exit(1);
  }
  const fwd = createForwarder({ leaseId, proxy, listenPorts: ports, log });
  fwd.listen().catch((err) => {
    console.error(`[sandbox-egress-forward] listen failed: ${err.message}`);
    process.exit(1);
  });
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      fwd.close();
      process.exit(0);
    });
  }
}
