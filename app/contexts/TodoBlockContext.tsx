"use client";

import React, {
  createContext,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

interface TodoBlockState {
  autoId: string | null;
  manualIds: string[];
}

interface TodoBlockStore {
  autoOpenTodoBlock: (messageId: string, blockId: string) => void;
  toggleTodoBlock: (messageId: string, blockId: string) => void;
  isBlockExpanded: (messageId: string, blockId: string) => boolean;
  subscribeMessage: (messageId: string, listener: () => void) => () => void;
}

interface TodoBlockContextType {
  autoOpenTodoBlock: (messageId: string, blockId: string) => void;
  toggleTodoBlock: (messageId: string, blockId: string) => void;
  isBlockExpanded: (messageId: string, blockId: string) => boolean;
  subscribeMessage?: (messageId: string, listener: () => void) => () => void;
}

const TodoBlockContext = createContext<TodoBlockContextType | undefined>(
  undefined,
);

function createTodoBlockStore(): TodoBlockStore {
  const states = new Map<string, TodoBlockState>();
  const listenersByMessage = new Map<string, Set<() => void>>();

  const emit = (messageId: string) => {
    const listeners = listenersByMessage.get(messageId);
    if (!listeners) return;
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    autoOpenTodoBlock(messageId, blockId) {
      const current = states.get(messageId) ?? { autoId: null, manualIds: [] };
      if (current.autoId === blockId) return;
      states.set(messageId, {
        autoId: blockId,
        manualIds: current.manualIds,
      });
      emit(messageId);
    },

    toggleTodoBlock(messageId, blockId) {
      const current = states.get(messageId) ?? { autoId: null, manualIds: [] };
      const isManual = current.manualIds.includes(blockId);
      const isAuto = current.autoId === blockId;

      if (isManual) {
        states.set(messageId, {
          autoId: current.autoId,
          manualIds: current.manualIds.filter((id) => id !== blockId),
        });
      } else if (isAuto) {
        states.set(messageId, {
          autoId: null,
          manualIds: current.manualIds,
        });
      } else {
        states.set(messageId, {
          autoId: current.autoId,
          manualIds: [...current.manualIds, blockId],
        });
      }
      emit(messageId);
    },

    isBlockExpanded(messageId, blockId) {
      const current = states.get(messageId);
      if (!current) return false;
      return current.autoId === blockId || current.manualIds.includes(blockId);
    },

    subscribeMessage(messageId, listener) {
      let listeners = listenersByMessage.get(messageId);
      if (!listeners) {
        listeners = new Set();
        listenersByMessage.set(messageId, listeners);
      }
      listeners.add(listener);
      return () => {
        const set = listenersByMessage.get(messageId);
        if (!set) return;
        set.delete(listener);
        if (set.size === 0) {
          listenersByMessage.delete(messageId);
        }
      };
    },
  };
}

interface TodoBlockProviderProps {
  children: ReactNode;
}

export const TodoBlockProvider: React.FC<TodoBlockProviderProps> = ({
  children,
}) => {
  const [store] = useState(createTodoBlockStore);

  const value: TodoBlockContextType = useMemo(
    () => ({
      autoOpenTodoBlock: store.autoOpenTodoBlock,
      toggleTodoBlock: store.toggleTodoBlock,
      isBlockExpanded: store.isBlockExpanded,
      subscribeMessage: store.subscribeMessage,
    }),
    [store],
  );

  return (
    <TodoBlockContext.Provider value={value}>
      {children}
    </TodoBlockContext.Provider>
  );
};

export const useTodoBlockContext = (): TodoBlockContextType => {
  const context = useContext(TodoBlockContext);
  if (context === undefined) {
    throw new Error(
      "useTodoBlockContext must be used within a TodoBlockProvider",
    );
  }
  return context;
};

const noopSubscribe = () => () => {};

/**
 * Subscribes only to this message's todo-block state so toggling or
 * auto-opening a block never re-renders the root provider or unrelated blocks.
 */
export const useTodoBlockExpanded = (
  messageId: string,
  blockId: string,
): boolean => {
  const context = useTodoBlockContext();
  const subscribe = useMemo(
    () =>
      context.subscribeMessage
        ? (listener: () => void) =>
            context.subscribeMessage!(messageId, listener)
        : noopSubscribe,
    [context, messageId],
  );
  return useSyncExternalStore(
    subscribe,
    () => context.isBlockExpanded(messageId, blockId),
    () => false,
  );
};
