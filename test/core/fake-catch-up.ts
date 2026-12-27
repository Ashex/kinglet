import type { ConnectOptions, IncomingMessage } from "../../src/core/index.js";
import type { FakeColibri } from "./fake-client.js";

export const catchUpKey = (did: string): string => `colibri.catchup.v1:${did}`;

/**
 * What the SDK does with channel messages, which `FakeColibri` leaves out: it
 * replays those after the stored cursor, and moves the cursor on receipt, whether
 * or not anyone could use the message.
 */
export function modelCatchUp(colibri: FakeColibri, { store }: Pick<ConnectOptions, "store">) {
  const key = catchUpKey(colibri.did);
  const stored = store?.get(key);
  let cursor = stored ?? "";
  const receive = (placement: string) => {
    if (placement > cursor) cursor = placement;
  };
  const stopReceiving = colibri.onMessage((message) => receive(message.placement));
  let isOpen = true;
  const save = () => void store?.set(key, cursor);
  const replay = async (listener: (message: IncomingMessage) => void) => {
    const after = stored;
    for (const { space } of colibri.channels) {
      const { items } = await colibri.listMessages({ channelRef: space, limit: 100, reverse: true });
      for (const message of items) {
        if (!isOpen) return;
        if (after !== undefined && message.placement > after) listener(message);
        receive(message.placement);
      }
    }
    save();
  };
  return {
    onMessage(listener: (message: IncomingMessage) => void) {
      void replay(listener);
      return colibri.onMessage(listener);
    },
    /** The SDK saves its cursor every 30 seconds, whatever is going on. */
    heartbeat: save,
    stop() {
      isOpen = false;
      stopReceiving();
      save();
    },
  };
}
