import { expect } from 'chai';
import MockConnection from '../../../mock/connection.mts';
import ProtocolModule from '../../../../dist/src/adb/protocol.js';
import host_serialModule from '../../../../dist/src/adb/command/host-serial/index.js';

const Protocol = ProtocolModule.default;
const { GetAdbFeaturesCommand } = host_serialModule;

describe('GetAdbFeaturesCommand', function () {
  it("should send 'host-serial:<serial>:features'", function () {
    const conn = new MockConnection();
    const cmd = new GetAdbFeaturesCommand(conn);
    conn.getSocket().on('write', function (chunk) {
      return expect(chunk.toString()).to.equal(Protocol.encodeData('host-serial:abba:features').toString());
    });
    setImmediate(function () {
      conn.getSocket().causeRead(Protocol.OKAY);
      conn.getSocket().causeRead(Protocol.encodeData(''));
      return conn.getSocket().causeEnd();
    });
    return cmd.execute('abba');
  });
  it('should resolve with the list of features', function () {
    const conn = new MockConnection();
    const cmd = new GetAdbFeaturesCommand(conn);
    setImmediate(function () {
      conn.getSocket().causeRead(Protocol.OKAY);
      conn.getSocket().causeRead(Protocol.encodeData('shell_v2,cmd,delayed_ack'));
      return conn.getSocket().causeEnd();
    });
    return cmd.execute('abba').then(function (features) {
      expect(features).to.deep.equal(['shell_v2', 'cmd', 'delayed_ack']);
    });
  });
  it('should resolve with an empty list when the device has no features', function () {
    const conn = new MockConnection();
    const cmd = new GetAdbFeaturesCommand(conn);
    setImmediate(function () {
      conn.getSocket().causeRead(Protocol.OKAY);
      conn.getSocket().causeRead(Protocol.encodeData(''));
      return conn.getSocket().causeEnd();
    });
    return cmd.execute('abba').then(function (features) {
      expect(features).to.deep.equal([]);
    });
  });
  it('should reject with the error the adb server sent', function () {
    const conn = new MockConnection();
    const cmd = new GetAdbFeaturesCommand(conn);
    setImmediate(function () {
      conn.getSocket().causeRead(Protocol.FAIL);
      conn.getSocket().causeRead(Protocol.encodeData("device 'abba' not found"));
      return conn.getSocket().causeEnd();
    });
    return cmd.execute('abba').then(
      () => {
        throw new Error('Expected a rejection');
      },
      (err) => expect(err.message).to.contain("device 'abba' not found"),
    );
  });
});
