import * as Net from 'net';
import d from 'debug';
import Client from '../client';
import Connection from '../connection';
import Parser from '../parser';
import Protocol from '../protocol';

const debug = d('adb:tcpusb:reverses');
// How long the device may take for an answer, which it gives at once.
const TIMEOUT = 5000;
// <remote>;<local>, as every adbd version splits it: older ones split at the first ';', newer ones allow only one.
// No spaces in the remote, as the device separates with them when it lists its forwards.
const FORWARD = /^reverse:forward:(norebind:)?([^;\s\p{Cc}]{1,1024});([^;*\p{Cc}][^;\p{Cc}]*)$/u;
const KILL = /^reverse:killforward:([^;\s\p{Cc}]{1,1024})$/u;

interface Forward {
  remote: string;
  target: string;
}

interface Listener {
  server: Net.Server;
  /** What the device connects to, as it lists it. */
  target: string;
  /** The client has asked to replace or remove it. */
  leaving?: boolean;
}

function fail(message: string): Buffer {
  return Buffer.concat([Buffer.from(Protocol.FAIL), Protocol.encodeData(message)]);
}

function isFail(answer: Buffer): boolean {
  return answer.toString().startsWith(Protocol.FAIL);
}

function isLoopback(address?: string): boolean {
  return !!address && (address === '::1' || /^(::ffff:)?127\./.test(address));
}

/**
 * The `adb reverse` forwards of one client. The device's adbd connects them to its adb server, not to our client. So
 * we listen on a local port for each, give that port to the device and pass on the connections.
 */
export default class Reverses {
  private listeners = new Map<string, Listener>();
  // One change at a time, so that `listeners` matches the device.
  private queue: Promise<unknown> = Promise.resolve();
  private ended = false;

  constructor(
    private readonly client: Client,
    private readonly serial: string,
    private readonly connected: (local: string, conn: Net.Socket) => void,
  ) {}

  /** Whether `handle()` has to answer the service, rather than the device alone. */
  public static handles(name: string): boolean {
    return name.startsWith('reverse:') && name !== 'reverse:list-forward';
  }

