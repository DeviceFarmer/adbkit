import net from 'net';
import type { AddressInfo, Socket } from 'net';
import { PassThrough, type Duplex } from 'stream';
import { once } from 'events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { expect } from 'chai';
import ClientModule from '../../dist/src/adb/client.js';
import ParserModule from '../../dist/src/adb/parser.js';
import LineTransformModule from '../../dist/src/adb/linetransform.js';
import piped from '../../dist/src/adb/piped.js';

const Client = ClientModule.default;
const Parser = ParserModule.default;
const LineTransform = LineTransformModule.default;

// Real sockets, because the mock connection doesn't report socket errors.
describe('Lost connection', function () {
  let server: net.Server;
  let sockets: Socket[];
  let client: InstanceType<typeof Client>;
  let path: string | undefined;
  let dir: string;

  const setGm = (script: string) => {
    writeFileSync(join(dir, 'gm'), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, 'gm'), 0o755);
  };

  before(function () {
    // Stands in for GraphicsMagick
    dir = mkdtempSync(join(tmpdir(), 'adbkit-'));
    setGm('exec cat');
    path = process.env.PATH;
    process.env.PATH = dir + delimiter + path;
  });
  after(function () {
    process.env.PATH = path;
    rmSync(dir, { recursive: true });
  });

  const framebuffer = () => {
    const header = Buffer.alloc(52);
    // version, bpp, size, width, height, then offset and length of r, b, g, a
    [1, 32, 16, 2, 2, 16, 8, 0, 8, 8, 8, 24, 8].forEach((value, i) => header.writeUInt32LE(value, i * 4));
    return Buffer.concat([header, Buffer.alloc(8)]);
  };

  beforeEach(async function () {
    sockets = [];
    server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined);
      socket.on('data', (data) => {
        const request = data.toString();
        socket.write('OKAY');
        if (request.includes('framebuffer:')) {
          socket.write(framebuffer());
        } else if (request.includes('shell:echo')) {
          socket.write('\nx');
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    client = new Client({ port: (server.address() as AddressInfo).port, bin: join(dir, 'missing') });
  });
  afterEach(function () {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  });

  // Unlike once(), doesn't reject on an 'error' before the 'close'
  const closed = (stream: Duplex = sockets[0]) =>
    new Promise<void>((resolve) => (stream.closed ? resolve() : stream.once('close', resolve)));
  const soon = () => new Promise((resolve) => setTimeout(resolve, 50));

  describe('openLogcat()', function () {
    const open = async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const reader = (await client.getDevice('a').openLogcat()) as any;
      const events: string[] = [];
      reader.on('end', () => events.push('end'));
      return { reader, events };
    };

    it('should close the connection when the reader ends', async function () {
      const { reader, events } = await open();
      reader.on('error', () => events.push('error'));
      reader.end();
      sockets[0].write('late data');
      await closed();
      await soon();
      expect(events).to.eql(['end']);
    });
    it("should emit 'error' and 'end' on the reader when the connection is reset", async function () {
      const { reader, events } = await open();
      client.on('error', () => events.push('client'));
      reader.on('error', (err: NodeJS.ErrnoException) => events.push(err.code));
      sockets[0].resetAndDestroy();
      await soon();
      expect(events).to.eql(['ECONNRESET', 'end']);
    });
    it("should leave the error to the client when the reader has no 'error' listener", async function () {
      const { events } = await open();
      client.on('error', (err: NodeJS.ErrnoException) => events.push(`client ${err.code}`));
      sockets[0].resetAndDestroy();
      await soon();
      expect(events).to.eql(['client ECONNRESET', 'end']);
    });
    it("should emit only 'end' when the server closes the connection", async function () {
      const { reader, events } = await open();
      reader.on('error', () => events.push('error'));
      sockets[0].end();
      await soon();
      expect(events).to.eql(['end']);
    });
  });

  for (const [name, open] of [
    ['screencap()', () => client.getDevice('a').screencap()],
    ["framebuffer('png')", () => client.getDevice('a').framebuffer('png')],
  ] as const) {
    describe(name, function () {
      it('should close the connection when the stream is destroyed', async function () {
        const stream = await open();
        stream.destroy();
        await closed();
      });
      it("should emit 'error' on the stream when the connection is reset", async function () {
        const stream = await open();
        const errors: string[] = [];
        client.on('error', () => errors.push('client'));
        stream.on('error', (err: NodeJS.ErrnoException) => errors.push(err.code));
        stream.resume();
        sockets[0].resetAndDestroy();
        await closed(stream);
        expect(errors).to.eql(['ECONNRESET']);
      });
      it("should leave the error to the client when the stream has no 'error' listener", async function () {
        const stream = await open();
        const events: string[] = [];
        client.on('error', (err: NodeJS.ErrnoException) => events.push(`client ${err.code}`));
        // An 'end' would pass off a part of the image as all of it
        stream.on('end', () => events.push('end'));
        stream.on('close', () => events.push('close'));
        stream.resume();
        sockets[0].resetAndDestroy();
        await soon();
        expect(events).to.have.members(['client ECONNRESET', 'close']);
      });
    });
  }

  it("should pass on the whole image when gm in framebuffer('png') closes its input early", async function () {
    setGm('exec 0<&-; head -c 1000000 /dev/zero; sleep 0.5; head -c 1000000 /dev/zero');
    try {
      const stream = await client.getDevice('a').framebuffer('png');
      const events: string[] = [];
      let length = 0;
      stream.on('data', (chunk) => (length += chunk.length));
      stream.on('error', (err: NodeJS.ErrnoException) => events.push(err.code));
      stream.on('end', () => events.push('end'));
      const done = closed(stream);
      const writing = setInterval(() => sockets[0].write(Buffer.alloc(1024)), 10);
      await done;
      clearInterval(writing);
      expect(events).to.eql(['end']);
      expect(length).to.equal(2000000);
    } finally {
      setGm('exec cat');
    }
  });

  it('should not pipe from a connection that is lost already', async function () {
    const socket = new PassThrough();
    socket.on('error', () => undefined);
    socket.destroy(new Error('gone'));
    expect(() => piped.pipeSocket(socket, new LineTransform())).to.throw('gone');
    await soon();
    expect(() => piped.pipeSocket(socket, new LineTransform())).to.throw('gone');
  });

  it('should close the connection when an unread screencap ends', async function () {
    const stream = await client.getDevice('a').screencap();
    sockets[0].write(Buffer.alloc(1024 * 1024));
    await soon();
    stream.end();
    await closed();
  });

  it('should reject startActivity() when the connection is reset', async function () {
    const starting = client.getDevice('a').startActivity({ component: 'a/b' });
    const failed = starting.then(
      () => undefined,
      (err) => err,
    );
    await soon();
    sockets[0].resetAndDestroy();
    expect(await failed).to.have.property('code', 'ECONNRESET');
  });

  it('should reject a read of a screencap that starts after the connection was reset', async function () {
    client.on('error', () => undefined);
    const stream = await client.getDevice('a').screencap();
    sockets[0].resetAndDestroy();
    await soon();
    const err = await new Parser(stream).readAll().then(
      () => undefined,
      (e) => e,
    );
    expect(err).to.be.an('error');
  });

  it('should still read the data that arrived before the connection was reset', async function () {
    client.on('error', () => undefined);
    const parser = new Parser(await client.getDevice('a').shell('ls'));
    sockets[0].write('a\nb\n');
    expect((await parser.readLine()).toString()).to.equal('a');
    await soon();
    sockets[0].resetAndDestroy();
    await soon();
    expect((await parser.readLine()).toString()).to.equal('b');
    const err = await parser.readLine().then(
      () => undefined,
      (e) => e,
    );
    expect(err).to.have.property('code', 'ECONNRESET');
  });

  it('should reject a read that starts after the connection was reset', async function () {
    client.on('error', () => undefined);
    const sync = await client.getDevice('a').syncService();
    sockets[0].resetAndDestroy();
    await soon();
    const err = await sync.stat('/a').then(
      () => undefined,
      (e) => e,
    );
    expect(err).to.have.property('code', 'ECONNRESET');
  });

  it("should emit 'error' and 'end' on the device tracker when the connection is reset", async function () {
    const tracker = await client.trackDevices();
    const events: string[] = [];
    tracker.on('error', (err) => events.push(err.code));
    tracker.on('end', () => events.push('end'));
    sockets[0].resetAndDestroy();
    await soon();
    expect(events).to.eql(['ECONNRESET', 'end']);
  });

  it('should not report devices as removed when a length is malformed', async function () {
    const tracker = await client.trackDevices();
    const events: unknown[] = [];
    tracker.on('add', (device) => events.push(`add ${device.id}`));
    tracker.on('remove', (device) => events.push(`remove ${device.id}`));
    tracker.on('error', (err) => events.push(err instanceof Parser.UnexpectedDataError));
    tracker.on('end', () => events.push('end'));
    sockets[0].write('0009a\tdevice\n');
    await soon();
    sockets[0].write('zzzz');
    await soon();
    expect(events).to.eql(['add a', true, 'end']);
  });

  for (const host of ['127.0.0.1', 'localhost']) {
    it(`should report a refused connection to ${host} when the server can't be started`, async function () {
      const { port } = server.address() as AddressInfo;
      server.close();
      sockets.forEach((socket) => socket.destroy());
      await soon();
      const err = await new Client({ host, port, bin: join(dir, 'missing') }).version().then(
        () => undefined,
        (e) => e,
      );
      expect(err).to.have.property('code', 'ECONNREFUSED');
      expect(err.cause).to.have.property('code', 'ENOENT');
      expect(err.message).to.match(/^connect ECONNREFUSED.*starting the ADB server failed: spawn .*ENOENT/);
      expect(err.stack).to.include(err.message);
    });
  }
});
