import { use, expect } from 'chai';
import simonChai from 'sinon-chai';
use(simonChai);
import MockConnection from '../../../mock/connection.mts';
import ProtocolModule from '../../../../dist/src/adb/protocol.js';
import ParserModule from '../../../../dist/src/adb/parser.js';
import HostVersionCommandModule from '../../../../dist/src/adb/command/host/version.js';

const Protocol = ProtocolModule.default;
const Parser = ParserModule.default;
const HostVersionCommand = HostVersionCommandModule.default;

describe('HostVersionCommand', function () {
  it("should send 'host:version'", function () {
    const conn = new MockConnection();
    const cmd = new HostVersionCommand(conn);
    conn.getSocket().on('write', function (chunk) {
      return expect(chunk.toString()).to.equal(Protocol.encodeData('host:version').toString());
    });
    setImmediate(function () {
      conn.getSocket().causeRead(Protocol.OKAY);
      conn.getSocket().causeRead(Protocol.encodeData('0000'));
      return conn.getSocket().causeEnd();
    });
    return cmd.execute();
  });
  it('should resolve with version', function () {
    const conn = new MockConnection();
    const cmd = new HostVersionCommand(conn);
    setImmediate(function () {
      conn.getSocket().causeRead(Protocol.OKAY);
      conn.getSocket().causeRead(Protocol.encodeData((0x1234).toString(16)));
      return conn.getSocket().causeEnd();
    });
    return cmd.execute().then(function (version) {
      expect(version).to.equal(0x1234);
    });
  });
  for (const [name, reply] of [
    ['a version', Protocol.OKAY + Protocol.encodeData('zzzz')],
    ['a version with trailing garbage', Protocol.OKAY + Protocol.encodeData('12zz')],
    ['an empty version', Protocol.OKAY + Protocol.encodeData('')],
    ['an old-style version', 'HTTP'],
  ]) {
    it(`should reject when ${name} is not a hex number`, async function () {
      const conn = new MockConnection();
      const cmd = new HostVersionCommand(conn);
      setImmediate(() => conn.getSocket().causeRead(reply));
      const err = await cmd.execute().then(
        (version) => version,
        (e) => e,
      );
      expect(err).to.be.an.instanceOf(Parser.UnexpectedDataError);
    });
  }
  return it('should handle old-style version', function () {
    const conn = new MockConnection();
    const cmd = new HostVersionCommand(conn);
    setImmediate(function () {
      conn.getSocket().causeRead((0x1234).toString(16));
      return conn.getSocket().causeEnd();
    });
    return cmd.execute().then(function (version) {
      expect(version).to.equal(0x1234);
    });
  });
});