  /** Runs the service on the device and resolves with the answer for the client. */
  public handle(name: string): Promise<Buffer> {
    const [, norebind = '', remote, local] = FORWARD.exec(name) || [];
    const kill = KILL.exec(name);
    // The client has asked to drop or replace these, so no new stream should go out for them
    const leaving = [...this.listeners].filter(([each]) =>
      remote ? !norebind && each === remote : name === 'reverse:killforward-all' || each === kill?.[1],
    );
    leaving.forEach(([, listener]) => (listener.leaving = true));
    const result = this.queue
      .then(() => {
        if (this.ended) {
          throw new Error('The client is gone');
        }
        if (remote) {
          return this._forward(norebind, remote, local);
        }
        if (kill || name === 'reverse:killforward-all') {
          return this._kill(name, kill?.[1]);
        }
        return fail('unsupported reverse request');
      })
      .then((answer) => {
        if (isFail(answer)) {
          // They are still there
          leaving.forEach(([, listener]) => (listener.leaving = false));
        }
        return answer;
      });
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Removes from the device what this client left there. Something else may have taken over a remote since. */
  public end(): Promise<void> {
    this.ended = true;
    // The ports stay taken until then, so that no other program takes them.
    return this.queue
      .then(() => this._removeAll())
      .catch((err) => debug(`Unable to remove the forwards: ${err.message}`))
      .then(() => {
        for (const remote of [...this.listeners.keys()]) {
          this._close(remote);
        }
      });
  }

  private async _forward(norebind: string, remote: string, local: string): Promise<Buffer> {
    const server = Net.createServer((conn) =>
      this.ended || listener.leaving ? conn.destroy() : this.connected(local, conn),
    );
    await new Promise<void>((resolve, reject) => {
      server.on('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const target = `tcp:${(server.address() as Net.AddressInfo).port}`;
    const listener: Listener = { server, target };
    let answer: Buffer;
    try {
      answer = await this._change(`reverse:forward:${norebind}${remote};${target}`, await this._find(remote));
    } catch (err) {
      if (err instanceof Parser.FailError) {
        // The adb server refused, so the device doesn't know of it
        server.close();
      } else {
        // The device may have either this one or the one before, so both stay until the end
        this.listeners.set(`${remote};${target}`, listener);
      }
      throw err;
    }
    if (isFail(answer)) {
      // What the device had for this remote stays
      server.close();
      return answer;
    }
    // For tcp:0, the answer names the port that the device chose
    const port = /^OKAY[\da-f]{4}(\d+)$/i.exec(answer.toString());
    const bound = port ? `tcp:${port[1]}` : remote;
    this._close(bound);
    this.listeners.set(bound, listener);
    debug(`Reverse ${bound} => client ${local} via ${target}`);
    if (port || norebind) {
      // The adb server keeps one target per remote: a fresh one for tcp:0, and the old one for a norebind it would
      // otherwise ignore. Send the forward again so its record matches the device's. Nothing changes on the device.
      await this._run(`reverse:forward:${bound};${target}`);
    }
    return answer;
  }

  private async _kill(name: string, remote?: string): Promise<Buffer> {
    if (!remote) {
      for (const each of await this._list()) {
        await this._change(`reverse:killforward:${each.remote}`, each);
      }
    }
    const answer = await this._change(name, remote && (await this._find(remote)));
    if (!isFail(answer)) {
      for (const each of remote ? [remote] : [...this.listeners.keys()]) {
        this._close(each);
      }
    }
    return answer;
  }

  /**
   * Runs a service that replaces or removes a forward. The adb server updates its record before the device does. To
   * keep the two in step, it is told to hold the old target under a remote that no device can listen on until the
   * device has answered, then to drop it.
   */
  private async _change(name: string, old?: Forward): Promise<Buffer> {
    if (!old) {
      return this._run(name);
    }
    await this._run(`reverse:forward:keep:${old.target};${old.target}`);
    const answer = await this._run(name);
    if (!isFail(answer)) {
      await this._run(`reverse:killforward:keep:${old.target}`);
    }
    return answer;
  }

  /** The forwards on the device, also those of others. */
  private async _list(): Promise<Forward[]> {
    // Lines of <transport> <remote> <target>
    const lines = (await this._run('reverse:list-forward')).toString().matchAll(/^\S+ (.+) (\S+)$/gm);
    return [...lines].map(([, remote, target]) => ({ remote, target }));
  }

  private async _find(remote: string): Promise<Forward | undefined> {
    return (await this._list()).find((each) => each.remote === remote);
  }

  /** Resolves with what the device answers. That is a FAIL too when we refuse to ask it. */
  private async _run(name: string): Promise<Buffer> {
    let transport: Connection | undefined;
    let timer: NodeJS.Timeout;
    let late = false;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        late = true;
        transport?.destroy();
        reject(new Error('The device does not answer'));
      }, TIMEOUT);
    });
    const ask = async () => {
      transport = await this.client.getDevice(this.serial).transport();
      if (late) {
        throw new Error('The adb server answered too late');
      }
      // The adb server has to be on this host to connect to our listener. The address tells, whatever name it has.
      if (/^reverse:forward:(?!keep:)/.test(name) && !isLoopback(transport.socket.remoteAddress)) {
        return fail('adb reverse needs an adb server on the same host as the bridge');
      }
      transport.write(Protocol.encodeData(name));
      const reply = await transport.parser.readAscii(4);
      if (reply !== Protocol.OKAY) {
        return reply === Protocol.FAIL
          ? transport.parser.readError()
          : transport.parser.unexpected(reply, 'OKAY or FAIL');
      }
      return transport.parser.readAll();
    };
    return Promise.race([ask().finally(() => transport?.end()), timeout]).finally(() => clearTimeout(timer));
  }

  private async _removeAll(): Promise<void> {
    for (const { target } of [...this.listeners.values()]) {
      try {
        // Listed again for each, as another client may take over a remote meanwhile
        const own = (await this._list()).find((each) => each.target === target);
        if (own) {
          await this._change(`reverse:killforward:${own.remote}`, own);
        }
      } catch (err) {
        debug(`Unable to remove the forward to ${target}: ${(err as Error).message}`);
      }
    }
  }

  private _close(remote: string): void {
    const listener = this.listeners.get(remote);
    if (listener) {
      listener.server.close();
      this.listeners.delete(remote);
    }
  }
}
