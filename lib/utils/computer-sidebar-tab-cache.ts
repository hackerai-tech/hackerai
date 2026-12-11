import type { LoadedWorkspaceFile } from "@/app/components/WorkspaceFilesPanel";

export interface CachedWorkspaceFileTab {
  id: string;
  name: string;
  loaded: LoadedWorkspaceFile;
}

const MAX_CACHED_WORKSPACE_FILE_TAB_CHATS = 8;

let ownerUserId: string | null | undefined;
const tabsByChatId = new Map<string, readonly CachedWorkspaceFileTab[]>();

function setBoundedEntry<T>(
  map: Map<string, T>,
  key: string,
  value: T,
  maxSize: number,
) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export function syncCachedComputerWorkspaceFileTabsUser(
  userId: string | null | undefined,
): void {
  const normalized = userId ?? null;
  if (ownerUserId === undefined) {
    ownerUserId = normalized;
    return;
  }
  if (ownerUserId === normalized) return;
  ownerUserId = normalized;
  tabsByChatId.clear();
}

export function getCachedComputerWorkspaceFileTabs(
  chatId: string,
  userId?: string,
): readonly CachedWorkspaceFileTab[] | undefined {
  if (!chatId) return undefined;
  if (userId !== undefined) {
    syncCachedComputerWorkspaceFileTabsUser(userId);
  }
  return tabsByChatId.get(chatId);
}

export function setCachedComputerWorkspaceFileTabs(
  chatId: string,
  tabs: readonly CachedWorkspaceFileTab[],
  userId?: string,
): void {
  if (!chatId) return;
  if (userId !== undefined) {
    syncCachedComputerWorkspaceFileTabsUser(userId);
  }
  if (tabs.length === 0) {
    tabsByChatId.delete(chatId);
    return;
  }
  setBoundedEntry(
    tabsByChatId,
    chatId,
    tabs,
    MAX_CACHED_WORKSPACE_FILE_TAB_CHATS,
  );
}

export function evictCachedComputerWorkspaceFileTabs(chatId: string): void {
  if (!chatId) return;
  tabsByChatId.delete(chatId);
}

export function clearAllCachedComputerWorkspaceFileTabs(): void {
  tabsByChatId.clear();
  ownerUserId = undefined;
}
