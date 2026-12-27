import net from 'net';
import type { AddressInfo, Socket } from 'net';
import { getEventListeners, once } from 'events';
import { expect } from 'chai';
import ClientModule from '../../dist/src/adb/client.js';
import ParserModule from '../../dist/src/adb/parser.js';
import Protocol from '../../dist/src/adb/protocol.js';

const Client = ClientModule.default;
const Parser = ParserModule.default;
const { DATA, DONE, FAIL, OKAY, RECV, STAT } = Protocol.default ?? Protocol;

const CHUNK = 65536;
const CHUNKS = 800; // 50 MB, a lot more than the sockets can hold

const packet = (id: string, payload: Buffer) => {
  const head = Buffer.alloc(8);
  head.write(id, 0);
  head.writeUInt32LE(payload.length, 4);
  return Buffer.concat([head, payload]);
};
const done = Buffer.concat([Buffer.from(DONE), Buffer.alloc(4)]);

// Real sockets, because this is about how much of the file they hold.
describe('Pull with a slow consumer', function () {
  let server: net.Server;
  let client: InstanceType<typeof Client>;
  let socket: Socket;
  let clientErrors: Error[];
  // Bytes of the file the device could send
  let sent: number;
  // What the device sends for a RECV
  let send: () => void;
  let answerSync: boolean;
  let syncRequested: () => void;

  // Sends the file as fast as the socket takes it, then `tail`.
  const sendFile = (chunks: number, tail: Buffer = done) => {
    let i = 0;
    const next = () => {
      while (i < chunks) {
        const ok = socket.write(packet(DATA, Buffer.alloc(CHUNK, i++ & 0xff)));
        sent += CHUNK;
        if (!ok) {
          socket.once('drain', next);
          return;
        }
      }
      socket.write(tail);
    };
    next();
  };

  beforeEach(async function () {
    sent = 0;
    answerSync = true;
    clientErrors = [];
    syncRequested = () => undefined;
    // Never closes its side by itself.
    server = net.createServer({ allowHalfOpen: true }, (s) => {
      socket = s;
      s.on('error', () => undefined);
      s.on('data', (data) => {
        const request = data.toString('latin1');
        if (request.includes(RECV)) {
          send();
        } else if (request.startsWith(STAT)) {
          s.write(Buffer.concat([Buffer.from(STAT), Buffer.from([0xa4, 0x81, 0, 0, 7, 0, 0, 0, 0, 0, 0, 0])]));
        } else if (request.includes('sync:') && !answerSync) {
          syncRequested();
        } else {
          s.write(OKAY);
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    client = new Client({ host: '127.0.0.1', port: (server.address() as AddressInfo).port });
    client.on('error', (err) => clientErrors.push(err));
  });
  afterEach(function () {
    socket?.destroy();
    server.close();
    expect(clientErrors).to.eql([]);
  });

  const soon = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
  // Waits until the device can't send any more.
  const paused = async () => {
    let before = -1;
    while (sent === 0 || sent !== before) {
      before = sent;
      await soon(100);
    }
    expect(sent).to.be.below((CHUNK * CHUNKS) / 2);
  };
  // After an end() the client would still accept data; only a closed socket
  // refuses it.
  const socketClosed = () =>
    new Promise<void>((resolve) => {
      const timer = setInterval(() => socket.write('x'), 10);
      socket.once('close', () => {
        clearInterval(timer);
        resolve();
      });
    });
  const pull = async (options?: { signal?: AbortSignal }) => {
    const transfer = await client.getDevice('a').pull('/foo', options);
    const events: string[] = [];
    transfer.on('error', (err) => events.push(err.name));
    transfer.on('end', () => events.push('end'));
    transfer.on('close', () => events.push('close'));
    return { transfer, events };
  };

  it('should stop reading from the device while nobody reads, then deliver the whole file', async function () {
    send = () => sendFile(CHUNKS);
    const { transfer, events } = await pull();
    await paused();
    expect(transfer.stats.bytesTransferred).to.be.at.most(4 * CHUNK);
    let length = 0;
    let wrong = 0;
    for await (const chunk of transfer) {
      for (const byte of [0, chunk.length - 1]) {
        wrong += chunk[byte] === (Math.floor((length + byte) / CHUNK) & 0xff) ? 0 : 1;
      }
      length += chunk.length;
    }
    expect(length).to.equal(CHUNK * CHUNKS);
    expect(wrong).to.equal(0);
    expect(transfer.stats.bytesTransferred).to.equal(length);
    await soon();
    expect(events).to.eql(['end', 'close']);
  });
  for (const chunks of [0, 1]) {
    it(`should read a file of ${chunks} chunks to its end although nobody reads it`, async function () {
      send = () => sendFile(chunks);
      const { transfer, events } = await pull();
      while (!transfer.writableEnded) {
        await soon(5);
      }
      transfer.resume();
      await once(transfer, 'close');
      expect(events).to.eql(['end', 'close']);
      expect(transfer.stats.bytesTransferred).to.equal(chunks * CHUNK);
    });
  }
  it('should close the connection when the transfer is destroyed while paused', async function () {
    send = () => sendFile(CHUNKS);
    const { transfer, events } = await pull();
    await paused();
    const closed = socketClosed();
    transfer.destroy();
    await closed;
    expect(events).to.eql(['close']);
    expect(transfer.listenerCount('drain')).to.equal(0);
  });
  it('should close the connection and end the transfer when it is cancelled while paused', async function () {
    send = () => sendFile(CHUNKS);
    const { transfer, events } = await pull();
    await paused();
    const closed = socketClosed();
    transfer.cancel();
    await closed;
    expect(events).to.eql([]);
    transfer.resume();
    await once(transfer, 'close');
    expect(events).to.eql(['end', 'close']);
    expect(transfer.listenerCount('drain')).to.equal(0);
  });
  it('should close the connection when the transfer is destroyed while the device is silent', async function () {
    send = () => (sent = CHUNK) && socket.write(packet(DATA, Buffer.alloc(CHUNK)));
    const { transfer, events } = await pull();
    await once(transfer, 'readable');
    const closed = socketClosed();
    transfer.destroy();
    await closed;
    expect(events).to.eql(['close']);
  });
  for (const [name, lose] of [
    ['reset', () => socket.resetAndDestroy()],
    ['closed', () => socket.destroy()],
  ] as const) {
    it(`should emit 'error', and no 'end', when the connection is ${name} while paused`, async function () {
      send = () => sendFile(CHUNKS);
      const { transfer, events } = await pull();
      await paused();
      lose();
      await soon();
      // A socket that isn't read may notice only now.
      transfer.resume();
      while (!transfer.closed) {
        await soon(5);
      }
      expect(events).to.have.length(2);
      expect(events[0]).to.match(/Error$/);
      expect(events[1]).to.equal('close');
    });
  }
  it("should emit 'error', and no 'end', on a FAIL behind data that had to wait", async function () {
    send = () => sendFile(CHUNKS, packet(FAIL, Buffer.from('read failed')));
    const { transfer, events } = await pull();
    // The error is reported once the server has closed its side.
    socket.on('end', () => socket.end());
    await paused();
    transfer.resume();
    while (!transfer.closed) {
      await soon(5);
    }
    expect(events).to.eql(['FailError', 'close']);
    expect(transfer.stats.bytesTransferred).to.equal(CHUNK * CHUNKS);
  });
  describe('with a client timeout', function () {
    beforeEach(function () {
      client = new Client({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, timeout: 150 });
    });
    it('should not time out while the consumer is slow', async function () {
      send = () => sendFile(CHUNKS);
      const { transfer, events } = await pull();
      await paused();
      await soon(400);
      transfer.resume();
      await once(transfer, 'close');
      expect(events).to.eql(['end', 'close']);
      expect(transfer.stats.bytesTransferred).to.equal(CHUNK * CHUNKS);
    });
    it('should time out, and close the connection, when the device stops after a wait', async function () {
      send = () => {
        for (let i = 0; i < 4; i++) {
          socket.write(packet(DATA, Buffer.alloc(CHUNK)));
        }
      };
      const { transfer, events } = await pull();
      await soon(400);
      expect(events).to.eql([]);
      transfer.resume();
      while (!transfer.closed) {
        await soon(5);
      }
      expect(events).to.eql(['TimeoutError', 'close']);
      await socketClosed();
    });
  });
  it('should leave the Sync usable after a pull that had to wait', async function () {
    send = () => sendFile(CHUNKS);
    const sync = await client.getDevice('a').syncService();
    const transfer = sync.pull('/foo');
    await paused();
    transfer.resume();
    await once(transfer, 'end');
    expect((await sync.stat('/foo')).size).to.equal(7);
    sync.end();
  });

  describe('{ signal }', function () {
    const reason = new Error('gave up');
    const outcome = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (err) => err,
      );

    for (const method of ['syncService', 'pull'] as const) {
      it(`should close the connection when ${method}() is aborted while 'sync:' gets no answer`, async function () {
        answerSync = false;
        const requested = new Promise<void>((resolve) => (syncRequested = resolve));
        const controller = new AbortController();
        const options = { signal: controller.signal };
        const device = client.getDevice('a');
        const failed = outcome(method === 'pull' ? device.pull('/foo', options) : device.syncService(options));
        await requested;
        const closed = socketClosed();
        controller.abort(reason);
        expect(await failed).to.equal(reason);
        await closed;
      });
    }
    it('should destroy the transfer with the reason when aborted later', async function () {
      send = () => sendFile(CHUNKS);
      const controller = new AbortController();
      const { transfer, events } = await pull({ signal: controller.signal });
      await paused();
      const closed = socketClosed();
      controller.abort(reason);
      await closed;
      expect(events).to.eql(['Error', 'close']);
      expect(transfer.errored).to.equal(reason);
    });
    it('should drop its listener once the transfer has ended', async function () {
      send = () => sendFile(1);
      const controller = new AbortController();
      const { transfer } = await pull({ signal: controller.signal });
      transfer.resume();
      await once(transfer, 'close');
      expect(getEventListeners(controller.signal, 'abort')).to.have.length(0);
    });
    it('should leave an opened Sync alone', async function () {
      const controller = new AbortController();
      const sync = await client.getDevice('a').syncService({ signal: controller.signal });
      controller.abort(reason);
      expect((await sync.stat('/foo')).size).to.equal(7);
      sync.end();
    });
  });

  it("should emit 'error' without waiting when the connection ended right behind a DATA header", async function () {
    const chunk = packet(DATA, Buffer.alloc(CHUNK));
    send = () => socket.end(Buffer.concat([chunk, chunk, chunk.subarray(0, 8)]));
    const { transfer, events } = await pull();
    while (!transfer.closed) {
      await soon(5);
    }
    expect(events).to.eql(['PrematureEOFError', 'close']);
  });
  it('parser.waitForDrain() should stop waiting for a target that is destroyed', async function () {
    send = () => undefined;
    const sync = await client.getDevice('a').syncService();
    const { PassThrough } = await import('stream');
    const target = new PassThrough();
    target.write(Buffer.alloc(2 * CHUNK));
    const waiting = new Parser(socket).waitForDrain(target);
    target.destroy();
    await waiting;
    expect(target.listenerCount('drain')).to.equal(0);
    sync.end();
  });
});
