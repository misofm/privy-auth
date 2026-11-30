import { describe, expect, test } from 'bun:test';
import * as Bcs from '@unconfirmed/effect-bcs/Bcs';
import * as Bytes from '@unconfirmed/effect-bcs/Bytes';
import * as Address from '@unconfirmed/effect-sui/Address';
import * as Ed25519 from '@unconfirmed/effect-sui/Ed25519';
import * as SignatureScheme from '@unconfirmed/effect-sui/SignatureScheme';
import * as Signer from '@unconfirmed/effect-sui/Signer';
import * as Verify from '@unconfirmed/effect-sui/Verify';
import { Effect, Option, Result } from 'effect';

import { InvalidSuiWallet, privySigner, type SignHash, suiWallet, walletPublicKey } from '../src/signer.js';

const keypair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keypair.privateKey));
const seed = pkcs8.slice(-32);
const localSigner = Result.getOrThrow(Ed25519.fromSecretKeyResult(seed));
const address = localSigner.address;
const raw = localSigner.publicKey.bytes;

/** Base58 of a 32-byte key (BCS `Digest` is `uleb(32) || 32 bytes`). */
const toBase58Key = (bytes: Uint8Array): string => Bcs.decodeSync(Bcs.Digest)(Bytes.concat([new Uint8Array([bytes.length]), bytes]));

const schemes = SignatureScheme.SignatureSchemes.layer(Ed25519.scheme);

/** Privy's `signRawHash` for the wallet: Ed25519 over the 32-byte hash it is given, hex both ways. */
const hashes: string[] = [];
const signRawHash: SignHash = async (hash) => {
  hashes.push(hash);
  const digest = Bytes.fromHex(hash.replace(/^0x/i, ''));
  const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', keypair.privateKey, digest as Uint8Array<ArrayBuffer>));
  return `0x${Bytes.toHex(signature)}`;
};

describe('walletPublicKey', () => {
  test('Privy’s encodings: hex of 32 bytes (with or without 0x), 33 led by the flag 00, base58', () => {
    const hex = Bytes.toHex(raw);
    for (const encoded of [hex, `0x${hex}`, `0X${hex.toUpperCase()}`, `00${hex}`, `0x00${hex}`, toBase58Key(raw)]) {
      const decoded = walletPublicKey(encoded);
      expect(Option.map(decoded, (key) => Address.fromPublicKey(key.flag, key.bytes))).toEqual(Option.some(address));
      expect(Option.map(decoded, (key) => key.flag)).toEqual(Option.some(Ed25519.FLAG));
    }
  });

  test('anything else', () => {
    expect(walletPublicKey('ab'.repeat(31))).toEqual(Option.none());
    expect(walletPublicKey(`01${Bytes.toHex(raw)}`)).toEqual(Option.none());
    expect(walletPublicKey('1'.repeat(33))).toEqual(Option.none());
    expect(walletPublicKey(`1${toBase58Key(raw)}`)).toEqual(Option.none());
    expect(walletPublicKey('')).toEqual(Option.none());
  });
});

describe('suiWallet', () => {
  const wallet = (fields: object) => suiWallet([{ type: 'email' }, { type: 'wallet', chainType: 'ethereum', address: '0x1' }, { type: 'wallet', chainType: 'sui', ...fields }]);
  const reason = (result: ReturnType<typeof suiWallet>) => (Result.isFailure(result) ? result.failure.reason : 'succeeded');

  test('the wallet, its key checked against its address, the address normalized', () => {
    const found = wallet({ address, publicKey: toBase58Key(raw), walletClientType: 'privy' });
    expect(Result.isSuccess(found) && Option.isSome(found.success) && found.success.value.address).toBe(address);
    expect(Result.isSuccess(found) && Option.isSome(found.success) && Address.fromPublicKey(found.success.value.publicKey.flag, found.success.value.publicKey.bytes)).toBe(address);
    const upper = wallet({ address: address.toUpperCase().replace('0X', '0x'), publicKey: Bytes.toHex(raw) });
    expect(Result.getOrUndefined(upper)).toEqual(Option.some({ address, publicKey: { flag: Ed25519.FLAG, bytes: raw } }));
  });

  test('InvalidSuiWallet: a key that isn’t the address’s, an unreadable key, no key, no address', async () => {
    const other = await Effect.runPromise(Ed25519.generate);
    expect(reason(wallet({ address: other.address, publicKey: Bytes.toHex(raw) }))).toBe('NotTheAddressKey');
    expect(reason(wallet({ address, publicKey: '' }))).toBe('UnreadablePublicKey');
    expect(reason(wallet({ address }))).toBe('NoPublicKey');
    expect(reason(wallet({ publicKey: Bytes.toHex(raw) }))).toBe('NoAddress');
    const failed = wallet({ address });
    expect(Result.isFailure(failed) && failed.failure).toBeInstanceOf(InvalidSuiWallet);
    expect(Result.isFailure(failed) && failed.failure.message).toBe("The account's Sui wallet can't sign: NoPublicKey");
  });

  test('None: no Privy Sui wallet', () => {
    expect(suiWallet([{ type: 'email' }])).toEqual(Result.succeed(Option.none()));
    expect(wallet({ address, publicKey: Bytes.toHex(raw), walletClientType: 'slush' })).toEqual(Result.succeed(Option.none()));
  });

  test('as an Effect (Effect.fromResult): the wallet, or InvalidSuiWallet in the error channel', async () => {
    const program = (accounts: ReadonlyArray<unknown>) =>
      Effect.gen(function* () {
        return Option.map(yield* Effect.fromResult(suiWallet(accounts)), (found) => found.address);
      });
    expect(await Effect.runPromise(program([{ type: 'wallet', chainType: 'sui', address, publicKey: Bytes.toHex(raw) }]))).toEqual(Option.some(address));
    const error = await Effect.runPromise(Effect.flip(program([{ type: 'wallet', chainType: 'sui', address }])));
    expect(error).toMatchObject({ _tag: 'InvalidSuiWallet', reason: 'NoPublicKey' });
  });
});

