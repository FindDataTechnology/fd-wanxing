#!/usr/bin/env node
// ── sandbox egress forwarder tests (wanxing-sandbox-execution-plane) ────────
//
// 这一组测试问的是：沙箱里的客户端**不设任何 proxy 环境变量**时，还能不能
// 按策略出网。做法是"hostAliases 钉住 + 边车转发"，所以这里验证的是边车本身：
//   1. 能从真实 ClientHello 里取出 SNI（TLS 客户端不告诉我们目的地）；
//   2. 明文 HTTP 能从 Host 头取目的地；
//   3. 能带着本租约凭证向集中代理发 CONNECT，并把字节双向桥接；
//   4. 代理说不行（403）时必须掐断，不能"静默直连"。
//
//   node --test scripts/test-sandbox-egress-forward.mjs

import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";
import { test } from "node:test";

const {
  parseClientHelloSni,
  parseHttpHost,
  parseListenPorts,
  createForwarder,
} = await import("../services/sandbox-egress/forward.js");

// 抓一段真实 ClientHello：让 tls.connect 连到一个只收不回的 TCP 服务。
async function captureClientHello(servername) {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer((sock) => {
      sock.once("data", (chunk) => {
        sock.destroy();
        srv.close();
        resolve(Buffer.from(chunk));
      });
    });
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      const c = tls.connect({ host: "127.0.0.1", port, servername, rejectUnauthorized: false });
      c.on("error", () => {});
      setTimeout(() => { try { c.destroy(); } catch {} }, 2000);
    });
  });
}

test("forwarder: 从真实 TLS ClientHello 取 SNI", async () => {
  const hello = await captureClientHello("api.openai.com");
  assert.equal(parseClientHelloSni(hello), "api.openai.com");
  // 非 TLS 首字节 → 必须取不到（调用方据此 fail-closed）
  assert.equal(parseClientHelloSni(Buffer.from("GET / HTTP/1.1\r\n")), null);
});

test("forwarder: 明文 HTTP 从 Host 头取目的地（含端口）", () => {
  const a = parseHttpHost(Buffer.from("GET /v1/models HTTP/1.1\r\nHost: api.openai.com\r\n\r\n"));
  assert.deepEqual(a, { host: "api.openai.com", port: 80 });
  const b = parseHttpHost(Buffer.from("GET / HTTP/1.1\r\nHost: Example.COM:8443\r\n\r\n"));
  assert.deepEqual(b, { host: "example.com", port: 8443 });
  assert.equal(parseHttpHost(Buffer.from("GET / HTTP/1.1\r\n\r\n")), null);
});

test("forwarder: 端口解析容错", () => {
  assert.deepEqual(parseListenPorts("443,80"), [443, 80]);
  assert.deepEqual(parseListenPorts(""), [443, 80]);
  assert.deepEqual(parseListenPorts("abc,0,-1,443"), [443]);
});

test("forwarder: 带着租约凭证向代理发 CONNECT，并双向桥接", async () => {
  const seen = [];
  // 假集中代理：收 CONNECT、回 200、然后把流桥到"上游回声"
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, "127.0.0.1", r));
  const echoPort = echo.address().port;
  const proxy = net.createServer((sock) => {
    let buf = "";
    sock.on("data", function onData(chunk) {
      buf += chunk.toString("latin1");
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      sock.removeListener("data", onData);
      const head = buf.slice(0, idx);
      seen.push(head);
      const target = /^CONNECT ([^\s]+)/.exec(head)?.[1] ?? "";
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const up = net.connect(echoPort, "127.0.0.1", () => {
        const rest = buf.slice(idx + 4);
        if (rest) up.write(Buffer.from(rest, "latin1"));
        sock.pipe(up);
        up.pipe(sock);
      });
      up.on("error", () => sock.destroy());
      sock.on("error", () => up.destroy());
      void target;
    });
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const proxyPort = proxy.address().port;

  const fwd = createForwarder({
    leaseId: "01LEASE-TEST",
    proxy: `127.0.0.1:${proxyPort}`,
    listenPorts: [0],
  });
  const servers = await fwd.listen();
  const fwdPort = servers[0].address().port;

  // 客户端：一句明文 HTTP，Host 是白名单里的域名；payload 应原样到达上游
  const reply = await new Promise((resolve) => {
    const c = net.connect(fwdPort, "127.0.0.1", () => {
      c.write("GET /health HTTP/1.1\r\nHost: api.openai.com\r\nConnection: close\r\n\r\n");
    });
    let got = "";
    c.on("data", (d) => { got += d.toString("latin1"); });
    c.on("close", () => resolve(got));
    c.on("error", () => resolve(got));
    setTimeout(() => { c.destroy(); }, 3000);
  });
  fwd.close();
  proxy.close();
  echo.close();

  assert.equal(seen.length, 1, "代理应收到一次 CONNECT");
  assert.match(seen[0], /^CONNECT api\.openai\.com:80/);
  assert.match(seen[0], /Proxy-Authorization: Bearer 01LEASE-TEST/);
  // 桥接成立：客户端发出的请求字节经代理"回声"回来了
  assert.match(reply, /GET \/health HTTP\/1\.1/);
});

test("forwarder: 代理拒绝（403）时掐断连接，不给静默直连", async () => {
  const proxy = net.createServer((sock) => {
    sock.once("data", () => {
      sock.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    });
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const fwd = createForwarder({ leaseId: "L1", proxy: `127.0.0.1:${proxy.address().port}`, listenPorts: [0] });
  const servers = await fwd.listen();
  const fwdPort = servers[0].address().port;
  const closed = await new Promise((resolve) => {
    const c = net.connect(fwdPort, "127.0.0.1", () => {
      c.write("GET / HTTP/1.1\r\nHost: evil.example\r\n\r\n");
    });
    let data = "";
    c.on("data", (d) => { data += d.toString("latin1"); });
    c.on("close", () => resolve(data));
    c.on("error", () => resolve(data));
    setTimeout(() => { c.destroy(); resolve(data); }, 3000);
  });
  fwd.close();
  proxy.close();
  assert.equal(closed, "", "403 后客户端不应收到任何上游数据");
});

test("forwarder: 拿不到 SNI 的 443 连接直接拒绝", async () => {
  const proxy = net.createServer(() => assert.fail("不应该有流量到代理"));
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const fwd = createForwarder({ leaseId: "L2", proxy: `127.0.0.1:${proxy.address().port}`, listenPorts: [0] });
  const servers = await fwd.listen();
  const fwdPort = servers[0].address().port;
  const result = await new Promise((resolve) => {
    const c = net.connect(fwdPort, "127.0.0.1", () => c.write(Buffer.from([0x00, 0x01, 0x02, 0x03])));
    c.on("close", () => resolve("closed"));
    c.on("error", () => resolve("closed"));
    setTimeout(() => { c.destroy(); resolve("timeout"); }, 3000);
  });
  fwd.close();
  proxy.close();
  assert.equal(result, "closed");
});
