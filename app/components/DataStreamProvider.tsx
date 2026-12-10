"use client";

import React, { createContext, useContext, useMemo, useState } from "react";
import type { DataUIPart } from "ai";

export type ScopedDataUIPart = DataUIPart<any> & {
  __chatId?: string;
};

// --- Stream parts context (appended data parts for auto-resume / auto-continue) ---
interface DataStreamPartsValue {
  dataStream: ScopedDataUIPart[];
}

// --- Stream status context (low-frequency lifecycle flags) ---
interface DataStreamStatusValue {
  isAutoResuming: boolean;
  isAutoContinuing: boolean;
  autoContinueCount: number;
}

// --- Combined state shape (legacy useDataStreamState / useDataStream) ---
interface DataStreamStateValue
  extends DataStreamPartsValue, DataStreamStatusValue {}

// --- Dispatch context (stable references, never causes re-renders) ---
interface DataStreamDispatchValue {
  setDataStream: React.Dispatch<React.SetStateAction<ScopedDataUIPart[]>>;
  setIsAutoResuming: React.Dispatch<React.SetStateAction<boolean>>;
  setIsAutoContinuing: React.Dispatch<React.SetStateAction<boolean>>;
  setAutoContinueCount: React.Dispatch<React.SetStateAction<number>>;
}

const DataStreamPartsContext = createContext<DataStreamPartsValue | null>(null);
const DataStreamStatusContext = createContext<DataStreamStatusValue | null>(
  null,
);
const DataStreamDispatchContext = createContext<DataStreamDispatchValue | null>(
  null,
);

export function DataStreamProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [dataStream, setDataStream] = useState<ScopedDataUIPart[]>([]);
  const [isAutoResuming, setIsAutoResuming] = useState<boolean>(false);
  const [isAutoContinuing, setIsAutoContinuing] = useState<boolean>(false);
  const [autoContinueCount, setAutoContinueCount] = useState<number>(0);

  const partsValue = useMemo(() => ({ dataStream }), [dataStream]);

  const statusValue = useMemo(
    () => ({
      isAutoResuming,
      isAutoContinuing,
      autoContinueCount,
    }),
    [isAutoResuming, isAutoContinuing, autoContinueCount],
  );

  const dispatchValue = useMemo(
    () => ({
      setDataStream,
      setIsAutoResuming,
      setIsAutoContinuing,
      setAutoContinueCount,
    }),
    // setState functions from useState are stable — this memo runs once
    [
      setDataStream,
      setIsAutoResuming,
      setIsAutoContinuing,
      setAutoContinueCount,
    ],
  );

  return (
    <DataStreamDispatchContext.Provider value={dispatchValue}>
      <DataStreamStatusContext.Provider value={statusValue}>
        <DataStreamPartsContext.Provider value={partsValue}>
          {children}
        </DataStreamPartsContext.Provider>
      </DataStreamStatusContext.Provider>
    </DataStreamDispatchContext.Provider>
  );
}

/** Subscribe only to appended stream parts (`dataStream`). */
export function useDataStreamParts(): DataStreamPartsValue {
  const context = useContext(DataStreamPartsContext);
  if (!context) {
    throw new Error(
      "useDataStreamParts must be used within a DataStreamProvider",
    );
  }
  return context;
}

/** Subscribe only to stream lifecycle flags (`isAutoResuming`, `isAutoContinuing`, `autoContinueCount`).
 *  Components using this will NOT re-render when `dataStream` parts are appended. */
export function useDataStreamStatus(): DataStreamStatusValue {
  const context = useContext(DataStreamStatusContext);
  if (!context) {
    throw new Error(
      "useDataStreamStatus must be used within a DataStreamProvider",
    );
  }
  return context;
}

/** Subscribe to combined stream state (dataStream, resume state, autoContinueCount).
 *  Prefer `useDataStreamStatus()` or `useDataStreamParts()` when only one slice is needed. */
export function useDataStreamState(): DataStreamStateValue {
  const parts = useContext(DataStreamPartsContext);
  const status = useContext(DataStreamStatusContext);
  if (!parts || !status) {
    throw new Error(
      "useDataStreamState must be used within a DataStreamProvider",
    );
  }
  return useMemo(
    () => ({
      dataStream: parts.dataStream,
      isAutoResuming: status.isAutoResuming,
      isAutoContinuing: status.isAutoContinuing,
      autoContinueCount: status.autoContinueCount,
    }),
    [
      parts.dataStream,
      status.isAutoResuming,
      status.isAutoContinuing,
      status.autoContinueCount,
    ],
  );
}

/** Subscribe to dispatch functions only (setDataStream, setIsAutoResuming, setAutoContinueCount).
 *  Components using this will NOT re-render when stream state changes. */
export function useDataStreamDispatch() {
  const context = useContext(DataStreamDispatchContext);
  if (!context) {
    throw new Error(
      "useDataStreamDispatch must be used within a DataStreamProvider",
    );
  }
  return context;
}

/** Legacy hook — returns both state and dispatch. Prefer the split hooks above. */
export function useDataStream() {
  const state = useDataStreamState();
  const dispatch = useDataStreamDispatch();
  return { ...state, ...dispatch };
}
