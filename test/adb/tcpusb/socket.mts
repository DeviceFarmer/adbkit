import * as Crypto from 'crypto';
import * as Net from 'net';
import forge from 'node-forge';
import { expect } from 'chai';
import ClientModule from '../../../dist/src/adb/client.js';
import PacketModule from '../../../dist/src/adb/tcpusb/packet.js';
import SocketModule from '../../../dist/src/adb/tcpusb/socket.js';
import type SocketOptions from '../../../dist/src/SocketOptions.js';
import MockDuplex from '../../mock/duplex.mts';
import MockConnection from '../../mock/connection.mts';
import ProtocolModule from '../../../dist/src/adb/protocol.js';

const Client = ClientModule.default;
const Packet = PacketModule.default;
const Socket = SocketModule.default;
const Protocol = ProtocolModule.default;

interface Written {
  command: number;
  arg0: number;
  arg1: number;
  data: Buffer;
}

function setup(host = '127.0.0.1', options: SocketOptions = {}) {
  const duplex = new MockDuplex() as MockDuplex & { setNoDelay: () => void };
  duplex.setNoDelay = () => undefined;
  const written: Written[] = [];
  const waiters: Array<() => void> = [];
  duplex.on('write', (chunk: Buffer) => {
    written.push({
      command: chunk.readUInt32LE(0),
      arg0: chunk.readUInt32LE(4),
      arg1: chunk.readUInt32LE(8),
      data: chunk.slice(24),
    });
    waiters.splice(0).forEach((fn) => fn());
  });
  const socket = new Socket(new Client({ host, port: 5037 }), 'serial', duplex as unknown as Net.Socket, options);
  (socket as unknown as { authorized: boolean }).authorized = true;
  const next = (command: number): Promise<Written> =>
    new Promise((resolve) => {
      const check = () => {
        const i = written.findIndex((p) => p.command === command);
        if (i === -1) return waiters.push(check);
        resolve(written.splice(i, 1)[0]);
      };
      check();
    });
  const receive = (command: number, arg0: number, arg1: number, data?: Buffer) =>
    duplex.causeRead(Packet.assemble(command, arg0, arg1, data));
  return { socket, next, receive, duplex };
}

// Sets up a forward from the device's tcp:9123 to the client's tcp:8000 and returns the local port the device got.
async function forward(socket: InstanceType<typeof Socket>): Promise<number> {
  let port = 0;
  const transport = {
    socket: { remoteAddress: '127.0.0.1' },
    end: () => undefined,
    write: (data: Buffer) => (port = +data.toString().split('tcp:').pop()),
    parser: {
      readAscii: () => Promise.resolve(Protocol.OKAY),
      readAll: () => Promise.resolve(Buffer.from(Protocol.OKAY)),
    },
  };
  const device = { transport: () => Promise.resolve(transport) };
  (socket as unknown as { client: InstanceType<typeof Client> }).client.getDevice = () => device as never;
  await socket.reverses.handle('reverse:forward:tcp:9123;tcp:8000');
  return port;
}

describe('TcpUsb Socket reverse', function () {
  it('should relay a device connection to the client, flushing it after a half-close', async function () {
    const { socket, next, receive } = setup();
    const conn = Net.connect(await forward(socket), '127.0.0.1');
    const received: Buffer[] = [];
    conn.on('data', (chunk) => received.push(chunk));
    conn.write('ping');

    const open = await next(Packet.A_OPEN);
    expect(open.data.toString()).to.equal('tcp:8000\x00');
    conn.end(); // Before the client's A_OKAY: the data must still reach it.

    receive(Packet.A_OKAY, 7, open.arg0);
    const write = await next(Packet.A_WRTE);
    expect([write.arg0, write.arg1]).to.deep.equal([open.arg0, 7]);
    expect(write.data.toString()).to.equal('ping');

    receive(Packet.A_WRTE, 7, open.arg0, Buffer.from('pong'));
    const ack = await next(Packet.A_OKAY);
    expect([ack.arg0, ack.arg1]).to.deep.equal([open.arg0, 7]);

    receive(Packet.A_OKAY, 7, open.arg0);
    const close = await next(Packet.A_CLSE);
    expect([close.arg0, close.arg1]).to.deep.equal([open.arg0, 7]);
    await new Promise((resolve) => conn.on('close', resolve));
    expect(Buffer.concat(received).toString()).to.equal('pong');
    socket.end();
  });
});

