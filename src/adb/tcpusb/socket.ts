import { EventEmitter } from 'events';
import * as crypto from 'crypto';
import { promisify } from 'util';
import d from 'debug';
import PacketReader from './packetreader';
import RollingCounter from './rollingcounter';
import Packet from './packet';
import Auth from '../auth';
import { promiseTry, warnUnhandled } from '../promise';
import Client from '../client';
import * as Net from 'net';
import ServiceMap from './servicemap';
import Service from './service';
import ReverseStream from './reversestream';
import SocketOptions from '../../SocketOptions';
import ExtendedPublicKey from '../../ExtendedPublicKey';
import { GetAdbFeaturesCommand } from '../command/host-serial';

const debug = d('adb:tcpusb:socket');
const UINT32_MAX = 0xffffffff;
// adb's own MAX_PAYLOAD. A stream has one packet in flight, so this bounds throughput per round trip.
const MAX_PAYLOAD = 1024 * 1024;
const AUTH_TOKEN = 1;
const AUTH_SIGNATURE = 2;
const AUTH_RSAPUBLICKEY = 3;
const TOKEN_LENGTH = 20;
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'];
// The device's adb features we list to the client as they are. Each one only changes what goes inside a stream
// (a service name or a protocol such as shell v2 or sync v2), which we relay unchanged. delayed_ack is left out
// because it changes our own packets: we negotiate it with the client. Host features (openscreen_mdns,
// devicetracker_proto_format, server_status) don't describe a device. Unknown features stay off, as they may
// change the packets too. abb, abb_exec and devraw stay off as well: STF's ADB gateway admits only a fixed set of
// service names, and a client that saw them would send abb_exec:/abb:/dev-raw: services that it refuses. Without
// abb_exec, adb still streams installs over exec:cmd.
const RELAYED_FEATURES = [
  'shell_v2',
  'cmd',
  'stat_v2',
  'ls_v2',
  'fixed_push_mkdir',
  'apex',
  'fixed_push_symlink_timestamp',
  'remount_shell',
  'track_app',
  'sendrecv_v2',
  'sendrecv_v2_brotli',
  'sendrecv_v2_lz4',
  'sendrecv_v2_zstd',
  'sendrecv_v2_dry_run_send',
  'push_sync',
  'app_info',
];

// The DER prefix of a SHA-1 DigestInfo. adb signs the 20-byte token as if it were a SHA-1 digest.
const SHA1_DIGEST_INFO = Buffer.from('3021300906052b0e03021a05000414', 'hex');

function base64url(n: ExtendedPublicKey['n']): string {
  const hex = n.toString(16);
  return Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex').toString('base64url');
}

// Checked with OpenSSL instead of node-forge, whose PKCS#1 v1.5 parsing lets garbage through and so accepts
// forged signatures for exponent 3 keys (GHSA-86w9-cpqp-85rv). OpenSSL strips the padding strictly and what's
// left has to be exactly the DigestInfo of the token. It throws for a signature of the wrong length.
function verifies(key: ExtendedPublicKey, token: Buffer, signature: Buffer): boolean {
  try {
    const publicKey = crypto.createPublicKey({
      key: { kty: 'RSA', n: base64url(key.n), e: base64url(key.e) },
      format: 'jwk',
    });
    const decrypted = crypto.publicDecrypt({ key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, signature);
    return decrypted.equals(Buffer.concat([SHA1_DIGEST_INFO, token]));
  } catch (err) {
    debug(`Signature check failed: ${(err as Error).message}`);
    return false;
  }
}

class AuthError extends Error {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, AuthError.prototype);
    this.name = 'AuthError';
    Error.captureStackTrace(this, Socket.AuthError);
  }
}

class UnauthorizedError extends Error {
  constructor() {
    super('Unauthorized access');
    Object.setPrototypeOf(this, UnauthorizedError.prototype);
    this.name = 'UnauthorizedError';
    Error.captureStackTrace(this, Socket.UnauthorizedError);
  }
}

const randomBytes = promisify(crypto.randomBytes);

export default class Socket extends EventEmitter {
  public static AuthError = AuthError;
  public static UnauthorizedError = UnauthorizedError;

