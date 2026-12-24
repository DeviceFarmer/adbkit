import Command from '../../command';
import Protocol from '../../protocol';

const RE_VERSION = /^[0-9a-f]+$/i;

export default class HostVersionCommand extends Command<number> {
  execute(): Promise<number> {
    this._send('host:version');
    return this.parser.readAscii(4).then((reply) => {
      switch (reply) {
        case Protocol.OKAY:
          return this.parser.readValue().then((value) => {
            return this._parseVersion(value.toString());
          });
        case Protocol.FAIL:
          return this.parser.readError();
        default:
          return this._parseVersion(reply);
      }
    });
  }

  _parseVersion(version: string): number | Promise<number> {
    if (!RE_VERSION.test(version)) {
      return this.parser.unexpected(version, 'a version in hex digits');
    }
    return parseInt(version, 16);
  }
}
