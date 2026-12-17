import { TestFactory } from '~/helpers';
import { RestClient } from '~/rest';
import { ExtrinsicResult } from '~/rest/accounts/client';
import { ProcessMode } from '~/rest/common';
import { Identity } from '~/rest/identities/interfaces';
import { RestErrorResult, RestSuccessResult } from '~/rest/interfaces';
import { portfolioParams } from '~/rest/portfolios';
import { awaitMiddlewareSyncedForRestApi, randomNonce } from '~/util';

const handles = ['signer'];
let factory: TestFactory;

/*
  An extrinsic's `params`, in an Account's transaction history and in a transaction's details, is
  an object keyed by argument name instead of a list of `{ name, value }`.
*/
describe('Account transactions', () => {
  let restClient: RestClient;
  let signer: Identity;
  let address: string;
  let txHash: string;
  const portfolioName = `TX-PARAMS-${randomNonce(8)}`;

  beforeAll(async () => {
    factory = await TestFactory.create({ handles });
    ({ restClient } = factory);
    signer = factory.getSignerIdentity(handles[0]);
    address = signer.primaryAccount.account.address;

    const result = (await restClient.portfolios.createPortfolio(
      portfolioParams(portfolioName, {
        options: { processMode: ProcessMode.Submit, signer: signer.signer },
      })
    )) as unknown as RestSuccessResult;

    ({ transactionHash: txHash } = (result.transactions as { transactionHash: string }[])[0]);

    await awaitMiddlewareSyncedForRestApi(result, restClient);
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should give an extrinsic`s params as an object keyed by argument name', async () => {
    const { results } = await restClient.accounts.getTransactions(address);

    const createPortfolio = results.find(
      ({ extrinsicHash }: ExtrinsicResult) => extrinsicHash === txHash
    );

    expect(createPortfolio).toEqual(
      expect.objectContaining({
        transactionTag: 'portfolio.createPortfolio',
        address,
        success: true,
        params: { name: portfolioName },
      })
    );
  });

  it('should list an Account`s transactions newest first', async () => {
    const { results } = await restClient.accounts.getTransactions(address);
    const blocks = results.map(({ blockNumber }) => Number(blockNumber));

    expect(blocks).toEqual([...blocks].sort((a, b) => b - a));
  });

  it('should look a transaction up by its hash', async () => {
    const details = await restClient.getTransactionDetails<RestErrorResult>(txHash);

    /*
      Known defects (the SDK v32 REST API, SDK 32.0.0-beta.5, chain 8.2.1). Two bugs
      stand in the way, one behind the other:

      - The REST API strips the hash's `0x` prefix before asking the SDK, but the middleware stores
        extrinsic hashes with it, so the lookup matches nothing and answers 404.
      - With that fixed, the SDK finds the transaction but its gas fee call traps on chain, and the
        REST API answers 500.

      Both have fixes raised. Once a REST API release carries both, this assertion will start
      failing: replace it with

        expect(details).toEqual(
          expect.objectContaining({
            transactionTag: 'portfolio.createPortfolio',
            params: { name: portfolioName },
          })
        );
    */
    expect(details.statusCode).toEqual(404);
  });
});
