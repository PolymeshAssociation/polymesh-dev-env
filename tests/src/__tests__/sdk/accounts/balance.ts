import { LocalSigningManager } from '@polymeshassociation/local-signing-manager';
import { BigNumber, Polymesh } from '@polymeshassociation/polymesh-sdk';
import { Account } from '@polymeshassociation/polymesh-sdk/types';

import { TestFactory } from '~/helpers';
import { connectionQuery, expectConsistentPaging, expectOrdered, subquery } from '~/helpers/subquery';
import { awaitMiddlewareAtLatestBlock } from '~/util';

interface BalanceRow {
  free: string;
  transferable: string;
  totalReceived: string;
  totalSent: string;
  totalFeesPaid: string;
}

const balanceQuery = `query Balance($address: String!) {
  accountBalances(filter: { accountId: { equalTo: $address } }) {
    nodes { free transferable totalReceived totalSent totalFeesPaid }
  }
}`;

const readBalance = async (address: string): Promise<BalanceRow> => {
  const {
    accountBalances: {
      nodes: [row],
    },
  } = await subquery<{ accountBalances: { nodes: BalanceRow[] } }>(balanceQuery, { address });

  return row;
};

const toMicro = (polyx: BigNumber): string => polyx.shiftedBy(6).toFixed(0);

let factory: TestFactory;

