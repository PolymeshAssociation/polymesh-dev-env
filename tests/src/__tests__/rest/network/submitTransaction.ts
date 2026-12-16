import { TestFactory } from '~/helpers';
import { RestClient } from '~/rest';
import { ProcessMode } from '~/rest/common';
import { Identity } from '~/rest/identities/interfaces';
import { RestErrorResult } from '~/rest/interfaces';
import { portfolioParams } from '~/rest/portfolios';
import { randomNonce } from '~/util';

const handles = ['signer'];
let factory: TestFactory;

/*
  `POST /transactions/submit` answers a 422 that keeps the node's reason when the node refuses an
  offline-signed transaction, rather than a 500.
*/
describe('Submit an offline transaction', () => {
  let restClient: RestClient;
  let signer: Identity;

  beforeAll(async () => {
    factory = await TestFactory.create({ handles });
    ({ restClient } = factory);
    signer = factory.getSignerIdentity(handles[0]);
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should refuse a transaction with a bad signature with a 422', async () => {
    const offline = (await restClient.portfolios.createPortfolio(
      portfolioParams(`OFFLINE-${randomNonce(8)}`, {
        options: { processMode: ProcessMode.Offline, signer: signer.signer },
      })
    )) as unknown as { transactionPayload: Record<string, unknown> };

    expect(offline.transactionPayload).toEqual(
      expect.objectContaining({ method: expect.any(String), payload: expect.any(Object) })
    );

    // a well-formed signature that does not match the payload
    const signature = `0x01${'00'.repeat(64)}`;

    const result = await restClient.submitTransaction<RestErrorResult>({
      ...offline.transactionPayload,
      signature,
    });

    expect(result.statusCode).toEqual(422);
    // the node's own refusal, such as `1010: Invalid Transaction: ...`, is kept
    expect(String(result.message)).toMatch(/\b10\d\d: /);
  });

  it('should refuse a payload it cannot decode with a 400', async () => {
    const result = await restClient.submitTransaction<RestErrorResult>({
      signature: `0x01${'00'.repeat(64)}`,
      method: '0x00',
      payload: {},
      rawPayload: {},
      metadata: {},
    });

    expect(result.statusCode).toEqual(400);
  });
});
