import * as Net from 'net';
import { expect } from 'chai';
import ClientModule from '../../../dist/src/adb/client.js';
import PacketModule from '../../../dist/src/adb/tcpusb/packet.js';
import ServerModule from '../../../dist/src/adb/tcpusb/server.js';

const Client = ClientModule.default;
const Packet = PacketModule.default;
const Server = ServerModule.default;

/** An adb server with one device that knows only `reverse:`, as adbd answers it. */
class FakeAdb {
  public readonly forwards = new Map<string, string>();
  public readonly asked: string[] = [];
  /** Targets dropped from the adb server's record while the device still had them. */
  public readonly dropped: string[] = [];
  private readonly record = new Map<string, string>();
  /** A remote that the device can't listen on. */
  public taken = 'tcp:80';
  /** Services that get no answer. */
  public silent = /^$/;
  private readonly conns = new Set<Net.Socket>();
  private readonly server = Net.createServer((conn) => this._serve(conn));

  public get known(): string[] {
    return [...this.record.values()];
  }

  public listen(): Promise<number> {
    return new Promise((resolve) =>
      this.server.listen(0, '127.0.0.1', () => resolve((this.server.address() as Net.AddressInfo).port)),
    );
  }

  public close(): void {
    this.conns.forEach((conn) => conn.destroy());
    this.server.close();
  }

  private _serve(conn: Net.Socket): void {
    this.conns.add(conn);
    conn.on('error', () => undefined);
    let input = '';
    conn.on('data', (chunk) => {
      input += chunk.toString();
      for (;;) {
        const length = parseInt(input.slice(0, 4), 16);
        if (isNaN(length) || input.length < 4 + length) return;
        const service = input.slice(4, 4 + length);
        input = input.slice(4 + length);
        if (service.startsWith('host:transport:')) {
          if (!this.silent.test(service)) conn.write('OKAY');
          continue;
        }
        this.asked.push(service);
        const before = [...this.forwards.values()];
        this._remember(service);
        this.dropped.push(...before.filter((target) => !this.known.includes(target)));
        if (!this.silent.test(service)) {
          conn.end(`OKAY${this._reverse(service)}`);
        }
      }
    });
  }

  private _remember(service: string): void {
    const forward = /^reverse:forward:(norebind:)?(.+);(.+)$/.exec(service);
    if (forward && !(forward[1] && this.record.has(forward[2]))) this.record.set(forward[2], forward[3]);
    if (service === 'reverse:killforward-all') this.record.clear();
    this.record.delete(service.replace('reverse:killforward:', ''));
  }

  private _reverse(service: string): string {
    const text = (value: string) => value.length.toString(16).padStart(4, '0') + value;
    const forward = /^reverse:forward:(norebind:)?(.+);(.+)$/.exec(service);
    if (forward) {
      const [, norebind, remote, local] = forward;
      if (norebind && this.forwards.has(remote)) return `FAIL${text('cannot rebind existing socket')}`;
      if (remote.startsWith('keep:')) return `FAIL${text('unknown socket specification')}`;
      if (remote === this.taken) return `FAIL${text('cannot bind listener: Permission denied')}`;
      this.forwards.set(remote === 'tcp:0' ? 'tcp:4321' : remote, local);
      return remote === 'tcp:0' ? `OKAY${text('4321')}` : 'OKAY';
    }
    if (service === 'reverse:list-forward') {
      return text([...this.forwards].map(([remote, local]) => `host-1 ${remote} ${local}\n`).join(''));
    }
    if (service === 'reverse:killforward-all') {
      this.forwards.clear();
      return 'OKAY';
    }
    const remote = service.replace('reverse:killforward:', '');
    return this.forwards.delete(remote) ? 'OKAY' : `FAIL${text(`listener '${remote}' not found`)}`;
  }
}

