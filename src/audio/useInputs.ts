import { useEffect, useState, useSyncExternalStore } from "react";
import { InputManager } from "./inputs";

export function useInputs() {
  const [manager] = useState(() => new InputManager());
  const state = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  useEffect(() => manager.attach(), [manager]);
  return {
    ...state,
    manager,
    permissionGranted: state.permission === "granted" || state.channels.some((channel) => channel.status === "ready"),
    canAddChannel: state.devices.length > 0 && manager.canAddChannel(),
  };
}

export type Inputs = ReturnType<typeof useInputs>;
