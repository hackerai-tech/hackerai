import {
  forwardRef,
  isValidElement,
  memo,
  useImperativeHandle,
  useRef,
  type ComponentType,
  type ForwardedRef,
  type ReactNode,
} from "react";
import type {
  AlwaysRenderConfig,
  AnchoredEndSpaceConfig,
} from "@legendapp/list/react";

type OptionalComponent = ReactNode | ComponentType;

export const mockLegendListScrollToIndex = jest.fn(async () => {});
export const mockLegendListRender = jest.fn();

const renderOptionalComponent = (component: OptionalComponent) => {
  if (typeof component === "function") {
    const Component = component;
    return <Component />;
  }

  return isValidElement(component) ? component : null;
};

type MockLegendListItemProps = {
  data: readonly unknown[];
  extraData: unknown;
  index: number;
  item: unknown;
  renderItem: (info: {
    data: readonly unknown[];
    extraData: unknown;
    index: number;
    item: unknown;
  }) => ReactNode;
};

const MockLegendListItem = memo(
  function MockLegendListItem({
    data,
    extraData,
    index,
    item,
    renderItem,
  }: MockLegendListItemProps) {
    return renderItem({ data, extraData, index, item });
  },
  (previous, next) =>
    previous.data === next.data &&
    previous.extraData === next.extraData &&
    previous.index === next.index &&
    previous.item === next.item,
);

export const LegendList = forwardRef(function MockLegendList<
  Item extends unknown,
>(
  {
    data,
    dataKey,
    extraData,
    renderItem,
    keyExtractor,
    ListHeaderComponent,
    ListFooterComponent,
    anchoredEndSpace,
    alwaysRender,
    drawDistance,
    contentInsetEndAdjustment,
    className,
    style,
    "data-testid": dataTestId,
  }: {
    data: Item[];
    dataKey?: string | number;
    extraData?: unknown;
    renderItem: (info: {
      data: readonly Item[];
      extraData: unknown;
      item: Item;
      index: number;
    }) => ReactNode;
    keyExtractor?: (item: Item, index: number) => string;
    ListHeaderComponent?: OptionalComponent;
    ListFooterComponent?: OptionalComponent;
    anchoredEndSpace?: AnchoredEndSpaceConfig;
    alwaysRender?: AlwaysRenderConfig;
    drawDistance?: number;
    contentInsetEndAdjustment?: number;
    className?: string;
    style?: React.CSSProperties;
    "data-testid"?: string;
  },
  forwardedRef: ForwardedRef<{
    getScrollableNode: () => HTMLDivElement | null;
    scrollToIndex: typeof mockLegendListScrollToIndex;
  }>,
) {
  const scrollElementRef = useRef<HTMLDivElement>(null);
  mockLegendListRender({
    dataKey,
    keyExtractor,
    anchoredEndSpace,
    alwaysRender,
    drawDistance,
  });

  useImperativeHandle(
    forwardedRef,
    () => ({
      getScrollableNode: () => scrollElementRef.current,
      scrollToIndex: mockLegendListScrollToIndex,
    }),
    [],
  );

  return (
    <div
      ref={scrollElementRef}
      className={className}
      style={style}
      data-testid={dataTestId}
      data-list-key={dataKey}
      data-content-inset-end={contentInsetEndAdjustment}
    >
      <div className="legend-list-content-container">
        {renderOptionalComponent(ListHeaderComponent)}
        {data.map((item, index) => (
          <MockLegendListItem
            key={keyExtractor?.(item, index) ?? index}
            data={data}
            extraData={extraData}
            index={index}
            item={item}
            renderItem={renderItem as MockLegendListItemProps["renderItem"]}
          />
        ))}
        {renderOptionalComponent(ListFooterComponent)}
      </div>
    </div>
  );
});