describe('privySigner', () => {
  const foundWallet = () => Option.getOrThrow(Result.getOrThrow(suiWallet([{ type: 'wallet', chainType: 'sui', address, publicKey: toBase58Key(raw) }])));

  test('personal messages and transactions sign as the wallet’s address (Ed25519 over the digest)', async () => {
    const signer = privySigner(foundWallet(), signRawHash);
    expect(signer.address).toBe(address);
    expect(signer.publicKey).toEqual({ flag: Ed25519.FLAG, bytes: raw });
    expect(Signer.isTransactionSigner(signer)).toBe(false);

    const message = new TextEncoder().encode('Sign in to Miso');
    const signedMessage = await Effect.runPromise(Signer.signPersonalMessage(signer, message));
    const verifiedMessage = await Effect.runPromise(Verify.personalMessage(message, signedMessage.signature, { address }).pipe(Effect.provide(schemes)));
    expect(verifiedMessage.address).toBe(address);
    const localMessage = await Effect.runPromise(Signer.signPersonalMessage(localSigner, message));
    expect(signedMessage.signature).toEqual(localMessage.signature);
    // Serialized as Ed25519's: flag 0x00, the 64-byte signature, the 32-byte key.
    expect(signedMessage.signature[0]).toBe(Ed25519.FLAG);
    expect(signedMessage.signature.length).toBe(97);
    // The digest went to Privy as 32 bytes of 0x-hex.
    expect(hashes.at(-1)).toMatch(/^0x[0-9a-f]{64}$/);

    const bytes = crypto.getRandomValues(new Uint8Array(96));
    const signedTx = await Effect.runPromise(Signer.signTransaction(signer, bytes));
    const verifiedTx = await Effect.runPromise(Verify.transaction(bytes, signedTx.signature, { address }).pipe(Effect.provide(schemes)));
    expect(verifiedTx.address).toBe(address);
    const localTx = await Effect.runPromise(Signer.signTransaction(localSigner, bytes));
    expect(signedTx.signature).toEqual(localTx.signature);
  });

  test('a signature that isn’t 64 bytes or valid hex fails with SigningError', async () => {
    const shortSigner = privySigner(foundWallet(), async () => '0xabcd');
    const shortError = await Effect.runPromise(Effect.flip(Signer.signPersonalMessage(shortSigner, new Uint8Array([1]))));
    expect(shortError).toBeInstanceOf(Signer.SigningError);
    expect(shortError).toMatchObject({ _tag: 'SigningError', reason: 'failed', message: 'Privy answered no Ed25519 signature (2 bytes)' });

    const invalidHexSigner = privySigner(foundWallet(), async () => '0xzzzz' as `0x${string}`);
    const invalidHexError = await Effect.runPromise(Effect.flip(Signer.signPersonalMessage(invalidHexSigner, new Uint8Array([1]))));
    expect(invalidHexError).toBeInstanceOf(Signer.SigningError);
    expect(invalidHexError).toMatchObject({ _tag: 'SigningError', reason: 'failed', message: 'Privy answered no Ed25519 signature (invalid hex)' });
  });

  test('a rejection from signRawHash fails with SigningError', async () => {
    const errSigner = privySigner(foundWallet(), async () => {
      throw new Error('Privy signing failed');
    });
    const error = await Effect.runPromise(Effect.flip(Signer.signPersonalMessage(errSigner, new Uint8Array([1]))));
    expect(error).toBeInstanceOf(Signer.SigningError);
    expect(error).toMatchObject({ _tag: 'SigningError', reason: 'failed', message: 'Privy signing failed' });

    const stringErrSigner = privySigner(foundWallet(), async () => {
      throw 'wallet unavailable';
    });
    const stringError = await Effect.runPromise(Effect.flip(Signer.signPersonalMessage(stringErrSigner, new Uint8Array([1]))));
    expect(stringError).toBeInstanceOf(Signer.SigningError);
    expect(stringError).toMatchObject({ _tag: 'SigningError', reason: 'failed', message: 'wallet unavailable' });
  });
});