describe('TcpUsb Socket delayed_ack', function () {
  async function relay(delayed: boolean) {
    const { socket, next, receive } = setup();
    (socket as unknown as { delayedAck: boolean }).delayedAck = delayed;
    const conn = Net.connect(await forward(socket), '127.0.0.1');
    const open = await next(Packet.A_OPEN);
    return { socket, next, receive, conn, open };
  }

  it('should enable delayed_ack only when the client lists it', async function () {
    for (const [banner, expected] of [
      ['host::features=shell_v2,cmd,delayed_ack\x00', true],
      ['host::features=shell_v2,cmd\x00', false],
      ['host::\x00', false],
    ] as Array<[string, boolean]>) {
      const { socket, next, receive } = setup();
      receive(Packet.A_CNXN, 0x01000001, 1024 * 1024, Buffer.from(banner));
      await next(Packet.A_AUTH);
      expect(socket.delayedAck, banner).to.equal(expected);
      socket.end();
    }
  });

  it('should keep several packets in flight with delayed_ack', async function () {
    const { socket, next, receive, conn, open } = await relay(true);
    expect(open.arg1).to.equal(32 * 1024 * 1024);
    receive(Packet.A_OKAY, 7, open.arg0, Buffer.from([0, 0, 0, 2])); // 32 MiB credit
    conn.write(Buffer.alloc(3 * socket.maxPayload));
    for (let i = 0; i < 3; i++) {
      expect((await next(Packet.A_WRTE)).data.length).to.equal(socket.maxPayload);
    }

    receive(Packet.A_WRTE, 7, open.arg0, Buffer.from('pong'));
    const ack = await next(Packet.A_OKAY);
    expect(ack.data.readUInt32LE(0)).to.equal(4);
    conn.destroy();
    socket.end();
  });

  it('should stop at the credit the client gave', async function () {
    const { socket, next, receive, conn, open } = await relay(true);
    const credit = Buffer.alloc(4);
    credit.writeInt32LE(socket.maxPayload, 0);
    receive(Packet.A_OKAY, 7, open.arg0, credit);
    conn.write(Buffer.alloc(2 * socket.maxPayload));
    await next(Packet.A_WRTE);
    const more = next(Packet.A_WRTE);
    const early = await Promise.race([more.then(() => true), new Promise((r) => setTimeout(() => r(false), 100))]);
    expect(early).to.equal(false);
    receive(Packet.A_OKAY, 7, open.arg0, credit);
    expect((await more).data.length).to.equal(socket.maxPayload);
    conn.destroy();
    socket.end();
  });

  it('should keep one packet in flight without delayed_ack', async function () {
    const { socket, next, receive, conn, open } = await relay(false);
    expect(open.arg1).to.equal(0);
    receive(Packet.A_OKAY, 7, open.arg0);
    conn.write(Buffer.alloc(2 * socket.maxPayload));
    await next(Packet.A_WRTE);
    const more = next(Packet.A_WRTE);
    const early = await Promise.race([more.then(() => true), new Promise((r) => setTimeout(() => r(false), 100))]);
    expect(early).to.equal(false);
    receive(Packet.A_OKAY, 7, open.arg0);
    await more;
    receive(Packet.A_WRTE, 7, open.arg0, Buffer.from('pong'));
    expect((await next(Packet.A_OKAY)).data.length).to.equal(0);
    conn.destroy();
    socket.end();
  });
});

