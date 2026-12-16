import { LocalSigningManager } from '@polymeshassociation/local-signing-manager';
import { Polymesh } from '@polymeshassociation/polymesh-sdk';
import { Account, AuthorizationRequest, Identity } from '@polymeshassociation/polymesh-sdk/types';
import assert from 'assert';

import { TestFactory } from '~/helpers';
import { sleep } from '~/util';

let factory: TestFactory;

/*
  Since SDK v32, reads of Authorization Requests leave the expired ones out unless asked for them,
  and an expired request is refused before it is signed.
*/
describe('expiredAuthorizations', () => {
  let sdk: Polymesh;
  let issuer: Identity;
  let target: Account;
  let expiring: AuthorizationRequest;
  let lasting: AuthorizationRequest;

  beforeAll(async () => {
    factory = await TestFactory.create({});
    sdk = factory.polymeshSdk;

    const signingIdentity = await sdk.getSigningIdentity();
    assert(signingIdentity);
    issuer = signingIdentity;

    const mnemonic = LocalSigningManager.generateAccount();
    const [expiringAddress, lastingAddress] = [
      factory.signingManager.addAccount({ mnemonic: `${mnemonic}/expiring` }),
      factory.signingManager.addAccount({ mnemonic: `${mnemonic}/lasting` }),
    ];
    target = await sdk.accountManagement.getAccount({ address: expiringAddress });

    const expiry = new Date(Date.now() + 15_000);
    const inviteExpiring = await sdk.accountManagement.inviteAccount({
      targetAccount: target,
      expiry,
    });
    expiring = await inviteExpiring.run();

    const inviteLasting = await sdk.accountManagement.inviteAccount({
      targetAccount: lastingAddress,
    });
    lasting = await inviteLasting.run();

    await sleep(expiry.getTime() - Date.now() + 2_000);
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should leave an expired request out of the received ones by default', async () => {
    const [byDefault, withExpired] = await Promise.all([
      target.authorizations.getReceived(),
      target.authorizations.getReceived({ includeExpired: true }),
    ]);

    expect(byDefault).toHaveLength(0);
    expect(withExpired.map(({ authId }) => authId)).toEqual([expiring.authId]);
    expect(withExpired[0].isExpired()).toBe(true);
  });

  it('should leave an expired request out of the sent ones by default', async () => {
    const [byDefault, withExpired] = await Promise.all([
      issuer.authorizations.getSent(),
      issuer.authorizations.getSent({ includeExpired: true }),
    ]);

    const ids = (requests: AuthorizationRequest[]) =>
      requests.map(({ authId }) => authId.toString());

    expect(ids(byDefault.data)).toContain(lasting.authId.toString());
    expect(ids(byDefault.data)).not.toContain(expiring.authId.toString());
    expect(ids(withExpired.data)).toEqual(
      expect.arrayContaining([lasting.authId.toString(), expiring.authId.toString()])
    );
  });

  it('should still return an expired request by its ID', async () => {
    const request = await target.authorizations.getOne({ id: expiring.authId });

    expect(request.isExpired()).toBe(true);
  });

  it('should refuse to accept an expired request', async () => {
    await expect(expiring.accept({ signingAccount: target })).rejects.toThrow();
  });

  it('should let the issuer remove an expired request', async () => {
    const removeTx = await expiring.remove();
    await removeTx.run();
    assert(removeTx.isSuccess);

    const withExpired = await target.authorizations.getReceived({ includeExpired: true });

    expect(withExpired).toHaveLength(0);
  });
});
