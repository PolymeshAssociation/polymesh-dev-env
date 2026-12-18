import { LocalSigningManager } from '@polymeshassociation/local-signing-manager';
import { Polymesh } from '@polymeshassociation/polymesh-sdk';

import { TestFactory } from '~/helpers';
import { subquery } from '~/helpers/subquery';
import { manageSecondaryKeys, modifyPermissions } from '~/sdk/identities/manageSecondaryKeys';
import { awaitMiddlewareAtLatestBlock } from '~/util';

let factory: TestFactory;

interface KeyInterval {
  id: string;
  identityId: string;
  role: string;
  permissions: unknown;
  validFromBlockId: string;
  validToBlockId: string | null;
  addedReason: string;
  removedReason: string | null;
}

describe('manageSecondaryKeys', () => {
  let sdk: Polymesh;
  let targetAddress: string;

  beforeAll(async () => {
    factory = await TestFactory.create({});

    const mnemonic = LocalSigningManager.generateAccount();
    targetAddress = factory.signingManager.addAccount({ mnemonic });

    sdk = factory.polymeshSdk;
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should execute without errors', async () => {
    await expect(manageSecondaryKeys(sdk, targetAddress)).resolves.not.toThrow();
    await expect(modifyPermissions(sdk, targetAddress)).resolves.not.toThrow();
  });

  /*
    The key joins as a secondary key, has its permissions changed, then leaves. A permissions
    change closes the key's membership interval and opens a new one, so SubQuery should hold two
    closed intervals that meet at the block of the change
  */
  it("should record the secondary key's membership history in SubQuery", async () => {
    const signingDid = (await sdk.getSigningIdentity())?.did;
    await awaitMiddlewareAtLatestBlock(sdk);

    const { identityKeys, removed, accounts } = await subquery<{
      identityKeys: { totalCount: number; nodes: KeyInterval[] };
      removed: { totalCount: number };
      accounts: { nodes: { keyRole: string; identityId: string | null }[] };
    }>(
      `query SecondaryKeyHistory($address: String!) {
        identityKeys(
          filter: { accountId: { equalTo: $address }, role: { in: [SecondaryKey] } }
          orderBy: [VALID_FROM_BLOCK_ID_ASC, ID_ASC]
        ) {
          totalCount
          nodes {
            id identityId role permissions validFromBlockId validToBlockId addedReason removedReason
          }
        }
        removed: identityKeys(
          filter: { accountId: { equalTo: $address }, removedReason: { equalTo: SecondaryKeysRemoved } }
        ) {
          totalCount
        }
        accounts(filter: { address: { equalTo: $address } }) {
          nodes { keyRole identityId }
        }
      }`,
      { address: targetAddress }
    );

    expect(identityKeys.totalCount).toBe(2);

    const [joined, modified] = identityKeys.nodes;

    expect(joined).toEqual(
      expect.objectContaining({
        identityId: signingDid,
        role: 'SecondaryKey',
        addedReason: 'SecondaryKeysAdded',
        removedReason: 'SecondaryKeyPermissionsUpdated',
      })
    );
    expect(modified).toEqual(
      expect.objectContaining({
        identityId: signingDid,
        role: 'SecondaryKey',
        validFromBlockId: joined.validToBlockId,
        addedReason: 'SecondaryKeyPermissionsUpdated',
        removedReason: 'SecondaryKeysRemoved',
      })
    );
    expect(modified.validToBlockId).not.toBeNull();
    // a secondary key's permissions are recorded, and the change gave it different ones
    expect(joined.permissions).not.toBeNull();
    expect(modified.permissions).not.toEqual(joined.permissions);

    expect(removed.totalCount).toBe(1);

    // once removed, the key belongs to no Identity
    expect(accounts.nodes).toEqual([{ keyRole: 'Unlinked', identityId: null }]);
  });
});
