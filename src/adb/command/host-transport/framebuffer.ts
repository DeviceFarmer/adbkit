import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import d from 'debug';
import RgbTransform from '../../framebuffer/rgbtransform';
import { checkConnected, onSocketError } from '../../piped';
import { warnUnhandled } from '../../promise';
import Protocol from '../../protocol';
import Command from '../../command';
import { Duplex, DuplexOptions, Readable } from 'stream';
import FramebufferMeta, { ColorFormat } from '../../../FramebufferMeta';
import FramebufferStreamWithMeta from '../../../FramebufferStreamWithMeta';

const debug = d('adb:command:framebuffer');

// FIXME(intentional any): not "any" will break it all
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default class FrameBufferCommand extends Command<any> {
  execute(format: string): Promise<FramebufferStreamWithMeta> {
    this._send('framebuffer:');
    return this.parser.readAscii(4).then((reply) => {
      switch (reply) {
        case Protocol.OKAY:
          return this._readHeader()
            .then((header) => {
              const meta = this._parseHeader(header);
              const stream = format === 'raw' ? this.parser.raw() : this._convert(meta, format);
              return Promise.resolve(stream).then((stream) => Object.assign(stream, { meta }));
            })
            .catch((err) => {
              // Nobody gets the stream, so nobody else can close the connection.
              this.parser.raw().destroy();
              throw err;
            });
        case Protocol.FAIL:
          return this.parser.readError();
        default:
          return this.parser.unexpected(reply, 'OKAY or FAIL');
      }
    });
  }

  /**
   * Reads the header in the layout of version 1. Version 2, which newer
   * Android versions send, has the color space after `bpp`.
   */
  private _readHeader(): Promise<Buffer> {
    return this.parser.readBytes(52).then((header) => {
      if (header.readUInt32LE(0) !== 2) {
        return header;
      }
      return this.parser.readBytes(4).then((rest) => Buffer.concat([header.subarray(0, 8), header.subarray(12), rest]));
    });
  }

  private _convert(meta: FramebufferMeta, format: string): Promise<Duplex> {
    debug(`Converting raw framebuffer stream into ${format.toUpperCase()}`);
    const socket = this.parser.raw();
    checkConnected(socket);
    let transform: RgbTransform | undefined;
    switch (meta.format) {
      case 'rgb':
      case 'rgba':
        break;
      default:
        // Known to be supported by GraphicsMagick
        debug(`Silently transforming '${meta.format}' into 'rgb' for \`gm\``);
        transform = new RgbTransform(meta);
        meta.format = 'rgb';
    }
    // Without the depth, a gm built for 16 bits per color expects 16 here too.
    const size = `${meta.width}x${meta.height}`;
    const proc = spawn('gm', ['convert', '-depth', '8', '-size', size, `${meta.format}:-`, `${format}:-`]);
    // Either comes in the next tick, so the connection can't fail before it.
    return new Promise<void>((resolve, reject) => {
      proc.once('spawn', resolve);
      proc.once('error', reject);
    }).then(() => {
      // gm may close its input early. Whether it failed is up to its exit code.
      proc.stdin.on('error', () => undefined);
      const output = this._output(proc);
      onSocketError(socket, output, (err) => output.destroy(err));
      output.on('close', () => {
        socket.unpipe();
        socket.destroy();
        proc.stdin.destroy();
      });
      const raw: Readable = transform ? socket.pipe(transform) : socket;
      raw.pipe(proc.stdin);
      return output;
    });
  }

  /**
   * The output of `gm`, which ends only if `gm` succeeded. Its stdout can't be
   * handed out directly: it ends in either case, and Node.js discards what
   * hasn't been read from it when the process exits.
   */
  private _output(proc: ChildProcessWithoutNullStreams): Duplex {
    const { stdout, stderr } = proc;
    const output = new Duplex({ writable: false, read: () => void stdout.resume() } as DuplexOptions);
    stdout.on('data', (chunk) => {
      if (!output.push(chunk)) {
        stdout.pause();
      }
    });
    let message = '';
    stderr.on('data', (chunk) => {
      message = (message + chunk).slice(0, 1000);
    });
    proc.on('close', (code, signal) => {
      if (code === 0) {
        output.push(null);
      } else if (!output.destroyed) {
        const reason = code === null ? `was killed by ${signal}` : `failed with exit code ${code}`;
        const err = new Error(`gm ${reason}: ${message.trim()}`);
        if (output.listenerCount('error') > 0) {
          output.destroy(err);
        } else {
          // It would end the process.
          warnUnhandled(err);
          output.destroy();
        }
      }
    });
    output.on('close', () => stdout.destroy());
    return output;
  }

  _parseHeader(header: Buffer): FramebufferMeta {
    let offset = 0;
    const version = header.readUInt32LE(offset);
    if (version === 16) {
      throw new Error('Old-style raw images are not supported');
    }
    offset += 4;
    const bpp = header.readUInt32LE(offset);
    offset += 4;
    const size = header.readUInt32LE(offset);
    offset += 4;
    const width = header.readUInt32LE(offset);
    offset += 4;
    const height = header.readUInt32LE(offset);
    offset += 4;
    const red_offset = header.readUInt32LE(offset);
    offset += 4;
    const red_length = header.readUInt32LE(offset);
    offset += 4;
    const blue_offset = header.readUInt32LE(offset);
    offset += 4;
    const blue_length = header.readUInt32LE(offset);
    offset += 4;
    const green_offset = header.readUInt32LE(offset);
    offset += 4;
    const green_length = header.readUInt32LE(offset);
    offset += 4;
    const alpha_offset = header.readUInt32LE(offset);
    offset += 4;
    const alpha_length = header.readUInt32LE(offset);
    let format: ColorFormat = blue_offset === 0 ? 'bgr' : 'rgb';
    if (bpp === 32 || alpha_length) {
      format += 'a';
    }
    return {
      version,
      bpp,
      size,
      width,
      height,
      red_offset,
      red_length,
      blue_offset,
      blue_length,
      green_offset,
      green_length,
      alpha_offset,
      alpha_length,
      format: format as ColorFormat,
    };
  }
}