describe('TcpUsb Socket banner', function () {
  // Without a connection() the stub client can't tell the device's features, like a failing adb server.
  async function banner(delayed: boolean, connection?: () => Promise<MockConnection>): Promise<string> {
    const { socket } = setup();
    const internals = socket as unknown as {
      delayedAck: boolean;
      client: unknown;
      _deviceId: () => Promise<Buffer>;
    };
    internals.delayedAck = delayed;
    internals.client = {
      getDevice: () => ({
        getProperties: () =>
          Promise.resolve({ 'ro.product.name': 'n', 'ro.product.model': 'm', 'ro.product.device': 'd' }),
      }),
      connection,
    };
    const id = (await internals._deviceId()).toString();
    socket.end();
    return id;
  }

  // An adb server that answers host-serial:serial:features with the given list.
  const adbServer = (features: string) => () => {
    const conn = new MockConnection();
    conn.getSocket().on('write', (chunk: Buffer) => {
      expect(chunk.toString()).to.equal(Protocol.encodeData('host-serial:serial:features').toString());
      conn.getSocket().causeRead(Protocol.OKAY);
      conn.getSocket().causeRead(Protocol.encodeData(features));
      conn.getSocket().causeEnd();
    });
    return Promise.resolve(conn);
  };
  const device =
    'shell_v2,cmd,abb_exec,abb,devraw,sendrecv_v2,openscreen_mdns,server_status,some_future_feature,delayed_ack';

  it("should list the device's features that it relays", async function () {
    expect(await banner(false, adbServer(device))).to.equal(
      'device::ro.product.name=n;ro.product.model=m;ro.product.device=d;features=shell_v2,cmd,sendrecv_v2;\x00',
    );
  });

  it("should add delayed_ack to the device's features when the client listed it", async function () {
    expect(await banner(true, adbServer(device))).to.equal(
      'device::ro.product.name=n;ro.product.model=m;ro.product.device=d;features=shell_v2,cmd,sendrecv_v2,delayed_ack;\x00',
    );
  });

  it('should end its connection to the adb server', async function () {
    let ended = 0;
    const server = adbServer(device);
    const counted = () =>
      server().then((conn) => {
        const end = conn.end.bind(conn);
        conn.end = () => {
          ended += 1;
          return end();
        };
        return conn;
      });
    await banner(false, counted);
    expect(ended).to.equal(1);
  });

  it('should list no features when the device has none it relays', async function () {
    expect(await banner(false, adbServer('delayed_ack,server_status'))).to.equal(
      'device::ro.product.name=n;ro.product.model=m;ro.product.device=d;\x00',
    );
  });

  it('should fall back to its own features when the adb server fails', async function () {
    const fail = () => {
      const conn = new MockConnection();
      conn.getSocket().on('write', () => {
        conn.getSocket().causeRead(Protocol.FAIL);
        conn.getSocket().causeRead(Protocol.encodeData("device 'serial' not found"));
        conn.getSocket().causeEnd();
      });
      return Promise.resolve(conn);
    };
    expect(await banner(true, fail)).to.equal(
      'device::ro.product.name=n;ro.product.model=m;ro.product.device=d;features=delayed_ack;\x00',
    );
    const refused = () => Promise.reject(new Error('connect ECONNREFUSED'));
    expect(await banner(true, refused)).to.equal(
      'device::ro.product.name=n;ro.product.model=m;ro.product.device=d;features=delayed_ack;\x00',
    );
  });

  it('should list delayed_ack as its own ;-terminated property', async function () {
    expect(await banner(true)).to.equal(
      'device::ro.product.name=n;ro.product.model=m;ro.product.device=d;features=delayed_ack;\x00',
    );
  });

  it('should list no features without delayed_ack', async function () {
    expect(await banner(false)).to.equal('device::ro.product.name=n;ro.product.model=m;ro.product.device=d;\x00');
  });
});

