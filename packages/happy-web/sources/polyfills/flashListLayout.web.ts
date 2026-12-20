// FlashList 2.3.1 measures its first row from the parent's top edge.
// In an inverted chat the marker moves *down* as scrollTop increases.
// Measuring from the bottom edge cancels the scroll offset instead of
// counting it twice. Other lists use FlashList's normal measurement.
import { measureFirstChildLayout as measure } from '@shopify/flash-list/dist/recyclerview/utils/measureLayout.web';
export * from '@shopify/flash-list/dist/recyclerview/utils/measureLayout.web';

export function measureFirstChildLayout(child: Element, parent: Element) {
    const layout = measure(child, parent);
    const transform = getComputedStyle(parent).transform;
    if (transform !== 'none' && new DOMMatrixReadOnly(transform).m22 < 0) {
        const marker = child.getBoundingClientRect();
        const container = parent.getBoundingClientRect();
        const scroll = layout.y - (marker.top - container.top);
        return { ...layout, y: container.bottom - marker.bottom + scroll };
    }
    return layout;
}
