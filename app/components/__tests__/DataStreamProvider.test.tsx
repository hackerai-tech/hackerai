import { useLayoutEffect } from "react";
import { act, render, screen } from "@testing-library/react";
import {
  DataStreamProvider,
  useDataStream,
  useDataStreamDispatch,
  useDataStreamParts,
  useDataStreamStatus,
} from "../DataStreamProvider";

describe("DataStreamProvider context splitting", () => {
  it("isolates status subscribers from high-frequency dataStream part updates", () => {
    const onStatusRender = jest.fn();
    const onPartsRender = jest.fn();
    const onCombinedRender = jest.fn();
    let dispatch!: ReturnType<typeof useDataStreamDispatch>;

    function DispatchCapture({
      onDispatch,
    }: {
      onDispatch: (value: ReturnType<typeof useDataStreamDispatch>) => void;
    }) {
      const value = useDataStreamDispatch();
      useLayoutEffect(() => {
        onDispatch(value);
      }, [onDispatch, value]);
      return null;
    }

    function StatusSubscriber() {
      const status = useDataStreamStatus();
      useLayoutEffect(() => {
        onStatusRender();
      });
      return (
        <div data-testid="status">
          {`${status.isAutoResuming}:${status.isAutoContinuing}:${status.autoContinueCount}`}
        </div>
      );
    }

    function PartsSubscriber() {
      const { dataStream } = useDataStreamParts();
      useLayoutEffect(() => {
        onPartsRender();
      });
      return <div data-testid="parts-count">{dataStream.length}</div>;
    }

    function LegacyCombinedSubscriber() {
      const stream = useDataStream();
      useLayoutEffect(() => {
        onCombinedRender();
      });
      return (
        <div data-testid="combined">{`${stream.dataStream.length}:${stream.isAutoResuming}`}</div>
      );
    }

    render(
      <DataStreamProvider>
        <DispatchCapture
          onDispatch={(value) => {
            dispatch = value;
          }}
        />
        <StatusSubscriber />
        <PartsSubscriber />
        <LegacyCombinedSubscriber />
      </DataStreamProvider>,
    );

    expect(onStatusRender).toHaveBeenCalledTimes(1);
    expect(onPartsRender).toHaveBeenCalledTimes(1);
    expect(onCombinedRender).toHaveBeenCalledTimes(1);

    // Appending stream parts must NOT re-render status-only subscribers (like Messages).
    act(() => {
      dispatch.setDataStream((prev) => [
        ...prev,
        {
          type: "data-appendMessage",
          data: "chunk-1",
          chatId: "chat-1",
        } as never,
      ]);
      dispatch.setDataStream((prev) => [
        ...prev,
        {
          type: "data-auto-continue",
          data: "chunk-2",
          chatId: "chat-1",
        } as never,
      ]);
    });

    expect(onStatusRender).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("parts-count")).toHaveTextContent("2");
    expect(screen.getByTestId("combined")).toHaveTextContent("2:false");

    const partsRendersBeforeStatusChange = onPartsRender.mock.calls.length;

    // Status updates must NOT re-render parts-only subscribers.
    act(() => {
      dispatch.setIsAutoResuming(true);
      dispatch.setIsAutoContinuing(true);
      dispatch.setAutoContinueCount(3);
    });

    expect(onPartsRender).toHaveBeenCalledTimes(partsRendersBeforeStatusChange);
    expect(onStatusRender).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("status")).toHaveTextContent("true:true:3");
    expect(screen.getByTestId("combined")).toHaveTextContent("2:true");
  });
});