describe('TcpUsb Socket known public keys', function () {
  const token = Buffer.alloc(20, 7);
  const pair = (e = 0x10001) => forge.pki.rsa.generateKeyPair({ bits: 1024, e });
  // adb signs the 20-byte token as if it were a SHA-1 digest.
  const sign = (key: forge.pki.rsa.PrivateKey) => {
    const md = forge.md.sha1.create();
    md.digest = () => forge.util.createBuffer(token.toString('binary'));
    return Buffer.from(key.sign(md), 'binary');
  };
  // adb's RSAPublicKey struct (len, n0inv, n and rr little-endian, e), base64 and NUL-terminated.
  const adbPublicKey = (key: forge.pki.rsa.PublicKey) => {
    const len = 128;
    const n = Buffer.from(key.n.toString(16).padStart(len * 2, '0'), 'hex').reverse();
    const struct = Buffer.alloc(4 + 4 + len + len + 4);
    struct.writeUInt32LE(len / 4, 0);
    n.copy(struct, 8);
    struct.writeUInt32LE(key.e.intValue(), 8 + len + len);
    return Buffer.from(`${struct.toString('base64')}\0`);
  };

  // Signs a DigestInfo with garbage after the algorithm's NULL parameters, which node-forge 1.4.0 accepts and
  // which lets anyone forge signatures for exponent 3 keys (GHSA-86w9-cpqp-85rv). node-forge 1.4.2 throws on it.
  const signWithGarbage = (key: forge.pki.rsa.PrivateKey) => {
    const algorithm = Buffer.from('300e06052b0e03021a05000403414141', 'hex');
    const body = Buffer.concat([algorithm, Buffer.from([0x04, token.length]), token]);
    const digestInfo = Buffer.concat([Buffer.from([0x30, body.length]), body]);
    const padding = Buffer.alloc(128 - 3 - digestInfo.length, 0xff);
    const block = Buffer.concat([Buffer.from([0, 1]), padding, Buffer.from([0]), digestInfo]);
    const signature = new forge.jsbn.BigInteger(block.toString('hex'), 16).modPow(key.d, key.n);
    return Buffer.from(signature.toString(16).padStart(256, '0'), 'hex');
  };

  // Sends one AUTH packet (and optionally the public key), then reports whether the bridge accepted the client,
  // challenged it again or closed the connection, and any 'error' it emitted.
  async function authenticate(knownPublicKeys: forge.pki.rsa.PublicKey[], signature?: Buffer, publicKey?: Buffer) {
    const { socket, next, receive } = setup('127.0.0.1', { knownPublicKeys } as SocketOptions);
    const internals = socket as unknown as { token: Buffer; _acceptConnection: () => Promise<boolean> };
    internals.token = token;
    const errors: Error[] = [];
    socket.on('error', (err: Error) => errors.push(err));
    const accepted = new Promise<string>((resolve) => {
      internals._acceptConnection = () => {
        resolve('accepted');
        return Promise.resolve(true);
      };
    });
    const ended = new Promise<string>((resolve) => socket.once('end', () => resolve('ended')));
    const challenged = () => next(Packet.A_AUTH).then(() => 'challenged');
    receive(Packet.A_AUTH, 2, 0, signature);
    let outcome = await Promise.race([accepted, ended, challenged()]);
    if (publicKey && outcome === 'challenged') {
      receive(Packet.A_AUTH, 3, 0, publicKey);
      outcome = await Promise.race([accepted, ended, challenged()]);
    }
    socket.end();
    return { outcome, errors };
  }

  it('should ask again instead of failing when no known key made the signature', async function () {
    const [client, other] = [pair(), pair()];
    expect(await authenticate([other.publicKey], sign(client.privateKey))).to.deep.equal({
      outcome: 'challenged',
      errors: [],
    });
  });

  it('should accept a signature from a later known key', async function () {
    const [client, other] = [pair(), pair()];
    expect(await authenticate([other.publicKey, client.publicKey], sign(client.privateKey))).to.deep.equal({
      outcome: 'accepted',
      errors: [],
    });
  });

  it('should close the connection on a missing signature', async function () {
    expect(await authenticate([pair().publicKey])).to.deep.equal({ outcome: 'ended', errors: [] });
  });

  it('should close the connection when the public key did not make the signature', async function () {
    const [client, other] = [pair(), pair()];
    const result = await authenticate([], sign(client.privateKey), adbPublicKey(other.publicKey));
    expect(result).to.deep.equal({ outcome: 'ended', errors: [] });
  });
  it('should check only the first signature against the known keys', async function () {
    const client = pair();
    let checks = 0;
    const known = Object.defineProperty({ ...pair().publicKey }, 'n', {
      get: () => {
        checks++;
        return client.publicKey.n;
      },
    });
    const { socket, next, receive } = setup('127.0.0.1', { knownPublicKeys: [known] } as unknown as SocketOptions);
    (socket as unknown as { token: Buffer }).token = token;
    for (let i = 0; i < 5; i++) {
      receive(Packet.A_AUTH, 2, 0, Buffer.from('no signature'));
      await next(Packet.A_AUTH);
    }
    expect(checks).to.equal(1);
    socket.end();
  });

  it('should answer 100 packets of a client that is not authorized, then close', async function () {
    const { socket, next, receive } = setup();
    (socket as unknown as { authorized: boolean }).authorized = false;
    const ended = new Promise((resolve) => socket.once('end', () => resolve('ended')));
    for (let i = 0; i < 100; i++) {
      receive(Packet.A_SYNC, 1, 0);
      await next(Packet.A_SYNC);
    }
    receive(Packet.A_SYNC, 1, 0);
    expect(await Promise.race([ended, next(Packet.A_SYNC)])).to.equal('ended');
  });

  it('should call the auth handler once per connection', async function () {
    const client = pair();
    let calls = 0;
    const auth = () => {
      calls++;
      return new Promise<void>(() => undefined);
    };
    const { socket, next, receive } = setup('127.0.0.1', { auth });
    (socket as unknown as { token: Buffer }).token = token;
    receive(Packet.A_AUTH, 2, 0, sign(client.privateKey));
    await next(Packet.A_AUTH);
    for (let i = 0; i < 5; i++) {
      receive(Packet.A_AUTH, 3, 0, adbPublicKey(client.publicKey));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).to.equal(1);
    socket.end();
  });

  it('should not accept a signature that was changed', async function () {
    const client = pair();
    const signature = sign(client.privateKey);
    signature[signature.length - 1] ^= 1;
    expect(await authenticate([client.publicKey], signature)).to.deep.equal({ outcome: 'challenged', errors: [] });
  });

  it('should accept a signature from an exponent 3 key', async function () {
    const client = pair(3);
    expect(await authenticate([], sign(client.privateKey), adbPublicKey(client.publicKey))).to.deep.equal({
      outcome: 'accepted',
      errors: [],
    });
  });

  it('should not accept garbage in the DigestInfo from a known key', async function () {
    const client = pair(3);
    const signature = signWithGarbage(client.privateKey);
    // The padding is valid and ends in the token; only the DigestInfo has garbage in it. Checked with OpenSSL,
    // since newer node-forge versions throw on such a signature.
    const decrypted = Crypto.publicDecrypt(
      { key: forge.pki.publicKeyToPem(client.publicKey), padding: Crypto.constants.RSA_PKCS1_PADDING },
      signature,
    );
    expect(decrypted.subarray(-token.length)).to.deep.equal(token);
    expect(decrypted.includes(Buffer.from('AAA'))).to.equal(true);
    expect(await authenticate([client.publicKey], signature)).to.deep.equal({ outcome: 'challenged', errors: [] });
  });

  it('should close the connection on garbage in the DigestInfo with the public key', async function () {
    const client = pair(3);
    const signature = signWithGarbage(client.privateKey);
    const result = await authenticate([], signature, adbPublicKey(client.publicKey));
    expect(result).to.deep.equal({ outcome: 'ended', errors: [] });
  });
});

