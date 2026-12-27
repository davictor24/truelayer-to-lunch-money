import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import '../testing/env';

type Encryption = typeof import('./encryption');

// encryption reads its key from config when it is loaded, so each key needs a fresh copy of
// both modules
function loadEncryption(secret?: string, salt?: string): Encryption {
  const saved = {
    secret: process.env.TRUELAYER_TOKEN_ENCRYPTION_SECRET,
    salt: process.env.TRUELAYER_TOKEN_ENCRYPTION_SALT,
  };
  const set = (name: string, value?: string) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  set('TRUELAYER_TOKEN_ENCRYPTION_SECRET', secret);
  set('TRUELAYER_TOKEN_ENCRYPTION_SALT', salt);
  try {
    delete require.cache[require.resolve('../config')];
    delete require.cache[require.resolve('./encryption')];
    // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
    return require('./encryption');
  } finally {
    set('TRUELAYER_TOKEN_ENCRYPTION_SECRET', saved.secret);
    set('TRUELAYER_TOKEN_ENCRYPTION_SALT', saved.salt);
  }
}

describe('encryption', () => {
  const { encrypt, decrypt } = loadEncryption('fake-secret-one', 'fake-salt-one');

  test('decrypts what it encrypted', async () => {
    const values = ['fake-access-token', '', 'a'.repeat(5000), 'unicode £ ü 漢字', 'pipe|inside'];
    const decrypted = await Promise.all(values.map(async (value) => decrypt(await encrypt(value))));
    assert.deepEqual(decrypted, values);
  });

  test('does not store the plain text, and stores the IV with the cipher text', async () => {
    const cipherText = await encrypt('fake-access-token');
    assert.ok(!cipherText.includes('fake-access-token'));
    assert.match(cipherText, /^[0-9a-f]+\|[0-9a-f]{32}$/);
  });

  test('uses a new IV each time, so the same token encrypts differently', async () => {
    const first = await encrypt('fake-access-token');
    const second = await encrypt('fake-access-token');
    assert.notEqual(first, second);
    assert.notEqual(first.split('|')[1], second.split('|')[1]);
  });

  test('a different secret or salt cannot read it', async () => {
    const cipherText = await encrypt('fake-access-token');
    const others = [
      loadEncryption('fake-secret-two', 'fake-salt-one'),
      loadEncryption('fake-secret-one', 'fake-salt-two'),
    ];
    await Promise.all(others.map(async (other) => {
      // Usually a padding error; with a lucky padding it is garbage instead
      const result = await other.decrypt(cipherText).catch((err: Error) => err);
      assert.notEqual(result, 'fake-access-token');
    }));
  });

  test('the same secret and salt can read it after a restart', async () => {
    const cipherText = await encrypt('fake-access-token');
    const restarted = loadEncryption('fake-secret-one', 'fake-salt-one');
    assert.equal(await restarted.decrypt(cipherText), 'fake-access-token');
  });

  test('rejects cipher text without an IV', async () => {
    const [cipher] = (await encrypt('fake-access-token')).split('|');
    await assert.rejects(decrypt(cipher), /IV not found/);
  });

  test('rejects cipher text that has been tampered with', async () => {
    const [cipher, iv] = (await encrypt('fake-access-token')).split('|');
    const tampered = `${cipher.slice(0, -2)}${cipher.endsWith('00') ? 'ff' : '00'}|${iv}`;
    const result = await decrypt(tampered).catch((err: Error) => err);
    assert.notEqual(result, 'fake-access-token');
  });

  test('refuses to load without a secret or salt', () => {
    assert.throws(
      () => loadEncryption(undefined, 'fake-salt'),
      /TRUELAYER_TOKEN_ENCRYPTION_SECRET environment variable not specified/,
    );
    assert.throws(
      () => loadEncryption('fake-secret', undefined),
      /TRUELAYER_TOKEN_ENCRYPTION_SALT environment variable not specified/,
    );
    assert.throws(() => loadEncryption('', 'fake-salt'), /TRUELAYER_TOKEN_ENCRYPTION_SECRET/);
  });
});
