import { expect } from 'chai';
import forge from 'node-forge';
import AuthModule from '../../dist/src/adb/auth.js';

const Auth = AuthModule.default;

// adb's RSAPublicKey struct (len, n0inv, n and rr little-endian, e) in base64.
function adbPublicKey(): string {
  const { publicKey } = forge.pki.rsa.generateKeyPair({ bits: 1024 });
  const len = 128;
  const struct = Buffer.alloc(4 + 4 + len + len + 4);
  struct.writeUInt32LE(len / 4, 0);
  Buffer.from(publicKey.n.toString(16).padStart(len * 2, '0'), 'hex')
    .reverse()
    .copy(struct, 8);
  struct.writeUInt32LE(publicKey.e.intValue(), 8 + len + len);
  return struct.toString('base64');
}

describe('Auth.parsePublicKey', function () {
  const key = adbPublicKey();

  for (const [what, text, comment] of [
    ['a key with a comment', `${key} user@host`, 'user@host'],
    ['spaces inside and around a comment', `${key}  my key \t\r\n`, 'my key'],
    ['a key without a comment', key, ''],
    ['a key and a line feed', `${key}\n`, ''],
    ['a key and a space', `${key} `, ''],
    ['a NUL after the key', `${key}\0 user@host`, 'user@host'],
  ]) {
    it(`should take ${what}`, async function () {
      expect((await Auth.parsePublicKey(text)).comment).to.equal(comment);
    });
  }

  it('should refuse a second line', async function () {
    const error = await Auth.parsePublicKey(`${key} user@host\nx`).catch((err: Error) => err);
    expect(error).to.be.an('error').with.property('message', 'Unrecognizable public key format');
  });

  it('should refuse a long run of spaces quickly', async function () {
    const start = Date.now();
    const error = await Auth.parsePublicKey(`QUJD ${' '.repeat(100_000)}\nx`).catch((err: Error) => err);
    expect(error).to.be.an('error');
    expect(Date.now() - start).to.be.below(1000);
  });
});