  private ended = false;
  private reader: PacketReader;
  private authorized = false;
  private syncToken = new RollingCounter(UINT32_MAX);
  private remoteId = new RollingCounter(UINT32_MAX);
  private services = new ServiceMap();
  // Streams with data for a client that reads slower than we write, in the order they get their turn
  private blocked = new Set<() => void>();
  private turn?: () => void;
  private reverses = new Map<string, Net.Server>();
  private remoteAddress?: string;
  private token?: Buffer;
  private signature?: Buffer;
  public version = 1;
  public maxPayload = 4096;
  /** adb's `delayed_ack`: on when the client's banner lists it; we list it back. */
  public delayedAck = false;

  constructor(
    private readonly client: Client,
    private readonly serial: string,
    private socket: Net.Socket,
    private options: SocketOptions = {},
  ) {
    super();

    if (!this.options.auth) {
      this.options.auth = () => Promise.resolve(true);
    }
    this.socket.setNoDelay(true);
    this.socket.on('drain', () => this._unblock());
    this.reader = new PacketReader(this.socket)
      .on('packet', this._handle.bind(this))
      .on('error', (err) => {
        debug(`PacketReader error: ${err.message}`);
        return this.end();
      })
      .on('end', this.end.bind(this));
    this.remoteAddress = this.socket.remoteAddress;
    this.token = undefined;
    this.signature = undefined;
  }

  public end(): Socket {
    if (this.ended) {
      return this;
    }
    // End services first so that they can send a final payload before FIN.
    this.services.end();
    for (const server of this.reverses.values()) {
      server.close();
    }
    this.reverses.clear();
    this.socket.end();
    this.ended = true;
    this.emit('end');
    return this;
  }

  private _error(err: Error): Socket {
    // End first: without an 'error' listener the emit throws.
    this.end();
    this.emit('error', err);
    return this;
  }

  private _handle(packet: Packet): Promise<boolean> {
    if (this.ended) {
      return Promise.resolve(false);
    }
    this.emit('userActivity', packet);
    return promiseTry(() => this._dispatch(packet))
      .catch((err) => {
        if (err instanceof Socket.AuthError || err instanceof Socket.UnauthorizedError) {
          this.end();
          return false;
        }
        this._error(err);
        return false;
      })
      .catch((err) => {
        // _error() emits 'error', which throws without a listener. The
        // 'packet' listener calling us doesn't await the result.
        warnUnhandled(err);
        return false;
      });
  }

  private _dispatch(packet: Packet): Promise<boolean> {
    switch (packet.command) {
      case Packet.A_SYNC:
        return Promise.resolve(this._handleSyncPacket());
      case Packet.A_CNXN:
        return this._handleConnectionPacket(packet);
      case Packet.A_OPEN:
        return this._handleOpenPacket(packet).then((r) => !!r);
      case Packet.A_OKAY:
      case Packet.A_WRTE:
      case Packet.A_CLSE:
        return this._forwardServicePacket(packet).then((r) => !!r);
      case Packet.A_AUTH:
        return this._handleAuthPacket(packet);
      default:
        throw new Error(`Unknown command ${packet.command}`);
    }
  }

  private _handleSyncPacket(): boolean {
    // No need to do anything?
    debug('I:A_SYNC');
    debug('O:A_SYNC');
    return this.write(Packet.assemble(Packet.A_SYNC, 1, this.syncToken.next()));
  }

  private _handleConnectionPacket(packet): Promise<boolean> {
    debug('I:A_CNXN', packet);
    this.version = Packet.swap32(packet.arg0);
    this.maxPayload = Math.min(MAX_PAYLOAD, packet.arg1);
    // eslint-disable-next-line no-control-regex
    const features = /features=([^;\x00]*)/.exec(packet.data ? packet.data.toString() : '');
    this.delayedAck = !!features && features[1].split(',').indexOf('delayed_ack') !== -1;
    return this._createToken().then((token) => {
      this.token = token;
      debug(`Created challenge '${this.token.toString('base64')}'`);
      debug('O:A_AUTH');
      return this.write(Packet.assemble(Packet.A_AUTH, AUTH_TOKEN, 0, this.token));
    });
  }

