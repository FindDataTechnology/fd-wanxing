// Minimal PostgreSQL COPY FROM STDIN helper on top of `pg` (no pg-copy-streams dependency).
//
// pg 8.x 的 Client 内置 copy 处理器在「无 active query」时会对 CopyInResponse
// 直接抛错；这里挂一个全 no-op 的假 activeQuery 吞掉内置分发，COPY 数据/收尾
// 完全由本模块的裸协议消息驱动（与平台 import 桥同纪律）。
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
  const msg = Buffer.alloc(1 + 4 + chunk.length);
  msg[0] = 0x64; // 'd' CopyData
  msg.writeInt32BE(4 + chunk.length, 1);
  chunk.copy(msg, 5);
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

    const cleanup = () => con.removeListener('message', onMsg);
    const fail = (e) => { if (!settled) { settled = true; cleanup(); reject(e); } };

    const onMsg = (msg) => {
      if (msg.code === 'G') { // CopyInResponse
        sourceStream.on('data', (chunk) => { try { writeCopyData(con, chunk); } catch (e) { fail(e); } });
        sourceStream.on('end', () => { try { writeCopyDone(con); } catch (e) { fail(e); } });
        sourceStream.on('error', fail);
      } else if (msg.code === 'C') { // CommandComplete
        const tag = msg.text || (msg.command || '');
        const m = /COPY\s+(\d+)/.exec(tag);
        if (m) rowCount = parseInt(m[1], 10);
      } else if (msg.code === 'Z') { // ReadyForQuery
        if (!settled) { settled = true; cleanup(); resolve(rowCount); }
      } else if (msg.code === 'E') {
        fail(new Error(errMessage(msg)));
      }
    };

    con.on('message', onMsg);
    const cols = columns.map((c) => `"${c}"`).join(', ');
    writeQuery(con, `COPY ${qualifiedTable} (${cols}) FROM STDIN WITH (FORMAT text)`);
  });
}