describe('TcpUsb Socket errors', function () {
  it("should end even when nobody listens for 'error'", async function () {
    const warnings: unknown[] = [];
    const emitWarning = process.emitWarning;
    process.emitWarning = ((warning: unknown) => warnings.push(warning)) as typeof process.emitWarning;
    try {
      const { socket, receive } = setup();
      const ended = new Promise((resolve) => socket.once('end', resolve));
      receive(0x12345678, 0, 0);
      await ended;
      await new Promise((resolve) => setImmediate(resolve));
      expect(warnings).to.have.length(1);
      expect((warnings[0] as Error).message).to.match(/Unknown command/);
    } finally {
      process.emitWarning = emitWarning;
    }
  });
});

describe('TcpUsb Socket packet length', function () {
  const header = (command: number, length: number) => {
    const packet = Packet.assemble(command, 1, 0, Buffer.from('x')).subarray(0, 24);
    packet.writeUInt32LE(length, 12);
    return packet;
  };
  const outcome = async (socket: InstanceType<typeof Socket>) =>
    Promise.race([
      new Promise((resolve) => socket.once('end', () => resolve('ended'))),
      new Promise((resolve) => setTimeout(() => resolve('open'), 50)),
    ]);

  for (const [command, name] of [
    [Packet.A_CNXN, 'banner'],
    [Packet.A_AUTH, 'key'],
    [Packet.A_OPEN, 'service name'],
  ] as Array<[number, string]>) {
    it(`should refuse a ${name} over 8 KiB from a client that is not authorized, before it arrives`, async function () {
      const { socket, duplex } = setup();
      const result = outcome(socket);
      duplex.causeRead(header(command, 8 * 1024 + 1));
      expect(await result).to.equal('ended');
    });
  }

  it('should not keep what arrives after an invalid packet', async function () {
    const { socket, duplex } = setup();
    const reader = (socket as unknown as { reader: { buffer?: Buffer } }).reader;
    const result = outcome(socket);
    duplex.causeRead(Buffer.concat([header(Packet.A_AUTH, 8 * 1024 + 1), Buffer.alloc(4096)]));
    expect(await result).to.equal('ended');
    expect(reader.buffer).to.equal(undefined);
  });

  it('should wait for the rest of a packet of 8 KiB', async function () {
    const { socket, duplex } = setup();
    const result = outcome(socket);
    duplex.causeRead(header(Packet.A_AUTH, 8 * 1024));
    expect(await result).to.equal('open');
    socket.end();
  });

  it('should take up to 1 MiB from an authorized client', async function () {
    for (const [length, expected] of [
      [1024 * 1024, 'open'],
      [1024 * 1024 + 1, 'ended'],
    ] as Array<[number, string]>) {
      const { socket, next, duplex } = setup();
      const internals = socket as unknown as {
        _deviceId: () => Promise<Buffer>;
        _acceptConnection: () => Promise<boolean>;
      };
      internals._deviceId = () => Promise.resolve(Buffer.from('device::\x00'));
      await internals._acceptConnection();
      await next(Packet.A_CNXN);
      const result = outcome(socket);
      duplex.causeRead(header(Packet.A_WRTE, length));
      expect(await result).to.equal(expected);
      socket.end();
    }
  });
});
