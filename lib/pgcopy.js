// Minimal PostgreSQL COPY FROM STDIN helper on top of `pg` (no pg-copy-streams dependency).
//
// pg 8.x 的 Client 内置 copy 处理器在「无 active query」时会对 copyInResponse 抛错；
// 这里挂一个全 no-op 的假 activeQuery 吞掉内置分发。COPY 数据/收尾由本模块监听
// connection 的专用事件（copyInResponse / commandComplete / readyForQuery /
// errorMessage）驱动——注意 pg 协议消息对象只带 `.name`/`.text`，不带 `.code`。
'use strict';

function cstr(s) { return Buffer.from(s + '\0'); }

function writeQuery(con, text) {
  const payload = cstr(text);
  const msg = Buffer.alloc(1 + 4 + payload.length);
  msg[0] = 0x51; // 'Q' query
  msg.writeInt32BE(4 + payload.length, 1);
  payload.copy(msg, 5);
  con.stream.write(msg);
}

function writeCopyData(con, chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  const msg = Buffer.alloc(1 + 4 + buf.length);
  msg[0] = 0x64; // 'd' CopyData
  msg.writeInt32BE(4 + buf.length, 1);
  buf.copy(msg, 5);
  con.stream.write(msg);
}

function writeCopyDone(con) {
  const msg = Buffer.alloc(5);
  msg[0] = 0x63; // 'c' CopyDone
  msg.writeInt32BE(4, 1);
  con.stream.write(msg);
}

function errMessage(msg) {
  return msg && msg.message ? msg.message : 'server error';
}

/**
 * copyIn(client, qualifiedTable, columns, sourceStream) -> Promise<number> rows loaded.
 * sourceStream: Readable emitting PostgreSQL text-format COPY rows (backslash escapes, \N NULL).
 */
export function copyIn(client, qualifiedTable, columns, sourceStream) {
  return new Promise((resolve, reject) => {
    const con = client.connection;
    let settled = false;
    let rowCount = 0;
    let copyInReceived = false;
    let ended = false;
    const pending = [];

    // 全 no-op 假 activeQuery：阻止 Client 内置 copy/complete 处理器抛错。
    const noop = () => {};
    client._activeQuery = {
      name: null,
      text: '',
      handleCopyInResponse: noop,
      handleCopyData: noop,
      handleCommandComplete: noop,
      handleReadyForQuery: noop,
      handleError: noop,
      handleRowDescription: noop,
      handleDataRow: noop,
      handleEmptyQuery: noop,
      handleParseComplete: noop,
      handlePortalSuspended: noop,
    };

    const cleanup = () => {
      con.removeListener('copyInResponse', onCopyIn);
      con.removeListener('commandComplete', onCommandComplete);
      con.removeListener('readyForQuery', onReady);
      con.removeListener('errorMessage', onError);
      sourceStream.removeListener('data', onData);
      sourceStream.removeListener('end', onEnd);
      sourceStream.removeListener('error', onError);
    };
    const fail = (e) => { if (!settled) { settled = true; cleanup(); reject(e); } };

    function onData(chunk) {
      if (!copyInReceived) { pending.push(chunk); return; }
      try { writeCopyData(con, chunk); } catch (e) { fail(e); }
    }
    function onEnd() {
      ended = true;
      if (!copyInReceived) return;
      try { writeCopyDone(con); } catch (e) { fail(e); }
    }
    function onCopyIn() {
      copyInReceived = true;
      for (const chunk of pending) { try { writeCopyData(con, chunk); } catch (e) { fail(e); return; } }
      pending.length = 0;
      if (ended) { try { writeCopyDone(con); } catch (e) { fail(e); } }
    }
    function onCommandComplete(msg) {
      const tag = msg.text || (msg.command || '');
      const m = /COPY\s+(\d+)/.exec(tag);
      if (m) rowCount = parseInt(m[1], 10);
    }
    function onReady() { if (!settled) { settled = true; cleanup(); resolve(rowCount); } }
    function onError(msg) { fail(new Error(errMessage(msg))); }

    // 先挂源流监听（保持 paused 直到 data 监听存在），再发 COPY 查询。
    sourceStream.on('data', onData);
    sourceStream.on('end', onEnd);
    sourceStream.on('error', onError);
    con.on('copyInResponse', onCopyIn);
    con.on('commandComplete', onCommandComplete);
    con.on('readyForQuery', onReady);
    con.on('errorMessage', onError);

    const cols = columns.map((c) => `"${c}"`).join(', ');
    writeQuery(con, `COPY ${qualifiedTable} (${cols}) FROM STDIN WITH (FORMAT text)`);
  });
}
