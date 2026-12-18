import fetch from 'cross-fetch';

import { env } from '~/environment';

/*
  Direct reads of the Polymesh SubQuery GraphQL API, for data the SDK does not expose and for the
  query features the SDK does not exercise: filters, ordering and cursor pagination.

  Every query a test sends should be narrowed to rows that test created (its asset, its accounts),
  so suites running at the same time never see each other's data.
*/

export interface PageInfo {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  startCursor: string | null;
  endCursor: string | null;
}

export interface Connection<Node> {
  totalCount: number;
  pageInfo: PageInfo;
  nodes: Node[];
}

/**
 * Sends a GraphQL query to SubQuery and returns its `data`, throwing on any GraphQL error
 */
export const subquery = async <T>(
  query: string,
  variables: Record<string, unknown> = {}
): Promise<T> => {
  const response = await fetch(env.graphqlUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });

  const body = (await response.json()) as { data?: T; errors?: { message: string }[] };

  if (body.errors?.length) {
    throw new Error(`SubQuery error: ${body.errors.map(({ message }) => message).join('; ')}`);
  }

  if (!response.ok || !body.data) {
    throw new Error(`SubQuery answered ${response.status} with no data`);
  }

  return body.data;
};

/**
 * Builds a connection query for `field` with the cursor variables `$first`, `$after`, `$last`
 * and `$before` already declared, plus any `extraArgs` the caller declares and passes
 *
 * @param field - the root query field, e.g. `assetDocuments`
 * @param selection - the node fields to select
 * @param args - the arguments to apply besides the cursor ones, e.g. `filter: {...}, orderBy: [...]`
 * @param extraVariables - GraphQL variable declarations the arguments use, e.g. `$assetId: String!`
 */
export const connectionQuery = (
  field: string,
  selection: string,
  args: string,
  extraVariables = ''
): string => `
  query Page($first: Int, $after: Cursor, $last: Int, $before: Cursor${
    extraVariables ? `, ${extraVariables}` : ''
  }) {
    ${field}(first: $first, after: $after, last: $last, before: $before, ${args}) {
      totalCount
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
      nodes { ${selection} }
    }
  }
`;

const fetchPage = async <Node>(
  query: string,
  field: string,
  variables: Record<string, unknown>
): Promise<Connection<Node>> => {
  const data = await subquery<Record<string, Connection<Node>>>(query, variables);

  return data[field];
};

/**
 * Pages through a connection forwards (`first`/`after`) and backwards (`last`/`before`), and
 * checks both walks against one unpaged read:
 *
 * - forwards, the pages join up into the full list, in order, with no row twice
 * - backwards, the pages join up into the same list
 * - every page holds at most `pageSize` rows and reports the same `totalCount`
 * - `hasNextPage` / `hasPreviousPage` are false only on the last page of each walk
 *
 * @returns the full list, for the caller's own assertions
 */
export const expectConsistentPaging = async <Node extends { id: string }>(
  query: string,
  field: string,
  variables: Record<string, unknown>,
  pageSize: number
): Promise<Node[]> => {
  const all = await fetchPage<Node>(query, field, variables);

  expect(all.nodes).toHaveLength(all.totalCount);

  const forwards: Node[] = [];
  let after: string | null = null;

  for (let page = 0; page <= all.totalCount; page++) {
    const result: Connection<Node> = await fetchPage<Node>(query, field, {
      ...variables,
      first: pageSize,
      after,
    });

    expect(result.totalCount).toBe(all.totalCount);
    expect(result.nodes.length).toBeLessThanOrEqual(pageSize);

    forwards.push(...result.nodes);
    after = result.pageInfo.endCursor;

    if (!result.pageInfo.hasNextPage) {
      break;
    }

    expect(result.nodes).toHaveLength(pageSize);
  }

  expect(forwards.map(({ id }) => id)).toEqual(all.nodes.map(({ id }) => id));

  const backwards: Node[] = [];
  let before: string | null = null;

  for (let page = 0; page <= all.totalCount; page++) {
    const result: Connection<Node> = await fetchPage<Node>(query, field, {
      ...variables,
      last: pageSize,
      before,
    });

    expect(result.totalCount).toBe(all.totalCount);
    expect(result.nodes.length).toBeLessThanOrEqual(pageSize);

    backwards.unshift(...result.nodes);
    before = result.pageInfo.startCursor;

    if (!result.pageInfo.hasPreviousPage) {
      break;
    }

    expect(result.nodes).toHaveLength(pageSize);
  }

  expect(backwards.map(({ id }) => id)).toEqual(all.nodes.map(({ id }) => id));

  return all.nodes;
};

/**
 * Checks that `values` are in the given order. Strings that are all digits, as SubQuery returns
 * BigInt columns, are compared as numbers; other strings by code point, so use it on numeric or
 * zero padded columns
 */
export const expectOrdered = (values: (string | number)[], direction: 'asc' | 'desc'): void => {
  const asNumber = (value: string | number): bigint | null =>
    typeof value === 'number' || /^-?\d+$/.test(value) ? BigInt(value) : null;

  const compare = (a: string | number, b: string | number): number => {
    const [left, right] = [asNumber(a), asNumber(b)];

    if (left !== null && right !== null) {
      return left === right ? 0 : left < right ? -1 : 1;
    }

    // code point order, not the locale's: a locale may skip punctuation such as `/` in ids
    return String(a) === String(b) ? 0 : String(a) < String(b) ? -1 : 1;
  };

  const sorted = [...values].sort((a, b) => (direction === 'asc' ? compare(a, b) : compare(b, a)));

  expect(values).toEqual(sorted);
};