/*
  Chain v8 changed how a POLYX balance is derived. `free` is now what the Account can actually
  spend, and the raw chain values are exposed as `reserved` and `frozen`.
*/
describe('accountBalance', () => {
  let sdk: Polymesh;
  let account: Account;

  beforeAll(async () => {
    factory = await TestFactory.create({});
    sdk = factory.polymeshSdk;

    account = sdk.accountManagement.getSigningAccount() as Account;
  });

  afterAll(async () => {
    await factory.close();
  });

  it('should expose the full POLYX balance breakdown', async () => {
    const balance = await account.getBalance();

    expect(balance).toEqual({
      free: expect.any(BigNumber),
      locked: expect.any(BigNumber),
      total: expect.any(BigNumber),
      reserved: expect.any(BigNumber),
      frozen: expect.any(BigNumber),
    });
  });

  it('should keep the balance components consistent', async () => {
    const { free, locked, total, reserved, frozen } = await account.getBalance();

    expect(total).toEqual(free.plus(locked));
    expect(locked).toEqual(total.minus(free));
    expect(free.gte(0)).toBe(true);
    expect(reserved.gte(0)).toBe(true);
    expect(frozen.gte(0)).toBe(true);
    expect(locked.gte(reserved)).toBe(true);
  });

  it('should report a spendable free balance for a funded Account', async () => {
    const { free, total } = await account.getBalance();

    expect(free.gt(0)).toBe(true);
    expect(free.lte(total)).toBe(true);
  });

  it('should return the same balance through accountManagement', async () => {
    const [fromAccount, fromManagement] = await Promise.all([
      account.getBalance(),
      sdk.accountManagement.getAccountBalance({ account }),
    ]);

    expect(fromManagement).toEqual(fromAccount);
  });

  /*
    Three POLYX transfers, each with its own amount and memo, from the signing Account to a new
    Account. SubQuery keeps a balance rollup per Account and one ledger entry per side of each
    transfer, which the SDK does not read
  */
  describe('SubQuery', () => {
    const amounts = [new BigNumber(1), new BigNumber(3), new BigNumber(2)];
    const memos = ['balance-1', 'balance-2', 'balance-3'];
    const sum = amounts.reduce((total, amount) => total.plus(amount), new BigNumber(0));

    let receiverAddress: string;
    let senderBefore: BalanceRow;
    let receiverBefore: BalanceRow;

    beforeAll(async () => {
      receiverAddress = factory.signingManager.addAccount({
        mnemonic: LocalSigningManager.generateAccount(),
      });
      await factory.createIdentityForAddresses([receiverAddress]);
      await awaitMiddlewareAtLatestBlock(sdk);

      [senderBefore, receiverBefore] = await Promise.all([
        readBalance(account.address),
        readBalance(receiverAddress),
      ]);

      for (const [index, amount] of amounts.entries()) {
        const transferTx = await sdk.network.transferPolyx({
          to: receiverAddress,
          amount,
          memo: memos[index],
        });
        await transferTx.run();
      }

      await awaitMiddlewareAtLatestBlock(sdk);
    });

    it("should move the transfers into both Accounts' balance rollups", async () => {
      const [senderAfter, receiverAfter] = await Promise.all([
        readBalance(account.address),
        readBalance(receiverAddress),
      ]);
      const delta = (after: string, before: string): string =>
        (BigInt(after) - BigInt(before)).toString();

      expect(delta(receiverAfter.totalReceived, receiverBefore.totalReceived)).toBe(toMicro(sum));
      expect(delta(receiverAfter.free, receiverBefore.free)).toBe(toMicro(sum));

      // what the sender sent includes the fees it paid for the transfers
      const feesPaid = delta(senderAfter.totalFeesPaid, senderBefore.totalFeesPaid);
      expect(BigInt(feesPaid) > BigInt(0)).toBe(true);
      expect(delta(senderAfter.totalSent, senderBefore.totalSent)).toBe(
        (BigInt(toMicro(sum)) + BigInt(feesPaid)).toString()
      );

      /*
        the rollup holds the chain's own free balance. The SDK's `free` is what the Account can
        spend, which can be lower, so the rollup is compared with the chain's record instead
      */
      const {
        data: { free },
      } = await sdk._polkadotApi.query.system.account(receiverAddress);

      expect(receiverAfter.free).toBe(free.toString());
      expect(receiverAfter.transferable).toBe(receiverAfter.free);
    });

    it("should page and order the receiver's ledger entries", async () => {
      const credits = await expectConsistentPaging<{
        id: string;
        amount: string;
        memo: string;
        direction: string;
        counterpartyAddress: string;
      }>(
        connectionQuery(
          'polyxEntries',
          'id amount memo direction counterpartyAddress',
          `filter: {
            accountId: { equalTo: $address }
            counterpartyAddress: { equalTo: $sender }
            kind: { equalTo: Transfer }
          }, orderBy: [ID_ASC]`,
          '$address: String!, $sender: String!'
        ),
        'polyxEntries',
        { address: receiverAddress, sender: account.address },
        2
      );

      expect(credits.map(({ amount, memo, direction }) => ({ amount, memo, direction }))).toEqual(
        amounts.map((amount, index) => ({
          amount: toMicro(amount),
          memo: memos[index],
          direction: 'Credit',
        }))
      );

      const { byAmount, large, oneMemo } = await subquery<{
        byAmount: { nodes: { amount: string }[]; aggregates: { sum: { amount: string } } };
        large: { totalCount: number };
        oneMemo: { nodes: { memo: string }[] };
      }>(
        `query Entries($address: String!, $sender: String!, $threshold: BigFloat!) {
          byAmount: polyxEntries(
            filter: {
              accountId: { equalTo: $address }
              counterpartyAddress: { equalTo: $sender }
              kind: { equalTo: Transfer }
            }
            orderBy: [AMOUNT_DESC]
          ) {
            nodes { amount }
            aggregates { sum { amount } }
          }
          large: polyxEntries(
            filter: {
              accountId: { equalTo: $address }
              counterpartyAddress: { equalTo: $sender }
              kind: { equalTo: Transfer }
              amount: { greaterThan: $threshold }
            }
          ) {
            totalCount
          }
          oneMemo: polyxEntries(
            filter: { accountId: { equalTo: $address }, memo: { equalTo: "balance-2" } }
          ) {
            nodes { memo }
          }
        }`,
        { address: receiverAddress, sender: account.address, threshold: toMicro(new BigNumber(1.5)) }
      );

      expectOrdered(
        byAmount.nodes.map(({ amount }) => amount),
        'desc'
      );
      expect(byAmount.aggregates.sum.amount).toBe(toMicro(sum));
      expect(large.totalCount).toBe(2);
      expect(oneMemo.nodes).toEqual([{ memo: 'balance-2' }]);
    });

    it("should record each transfer as a debit on the sender's side", async () => {
      const { debits } = await subquery<{
        debits: { nodes: { amount: string; direction: string; memo: string }[] };
      }>(
        `query Debits($address: String!, $receiver: String!) {
          debits: polyxEntries(
            filter: {
              accountId: { equalTo: $address }
              counterpartyAddress: { equalTo: $receiver }
              kind: { equalTo: Transfer }
            }
            orderBy: [ID_ASC]
          ) {
            nodes { amount direction memo }
          }
        }`,
        { address: account.address, receiver: receiverAddress }
      );

      expect(debits.nodes).toEqual(
        amounts.map((amount, index) => ({
          amount: `-${toMicro(amount)}`,
          direction: 'Debit',
          memo: memos[index],
        }))
      );
    });
  });
});

