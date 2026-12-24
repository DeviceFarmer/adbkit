import net from 'net';
import type { AddressInfo, Socket } from 'net';
import type { Duplex } from 'stream';
import { once } from 'events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { expect } from 'chai';
import ClientModule from '../../../../dist/src/adb/client.js';

const Client = ClientModule.default;

// A real socket and a real child process, as this is about how they end.
describe('FrameBufferCommand conversion', function () {
  const pixels = Buffer.from(Array.from({ length: 16 }, (_, i) => i));
  // offset and length of red, blue, green, alpha
  const RGBA = [0, 8, 16, 8, 8, 8, 24, 8];
  const BGRA = [16, 8, 0, 8, 8, 8, 24, 8];
  const header = (...values: number[]) => {
    const buffer = Buffer.alloc(values.length * 4);
    values.forEach((value, i) => buffer.writeUInt32LE(value, i * 4));
    return buffer;
  };

  let dir: string;
  let path: string | undefined;
  let server: net.Server;
  let socket: Socket;
  let client: InstanceType<typeof Client>;
  let reply: Buffer;

  // Stands in for GraphicsMagick
  const setGm = (script: string) => {
    writeFileSync(join(dir, 'gm'), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, 'gm'), 0o755);
  };

  beforeEach(async function () {
    dir = mkdtempSync(join(tmpdir(), 'adbkit-'));
    path = process.env.PATH;
    process.env.PATH = dir + delimiter + path;
    setGm(`echo "$*" > '${dir}/args'; exec cat`);
    reply = Buffer.concat([header(1, 32, 16, 2, 2, ...RGBA), pixels]);
    server = net.createServer((conn) => {
      socket = conn;
      conn.on('error', () => undefined);
      conn.on('data', (data) => {
        conn.write('OKAY');
        if (data.toString().includes('framebuffer:')) {
          conn.end(reply);
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    client = new Client({ port: (server.address() as AddressInfo).port });
  });
  afterEach(function () {
    process.env.PATH = path;
    rmSync(dir, { recursive: true });
    socket.destroy();
    server.close();
  });

  const framebuffer = (format?: string) => client.getDevice('a').framebuffer(format);
  const soon = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
  const read = async (stream: Duplex) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
  const gmArgs = () => readFileSync(join(dir, 'args'), 'utf8').trim();

  it('should pass rgba data to gm as it is', async function () {
    const stream = await framebuffer('png');
    expect(await read(stream)).to.eql(pixels);
    expect(stream.meta.format).to.equal('rgba');
    expect(gmArgs()).to.equal('convert -depth 8 -size 2x2 rgba:- png:-');
  });
  it('should pass bgra data to gm as rgb', async function () {
    reply = Buffer.concat([header(1, 32, 16, 2, 2, ...BGRA), pixels]);
    const stream = await framebuffer('png');
    expect(await read(stream)).to.eql(Buffer.from([2, 1, 0, 6, 5, 4, 10, 9, 8, 14, 13, 12]));
    expect(stream.meta.format).to.equal('rgb');
    expect(gmArgs()).to.equal('convert -depth 8 -size 2x2 rgb:- png:-');
  });
  for (const format of ['raw', 'png']) {
    it(`should skip the color space in a version 2 header (${format})`, async function () {
      reply = Buffer.concat([header(2, 32, 1, 16, 2, 2, ...RGBA), pixels]);
      const stream = await framebuffer(format);
      expect(await read(stream)).to.eql(pixels);
      expect(stream.meta).to.include({ version: 2, bpp: 32, size: 16, width: 2, height: 2, format: 'rgba' });
      expect(stream.meta).to.include({ red_offset: 0, blue_offset: 16, green_offset: 8, alpha_offset: 24 });
    });
  }
  it('should reject and close the connection when gm is missing', async function () {
    rmSync(join(dir, 'gm'));
    process.env.PATH = dir;
    const err = await framebuffer('png').then(
      () => undefined,
      (e) => e,
    );
    expect(err).to.have.property('code', 'ENOENT');
    await soon();
    expect(socket.closed).to.equal(true);
  });
  it("should emit 'error' and no 'end' when gm fails", async function () {
    setGm('cat; echo "bad image" >&2; exit 3');
    const stream = await framebuffer('png');
    const events: string[] = [];
    stream.on('error', (err) => events.push(err.message));
    stream.on('end', () => events.push('end'));
    stream.on('close', () => events.push('close'));
    stream.resume();
    // once() would reject on the 'error'
    await new Promise((resolve) => stream.on('close', resolve));
    expect(events).to.eql(['gm failed with exit code 3: bad image', 'close']);
  });
  it("should only warn when gm fails and the stream has no 'error' listener", async function () {
    setGm('cat >/dev/null; echo "bad image" >&2; exit 3');
    const warning = once(process, 'warning');
    const stream = await framebuffer('png');
    const events: string[] = [];
    stream.on('end', () => events.push('end'));
    stream.on('close', () => events.push('close'));
    stream.resume();
    expect((await warning)[0].message).to.equal('gm failed with exit code 3: bad image');
    await soon();
    expect(events).to.eql(['close']);
  });
  it('should keep the image for a reader that starts after gm has exited', async function () {
    setGm('head -c 60000 /dev/zero');
    const stream = await framebuffer('png');
    await soon(300);
    expect(await read(stream)).to.have.length(60000);
  });
});