  private _handleAuthPacket(packet: Packet): Promise<boolean> {
    debug('I:A_AUTH', packet);
    switch (packet.arg0) {
      case AUTH_SIGNATURE: {
        // Store first signature, ignore the rest
        if (packet.data) debug(`Received signature '${packet.data.toString('base64')}'`);
        if (!this.signature) {
          this.signature = packet.data;
        }
        if (!this.signature?.length) {
          throw new Socket.AuthError('Missing signature');
        }

        for (const key of this.options.knownPublicKeys ?? []) {
          // If signature matches one of the known public keys, we can safely accept the connection
          if (verifies(key, this.token, this.signature)) return this._acceptConnection();
        }

        debug('O:A_AUTH');
        const b = this.write(Packet.assemble(Packet.A_AUTH, AUTH_TOKEN, 0, this.token));
        return Promise.resolve(b);
      }
      case AUTH_RSAPUBLICKEY:
        if (!this.signature) {
          throw new Socket.AuthError('Public key sent before signature');
        }
        if (!packet.data || packet.data.length < 2) {
          throw new Socket.AuthError('Empty RSA public key');
        }
        debug(`Received RSA public key '${packet.data.toString('base64')}'`);
        return Auth.parsePublicKey(this._skipNull(packet.data).toString())
          .then((key) => {
            if (!verifies(key, this.token, this.signature)) {
              debug('Signature mismatch');
              throw new Socket.AuthError('Signature mismatch');
            }
            debug('Signature verified');
            return key;
          })
          .then((key) => {
            if (!this.options.auth) return;
            const auth = this.options.auth;
            return promiseTry(() => auth(key)).catch(() => {
              debug('Connection rejected by user-defined auth handler');
              throw new Socket.AuthError('Rejected by user-defined handler');
            });
          })
          .then(() => {
            return this._acceptConnection();
          });
      default:
        throw new Error(`Unknown authentication method ${packet.arg0}`);
    }
  }

  /**
   * Mark the incoming connection as authorized
   * and send the connection packet
   */
  private _acceptConnection(): Promise<boolean> {
    return this._deviceId().then((id) => {
      this.authorized = true;
      debug('O:A_CNXN');
      return this.write(Packet.assemble(Packet.A_CNXN, Packet.swap32(this.version), this.maxPayload, id));
    });
  }

  private _handleOpenPacket(packet: Packet): Promise<boolean | Service> {
    if (!this.authorized) {
      throw new Socket.UnauthorizedError();
    }
    const remoteId = packet.arg0;
    const localId = this.remoteId.next();
    if (!(packet.data && packet.data.length >= 2)) {
      throw new Error('Empty service name');
    }
    const name = this._skipNull(packet.data);
    debug(`Calling ${name}`);
    const service = new Service(this.client, this.serial, localId, remoteId, this);
    return new Promise<boolean | Service>((resolve, reject) => {
      service.on('error', reject);
      service.on('end', resolve);
      this.services.insert(localId, service);
      debug(`Handling ${this.services.count} services simultaneously`);
      return service.handle(packet);
    })
      .catch(() => true)
      .finally(() => {
        this.services.remove(localId);
        debug(`Handling ${this.services.count} services simultaneously`);
        return service.end();
      });
  }

  private _forwardServicePacket(packet: Packet): Promise<boolean | Service> {
    if (!this.authorized) {
      throw new Socket.UnauthorizedError();
    }
    const localId = packet.arg1;
    const service = this.services.get(localId);
    if (service) {
      return service.handle(packet);
    } else {
      debug('Received a packet to a service that may have been closed already');
      return Promise.resolve(false);
    }
  }

