import { AuthorizationType } from '@polymeshassociation/polymesh-sdk/types';

import { assertTagPresent } from '~/assertions';
import { TestFactory } from '~/helpers';
import { RestClient } from '~/rest';
import { createAssetParams } from '~/rest/assets/params';
import { ProcessMode, TxBase } from '~/rest/common';
import { Identity } from '~/rest/identities/interfaces';
import { RestErrorResult } from '~/rest/interfaces';
import { moveAssetParams, portfolioParams, setCustodianParams } from '~/rest/portfolios';
import { awaitMiddlewareSyncedForRestApi, randomNonce } from '~/util';

const handles = ['issuer', 'custodian'];
let factory: TestFactory;

describe('Portfolio Asset Transfers', () => {
  let restClient: RestClient;
  let issuer: Identity;
  let custodian: Identity;
  let custodyPortfolioId: string;
  let authId: string;
  let assetId: string;
  const nonce = randomNonce(12);
  let issuerBasePrams: TxBase;
  let custodianBaseParams: TxBase;
  let custodyPortfolioName: string;

  beforeAll(async () => {
    // prepare identities
    factory = await TestFactory.create({ handles });
    ({ restClient } = factory);
    issuer = factory.getSignerIdentity(handles[0]);
    custodian = factory.getSignerIdentity(handles[1]);
    issuerBasePrams = {
      options: { processMode: ProcessMode.Submit, signer: issuer.signer },
    };
    custodianBaseParams = {
      options: { processMode: ProcessMode.Submit, signer: custodian.signer },
    };

    // create portfolios
    custodyPortfolioName = `CUSTODY-${nonce}`;
    const { portfolio: custodyPortfolio } = await restClient.portfolios.createPortfolio(
      portfolioParams(custodyPortfolioName, issuerBasePrams)
    );
    custodyPortfolioId = custodyPortfolio.id;

    // create custody portfolio
    await restClient.portfolios.setCustodian(
      issuer.did,
      custodyPortfolioId,
      setCustodianParams(
        {
          target: custodian.did,
        },
        issuerBasePrams
      )
    );

    const pendingAuthorizations = await restClient.identities.getPendingAuthorizations(
      custodian.did,
      AuthorizationType.PortfolioCustody
    );
    authId = pendingAuthorizations.received[0].id;

    await restClient.identities.acceptAuthorization(authId, custodianBaseParams);

    // create and issue an Asset to move
    assetId = await restClient.assets.createAndGetAssetId(createAssetParams(issuerBasePrams));
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should have issued the asset to the Default portfolio of the issuer', async () => {
    const result = await restClient.portfolios.getPortfolio(issuer.did, '0');

    expect(result).toEqual(
      expect.objectContaining({
        name: 'default',
        assetBalances: [
          {
            asset: assetId,
            free: expect.any(String),
            locked: expect.any(String),
            total: expect.any(String),
          },
        ],
        id: '0',
        owner: issuer.did,
      })
    );
  });

  it('should transfer the asset from the issuer to the custody portfolio', async () => {
    const result = await restClient.portfolios.moveAssets(
      issuer.did,
      moveAssetParams(assetId, '0', custodyPortfolioId, issuerBasePrams)
    );

    expect(result).toEqual(assertTagPresent(expect, 'portfolio.movePortfolioFunds'));

    const portfolio = await restClient.portfolios.getPortfolio(issuer.did, custodyPortfolioId);

    expect(portfolio).toEqual(
      expect.objectContaining({
        name: custodyPortfolioName,
        assetBalances: [
          {
            asset: assetId,
            free: '1000',
            locked: '0',
            total: '1000',
          },
        ],
        id: custodyPortfolioId,
        owner: issuer.did,
        custodian: custodian.did,
      })
    );
  });

  it('should allow custodian to transfer the asset to the default portfolio', async () => {
    const result = await restClient.portfolios.moveAssets(
      issuer.did,
      moveAssetParams(assetId, custodyPortfolioId, '0', custodianBaseParams)
    );

    expect(result).toEqual(assertTagPresent(expect, 'portfolio.movePortfolioFunds'));

    await awaitMiddlewareSyncedForRestApi(result, restClient);

    const portfolio = await restClient.portfolios.getPortfolio(issuer.did, custodyPortfolioId);

    expect(portfolio).toEqual(
      expect.objectContaining({
        name: custodyPortfolioName,
        assetBalances: [],
        id: custodyPortfolioId,
        owner: issuer.did,
        custodian: custodian.did,
      })
    );
  });

  it("should have created transaction history for the asset's transfer", async () => {
    const result = await restClient.portfolios.getTransactionHistory(issuer.did, '0', {
      asset: assetId,
    });

    // one row per transfer, newest first: the custodian's move back, the issuer's move out and
    // the issuance
    expect(result.total).toEqual('3');
    expect(result.results).toEqual([
      expect.objectContaining({
        asset: assetId,
        amount: '1000',
        from: { did: issuer.did, id: custodyPortfolioId },
        fromPortfolioName: custodyPortfolioName,
        to: { did: issuer.did },
        isInternalTransfer: true,
      }),
      expect.objectContaining({
        asset: assetId,
        amount: '1000',
        from: { did: issuer.did },
        to: { did: issuer.did, id: custodyPortfolioId },
        toPortfolioName: custodyPortfolioName,
        isInternalTransfer: true,
      }),
      expect.objectContaining({
        asset: assetId,
        from: null,
        to: { did: issuer.did },
        toIdentity: issuer.did,
      }),
    ]);
    result.results.forEach((row) => expect(row.instructionId).toBeUndefined());
  });

  it('should page the transaction history', async () => {
    const [first, second] = await Promise.all([
      restClient.portfolios.getTransactionHistory(issuer.did, '0', {
        asset: assetId,
        size: 1,
        start: 0,
      }),
      restClient.portfolios.getTransactionHistory(issuer.did, '0', {
        asset: assetId,
        size: 1,
        start: 1,
      }),
    ]);

    expect(first.results).toHaveLength(1);
    expect(second.results).toHaveLength(1);
    expect(first.total).toEqual('3');
    expect(first.results[0]).not.toEqual(second.results[0]);
    expect(first.results[0].from).toEqual({ did: issuer.did, id: custodyPortfolioId });
    expect(second.results[0].to).toEqual({ did: issuer.did, id: custodyPortfolioId });
  });

  it('should filter the transaction history', async () => {
    const [internal, external, withInstruction, nonFungible, bySigner] = await Promise.all([
      restClient.portfolios.getTransactionHistory(issuer.did, '0', {
        asset: assetId,
        isInternalTransfer: true,
      }),
      restClient.portfolios.getTransactionHistory(issuer.did, '0', {
        asset: assetId,
        isInternalTransfer: false,
      }),
      restClient.portfolios.getTransactionHistory(issuer.did, '0', {
        asset: assetId,
        hasInstruction: true,
      }),
      restClient.portfolios.getTransactionHistory(issuer.did, '0', {
        asset: assetId,
        nonFungible: true,
      }),
      restClient.portfolios.getTransactionHistory(issuer.did, '0', {
        asset: assetId,
        signer: custodian.primaryAccount.account.address,
      }),
    ]);

    expect(internal.results).toHaveLength(2);
    expect(external.results).toEqual([expect.objectContaining({ from: null })]);
    expect(withInstruction.results).toHaveLength(0);
    expect(nonFungible.results).toHaveLength(0);
    // the custodian signed only the move back into the Default Portfolio
    expect(bySigner.results).toEqual([
      expect.objectContaining({ from: { did: issuer.did, id: custodyPortfolioId } }),
    ]);
  });

  it('should refuse the replaced account filter and invalid paging', async () => {
    const [withAccount, oversized, zero, notBoolean] = (await Promise.all([
      restClient.portfolios.getTransactionHistory(issuer.did, '0', {
        account: issuer.primaryAccount.account.address,
      }),
      restClient.portfolios.getTransactionHistory(issuer.did, '0', { size: 31 }),
      restClient.portfolios.getTransactionHistory(issuer.did, '0', { size: 0 }),
      restClient.portfolios.getTransactionHistory(issuer.did, '0', { nonFungible: 'yes' }),
    ])) as unknown as RestErrorResult[];

    expect(withAccount.statusCode).toEqual(400);
    expect(JSON.stringify(withAccount.message)).toContain('signer');
    expect(oversized.statusCode).toEqual(400);
    expect(zero.statusCode).toEqual(400);
    expect(notBoolean.statusCode).toEqual(400);
  });
});
