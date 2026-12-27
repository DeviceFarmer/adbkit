import Fs from 'fs';
import Stream from 'stream';
import Sinon from 'sinon';
import { use, expect, assert } from 'chai';
import simonChai from 'sinon-chai';
use(simonChai);
import AdbModule from '../../dist/src/adb.js';
import SyncModule from '../../dist/src/adb/sync.js';
import StatsModule from '../../dist/src/adb/sync/stats.js';
import Entry from '../../dist/src/adb/sync/entry.js';
import PushTransferModule from '../../dist/src/adb/sync/pushtransfer.js';
import PullTransferModule from '../../dist/src/adb/sync/pulltransfer.js';
import MockConnection from '../mock/connection.mts';
import ParserModule from '../../dist/src/adb/parser.js';
import ProtocolModule from '../../dist/src/adb/protocol.js';
import type Client from '../../dist/src/adb/client.js';
import type Device from '../../dist/src/Device.js';

const Adb = AdbModule.default;
const Parser = ParserModule.default;
const Protocol = ProtocolModule.default;
const Sync = SyncModule.default;
const Stats = StatsModule.default;
const PushTransfer = PushTransferModule.default;
const PullTransfer = PullTransferModule.default;

// This test suite is a bit special in that it requires a connected Android
// device (or many devices). All will be tested.
describe('Sync', function () {
  // By default, skip tests that require a device.
  let dt = xit;
  if (process.env.RUN_DEVICE_TESTS) {
    dt = it;
  }
  const SURELY_EXISTING_FILE = '/system/build.prop';
  const SURELY_EXISTING_PATH = '/';
  const SURELY_NONEXISTING_PATH = '/non-existing-path';
  const SURELY_WRITABLE_FILE = '/data/local/tmp/_sync.test';
  let client!: Client;
  let deviceList: Device[] | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const forEachSyncDevice = function (iterator: (sync: Sync) => any): Promise<void> {
    assert(deviceList && deviceList.length > 0, 'At least one connected Android device is required');
    const promises = deviceList.map(function (device) {
      return client
        .getDevice(device.id)
        .syncService()
        .then(function (sync: Sync) {
          expect(sync).to.be.an.instanceof(Sync);
          return Promise.resolve(iterator(sync)).finally(function () {
            return sync.end();
          });
        });
    });
    return Promise.all(promises).then();
  };
  before(function () {
    if (process.env.RUN_DEVICE_TESTS) {
      client = Adb.createClient();
      return client.listDevices().then(function (devices) {
        deviceList = devices;
      });
    }
  });
  describe('end()', function () {
    return it('should end the sync connection', function () {
      const conn = new MockConnection();
      const sync = new Sync(conn);
      Sinon.stub(conn, 'end');
      sync.end();
      return expect(conn.end).to.have.been.called;
    });
  });
  describe('push(contents, path[, mode])', function () {
    it('should call pushStream when contents is a Stream', function () {
      const conn = new MockConnection();
      const sync = new Sync(conn);
      const stream = new Stream.PassThrough();
      Sinon.stub(sync, 'pushStream');
      sync.push(stream, 'foo');
      return expect(sync.pushStream).to.have.been.called;
    });
    it('should call pushFile when contents is a String', function () {
      const conn = new MockConnection();
      const sync = new Sync(conn);
      // const stream = new Stream.PassThrough();
      Sinon.stub(sync, 'pushFile');
      sync.push(import.meta.filename, 'foo');
      return expect(sync.pushFile).to.have.been.called;
    });
    return it('should return a PushTransfer instance', function () {
      const conn = new MockConnection();
      const sync = new Sync(conn);
      const stream = new Stream.PassThrough();
      const transfer = sync.push(stream, 'foo');
      expect(transfer).to.be.an.instanceof(PushTransfer);
      return transfer.cancel();
    });
  });
  describe('pushStream(stream, path[, mode])', function () {
    it('should return a PushTransfer instance', function () {
      const conn = new MockConnection();
      const sync = new Sync(conn);
      const stream = new Stream.PassThrough();
      const transfer = sync.pushStream(stream, 'foo');
      expect(transfer).to.be.an.instanceof(PushTransfer);
      return transfer.cancel();
    });
    return dt('should be able to push >65536 byte chunks without error', function () {
      return forEachSyncDevice(function (sync) {
        return new Promise(function (resolve, reject) {
          const stream = new Stream.PassThrough();
          const content = Buffer.alloc(1000000);
          const transfer = sync.pushStream(stream, SURELY_WRITABLE_FILE);
          transfer.on('error', reject);
          transfer.on('end', resolve);
          stream.write(content);
          return stream.end();
        });
      });
    });
  });
  describe('pull(path)', function () {
    dt('should retrieve the same content pushStream() pushed', function () {
      return forEachSyncDevice(function (sync) {
        return new Promise(function (resolve, reject) {
          const stream = new Stream.PassThrough();
          const content = 'ABCDEFGHI' + Date.now();
          const transfer = sync.pushStream(stream, SURELY_WRITABLE_FILE);
          expect(transfer).to.be.an.instanceof(PushTransfer);
          transfer.on('error', reject);
          transfer.on('end', function () {
            const transfer = sync.pull(SURELY_WRITABLE_FILE);
            expect(transfer).to.be.an.instanceof(PullTransfer);
            transfer.on('error', reject);
            return transfer.on('readable', function () {
              let chunk;
              while ((chunk = transfer.read())) {
                expect(chunk).to.not.be.null;
                expect(chunk.toString()).to.equal(content);
                return resolve();
              }
            });
          });
          stream.write(content);
          return stream.end();
        });
      });
    });
    dt('should emit error for non-existing files', function () {
      return forEachSyncDevice(function (sync) {
        return new Promise(function (resolve) {
          const transfer = sync.pull(SURELY_NONEXISTING_PATH);
          return transfer.on('error', resolve);
        });
      });
    });
    dt('should return a PullTransfer instance', function () {
      return forEachSyncDevice(function (sync) {
        const rval = sync.pull(SURELY_EXISTING_FILE);
        expect(rval).to.be.an.instanceof(PullTransfer);
        return rval.cancel();
      });
    });
    return describe('Stream', function () {
      return dt("should emit 'end' when pull is done", function () {
        return forEachSyncDevice(function (sync) {
          return new Promise(function (resolve, reject) {
            const transfer = sync.pull(SURELY_EXISTING_FILE);
            transfer.on('error', reject);
            transfer.on('end', resolve);
            return transfer.resume();
          });
        });
      });
    });
  });
  describe('stat(path)', function () {
    dt('should return a Promise', function () {
      return forEachSyncDevice(function (sync) {
        const rval = sync.stat(SURELY_EXISTING_PATH);
        expect(rval).to.be.an.instanceof(Promise);
        return rval;
      });
    });
    dt('should call with an ENOENT error if the path does not exist', function () {
      return forEachSyncDevice(function (sync) {
        return sync
          .stat(SURELY_NONEXISTING_PATH)
          .then(function () {
            throw new Error('Should not reach success branch');
          })
          .catch(function (err) {
            expect(err).to.be.an.instanceof(Error);
            expect(err.code).to.equal('ENOENT');
            expect(err.errno).to.equal(34);
            return expect(err.path).to.equal(SURELY_NONEXISTING_PATH);
          });
      });
    });
    dt('should call with an fs.Stats instance for an existing path', function () {
      return forEachSyncDevice(function (sync) {
        return sync.stat(SURELY_EXISTING_PATH).then(function (stats) {
          return expect(stats).to.be.an.instanceof(Fs.Stats);
        });
      });
    });
    describe('Stats', function () {
      it('should implement Fs.Stats', function (done) {
        expect(new Stats(0, BigInt(0), 0)).to.be.an.instanceof(Fs.Stats);
        done();
      });
      dt('should set the `.mode` property for isFile() etc', function () {
        return forEachSyncDevice(function (sync) {
          return sync.stat(SURELY_EXISTING_FILE).then(function (stats) {
            expect(stats).to.be.an.instanceof(Fs.Stats);
            expect(stats.mode).to.be.above(0);
            expect(stats.isFile()).to.be.true;
            return expect(stats.isDirectory()).to.be.false;
          });
        });
      });
      dt('should set the `.size` property', function () {
        return forEachSyncDevice(function (sync) {
          return sync.stat(SURELY_EXISTING_FILE).then(function (stats) {
            expect(stats).to.be.an.instanceof(Fs.Stats);
            expect(stats.isFile()).to.be.true;
            return expect(stats.size).to.be.above(0);
          });
        });
      });
      return dt('should set the `.mtime` property', function () {
        return forEachSyncDevice(function (sync) {
          return sync.stat(SURELY_EXISTING_FILE).then(function (stats) {
            expect(stats).to.be.an.instanceof(Fs.Stats);
            return expect(stats.mtime).to.be.an.instanceof(Date);
          });
        });
      });
    });
    return describe('Entry', function () {
      it('should implement Stats', function (done) {
        expect(new Entry('foo', 0, 0, 0)).to.be.an.instanceof(Stats);
        done();
      });
      dt('should set the `.name` property', function () {
        return forEachSyncDevice(function (sync) {
          return sync.readdir(SURELY_EXISTING_PATH).then(function (files) {
            expect(files).to.be.an('Array');
            return files.forEach(function (file) {
              expect(file.name).to.not.be.null;
              return expect(file).to.be.an.instanceof(Entry);
            });
          });
        });
      });
      return dt('should set the Stats properties', function () {
        return forEachSyncDevice(function (sync) {
          return sync.readdir(SURELY_EXISTING_PATH).then(function (files) {
            expect(files).to.be.an('Array');
            return files.forEach(function (file) {
              expect(file.mode).to.not.be.null;
              expect(file.size).to.not.be.null;
              return expect(file.mtime).to.not.be.null;
            });
          });
        });
      });
    });
  });
  describe('pushStream() without a device', function () {
    const setup = () => {
      const conn = new MockConnection();
      const writes: Buffer[] = [];
      conn.getSocket().on('write', (chunk: Buffer) => writes.push(Buffer.from(chunk)));
      const sync = new Sync(conn);
      const stream = new Stream.PassThrough();
      const transfer = sync.pushStream(stream, '/foo', 0o644);
      return { conn, writes, stream, transfer };
    };
    const commands = (writes: Buffer[]) => {
      // Splits what was written into [id, length] headers, skipping payloads.
      const all = Buffer.concat(writes);
      const out: Array<[string, number]> = [];
      let offset = 0;
      while (offset < all.length) {
        const id = all.toString('ascii', offset, offset + 4);
        const length = all.readUInt32LE(offset + 4);
        out.push([id, length]);
        offset += 8 + (id === 'DONE' ? 0 : length);
      }
      return out;
    };
    const expectNoListeners = (stream: Stream.PassThrough) => {
      expect(stream.listenerCount('readable')).to.equal(0);
      expect(stream.listenerCount('end')).to.equal(0);
      expect(stream.listenerCount('error')).to.equal(0);
    };
    it('should send the data in 64 KiB chunks, then DONE, and end on OKAY', function (done) {
      const { conn, writes, stream, transfer } = setup();
      transfer.on('error', done);
      transfer.on('end', function () {
        try {
          const sent = commands(writes);
          expect(sent[0][0]).to.equal('SEND');
          expect(sent.slice(1).map(([id, length]) => (id === 'DONE' ? id : `${id} ${length}`))).to.eql([
            'DATA 65536',
            'DATA 4464',
            'DONE',
          ]);
          expect(transfer.stats.bytesTransferred).to.equal(70000);
          expectNoListeners(stream);
          done();
        } catch (err) {
          done(err);
        }
      });
      stream.end(Buffer.alloc(70000, 1));
      setTimeout(function () {
        conn.getSocket().causeRead(Protocol.OKAY);
        conn.getSocket().causeRead(Buffer.alloc(4));
      }, 10);
    });
    it("should emit 'error' with a FailError on a FAIL reply", function (done) {
      const { conn, stream, transfer } = setup();
      transfer.on('error', function (err) {
        try {
          expect(err).to.be.an.instanceOf(Parser.FailError);
          setImmediate(function () {
            expectNoListeners(stream);
            done();
          });
        } catch (e) {
          done(e);
        }
      });
      stream.write(Buffer.alloc(10));
      setTimeout(function () {
        const message = Buffer.from('permission denied');
        const length = Buffer.alloc(4);
        length.writeUInt32LE(message.length, 0);
        conn.getSocket().causeRead(Protocol.FAIL);
        conn.getSocket().causeRead(Buffer.concat([length, message]));
      }, 10);
    });
  });
  describe('pull() without a device', function () {
    const data = (payload: Buffer) => {
      const length = Buffer.alloc(4);
      length.writeUInt32LE(payload.length, 0);
      return Buffer.concat([Buffer.from(Protocol.DATA), length, payload]);
    };
    const fail = (message: string) => {
      const length = Buffer.alloc(4);
      length.writeUInt32LE(message.length, 0);
      return Buffer.concat([Buffer.from(Protocol.FAIL), length, Buffer.from(message)]);
    };
    // Pulls '/foo', feeding `reply` to the transfer, and records what it
    // emits. The transfer is consumed, so 'end' fires if it ends.
    const pull = (reply: Buffer) => {
      const conn = new MockConnection();
      const sync = new Sync(conn);
      const transfer = sync.pull('/foo');
      const events: string[] = [];
      const chunks: Buffer[] = [];
      transfer.on('data', (chunk: Buffer) => chunks.push(chunk));
      for (const event of ['end', 'finish', 'close']) {
        transfer.on(event, () => events.push(event));
      }
      const failed = new Promise<Error>((resolve) => {
        transfer.on('error', (err: Error) => {
          events.push('error');
          resolve(err);
        });
      });
      setTimeout(() => conn.getSocket().causeRead(reply), 10);
      return { conn, transfer, events, chunks, failed };
    };
    // Lets any 'end', 'finish' or 'close' that was going to follow the error fire.
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

    it("should emit 'error' and 'close', but neither 'end' nor 'finish', when the file can't be read", async function () {
      const { events, chunks, failed } = pull(fail('open failed: No such file or directory'));
      const err = await failed;
      expect(err).to.be.an.instanceOf(Parser.FailError);
      expect(err.message).to.contain('open failed: No such file or directory');
      await settle();
      expect(events).to.eql(['error', 'close']);
      expect(chunks).to.have.length(0);
    });
    it("should deliver the data, then emit 'error' without 'end' on a FAIL after DATA", async function () {
      const { events, chunks, failed } = pull(
        Buffer.concat([data(Buffer.from('partial')), fail('read failed: I/O error')]),
      );
      const err = await failed;
      expect(err).to.be.an.instanceOf(Parser.FailError);
      expect(err.message).to.contain('read failed: I/O error');
      await settle();
      expect(Buffer.concat(chunks).toString()).to.equal('partial');
      expect(events).to.eql(['error', 'close']);
    });
    it("should emit 'error' without 'end' on an unexpected reply", async function () {
      const { events, failed } = pull(Buffer.from('QUIT'));
      const err = await failed;
      expect(err).to.be.an.instanceOf(Parser.UnexpectedDataError);
      await settle();
      expect(events).to.eql(['error', 'close']);
    });
    it('should reject stream.promises.finished() instead of resolving it on a FAIL', async function () {
      const { transfer } = pull(Buffer.concat([data(Buffer.from('partial')), fail('read failed: I/O error')]));
      const err = await Stream.promises.finished(transfer).then(
        () => null,
        (e) => e,
      );
      expect(err).to.be.an.instanceOf(Parser.FailError);
    });
    it("should end after DATA and DONE without 'error'", async function () {
      const done = Buffer.concat([Buffer.from(Protocol.DONE), Buffer.alloc(4)]);
      const { transfer, events, chunks } = pull(Buffer.concat([data(Buffer.from('whole')), done]));
      await new Promise((resolve) => transfer.on('end', resolve));
      await settle();
      expect(Buffer.concat(chunks).toString()).to.equal('whole');
      expect(events).to.have.members(['finish', 'end', 'close']);
    });
    it('should neither emit nor warn when the consumer destroys the transfer early', async function () {
      const conn = new MockConnection();
      Sinon.spy(conn, 'destroy');
      const sync = new Sync(conn);
      const emitWarning = Sinon.stub(process, 'emitWarning');
      try {
        const transfer = sync.pull('/foo');
        const errors: Error[] = [];
        transfer.on('error', (err: Error) => errors.push(err));
        transfer.on('data', () => transfer.destroy());
        // The FAIL right behind the first chunk arrives after the destroy.
        conn.getSocket().causeRead(Buffer.concat([data(Buffer.from('first chunk')), fail('read failed: I/O error')]));
        await settle();
        expect(transfer.destroyed).to.be.true;
        expect(errors).to.eql([]);
        expect(emitWarning).to.not.have.been.called;
        expect(conn.destroy).to.have.been.called;
      } finally {
        emitWarning.restore();
      }
    });
    it("should only warn about a FAIL without an 'error' listener", async function () {
      const conn = new MockConnection();
      const sync = new Sync(conn);
      const emitWarning = Sinon.stub(process, 'emitWarning');
      try {
        const transfer = sync.pull('/foo');
        transfer.resume();
        conn.getSocket().causeRead(fail('open failed: Permission denied'));
        await settle();
        expect(emitWarning).to.have.been.calledOnce;
        expect(emitWarning.firstCall.args[0]).to.be.an.instanceOf(Parser.FailError);
      } finally {
        emitWarning.restore();
      }
    });
  });
  describe('pushStream() to a slow device', function () {
    // A socket the device reads slowly. It holds on to every write until the
    // test lets it through, and asks for a drain above 16 KiB.
    class SlowSocket extends Stream.Duplex {
      held: Array<() => void> = [];
      maxBuffered = 0;
      sawDone = false;
      constructor() {
        super({ highWaterMark: 16 * 1024 });
      }
      _read(): void {
        // empty
      }
      _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void): void {
        this.maxBuffered = Math.max(this.maxBuffered, this.writableLength);
        if (chunk.toString('ascii', 0, 4) === Protocol.DONE) {
          this.sawDone = true;
        }
        this.held.push(() => callback(null));
      }
      release(): void {
        const held = this.held;
        this.held = [];
        held.forEach((callback) => callback());
      }
    }
    const SIZE = 1024 * 1024;
    const setup = () => {
      const conn = new MockConnection();
      const socket = new SlowSocket();
      const baseline = { drain: socket.listenerCount('drain'), close: socket.listenerCount('close') };
      // Writes go to the slow socket, replies come from the mock one.
      conn.socket = socket;
      const sync = new Sync(conn);
      const stream = new Stream.PassThrough();
      const transfer = sync.pushStream(stream, '/foo', 0o644);
      stream.end(Buffer.alloc(SIZE, 1));
      return { conn, socket, baseline, stream, transfer };
    };
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    const expectNoSocketListeners = (socket: SlowSocket, baseline: { drain: number; close: number }) => {
      expect(socket.listenerCount('drain')).to.equal(baseline.drain);
      expect(socket.listenerCount('close')).to.equal(baseline.close);
    };
    it("should wait for 'drain' instead of buffering the whole stream", async function () {
      const { conn, socket, baseline, transfer } = setup();
      const ended = new Promise<void>((resolve, reject) => {
        transfer.on('end', resolve);
        transfer.on('error', reject);
      });
      await tick();
      // Stuck behind the device: at most one 64 KiB chunk plus headers is
      // buffered, not the whole megabyte.
      expect(socket.writableLength).to.be.above(0);
      expect(socket.writableLength).to.be.below(2 * 65536);
      expect(transfer.stats.bytesTransferred).to.equal(0);
      // Let the device read everything.
      while (!socket.sawDone) {
        socket.release();
        await tick();
      }
      socket.release();
      conn.getSocket().causeRead(Protocol.OKAY);
      conn.getSocket().causeRead(Buffer.alloc(4));
      await ended;
      expect(socket.maxBuffered).to.be.below(2 * 65536);
      expect(transfer.stats.bytesTransferred).to.equal(SIZE);
      expectNoSocketListeners(socket, baseline);
    });
    it("should stop waiting for 'drain' when the transfer is cancelled", async function () {
      const { socket, baseline, stream, transfer } = setup();
      const ended = new Promise<void>((resolve, reject) => {
        transfer.on('end', resolve);
        transfer.on('error', reject);
      });
      await tick();
      expect(socket.listenerCount('drain')).to.be.above(baseline.drain);
      transfer.cancel();
      await ended;
      expectNoSocketListeners(socket, baseline);
      expect(stream.listenerCount('readable')).to.equal(0);
    });
    it("should emit 'error' when the socket closes while waiting for 'drain'", async function () {
      const { socket, baseline, transfer } = setup();
      const failed = new Promise<Error>((resolve, reject) => {
        transfer.on('error', resolve);
        transfer.on('end', () => reject(new Error("'end' without 'error'")));
      });
      await tick();
      expect(socket.listenerCount('close')).to.be.above(baseline.close);
      socket.destroy();
      expect(await failed).to.be.an.instanceOf(Error);
      expectNoSocketListeners(socket, baseline);
    });
    it("should emit only one 'error' when both the write and the read fail", async function () {
      const conn = new MockConnection();
      const socket = new SlowSocket();
      conn.socket = socket;
      conn.parser = new Parser(socket);
      const events: string[] = [];
      const transfer = new Sync(conn).pushStream(Stream.Readable.from([Buffer.alloc(SIZE)]), '/foo', 0o644);
      transfer.on('error', () => events.push('error'));
      transfer.on('close', () => events.push('close'));
      await tick();
      socket.destroy();
      await tick();
      expect(events).to.eql(['error', 'close']);
    });
  });
  describe('cancel() after the transfer finished', function () {
    // Replies to the commands of one sync connection, in order.
    const okay = () => Buffer.concat([Buffer.from(Protocol.OKAY), Buffer.alloc(4)]);
    const fail = (message: string) => {
      const length = Buffer.alloc(4);
      length.writeUInt32LE(message.length, 0);
      return Buffer.concat([Buffer.from(Protocol.FAIL), length, Buffer.from(message)]);
    };
    // Resolves with the transfer's error, or null on 'end'. Rejects if the
    // transfer finishes before the reply was even sent.
    const push = (sync, conn, reply: Buffer) =>
      new Promise<Error | null>((resolve, reject) => {
        let replied = false;
        const settle = (value: Error | null) =>
          replied ? resolve(value) : reject(new Error(`Finished before the reply: ${value}`));
        const stream = new Stream.PassThrough();
        const transfer = sync.pushStream(stream, '/foo');
        transfer.on('error', (err) => settle(err));
        transfer.on('end', () => settle(null));
        stream.end(Buffer.alloc(10));
        setTimeout(() => {
          replied = true;
          conn.getSocket().causeRead(reply);
        }, 10);
      });
    it('should leave the Sync usable for the next push, stat and readdir', async function () {
      const conn = new MockConnection();
      const sync = new Sync(conn);
      // First push completes, then a late cancel() (say, a timeout racing it).
      let first;
      const firstDone = new Promise((resolve) => {
        const stream = new Stream.PassThrough();
        first = sync.pushStream(stream, '/foo');
        first.on('end', resolve);
        stream.end(Buffer.alloc(10));
        setTimeout(() => conn.getSocket().causeRead(okay()), 10);
      });
      await firstDone;
      first.cancel();
      expect(first.listenerCount('cancel')).to.equal(0);
      // A second push still waits for the real reply.
      expect(await push(sync, conn, okay())).to.be.null;
      // stat and readdir still work on the same connection.
      const stat = Buffer.alloc(16);
      stat.write(Protocol.STAT, 0);
      stat.writeUInt32LE(0o100644, 4);
      stat.writeUInt32LE(10, 8);
      setTimeout(() => conn.getSocket().causeRead(stat), 10);
      const stats = await sync.stat('/foo');
      expect(stats.isFile()).to.be.true;
      expect(stats.size).to.equal(10);
      setTimeout(() => conn.getSocket().causeRead(Buffer.concat([Buffer.from(Protocol.DONE), Buffer.alloc(16)])), 10);
      expect(await sync.readdir('/')).to.eql([]);
      // And a failing push reports the device's error. A FAIL ends the sync
      // connection, so this comes last.
      expect(await push(sync, conn, fail('read-only file system'))).to.be.an.instanceOf(Parser.FailError);
    });
    it('should leave the Sync usable after a pull finished', async function () {
      const conn = new MockConnection();
      const sync = new Sync(conn);
      const transfer = sync.pull('/foo');
      const done = new Promise((resolve) => transfer.on('finish', resolve));
      conn.getSocket().causeRead(Buffer.concat([Buffer.from(Protocol.DONE), Buffer.alloc(4)]));
      await done;
      transfer.cancel();
      expect(await push(sync, conn, okay())).to.be.null;
    });
  });
  describe('pushFile() of a missing file', function () {
    it("should close the transfer, without 'end', and only warn without an 'error' listener", function (done) {
      const conn = new MockConnection();
      const sync = new Sync(conn);
      const emitWarning = Sinon.stub(process, 'emitWarning');
      const transfer = sync.pushFile('/nonexistent/adbkit-test.apk', '/foo');
      const ended = Sinon.spy();
      transfer.on('end', ended);
      transfer.on('close', function () {
        emitWarning.restore();
        try {
          expect(ended).to.not.have.been.called;
          expect(emitWarning).to.have.been.calledOnce;
          expect(emitWarning.firstCall.args[0].code).to.equal('ENOENT');
          done();
        } catch (err) {
          done(err);
        }
      });
    });
  });
  describe('pushFile() that fails', function () {
    it('should close the file it opened', async function () {
      const conn = new MockConnection();
      const sync = new Sync(conn);
      const createReadStream = Sinon.spy(Fs, 'createReadStream');
      try {
        // Big enough that the FAIL arrives before the file was read to the end.
        const file = new URL('../../package-lock.json', import.meta.url).pathname;
        const transfer = sync.pushFile(file, '/system/foo');
        const stream = createReadStream.firstCall.returnValue;
        transfer.on('error', () => undefined);
        const closed = new Promise((resolve) => transfer.on('close', resolve));
        const message = Buffer.from("couldn't create file: Read-only file system");
        const length = Buffer.alloc(4);
        length.writeUInt32LE(message.length, 0);
        conn.getSocket().causeRead(Buffer.concat([Buffer.from(Protocol.FAIL), length, message]));
        await closed;
        await new Promise((resolve) => setImmediate(resolve));
        expect(stream.destroyed).to.be.true;
      } finally {
        createReadStream.restore();
      }
    });
  });
  describe('pushStream() events', function () {
    const okay = () => Buffer.concat([Buffer.from(Protocol.OKAY), Buffer.alloc(4)]);
    const fail = (message: string) => {
      const length = Buffer.alloc(4);
      length.writeUInt32LE(message.length, 0);
      return Buffer.concat([Buffer.from(Protocol.FAIL), length, Buffer.from(message)]);
    };
    // Pushes 10 bytes and records the transfer's events until 'close'.
    const push = (act: (conn: MockConnection, stream: Stream.PassThrough, transfer) => void) => {
      const conn = new MockConnection();
      const sync = new Sync(conn);
      const stream = new Stream.PassThrough();
      const transfer = sync.pushStream(stream, '/foo');
      const events: string[] = [];
      let error: Error | undefined;
      transfer.on('end', () => events.push('end'));
      transfer.on('finish', () => events.push('finish'));
      transfer.on('error', (err: Error) => {
        error = err;
        events.push('error');
      });
      const closed = new Promise<void>((resolve) =>
        transfer.on('close', () => {
          events.push('close');
          // Let anything that would follow 'close' show up.
          setTimeout(resolve, 20);
        }),
      );
      act(conn, stream, transfer);
      return closed.then(() => ({ events, error, stream }));
    };

    it("should emit 'end' and then 'close' on success", async function () {
      const { events } = await push((conn, stream) => {
        stream.end(Buffer.alloc(10));
        setTimeout(() => conn.getSocket().causeRead(okay()), 10);
      });
      expect(events).to.eql(['end', 'close']);
    });
    it("should emit 'error' and then 'close', without 'end', when the device answers FAIL", async function () {
      const { events, error } = await push((conn, stream) => {
        stream.end(Buffer.alloc(10));
        setTimeout(() => conn.getSocket().causeRead(fail("couldn't create file: Read-only file system")), 10);
      });
      expect(error).to.be.an.instanceOf(Parser.FailError);
      expect(error.message).to.contain('Read-only file system');
      expect(events).to.eql(['error', 'close']);
    });
    it("should report the device's FAIL, not 'write after end', when data is still being sent", async function () {
      const { events, error } = await push((conn, stream) => {
        const socket = conn.getSocket();
        // Like a real socket whose peer is still open: ending our side
        // doesn't end the readable side, so the parser keeps waiting.
        socket.end = function (cb?: () => void) {
          return Stream.Duplex.prototype.end.call(this, cb);
        };
        stream.write(Buffer.alloc(10));
        setTimeout(() => socket.causeRead(fail('secure_mkdirs() failed: Read-only file system')), 10);
        // More data after the FAIL was read and the socket ended.
        setTimeout(() => stream.write(Buffer.alloc(10)), 20);
      });
      expect(error).to.be.an.instanceOf(Parser.FailError);
      expect(error.message).to.contain('Read-only file system');
      expect(events).to.eql(['error', 'close']);
    });
    it("should emit 'error' and then 'close', without 'end', when the source stream fails", async function () {
      const failure = new Error('disk on fire');
      const { events, error, stream } = await push((conn, stream) => {
        stream.write(Buffer.alloc(10));
        setTimeout(() => stream.destroy(failure), 10);
      });
      expect(error).to.equal(failure);
      expect(events).to.eql(['error', 'close']);
      expect(stream.listenerCount('readable')).to.equal(0);
    });
    it("should still emit 'end' and then 'close' when cancelled", async function () {
      const { events } = await push((conn, stream, transfer) => {
        stream.write(Buffer.alloc(10));
        setTimeout(() => transfer.cancel(), 10);
      });
      expect(events).to.eql(['end', 'close']);
    });
  });
  describe('cancel()', function () {
    it('should end a push transfer, its connection and the stream listeners', function (done) {
      const conn = new MockConnection();
      Sinon.spy(conn, 'end');
      const sync = new Sync(conn);
      const stream = new Stream.PassThrough();
      const transfer = sync.pushStream(stream, 'foo');
      transfer.on('end', function () {
        setImmediate(function () {
          expect(conn.end).to.have.been.called;
          expect(stream.listenerCount('readable')).to.equal(0);
          expect(stream.listenerCount('end')).to.equal(0);
          expect(stream.listenerCount('error')).to.equal(0);
          done();
        });
      });
      transfer.on('error', done);
      transfer.cancel();
    });
    it('should end a pull transfer and its connection', function (done) {
      const conn = new MockConnection();
      Sinon.spy(conn, 'destroy');
      const sync = new Sync(conn);
      const transfer = sync.pull('foo');
      transfer.on('finish', function () {
        expect(conn.destroy).to.have.been.called;
        done();
      });
      transfer.on('error', done);
      transfer.cancel();
    });
  });
});