  /**
   * The device's adbd connects `adb reverse` streams to its adb server, not to our client. For
   * `reverse:forward:[norebind:]<remote>;<local>`, listen locally and return the service with <local> replaced
   * by that listener, whose connections are relayed to the client. Other services are returned unchanged.
   */
  public rewriteReverseService(name: string): Promise<string> {
    // The adb server connects to the listener, so it only works when that server shares our host.
    if (LOOPBACK_HOSTS.indexOf(this.client.host) === -1) {
      return Promise.resolve(name);
    }
    const forward = /^reverse:forward:(norebind:)?([^;]+);(.+)$/.exec(name);
    if (forward) {
      const [, norebind = '', remote, local] = forward;
      return this._listenReverse(remote, local).then((port) => `reverse:forward:${norebind}${remote};tcp:${port}`);
    }
    const kill = /^reverse:killforward:(.+)$/.exec(name);
    if (kill) {
      this._closeReverse(kill[1]);
    } else if (name === 'reverse:killforward-all') {
      for (const remote of [...this.reverses.keys()]) {
        this._closeReverse(remote);
      }
    }
    return Promise.resolve(name);
  }

  public removeService(localId: number): void {
    this.services.remove(localId);
  }

  private _listenReverse(remote: string, local: string): Promise<number> {
    this._closeReverse(remote);
    return new Promise<number>((resolve, reject) => {
      const server = Net.createServer((conn) => this._openReverse(local, conn));
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as Net.AddressInfo).port;
        this.reverses.set(remote, server);
        debug(`Reverse ${remote} => client ${local} via 127.0.0.1:${port}`);
        resolve(port);
      });
    });
  }

  private _closeReverse(remote: string): void {
    const server = this.reverses.get(remote);
    if (server) {
      server.close();
      this.reverses.delete(remote);
    }
  }

  private _openReverse(local: string, conn: Net.Socket): void {
    if (this.ended) {
      conn.destroy();
      return;
    }
    const stream = new ReverseStream(this, this.remoteId.next(), conn);
    this.services.insert(stream.localId, stream);
    stream.open(local);
  }

  public write(chunk: Buffer | string): boolean {
    if (this.ended) {
      return false;
    }
    return this.socket.write(chunk);
  }

  /**
   * Whether a stream may send its next packet. If not, `resume` is called once it may. A client can allow more than it
   * reads, and what it doesn't read would stay in our memory.
   */
  public canWrite(resume: () => void): boolean {
    if (!this.socket.writableNeedDrain && (!this.blocked.size || this.turn === resume)) {
      this.turn = undefined;
      return true;
    }
    this.blocked.add(resume);
    return false;
  }

  private _unblock(): void {
    for (const resume of this.blocked) {
      if (this.socket.writableNeedDrain) {
        return;
      }
      this.blocked.delete(resume);
      this.turn = resume;
      resume();
      this.turn = undefined;
    }
  }

  private _createToken(): Promise<Buffer> {
    return randomBytes(TOKEN_LENGTH);
  }

  private _skipNull(data: Buffer): Buffer {
    return data.slice(0, -1); // Discard null byte at end
  }

  /** The device's features that we relay, or none when the adb server can't tell. */
  private _deviceFeatures(): Promise<string[]> {
    return promiseTry(() => this.client.connection())
      .then((conn) =>
        new GetAdbFeaturesCommand(conn).execute(this.serial).finally(() => {
          conn.end();
        }),
      )
      .then((features) => features.filter((feature) => RELAYED_FEATURES.indexOf(feature) !== -1))
      .catch((err) => {
        debug(`Unable to load device features: ${err.message}`);
        return [];
      });
  }

  private _deviceId(): Promise<Buffer> {
    debug('Loading device properties to form a standard device ID');
    return Promise.all([this.client.getDevice(this.serial).getProperties(), this._deviceFeatures()]).then(
      ([properties, deviceFeatures]) => {
        const id = (function () {
          const ref = ['ro.product.name', 'ro.product.model', 'ro.product.device'];
          const results = [];
          for (let i = 0, len = ref.length; i < len; i++) {
            const prop = ref[i];
            results.push(`${prop}=${properties[prop]};`);
          }
          return results;
        })().join('');
        const list = this.delayedAck ? [...deviceFeatures, 'delayed_ack'] : deviceFeatures;
        // ;-terminated like the properties: the client would read the NUL as part of the last value.
        const features = list.length ? `features=${list.join(',')};` : '';
        return Buffer.from(`device::${id}${features}\x00`);
      },
    );
  }
}
