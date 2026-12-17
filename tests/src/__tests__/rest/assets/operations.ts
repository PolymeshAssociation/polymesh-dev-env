import { TestFactory } from '~/helpers';
import { RestClient } from '~/rest';
import { createAssetParams, inviteAgentToGroupParams } from '~/rest/assets/params';
import { ProcessMode, TxBase } from '~/rest/common';
import { Identity } from '~/rest/identities/interfaces';
import { PostResult, RestErrorResult } from '~/rest/interfaces';
import { awaitMiddlewareSyncedForRestApi } from '~/util';

const handles = ['issuer', 'agent'];
let factory: TestFactory;

/*
  `GET /assets/:asset/operations` pages the changes to an Asset's agents, one row per change and
  newest first, instead of grouping them by agent. Here the issuer becomes an agent when it creates
  the Asset, and a second Identity when it accepts an invitation.
*/
describe('Asset operations', () => {
  let restClient: RestClient;
  let issuer: Identity;
  let agent: Identity;
  let assetId: string;

  beforeAll(async () => {
    factory = await TestFactory.create({ handles });
    ({ restClient } = factory);
    issuer = factory.getSignerIdentity(handles[0]);
    agent = factory.getSignerIdentity(handles[1]);

    const issuerBase: TxBase = {
      options: { processMode: ProcessMode.Submit, signer: issuer.signer },
    };

    assetId = await restClient.assets.createAndGetAssetId(createAssetParams(issuerBase));

    const invite = await restClient.assets.inviteAgentToGroup(
      assetId,
      inviteAgentToGroupParams(agent.did, 'Full', issuerBase)
    );
    const accept: PostResult = (await restClient.identities.acceptAuthorization(
      invite.authorizationRequest.id,
      { options: { processMode: ProcessMode.Submit, signer: agent.signer } }
    )) as PostResult;

    await awaitMiddlewareSyncedForRestApi(accept, restClient);
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should list one row per change, newest first', async () => {
    const { results, total, next } = await restClient.assets.getOperations(assetId);

    expect(total).toEqual('2');
    expect(next ?? null).toBeNull();
    expect(results.map(({ did }) => did)).toEqual([agent.did, issuer.did]);

    results.forEach(({ event }) => {
      expect(event).toEqual(
        expect.objectContaining({
          blockNumber: expect.any(String),
          blockHash: expect.any(String),
          blockDate: expect.any(String),
          eventIndex: expect.any(String),
        })
      );
    });
  });

  it('should page the rows', async () => {
    const all = await restClient.assets.getOperations(assetId);
    const first = await restClient.assets.getOperations(assetId, { size: 1, start: 0 });
    const second = await restClient.assets.getOperations(assetId, { size: 1, start: 1 });

    expect(first.results).toEqual([all.results[0]]);
    expect(second.results).toEqual([all.results[1]]);
    expect(String(first.next)).toEqual('1');
    expect(second.next ?? null).toBeNull();
    expect(first.total).toEqual('2');
  });

  it('should refuse an invalid page', async () => {
    const [oversized, fraction, negativeStart] = (await Promise.all([
      restClient.assets.getOperations(assetId, { size: 31 }),
      restClient.assets.getOperations(assetId, { size: 1.5 }),
      restClient.assets.getOperations(assetId, { size: 1, start: -1 }),
    ])) as unknown as RestErrorResult[];

    expect(oversized.statusCode).toEqual(400);
    expect(fraction.statusCode).toEqual(400);
    expect(negativeStart.statusCode).toEqual(400);
  });
});
