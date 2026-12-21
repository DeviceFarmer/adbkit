import Command from '../../command';
import Protocol from '../../protocol';

/**
 * The adb features of the device's transport, such as `shell_v2`, as the adb server knows them from the device's
 * banner. Not to be confused with the Android features that `GetFeaturesCommand` lists.
 */
export default class GetAdbFeaturesCommand extends Command<string[]> {
  execute(serial: string): Promise<string[]> {
    this._send(`host-serial:${serial}:features`);
    return this.parser.readAscii(4).then((reply) => {
      switch (reply) {
        case Protocol.OKAY:
          return this.parser.readValue().then((value) => value.toString().split(',').filter(Boolean));
        case Protocol.FAIL:
          return this.parser.readError();
        default:
          return this.parser.unexpected(reply, 'OKAY or FAIL');
      }
    });
  }
}
