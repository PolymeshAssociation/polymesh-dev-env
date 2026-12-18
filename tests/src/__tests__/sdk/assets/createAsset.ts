import { BigNumber, Polymesh } from '@polymeshassociation/polymesh-sdk';
import { KnownAssetType, SecurityIdentifierType } from '@polymeshassociation/polymesh-sdk/types';
import { uuidToHex } from '@polymeshassociation/polymesh-sdk/utils';

import { TestFactory } from '~/helpers';
import { connectionQuery, expectConsistentPaging, expectOrdered, subquery } from '~/helpers/subquery';
import { createAsset } from '~/sdk/assets/createAsset';
import { awaitMiddlewareAtLatestBlock, awaitMiddlewareSynced } from '~/util';

let factory: TestFactory;

describe('createAsset', () => {
  let ticker: string;
  let sdk: Polymesh;

  beforeAll(async () => {
    factory = await TestFactory.create({});
    sdk = factory.polymeshSdk;

    ticker = factory.nextTicker();
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should execute createAsset without errors', async () => {
    await expect(
      createAsset(sdk, {
        ticker,
        name: 'test',
        isDivisible: true,
        assetType: KnownAssetType.EquityCommon,
      })
    ).resolves.not.toThrow();
  });

  it('should create asset and get the creation event', async () => {
    const params = {
      name: 'FungibleAsset Name',
      ticker: factory.nextTicker(),
      isDivisible: false,
      assetType: KnownAssetType.EquityCommon,
      requireInvestorUniqueness: false,
    };

    // Validates arguments (e.g. ticker is not taken) and returns a Transaction to be ran.

    const signingAccount = sdk.accountManagement.getSigningAccount();

    const nextAssetId = await signingAccount?.getNextAssetId();
    const createAssetTx = await sdk.assets.createAsset(params);

    const asset = await createAssetTx.run();

    expect(asset.id).toEqual(nextAssetId);

    const assetDetails = await asset.details();

    expect(assetDetails.ticker).toEqual(params.ticker);

    await awaitMiddlewareSynced(createAssetTx, sdk, 15, 2000);

    const createdAt = await asset.createdAt();

    expect(createdAt).toEqual(
      expect.objectContaining({
        blockNumber: expect.any(BigNumber),
        blockHash: expect.any(String),
      })
    );
  });

  it('should execute createAsset with a custom type without errors', async () => {
    await expect(
      createAsset(sdk, {
        name: 'testWithType',
        isDivisible: true,
        assetType: 'customTypeTest',
      })
    ).resolves.not.toThrow();
  });

  describe('with an initial supply, funding round, security identifiers and documents', () => {
    const documents = ['Prospectus', 'Term Sheet', 'Annual Report'].map((name, index) => ({
      name,
      uri: `https://example.com/documents/${index}`,
      type: index === 0 ? 'Logo' : 'Report',
    }));
    let assetId: string;
    let assetTicker: string;

    beforeAll(async () => {
      assetTicker = factory.nextTicker();

      const asset = await createAsset(sdk, {
        ticker: assetTicker,
        name: 'testWithType',
        isDivisible: true,
        assetType: 'Fund',
        initialSupply: new BigNumber(100),
        securityIdentifiers: [
          {
            type: SecurityIdentifierType.Cusip,
            value: '037833100',
          },
        ],
        documents,
        fundingRound: 'Funding Round 1',
      });

      // the middleware keys an asset by the hex form of its id
      assetId = uuidToHex(asset.id);

      await awaitMiddlewareAtLatestBlock(sdk);
    });

    it('should index the asset in SubQuery', async () => {
      const { assets } = await subquery<{
        assets: {
          nodes: {
            ticker: string;
            name: string;
            type: string;
            fundingRound: string;
            isDivisible: boolean;
            isFrozen: boolean;
            totalSupply: string;
            holderCount: number;
            identifiers: unknown;
          }[];
        };
      }>(
        `query CreatedAsset($assetId: String!) {
          assets(filter: { id: { equalTo: $assetId } }) {
            nodes {
              ticker name type fundingRound isDivisible isFrozen totalSupply holderCount identifiers
            }
          }
        }`,
        { assetId }
      );

      expect(assets.nodes).toEqual([
        {
          ticker: assetTicker,
          name: 'testWithType',
          type: 'Fund',
          fundingRound: 'Funding Round 1',
          isDivisible: true,
          isFrozen: false,
          // 100 units with six decimals
          totalSupply: '100000000',
          holderCount: 1,
          identifiers: [{ type: 'cusip', value: '037833100' }],
        },
      ]);
    });

    it('should page, order and filter the asset documents in SubQuery', async () => {
      const selection = 'id documentId name link type';

      const ascending = await expectConsistentPaging<{
        id: string;
        documentId: number;
        name: string;
        link: string;
        type: string;
      }>(
        connectionQuery(
          'assetDocuments',
          selection,
          'filter: { assetId: { equalTo: $assetId } }, orderBy: [DOCUMENT_ID_ASC]',
          '$assetId: String!'
        ),
        'assetDocuments',
        { assetId },
        2
      );

      expect(ascending.map(({ name, link, type }) => ({ name, uri: link, type }))).toEqual(
        documents
      );
      expectOrdered(
        ascending.map(({ documentId }) => documentId),
        'asc'
      );

      const { descending, reports, named } = await subquery<{
        descending: { nodes: { documentId: number }[] };
        reports: { totalCount: number };
        named: { nodes: { name: string }[] };
      }>(
        `query AssetDocuments($assetId: String!) {
          descending: assetDocuments(
            filter: { assetId: { equalTo: $assetId } }
            orderBy: [DOCUMENT_ID_DESC]
          ) {
            nodes { documentId }
          }
          reports: assetDocuments(
            filter: { assetId: { equalTo: $assetId }, type: { equalTo: "Report" } }
          ) {
            totalCount
          }
          named: assetDocuments(
            filter: { assetId: { equalTo: $assetId }, name: { includesInsensitive: "report" } }
          ) {
            nodes { name }
          }
        }`,
        { assetId }
      );

      expect(descending.nodes.map(({ documentId }) => documentId)).toEqual(
        ascending.map(({ documentId }) => documentId).reverse()
      );
      expect(reports.totalCount).toBe(2);
      expect(named.nodes).toEqual([{ name: 'Annual Report' }]);
    });
  });
});
