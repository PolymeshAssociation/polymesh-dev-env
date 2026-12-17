import { LocalSigningManager } from '@polymeshassociation/local-signing-manager';
import { Polymesh } from '@polymeshassociation/polymesh-sdk';
import { FungibleAsset, NftCollection } from '@polymeshassociation/polymesh-sdk/internal';
import assert from 'assert';

import { TestFactory } from '~/helpers';
import { createAsset } from '~/sdk/assets/createAsset';
import { createNftCollection } from '~/sdk/assets/createNftCollection';
import { awaitMiddlewareSynced } from '~/util';

let factory: TestFactory;

/*
  An Identity's trusting Assets are those that list it as a default trusted claim issuer. Since
  SDK v32 they include NFT collections, returned as `NftCollection`, and the REST API lists them
  too.
*/
describe('trustingAssets', () => {
  let sdk: Polymesh;
  let trustedDid: string;
  let asset: FungibleAsset;
  let collection: NftCollection;

  beforeAll(async () => {
    factory = await TestFactory.create({});
    sdk = factory.polymeshSdk;

    const trustedAddress = factory.signingManager.addAccount({
      mnemonic: LocalSigningManager.generateAccount(),
    });
    ({
      results: [{ did: trustedDid }],
    } = await factory.createIdentityForAddresses([trustedAddress]));

    asset = await createAsset(sdk, {});
    collection = await createNftCollection(sdk, { ticker: factory.nextTicker() });

    const claimIssuers = [{ identity: trustedDid, trustedFor: null }];
    const addToAsset = await asset.compliance.trustedClaimIssuers.add({ claimIssuers });
    await addToAsset.run();
    assert(addToAsset.isSuccess);

    const addToCollection = await collection.compliance.trustedClaimIssuers.add({ claimIssuers });
    await addToCollection.run();
    assert(addToCollection.isSuccess);

    await awaitMiddlewareSynced(addToCollection, sdk);
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should return NFT collections as NftCollection', async () => {
    const trusted = await sdk.identities.getIdentity({ did: trustedDid });
    const trustingAssets = await trusted.getTrustingAssets();

    const fungible = trustingAssets.find((trusting) => trusting.id === asset.id);
    const nonFungible = trustingAssets.find((trusting) => trusting.id === collection.id);

    expect(trustingAssets).toHaveLength(2);
    expect(fungible).toBeInstanceOf(FungibleAsset);
    expect(nonFungible).toBeInstanceOf(NftCollection);
  });

  it('should list NFT collections through the REST API', async () => {
    const { results } = await factory.restClient.identities.getTrustingAssets(trustedDid);

    expect(results).toHaveLength(2);
    expect(results).toEqual(expect.arrayContaining([asset.id, collection.id]));
  });
});
