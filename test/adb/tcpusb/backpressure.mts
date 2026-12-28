import * as Net from 'net';
import { expect } from 'chai';
import PacketModule from '../../../dist/src/adb/tcpusb/packet.js';
import SocketModule from '../../../dist/src/adb/tcpusb/socket.js';

const Packet = PacketModule.default;
const Socket = SocketModule.default;
const CREDIT = 0x7fffffff;

/** A bridge whose device answers every service with 64 MiB of data, all of it the first byte of the service's name. */
async function setup() {
  let bridge: InstanceType<typeof Socket>;
  let conn: Net.Socket;
  const sources: Net.Socket[] = [];
  const device = Net.createServer((source) => {
    sources.push(source);
    source.on('error', () => undefined);
    source.once('data', (name) => {
      source.write('OKAY');
      const chunk = Buffer.alloc(65536, name.toString().slice(4, 5));
      let left = 1024;
      const fill = () => {
        while (left-- > 0 && source.write(chunk));
      };
      source.on('drain', fill);
      fill();
    });
  });
  await new Promise<void>((resolve) => device.listen(0, '127.0.0.1', resolve));
  const { default: Connection } = (await import('../../../dist/src/adb/connection.js')).default;
  const adb = {
    getDevice: () => ({
      transport: () =>
        new Connection({ port: (device.address() as Net.AddressInfo).port, host: '127.0.0.1' }).connect(),
    }),
  };
  const server = Net.createServer((socket) => {
    conn = socket;
    bridge = new Socket(adb as never, 'serial', socket);
    Object.assign(bridge, { authorized: true, delayedAck: true, maxPayload: 1024 * 1024 });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = Net.connect((server.address() as Net.AddressInfo).port, '127.0.0.1');
  client.on('error', () => undefined);
  await new Promise((resolve) => server.once('connection', resolve));
  const open = (id: number, name: string) =>
    client.write(Packet.assemble(Packet.A_OPEN, id, CREDIT, Buffer.from(`${name}\0`)));
  const close = () => {
    client.destroy();
    bridge.end();
    sources.forEach((source) => source.destroy());
    server.close();
    device.close();
  };
  return { client, open, close, sources, buffered: () => conn.writableLength };
}

describe('TcpUsb Socket with a client that reads slowly', function () {
  it('should not buffer more than one packet, whatever the client allows', async function () {
    const { client, open, close, buffered } = await setup();
    client.pause();
    open(1, 'a');
    let most = 0;
    for (let i = 0; i < 50; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      most = Math.max(most, buffered());
    }
    close();
    expect(most).to.be.greaterThan(0);
    expect(most).to.be.at.most(1024 * 1024 + 24);
  });

  it('should close the connection to the device when the client closes a stream it did not read', async function () {
    const { client, open, close, sources } = await setup();
    client.pause();
    open(1, 'a');
    open(2, 'b');
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The ids of the bridge begin with 2
    [2, 3].forEach((id) => client.write(Packet.assemble(Packet.A_CLSE, id - 1, id, null)));
    for (let i = 0; i < 100 && !sources.every((source) => source.destroyed); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const destroyed = sources.map((source) => source.destroyed);
    close();
    expect(destroyed).to.deep.equal([true, true]);
  });

  it('should go on when the client reads again, and not serve one stream after the other', async function () {
    const { client, open, close } = await setup();
    client.pause();
    const names = ['a', 'b', 'c'];
    names.forEach((name, i) => open(i + 1, name));
    await new Promise((resolve) => setTimeout(resolve, 100));

    const received: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
    let input = Buffer.alloc(0);
    client.on('data', (chunk) => {
      input = Buffer.concat([input, chunk]);
      while (input.length >= 24 && input.length >= 24 + input.readUInt32LE(12)) {
        const length = input.readUInt32LE(12);
        if (input.readUInt32LE(0) === Packet.A_WRTE) {
          const id = input.readUInt32LE(8);
          expect(input.toString('latin1', 24, 25)).to.equal(names[id - 1]);
          received[id] += length;
        }
        input = input.subarray(24 + length);
      }
    });
    client.resume();
    for (let i = 0; i < 150 && Object.values(received).some((bytes) => bytes < 5e6); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    close();
    const amounts = Object.values(received);
    expect(Math.min(...amounts)).to.be.at.least(5e6);
    expect(Math.max(...amounts)).to.be.lessThan(1024 * 65536);
  });
});