describe('TcpUsb reverse', function () {
  let adb: FakeAdb;
  let bridge: InstanceType<typeof Server>;
  let client: Net.Socket;
  let opened: string[];

  async function start() {
    adb = new FakeAdb();
    const port = await adb.listen();
    // Not adb, which would be started once the fake one is gone
    bridge = new Server(new Client({ host: '127.0.0.1', port, bin: 'false' }), 'serial', {});
    bridge.on('connection', (socket) => (socket.authorized = true));
    await new Promise<void>((resolve) => bridge.on('listening', resolve).listen(0, '127.0.0.1'));
    const { port: bridgePort } = (bridge as unknown as { server: Net.Server }).server.address() as Net.AddressInfo;
    client = Net.connect(bridgePort, '127.0.0.1');
    client.on('error', () => undefined);
    opened = [];
    let input = Buffer.alloc(0);
    client.on('data', (chunk) => {
      input = Buffer.concat([input, chunk]);
      while (input.length >= 24 && input.length >= 24 + input.readUInt32LE(12)) {
        const [command, arg0, arg1, length] = [0, 4, 8, 12].map((offset) => input.readUInt32LE(offset));
        const data = input.subarray(24, 24 + length).toString();
        input = input.subarray(24 + length);
        if (command === Packet.A_OPEN) opened.push(data);
        client.emit('packet', command, arg0, arg1, data);
      }
    });
  }

  let id = 100;
  /** What the client reads from the service until it is closed, null if it was not opened. */
  function ask(service: string): Promise<string | null> {
    const own = ++id;
    return new Promise((resolve) => {
      let answer: string | null = null;
      const listener = (command: number, arg0: number, arg1: number, data: string) => {
        if (arg1 !== own) return;
        if (command === Packet.A_OKAY) answer ??= '';
        if (command === Packet.A_WRTE) {
          answer += data;
          client.write(Packet.assemble(Packet.A_OKAY, own, arg0, null));
        }
        if (command === Packet.A_CLSE) {
          client.off('packet', listener);
          resolve(answer);
        }
      };
      client.on('packet', listener);
      client.write(Packet.assemble(Packet.A_OPEN, own, 0, Buffer.from(`${service}\0`)));
    });
  }

  /** Connects to what the device has for the remote; resolves with whether somebody listens there. */
  function connect(target: string): Promise<boolean> {
    return new Promise((resolve) => {
      const conn = Net.connect(+target.replace('tcp:', ''), '127.0.0.1');
      conn.on('error', () => resolve(false));
      conn.on('connect', () => setTimeout(() => resolve(true), 20));
      conn.on('close', () => undefined);
      setTimeout(() => conn.destroy(), 50);
    });
  }

  /** Has the bridge look up its adb host, given by this name, which is where the fake adb server is. */
  function rename(host: string): InstanceType<typeof Client> {
    const { client: adbClient } = bridge as unknown as { client: InstanceType<typeof Client> };
    const lookup = (_host: string, _options: unknown, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
    Object.assign(adbClient.options, { host, lookup });
    return adbClient;
  }

  async function until(done: () => boolean) {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done()).to.equal(true);
  }

  afterEach(function () {
    client.destroy();
    bridge.end();
    bridge.close();
    adb.close();
  });

  it('should connect the device to the client', async function () {
    await start();
    expect(await ask('reverse:forward:tcp:9123;tcp:8000')).to.equal('OKAY');
    expect(await connect(adb.forwards.get('tcp:9123'))).to.equal(true);
    expect(opened).to.deep.equal(['tcp:8000\0']);
  });

  it('should replace, list and remove forwards', async function () {
    await start();
    await ask('reverse:forward:tcp:9123;tcp:8000');
    const first = adb.forwards.get('tcp:9123');
    expect(await ask('reverse:forward:tcp:9123;tcp:8001')).to.equal('OKAY');
    const second = adb.forwards.get('tcp:9123');
    expect([await connect(first), await connect(second)]).to.deep.equal([false, true]);
    expect(opened).to.deep.equal(['tcp:8001\0']);

    expect(await ask('reverse:list-forward')).to.contain(`tcp:9123 ${second}`);
    expect(await ask('reverse:killforward:tcp:9123')).to.equal('OKAY');
    expect(await connect(second)).to.equal(false);

    await ask('reverse:forward:tcp:9123;tcp:8000');
    const third = adb.forwards.get('tcp:9123');
    expect(await ask('reverse:killforward-all')).to.equal('OKAY');
    expect(await connect(third)).to.equal(false);
  });

  it('should keep the adb server forward record in step with the device', async function () {
    await start();
    await ask('reverse:forward:tcp:9123;tcp:8000');
    await ask('reverse:forward:tcp:9123;tcp:8001');
    await ask('reverse:killforward:tcp:9123');
    await ask('reverse:forward:tcp:9123;tcp:8000');
    await ask('reverse:forward:tcp:9124;tcp:8000');
    await ask('reverse:killforward-all');
    await ask('reverse:forward:tcp:0;tcp:8000');
    client.end();
    await until(() => adb.asked.includes('reverse:killforward:tcp:4321'));
    expect(adb.dropped).to.deep.equal([]);
  });

  it('should open no more streams once the client has asked to remove or replace a forward', async function () {
    await start();
    for (const service of [
      'reverse:killforward:tcp:9123',
      'reverse:killforward-all',
      'reverse:forward:tcp:9123;tcp:8001',
    ]) {
      await ask('reverse:forward:tcp:9123;tcp:8000');
      const target = adb.forwards.get('tcp:9123');
      const count = adb.asked.length;
      adb.silent = /^reverse:/;
      void ask(service);
      await until(() => adb.asked.length > count);
      expect(await connect(target)).to.equal(true);
      expect(opened, service).to.deep.equal([]);
      client.destroy();
      bridge.close();
      adb.close();
      await start();
    }
  });

  it('should keep the forward when the device refuses to replace it', async function () {
    await start();
    await ask('reverse:forward:tcp:9123;tcp:8000');
    expect(await ask('reverse:forward:norebind:tcp:9123;tcp:8001')).to.match(/^FAIL.*cannot rebind/);
    expect(await connect(adb.forwards.get('tcp:9123'))).to.equal(true);
    expect(opened).to.deep.equal(['tcp:8000\0']);

    expect(await ask('reverse:killforward:tcp:1')).to.match(/^FAIL.*not found/);
    expect(await connect(adb.forwards.get('tcp:9123'))).to.equal(true);
  });

  it('should know a tcp:0 forward by the port that the device chose', async function () {
    await start();
    expect(await ask('reverse:forward:tcp:0;tcp:8000')).to.equal('OKAY00044321');
    const target = adb.forwards.get('tcp:4321');
    // The adb server keeps only one target for tcp:0
    expect(adb.asked).to.include(`reverse:forward:tcp:4321;${target}`);
    expect(await ask('reverse:killforward:tcp:4321')).to.equal('OKAY');
    expect(await connect(target)).to.equal(false);
  });

  it('should have the adb server know the target of a norebind forward that was refused before', async function () {
    await start();
    adb.taken = 'localabstract:a'; // By a program on the device
    expect(await ask('reverse:forward:localabstract:a;tcp:8000')).to.match(/^FAIL/);
    adb.taken = 'tcp:80';
    expect(await ask('reverse:forward:norebind:localabstract:a;tcp:8000')).to.equal('OKAY');
    const target = adb.forwards.get('localabstract:a');
    expect(adb.known).to.include(target);
  });

  it('should refuse what it does not understand, and leave the device alone', async function () {
    await start();
    for (const service of [
      'reverse:',
      'reverse:forward:tcp:1',
      'reverse:forward:;tcp:8000',
      'reverse:forward:tcp:1;',
      'reverse:forward:tcp:1;*',
      'reverse:forward:tcp:1;tcp:8000;tcp:2',
      'reverse:forward:tcp:1;tcp:8000\n',
      'reverse:forward:tcp:1\0;tcp:8000',
      'reverse:forward:tcp:1;tcp:8000\0x',
      'reverse:forward:localabstract:a b;tcp:8000',
      `reverse:forward:tcp:${'1'.repeat(1024)};tcp:8000`,
      'reverse:killforward:',
      'reverse:killforward:tcp:1;tcp:2',
      'reverse:killforward-all:',
      'reverse:list-forward:',
      'reverse:Forward:tcp:1;tcp:8000',
    ]) {
      expect(await ask(service), JSON.stringify(service)).to.match(/^FAIL001bunsupported reverse request$/i);
    }
    expect(adb.asked).to.deep.equal([]);
  });

  it('should tell by the address whether the adb server is on this host', async function () {
    await start();
    rename('adb.example.test');
    expect(await ask('reverse:forward:tcp:9123;tcp:8000')).to.equal('OKAY');
  });

  it('should refuse to forward for an adb server on another host, and keep the connection', async function () {
    await start();
    // Also when it is called localhost
    const adbClient = rename('localhost');
    const connection = adbClient.connection.bind(adbClient);
    adbClient.connection = async () => {
      const conn = await connection();
      Object.defineProperty(conn.socket, 'remoteAddress', { value: '10.0.0.1' });
      return conn;
    };
    expect(await ask('reverse:forward:tcp:9123;tcp:8000')).to.match(/^FAIL.*same host/);
    expect(adb.asked).to.deep.equal(['reverse:list-forward']);
    expect(await ask('reverse:list-forward')).to.equal('0000');
  });

  for (const [how, leave] of [
    ['closes the connection', () => client.end()],
    ['vanishes', () => client.resetAndDestroy()],
    ['is disconnected', () => bridge.end()],
  ] as Array<[string, () => void]>) {
    it(`should remove only its own forwards when the client ${how}`, async function () {
      await start();
      await ask('reverse:forward:tcp:9123;tcp:8000');
      await ask('reverse:forward:tcp:0;tcp:8000');
      await ask('reverse:forward:tcp:9124;tcp:8000');
      const target = adb.forwards.get('tcp:9123');
      adb.forwards.set('tcp:9124', 'tcp:5'); // Somebody else took it over
      adb.forwards.set('tcp:9125', 'tcp:6');
      leave();
      await until(() => adb.forwards.size === 2);
      expect([...adb.forwards.keys()]).to.deep.equal(['tcp:9124', 'tcp:9125']);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await connect(target)).to.equal(false);
    });
  }

  it('should remove a forward whose answer the client did not wait for', async function () {
    await start();
    client.write(Packet.assemble(Packet.A_OPEN, 1, 0, Buffer.from('reverse:forward:tcp:9123;tcp:8000\0')));
    await until(() => adb.asked.length > 0);
    client.destroy();
    await until(() => adb.asked.includes('reverse:killforward:tcp:9123'));
    expect(adb.forwards.size).to.equal(0);
  });

  it('should go on after a request that the device does not answer', async function () {
    this.timeout(8000);
    await start();
    adb.silent = /tcp:9123/;
    const unanswered = ask('reverse:forward:tcp:9123;tcp:8000');
    expect(await ask('reverse:forward:tcp:9124;tcp:8000')).to.equal('OKAY');
    expect(await unanswered).to.equal(null);
  });

  it('should remove the other forwards when the device does not answer for one', async function () {
    this.timeout(10000);
    await start();
    for (const port of [1, 2, 3]) await ask(`reverse:forward:tcp:${port};tcp:8000`);
    adb.silent = /killforward:tcp:1$/;
    client.destroy();
    for (let i = 0; i < 700 && adb.forwards.size > 1; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect([...adb.forwards.keys()]).to.deep.equal(['tcp:1']);
  });

  it('should end when the adb server does not answer', async function () {
    this.timeout(10000);
    await start();
    await ask('reverse:forward:tcp:9123;tcp:8000');
    const target = adb.forwards.get('tcp:9123');
    adb.silent = /^host:transport/;
    client.destroy();
    for (let i = 0; i < 70 && (await connect(target)); i++) await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await connect(target)).to.equal(false);
  });

  it('should give up on a device that does not answer', async function () {
    this.timeout(8000);
    await start();
    await ask('reverse:forward:tcp:9123;tcp:8000');
    const target = adb.forwards.get('tcp:9123');
    adb.silent = /list-forward/;
    client.destroy();
    await until(() => adb.asked.includes('reverse:list-forward'));
    expect(await connect(target)).to.equal(true);
    await new Promise((resolve) => setTimeout(resolve, 5000));
    expect(await connect(target)).to.equal(false);
  });
});
