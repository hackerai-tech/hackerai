"use client";

import { createContext, useContext } from "react";

export const PersistentChatHostContext = createContext(false);

export const useHasPersistentChatHost = () =>
  useContext(PersistentChatHostContext);
