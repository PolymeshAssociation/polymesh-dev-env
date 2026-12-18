import { Polymesh } from '@polymeshassociation/polymesh-sdk';
import { FungibleAsset } from '@polymeshassociation/polymesh-sdk/types';
import { uuidToHex } from '@polymeshassociation/polymesh-sdk/utils';

import { TestFactory } from '~/helpers';
import { connectionQuery, expectConsistentPaging, subquery } from '~/helpers/subquery';
import { createAsset } from '~/sdk/assets/createAsset';
import { manageMetadata } from '~/sdk/assets/manageMetadata';
import { awaitMiddlewareAtLatestBlock } from '~/util';

let factory: TestFactory;

interface MetadataRow {
  id: string;
  scope: string;
  keyId: string;
  name: string | null;
  value: string | null;
  isLocked: boolean;
  lockedUntil: string | null;
  expiry: string | null;
}

describe('manageMetadata', () => {
  let asset: FungibleAsset;
  let sdk: Polymesh;

  beforeAll(async () => {
    factory = await TestFactory.create({});
    sdk = factory.polymeshSdk;

    asset = await createAsset(sdk, {});
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should execute manageMetadata without errors', async () => {
    await manageMetadata(sdk, asset);
  });

  describe('SubQuery', () => {
    const extraKeys = ['LOCAL-METADATA-2', 'LOCAL-METADATA-3'];

    beforeAll(async () => {
      // two more local keys, with no value, so the asset has enough rows to page through
      for (const name of extraKeys) {
        const registerTx = await asset.metadata.register({
          name,
          specs: { description: `${name} description` },
        });
        await registerTx.run();
      }

      await awaitMiddlewareAtLatestBlock(sdk);
    });

    it('should page through and order the asset metadata', async () => {
      const rows = await expectConsistentPaging<MetadataRow>(
        connectionQuery(
          'assetMetadata',
          'id scope keyId name value isLocked lockedUntil expiry',
          'filter: { assetId: { equalTo: $assetId } }, orderBy: [SCOPE_ASC, KEY_ID_ASC]',
          '$assetId: String!'
        ),
        'assetMetadata',
        { assetId: uuidToHex(asset.id) },
        2
      );

      const globalKeys = await sdk.assets.getGlobalMetadataKeys();
      const local = rows.filter(({ scope }) => scope === 'Local');
      const global = rows.filter(({ scope }) => scope === 'Global');

      // the enum orders by its declaration, Local before Global
      expect(rows.map(({ scope }) => scope)).toEqual([
        ...local.map(() => 'Local'),
        ...global.map(() => 'Global'),
      ]);
      expect(local.map(({ name }) => name)).toEqual(['LOCAL-METADATA', ...extraKeys]);
      expect(global).toHaveLength(globalKeys.length ? 1 : 0);

      const [locked, ...unset] = local;

      expect(locked).toEqual(
        expect.objectContaining({
          value: 'Example Metadata',
          isLocked: true,
          lockedUntil: expect.any(String),
          expiry: expect.any(String),
        })
      );
      unset.forEach((row) =>
        expect(row).toEqual(
          expect.objectContaining({ value: null, isLocked: false, lockedUntil: null, expiry: null })
        )
      );

      if (globalKeys.length) {
        // a global key's name is copied from the chain-wide registry
        expect(global[0]).toEqual(
          expect.objectContaining({
            keyId: globalKeys[0].id.toString(),
            name: globalKeys[0].name,
            value: 'Example Metadata',
            isLocked: false,
          })
        );
      }
    });

    it('should filter the asset metadata', async () => {
      const { lockedRows, withValue, globalRegistry } = await subquery<{
        lockedRows: { nodes: { name: string }[] };
        withValue: { totalCount: number };
        globalRegistry: { totalCount: number; nodes: { id: string; name: string }[] };
      }>(
        `query MetadataFilters($assetId: String!) {
          lockedRows: assetMetadata(
            filter: { assetId: { equalTo: $assetId }, isLocked: { equalTo: true } }
          ) {
            nodes { name }
          }
          withValue: assetMetadata(
            filter: { assetId: { equalTo: $assetId }, value: { isNull: false } }
          ) {
            totalCount
          }
          globalRegistry: globalMetadataKeys(orderBy: [ID_ASC]) {
            totalCount
            nodes { id name }
          }
        }`,
        { assetId: uuidToHex(asset.id) }
      );

      const globalKeys = await sdk.assets.getGlobalMetadataKeys();

      expect(lockedRows.nodes).toEqual([{ name: 'LOCAL-METADATA' }]);
      expect(withValue.totalCount).toBe(globalKeys.length ? 2 : 1);
      expect(globalRegistry.totalCount).toBe(globalKeys.length);
      expect(globalRegistry.nodes.map(({ name }) => name).sort()).toEqual(
        globalKeys.map(({ name }) => name).sort()
      );
    });
  });
});
