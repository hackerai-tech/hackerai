// Create stable mock references for hooks
const mockMutation = jest.fn().mockResolvedValue(undefined);
const mockAction = jest.fn().mockResolvedValue(undefined);

export const useMutation = () => mockMutation;

let mockQueryResult: unknown = undefined;
let mockQueriesResolver:
  ((queries: Record<string, unknown>) => Record<string, unknown>) | null = null;

export const setMockQueryResult = (next: unknown): void => {
  mockQueryResult = next;
};

export const setMockQueriesResolver = (
  resolver:
    ((queries: Record<string, unknown>) => Record<string, unknown>) | null,
): void => {
  mockQueriesResolver = resolver;
};

export const useQuery = () => mockQueryResult;
export const useQueries = (queries: Record<string, unknown>) =>
  mockQueriesResolver
    ? mockQueriesResolver(queries)
    : Object.fromEntries(
        Object.keys(queries).map((key) => [key, mockQueryResult]),
      );

export const useAction = () => mockAction;

type MockConvexAuthState = {
  isAuthenticated: boolean;
  isLoading: boolean;
};

const defaultConvexAuthState: MockConvexAuthState = {
  isAuthenticated: true,
  isLoading: false,
};

let convexAuthState = defaultConvexAuthState;

export const setMockConvexAuth = (next: Partial<MockConvexAuthState>): void => {
  convexAuthState = { ...convexAuthState, ...next };
};

export const resetMockConvexAuth = (): void => {
  convexAuthState = defaultConvexAuthState;
};

export const useConvexAuth = () => ({ ...convexAuthState });

// Create stable reference for paginated query results
const stablePaginatedResult = {
  results: [],
  status: "Exhausted" as const,
  loadMore: jest.fn(),
  isLoading: false,
};

let mockPaginatedResult: unknown = stablePaginatedResult;

export const setMockPaginatedQueryResult = (next: unknown): void => {
  mockPaginatedResult = next;
};

export const resetMockConvexQueries = (): void => {
  mockQueryResult = undefined;
  mockQueriesResolver = null;
  mockPaginatedResult = stablePaginatedResult;
};

export const usePaginatedQuery = () => mockPaginatedResult;

// Create stable convex client mock
const convexClientMock = {
  query: jest.fn(),
  mutation: jest.fn(),
  action: jest.fn(),
};

export const useConvex = () => convexClientMock;
