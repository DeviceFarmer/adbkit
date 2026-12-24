import LineTransform from '../../linetransform';
import { pipeSocket } from '../../piped';
import Protocol from '../../protocol';
import Command from '../../command';

// FIXME(intentional any): not "any" will break it all
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default class LogcatCommand extends Command<any> {
  execute(options: { clear?: boolean } = {}): Promise<LineTransform> {
    let cmd;
    // For some reason, LG G Flex requires a filter spec with the -B option.
    // It doesn't actually use it, though. Regardless of the spec we always get
    // all events on all devices.
    cmd = 'logcat -B *:I 2>/dev/null';
    if (options.clear) {
      // Android 8.0 sometimes fails to clear a buffer. Read the log anyway.
      cmd = `logcat -c 2>/dev/null; ${cmd}`;
    }
    this._send(`shell:echo && ${cmd}`);
    return this.parser.readAscii(4).then((reply) => {
      switch (reply) {
        case Protocol.OKAY:
          return pipeSocket(
            this.parser.raw(),
            new LineTransform({
              autoDetect: true,
            }),
          );
        case Protocol.FAIL:
          return this.parser.readError();
        default:
          return this.parser.unexpected(reply, 'OKAY or FAIL');
      }
    });
  }
}
